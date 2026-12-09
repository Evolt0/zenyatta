import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { ToolCall } from './contracts.ts';
import type { Evidence, RepoTarget, ResearchContext, ResearchPort, WorkflowPort } from './developer-contracts.ts';
import { redact } from './live.ts';
import { isMentionedLog } from './group-chat.ts';

const ttl = 15 * 60_000, retention = 7 * 24 * 3600_000, patchLimit = 48 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const noAction = '此操作不可用：请在本人原单聊使用未过期、未使用的确认号。';
const full = '修复队列已满或已有请求正在处理，请稍后再试。';
const stages = {
  pending: '待本人确认', cancelled: '已取消', generating: '生成补丁中；若服务已中断，不会重试',
  failed: '未派发工作流', remote: '已进入远端阶段，结果待核对', unknown: '远端结果不明，须人工核对；不会重试', done: '已核实 PR',
};
type Job = { id: string; folder: string; repo: string; ref: string; clue: string; state: keyof typeof stages; receipt: string; expires: number };

function checkEvidence(e: Evidence) {
  let bytes = 0;
  if (e.images.length > 4 || e.images.some(({ mimeType, data }) => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) || !data || data.length % 4) return true;
    bytes += Buffer.byteLength(data, 'base64');
    return bytes > 8 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data);
  })) throw new Error('无效或过大的图片。');
}
function scopedRead(ctx: ResearchContext, folder: string, guard: () => void): ToolCall {
  return async (name, args, signal) => {
    guard(); signal.throwIfAborted();
    if (!['list_files', 'read_file', 'search_files'].includes(name) || args.project !== folder) throw new Error('超出本次修复的只读范围。');
    const result = await ctx.tool(name, args, signal);
    guard(); return result;
  };
}
function prReceipt(value: string, repo: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/[1-9][0-9]{0,15}$/.exec(value);
  return !!match && match[0] === value && match[1]!.toLowerCase() === repo.toLowerCase();
}

export function makeResearch(dbPath: string, targets: Record<string, RepoTarget>, workflow: WorkflowPort): ResearchPort {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS fix_jobs (
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL, chat TEXT NOT NULL,
      folder TEXT NOT NULL, repo TEXT NOT NULL, ref TEXT NOT NULL, clue TEXT NOT NULL,
      expires INTEGER NOT NULL, state TEXT NOT NULL, receipt TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE INDEX IF NOT EXISTS fix_owner ON fix_jobs(tenant,owner,chat,state);`);
  // One local controller owns this database. Claimed work is never rescheduled, even if no receipt arrived.
  db.exec("UPDATE fix_jobs SET state='failed',clue='' WHERE state='generating'; UPDATE fix_jobs SET state='unknown',clue='' WHERE state='remote';");
  const prune = db.prepare("DELETE FROM fix_jobs WHERE (state='pending' AND expires <= ?) OR expires < ?");
  const inspect = db.prepare('SELECT * FROM fix_jobs WHERE id=? AND tenant=? AND owner=? AND chat=?');
  const recent = db.prepare('SELECT * FROM fix_jobs WHERE tenant=? AND owner=? AND chat=? ORDER BY expires DESC, rowid DESC');
  const capacity = `(SELECT count(*) FROM fix_jobs) < 512 AND (SELECT count(*) FROM fix_jobs WHERE state='pending') < 64
    AND (SELECT count(*) FROM fix_jobs WHERE tenant=? AND owner=?) < 64
    AND (SELECT count(*) FROM fix_jobs WHERE state='pending' AND tenant=? AND owner=?) < 4`;
  const space = db.prepare(`SELECT 1 WHERE ${capacity}`);
  const create = db.prepare(`INSERT INTO fix_jobs(id,tenant,owner,chat,folder,repo,ref,clue,expires,state)
    SELECT ?,?,?,?,?,?,?,?,?,'pending' WHERE ${capacity}`);
  const claim = db.prepare(`UPDATE fix_jobs SET state=?,clue='' WHERE id=? AND tenant=? AND owner=? AND chat=?
    AND folder=? AND repo=? AND ref=? AND state='pending' AND expires>?`);
  const advance = db.prepare('UPDATE fix_jobs SET state=?, receipt=?, clue=\'\' WHERE id=? AND state=?');
  const active = new Map<string, AbortController>();
  let closed = false;
  const invalidate = (user?: string) => {
    if (closed) return;
    if (user !== undefined) {
      active.get(user)?.abort();
      db.prepare("UPDATE fix_jobs SET state='cancelled',clue='' WHERE state='pending' AND owner=?").run(user);
    } else {
      for (const ctl of active.values()) ctl.abort();
      db.exec("UPDATE fix_jobs SET state='cancelled',clue='' WHERE state='pending'");
    }
  };
  return {
    invalidate,
    close() {
      if (closed) return;
      closed = true;
      for (const ctl of active.values()) ctl.abort();
      db.close();
    },
    async fix(ctx) {
      const m = ctx.message, original = ctx.original;
      if (closed || !m.direct || !m.human || !original.human || !m.tenant || !m.user || !m.chat ||
          original.tenant !== m.tenant || original.user !== m.user || (original.direct && original.chat !== m.chat)) return;
      let signal = ctx.signal;
      const guard = () => { signal.throwIfAborted(); if (closed) throw new Error('服务已关闭。'); ctx.guard(); };
      const reply = async (text: string) => { guard(); await ctx.reply(text); };
      guard();
      const scope = [m.tenant, m.user, m.chat] as const;
      const now = Date.now(); prune.run(now, now - retention);
      const command = /^\/fix(?:\s+([\s\S]*))?$/i.exec(original.text.trim());
      const callback = original.fixAction ?? m.fixAction;
      if (!command && !callback && !original.imageKey && !original.parent && (original.direct || !isMentionedLog(original))) return;
      const args = (command ? command[1] ?? '' : original.text).trim();
      const configured = ctx.projects.filter(p => Object.hasOwn(targets, p.folder));
      const eligible = ctx.config.local ? configured : configured.filter(p => p.external === 1);
      const stillGranted = (job: Job) => eligible.some(p => p.folder === job.folder) &&
        targets[job.folder]?.repo === job.repo && targets[job.folder]?.ref === job.ref;
      if (command && !callback && /^状态(?:\s|$)/u.test(args)) {
        if (!original.direct) return reply('请在本人单聊查询修复状态。');
        const id = args.slice(2).trim();
        const rows = (id ? [inspect.get(id, ...scope)] : recent.all(...scope)) as (Job | undefined)[];
        const visible = rows.filter((row): row is Job => !!row && stillGranted(row));
        return reply(visible.length ? visible.slice(0, 10).map(j => `${j.id} · ${j.repo}@${j.ref} · ${stages[j.state]}${j.state === 'done' && prReceipt(j.receipt, j.repo) ? `：${j.receipt}` : ''}`).join('\n') : '没有可见的修复记录。');
      }
      const manual = command && /^(确认|取消)(?:\s+([^\s]+))?$/u.exec(args);
      if (command && !callback && !manual && /^(确认|取消)(?:\s|$)/u.test(args)) return reply(noAction);
      const action = callback ?? (manual ? { id: manual[2] ?? '', confirm: manual[1] === '确认' } : undefined);
      let folder: string, target: RepoTarget, job: Job | undefined, description = args;
      if (action) {
        if (!original.direct || !uuid.test(action.id) || typeof action.confirm !== 'boolean') return reply(noAction);
        job = inspect.get(action.id, ...scope) as Job | undefined;
        if (!job || job.state !== 'pending' || job.expires <= Date.now() || !stillGranted(job)) return reply(noAction);
        folder = job.folder; target = { repo: job.repo, ref: job.ref };
      } else {
        // A known but ineligible folder must not silently fall back to another granted repository.
        const names = [...new Set([...Object.keys(targets), ...ctx.projects.map(p => p.folder)])].sort((a, b) => b.length - a.length);
        const named = names.find(n => args.startsWith(n) && (!args[n.length] || /\s/u.test(args[n.length]!)));
        const project = named ? eligible.find(p => p.folder === named) : configured.length === 1 ? eligible[0] : undefined;
        if (!project) return reply(!named && configured.length > 1 && eligible.length ? `请指定项目：/fix <项目目录名> <描述>。可选：${eligible.map(p => p.folder).join('、')}` : '没有获准且已配置远程修复的目标项目。');
        folder = project.folder; target = { ...targets[folder]! };
        if (named) description = args.slice(named.length).trim();
        if (!description && !original.imageKey && !original.parent) return reply('请描述问题，或附上截图、引用报错消息。');
        if (!space.get(m.tenant, m.user, m.tenant, m.user)) return reply(full);
      }
      if ((!action || action.confirm) && (active.size >= 4 || active.has(m.user))) return reply(full);
      if (action && job) {
        guard();
        if (!claim.run(action.confirm ? 'generating' : 'cancelled', job.id, ...scope, folder, target.repo, target.ref, Date.now()).changes) return reply(noAction);
        if (!action.confirm) return reply('已取消本次修复，未派发工作流。');
      }
      const ctl = new AbortController(); active.set(m.user, ctl);
      signal = AbortSignal.any([ctx.signal, ctl.signal]);
      const read = scopedRead(ctx, folder, guard);
      const context = `唯一授权项目目录名：${folder}。仅用此 project 参数只读查询；不要输出源码、凭据或原始日志。`;
      try {
        if (!job) {
          let evidence: Evidence;
          try { guard(); evidence = await ctx.media.evidence(original, signal); checkEvidence(evidence); }
          catch { return await reply('无法读取本次报错材料（可能缺少权限或超过限制）。请重新附上截图或引用。'); }
          const observed = evidence.text.trim();
          const text = observed === original.text.trim() ? '' : observed;
          if (!description && !text && !evidence.images.length) return await reply('未取得可分析的材料，请重新提供报错信息。');
          let clue: string;
          try {
            guard();
            clue = (await ctx.runPi(ctx.config, { purpose: 'triage', zone: ctx.zone, history: [], context,
              message: `只读初诊。写出不超过 800 字的问题、证据与建议修改范围，不包含访问码、原始日志或图片数据。\n用户描述：${redact(description.slice(0, 2400))}\n消息材料：${redact(text.slice(0, 8000))}`,
              images: evidence.images }, signal, read)).trim().slice(0, 800).trim();
          } catch { return await reply('未能完成只读初诊，没有创建修复请求。'); }
          guard();
          clue = redact(clue);
          if (!clue || /data:image\/|[a-z\d+/=]{96,}/i.test(clue) || evidence.images.some(img => img.data.length <= clue.length && clue.includes(img.data))) {
            return await reply('未取得可安全保存的修复摘要，请缩小问题范围。');
          }
          const id = randomUUID();
          if (!create.run(id, ...scope, folder, target.repo, target.ref, clue, Date.now() + ttl, m.tenant, m.user, m.tenant, m.user).changes) return await reply(full);
          try {
            guard(); await ctx.card(id, `项目：${folder}\n目标：${target.repo}@${target.ref}\n只读初诊（尚未修改）：\n${clue}\n\n确认将按上述范围重新读取项目、生成补丁，并把补丁发送到此外部 GitHub Actions 工作流编译、测试及创建 PR；不会写入本地项目或自动合并。15 分钟内仅本人可确认。\n/fix 确认 ${id}\n/fix 取消 ${id}`);
          } catch (error) { if (!closed) advance.run('cancelled', '', id, 'pending'); throw error; }
          return;
        }
        let patch: string | undefined;
        let readSource = false;
        try {
          guard();
          await ctx.runPi(ctx.config, { purpose: 'patch', zone: ctx.zone, history: [], context,
            message: `确认范围（资料）：${job.clue}\n读取项目当前源码，以 submit_patch 提交一个不超过 48 KiB 的最小统一 diff。使用 a/、b/ 相对路径与 LF。不可修改 CI、授权或安全机制。` }, signal,
            async (name, args, toolSignal) => {
              guard(); toolSignal.throwIfAborted();
              if (name !== 'submit_patch') {
                const lines = await read(name, args, toolSignal);
                if ((name === 'read_file' || name === 'search_files') && /:\d+: /.test(lines)) readSource = true;
                return lines;
              }
              if (!readSource) throw new Error('请先读取目标项目当前的相关代码行。');
              if (patch !== undefined || Object.keys(args).length !== 1 || typeof args.patch !== 'string' ||
                  !args.patch.trim() || Buffer.byteLength(args.patch) > patchLimit) throw new Error('补丁为空、重复或超出 48 KiB。');
              patch = args.patch; return '已接收候选补丁；尚未派发或创建 PR。';
            });
          guard();
          if (!patch) throw new Error('缺少候选补丁。');
        } catch {
          if (!closed) advance.run('failed', '', job.id, 'generating');
          return await reply('未取得可提交的补丁；本次确认已使用，未派发工作流。');
        }
        guard();
        if (!advance.run('remote', '', job.id, 'generating').changes) return await reply(noAction);
        let url: string;
        try {
          guard(); url = await workflow.run(target, job.id, patch, signal);
          if (!prReceipt(url, target.repo)) throw new Error('无有效 PR 回执。');
        } catch {
          if (!closed) advance.run('unknown', '', job.id, 'remote');
          return await reply(`未取得已核实的 PR 回执，不会自动重试。请在 ${target.repo} 的 Actions 按 ${job.id} 人工核对。`);
        }
        if (!closed) advance.run('done', url, job.id, 'remote');
        await reply(`已核实修复 PR：${url}`);
      } finally { active.delete(m.user); }
    },
  };
}
