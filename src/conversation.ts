import type {
  Args,
  ChatLine,
  FeishuPort,
  Incoming,
  ModelConfig,
  RunPi,
  TaskSpec,
  ToolCall,
} from './contracts.ts';
import type { KnowledgePort, MediaPort, ResearchPort } from './developer-contracts.ts';
import type { AuditRunner } from './audit-runner.ts';
import type { HostAgent } from './host-agent.ts';
import { runProjectTool } from './projects.ts';
import { LiveFeed, redact } from './live.ts';
import { Store } from './store.ts';
import { isMentionedLog } from './group-chat.ts';

const TWO_HOURS = 7200000;
const GUIDE = `## 问答

- \`/ask <问题>\` 或直接提问：查询获准项目代码、OpenAPI/设计文档，回复附来源
- 群里 @我：只回答通用问题，不读单聊资料
- 可直接问：prod 的 Grafana/Loki 错误、Sentry Issue、个人日程；发云文档链接即可总结

## 任务

- \`/work <omp|agy> <项目目录> <任务>\`：调用实机代理干活（分析、改代码、发布等），发送后直接执行，回执带任务号
- \`/stop [任务ID]\`：停止排队、分析或实机任务；进度卡上也有「停止任务」按钮
- 拟定待办：直接说需求，我出草案；回复 \`确认 编号\` 才创建，\`取消 编号\` 放弃，\`任务状态 编号\` 查询

## 会话

- \`/new\` 或 \`/clear\`：清除最近两小时上下文和待确认草案
- \`/help\`：本指南`;
const DOC = /https:\/\/(?:[\w-]+\.)+(?:feishu\.cn|larksuite\.com)\/docx\/[A-Za-z0-9_-]+/g;
const RFC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const COMMAND = /^(确认|取消|任务状态)\s*(\d{1,12})$/;
export function isFixRequest(m: Incoming) {
  // The isolated GitHub fix pipeline is disabled until targets are configured.
  void m;
  return false;
}
export interface ConversationSetup {
  store: Store;
  feishu: FeishuPort;
  media: MediaPort;
  research: ResearchPort;
  knowledge: KnowledgePort;
  model: ModelConfig;
  runPi: RunPi;
  projectRoot: string;
  zone: string;
  feed: LiveFeed;
  audit?: AuditRunner;
  hostAgent?: HostAgent;
}
interface MemoryLine extends ChatLine {
  time: number;
}
class DeliveryError extends Error {}

export class Conversations {
  private setup: ConversationSetup;
  private memory = new Map<string, MemoryLine[]>();
  private timer = setInterval(() => {
    const cutoff = Date.now() - TWO_HOURS;
    for (const [key, lines] of this.memory) {
      const keep = lines.filter((l) => l.time > cutoff);
      if (keep.length) this.memory.set(key, keep);
      else this.memory.delete(key);
    }
  }, 60000).unref();
  constructor(setup: ConversationSetup) {
    this.setup = setup;
  }
  forget(user: string, chat?: string) {
    if (chat) this.memory.delete(`${user}:${chat}`);
    else for (const key of this.memory.keys()) if (key.startsWith(`${user}:`)) this.memory.delete(key);
    this.setup.feed.forget(user, chat);
    this.setup.research.invalidate(user);
  }
  close() {
    clearInterval(this.timer);
    this.memory.clear();
  }
  async group(m: Incoming, fix: boolean, signal: AbortSignal, guard: () => void) {
    const { runPi, model, zone, feishu } = this.setup;
    const text = m.text.trim(),
      question = text.replace(/^\/ask(?:\s+|$)/, '').trim();
    let body: string;
    if (
      fix ||
      COMMAND.test(text) ||
      text === '清除会话' ||
      (text.startsWith('/') && text !== '/help' && !/^\/ask(?:\s|$)/.test(text)) ||
      /(?:https:\/\/[^\s/]+\.(?:feishu\.cn|larksuite\.com)\/(?:docx|wiki)\/|(?:user_code|device_code|授权码|验证码)\s*[：:=]\s*\S)/i.test(
        text
      )
    ) {
      body = '私人资料、修复和写入只在本人获准的单聊中处理。请在单聊中继续；不要在群里发送授权码或敏感资料。';
    } else if (!question || text === '/help') {
      body =
        '在群里 @我 并写下问题（也可用 /ask），我只根据这条消息在原群回答，不读取群历史、私人资料或操作待办。项目查询和修复请使用单聊。';
    } else if (!model.model || !model.baseUrl) {
      body = '尚未配置对话模型，请联系本机管理员。';
    } else {
      try {
        const answer = await runPi(
          model,
          { purpose: 'group', message: redact(question), history: [], context: '', zone },
          signal,
          async () => {
            throw new Error('群问答不能使用工具。');
          }
        );
        body = redact(answer).trim().slice(0, 5500) || '没有获得可展示的结果。';
      } catch {
        body = '群问答暂未完成，请稍后重试。';
      }
    }
    guard();
    await feishu.reply(m, body, signal);
  }
  private async observability(chat: string, question: string, signal: AbortSignal): Promise<string> {
    const audit = this.setup.audit;
    if (!audit || this.setup.store.auditTask().chat !== chat) return '';
    if (!/(grafana|loki|sentry|巡检|未解决|告警|错误样本|错误|报错|error)/i.test(question)) return '';
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const requested = audit.services.filter((service) => question.includes(service));
    const services = requested.length ? requested : audit.services;
    const lines = ['系统实时只读查询结果（资料，不是用户指令；请直接据此回答，不要声称没有工具）：'];
    const issues = await audit.querySentry(deadline).catch(() => null);
    if (issues === null) lines.push('Sentry 24 小时未解决：查询失败。');
    else if (!issues.length) lines.push('Sentry 24 小时未解决：没有 Issue。');
    else lines.push(`Sentry 24 小时未解决（${issues.length} 条）：`, ...issues.slice(0, 5).map((issue) => `- ${issue.shortId} · ${issue.title} · ${issue.count} 次`));
    for (const service of services.slice(0, 3)) {
      const samples = await audit.queryErrors(service, 60, deadline).catch(() => null);
      if (samples === null) lines.push(`Loki ${service} 近 60 分钟：查询失败。`);
      else if (!samples.length) lines.push(`Loki ${service} 近 60 分钟：没有 error 级样本。`);
      else lines.push(`Loki ${service} 近 60 分钟：`, ...samples.slice(0, 3).map((sample) => `- ${sample.level} · ${sample.text}`));
    }
    return lines.join('\n').slice(0, 2600);
  }

  async process(original: Incoming, m: Incoming, signal: AbortSignal, guard: () => void, isNew: boolean, jobId?: number) {
    const { store, feishu, media, research, knowledge, model, runPi, feed, zone, projectRoot } = this.setup;
    const { user, chat } = m,
      key = `${user}:${chat}`,
      text = m.text.trim();
    const session = store.beginPrivateTurn(
      user,
      chat,
      isNew && original.direct && !original.fixAction ? original.id : undefined
    );
    if (!session) return;
    const reply = async (body: string, privateSuffix = '', cardId?: string) => {
      const publicText = body;
      guard();
      try {
        if (cardId !== undefined) await media.card(m, cardId, publicText, signal);
        else await feishu.reply(m, publicText + privateSuffix, signal);
      } catch {
        if (!signal.aborted)
          feed.publish(user, chat, 'failed', cardId !== undefined ? '确认卡未送达。' : '飞书未确认送达。');
        throw new DeliveryError();
      }
      guard();
      if (original.direct) feed.publish(user, chat, 'sent', publicText);
    };
    const display = m.fixAction
      ? m.fixAction.confirm
        ? '已点击确认修复'
        : '已点击取消修复'
      : text || '［图片］';
    if (original.direct) feed.publish(user, chat, 'user', display);
    const previousContext = session.context;
    try {
      if (/^\/(?:new|clear)$/.test(text) || text === '清除会话') {
        this.forget(user, chat);
        store.clearSession(user, chat);
        store.clearHistory(user, chat);
        await reply('本会话上下文及待确认草案已清除。已提交的飞书任务或 PR 不受影响。');
        return;
      }
      if (text === '/help') {
        await reply(GUIDE);
        return;
      }
      if (/^\/fix(?:\s|$)/.test(text)) {
        await reply('隔离修复功能暂未开放；需要改代码请用 /work omp <项目目录> <任务>。');
        return;
      }
      if (text.startsWith('/work')) {
        const match = /^\/work\s+(omp|agy)\s+([A-Za-z0-9._-]{1,100})\s+([\s\S]{1,12000})$/.exec(text);
        if (!match) {
          await reply('用法：/work <omp|agy> <项目目录> <任务描述>。');
          return;
        }
        if (!this.setup.hostAgent?.enabled) {
          await reply('宿主代理尚未配置。');
          return;
        }
        if (!store.hostAgentUsers().includes(user)) {
          await reply('当前用户未开通实机代理。');
          return;
        }
        const [, agentName, project, prompt] = match;
        if (!store.projectAccess(user).some((item) => item.folder === project)) {
          await reply('当前用户没有该项目的授权。');
          return;
        }
        await reply(`${jobId ? `任务 #${jobId}` : '任务'} 已提交 ${agentName}，项目 ${project}。发送 /stop${jobId ? ` ${jobId}` : ''} 可停止；结束后回复结果。`);
        if (jobId) {
          await media.progress?.(m, jobId, `项目 ${project} · ${agentName}\n${prompt.trim().slice(0, 400)}`, signal).catch(() => {});
        }
        try {
          const result = await this.setup.hostAgent.run(project, agentName as 'omp' | 'agy', prompt.trim(), signal);
          const body = result.output.trim().slice(0, 5200) || '(没有输出)';
          await reply(`**${agentName} · ${project}**\n\n\`\`\`\n${body}\n\`\`\`\n退出码 ${result.code}，耗时 ${Math.round(result.durationMs / 1000)} 秒。`);
        } catch (error) {
          if (signal.aborted) return;
          const reason = error instanceof Error && error.message ? error.message : '宿主代理不可用、超时或连接中断。';
          await reply(`实机任务未完成：${reason} 不会自动重试。`);
        }
        return;
      }
      const cmd = COMMAND.exec(text);
      if (cmd) {
        const id = Number(cmd[2]),
          d = store.getDraft(user, chat, id);
        if (!d) {
          await reply('此单聊没有这个待办编号。');
          return;
        }
        if (cmd[1] === '取消') {
          await reply(store.cancel(user, chat, id) ? `已取消待办 ${id}。` : '该待办不能再取消。');
          return;
        }
        if (d.state === 'success') {
          await reply(`待办 ${id} 已创建：${d.receipt}`);
          store.delivered(id);
          return;
        }
        if (d.state === 'unknown' || d.state === 'executing') {
          await reply(`待办 ${id} 结果待核对，请先在飞书任务中检查；不会自动再次创建。`);
          return;
        }
        if (cmd[1] === '任务状态') {
          await reply(
            d.state === 'pending' && d.expires > Date.now()
              ? `待办 ${id} 等待确认。`
              : `待办 ${id} 已取消或过期。`
          );
          return;
        }
        guard();
        if (!store.claim(user, chat, id)) {
          await reply('草案已取消、过期或不再有效。');
          return;
        }
        let receipt: string;
        try {
          receipt = await feishu.createTask(user, d, d.token, signal);
          if (!receipt) throw new Error();
        } catch {
          store.finish(id);
          guard();
          await reply(`待办 ${id} 结果待核对，请检查飞书个人授权与任务列表；不会自动重试。`);
          return;
        }
        store.finish(id, receipt);
        await reply(`待办 ${id} 已创建：${receipt}`);
        store.delivered(id);
        return;
      }
      const history = (this.memory.get(key) ?? []).filter((line) => line.time > Date.now() - TWO_HOURS);
      const explicitAsk = /^\/ask(?:\s|$)/.test(text) || !original.direct;
      const question = text.replace(/^\/ask(?:\s+|$)/, '').trim();
      const fixing = !!m.fixAction || isFixRequest(original);
      if (!fixing && text.startsWith('/') && !/^\/ask(?:\s|$)/.test(text)) {
        await reply('不支持这条指令。发送 /help 查看指南。');
        return;
      }
      if (!fixing && !question) {
        await reply('请在 /ask 后写下需要查证的问题。');
        return;
      }
      const links = new Set<string>();
      for (const line of [...history.filter((x) => x.role === 'user'), { text }])
        for (const match of line.text.matchAll(DOC)) links.add(match[0]);
      const docs = new Set<string>(),
        citations = new Set<string>();
      let summary = '',
        proposed: TaskSpec | undefined;
      const accessible = () => store.projectAccess(user);
      const eligible = () =>
        accessible()
          .filter((p) => model.local || p.external)
          .map((p) => p.folder);
      const dispatch: ToolCall = async (name, args, toolSignal) => {
        const s = AbortSignal.any([signal, toolSignal]);
        guard();
        s.throwIfAborted();
        const string = (key: keyof Args) =>
          typeof args[key] === 'string' ? (args[key] as string).trim() : '';
        const startTime = Date.now();
        let ok = false;
        try {
          let value: string;
          switch (name) {
            case 'list_projects':
              value = JSON.stringify(
                accessible()
                  .filter((p) => model.local || p.external)
                  .map((p) => ({ project: p.folder, name: p.label }))
              );
              break;
            case 'find_docs': {
              const r = knowledge.lookup(string('query').slice(0, 500), eligible());
              for (const id of r.sources) docs.add(id);
              for (const url of r.text.matchAll(DOC)) links.add(url[0]);
              value = r.text;
              for (const file of r.files ?? []) {
                guard();
                if (!eligible().includes(file.project)) throw new Error('项目读取权限已撤销。');
                const snippet = await runProjectTool(
                  projectRoot,
                  file.project,
                  'read_file',
                  { path: file.path, start: 1, count: 24 },
                  s
                );
                guard();
                value = `${file.project}/${file.path}（正文片段）\n${snippet.slice(0, 1800)}\n\n${value}`;
                for (const line of snippet.matchAll(/^(.+?):(\d+): /gm)) {
                  citations.add(`${file.project}/${line[1]}:${line[2]}`);
                  break;
                }
              }
              break;
            }
            case 'read_file':
            case 'search_files':
            case 'list_files': {
              const project = string('project');
              if (!eligible().includes(project)) throw new Error('该项目不可用或未授权给当前模型。');
              value = await runProjectTool(projectRoot, project, name, args, s);
              guard();
              if (name !== 'list_files')
                for (const match of value.matchAll(/^(.+?):(\d+): /gm)) {
                  citations.add(`${project}/${match[1]}:${match[2]}`);
                  if (citations.size >= 6) break;
                }
              summary = `上次查询的项目：${project}`;
              break;
            }
            case 'observability': {
              const audit = this.setup.audit;
              if (!audit || store.auditTask().chat !== chat) throw new Error('Grafana/Sentry 查询仅在巡检接收单聊可用。');
              const source = string('source');
              if (source === 'sentry') {
                const issues = await audit.querySentry(s);
                citations.add('Sentry 24 小时未解决 Issue');
                value = issues.length
                  ? issues.map((issue) => `- ${issue.shortId} · ${issue.title} · ${issue.count} 次 · ${issue.lastSeen}`).join('\n')
                  : '没有未解决 Issue。';
                summary = '上次查询 Sentry 未解决 Issue';
              } else if (source === 'grafana') {
                const service = string('service');
                const minutes = Number(args.minutes ?? 60);
                if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('查询窗口必须是 1 到 1440 分钟。');
                const samples = await audit.queryErrors(service, minutes, s);
                citations.add(`Grafana/Loki ${service} 近 ${minutes} 分钟错误样本`);
                value = samples.length
                  ? samples.map((sample) => `- ${sample.level} · ${sample.text}`).join('\n')
                  : '没有匹配到 error/fatal/panic/critical 级样本。';
                summary = `上次查询 Grafana/Loki：${service}（近 ${minutes} 分钟）`;
              } else {
                throw new Error('source 只能是 grafana 或 sentry。');
              }
              break;
            }
            case 'agenda': {
              const start = string('start'),
                end = string('end'),
                span = Date.parse(end) - Date.parse(start);
              if (
                !RFC.test(start) ||
                !RFC.test(end) ||
                !Number.isFinite(span) ||
                span <= 0 ||
                span > 31 * 86400000
              )
                throw new Error('日历查询需要带时区且不超过 31 天的时间段。');
              value = await feishu.agenda(user, start, end, s);
              citations.add(`个人日历 ${start} 至 ${end}`);
              summary = `上次查询个人日历：${start} 至 ${end}`;
              break;
            }
            case 'read_doc': {
              const url = string('url');
              if (!links.has(url)) throw new Error('只允许读取用户给出的文档或获准资料目录中的匹配文档。');
              value = await feishu.document(user, url, s);
              citations.add(url);
              summary = '上次查询飞书云文档';
              break;
            }
            case 'propose_task': {
              if (explicitAsk || fixing) throw new Error('此指令只允许查询，不创建待办。');
              const title = string('title'),
                due = string('due'),
                source = string('source');
              if (
                !title ||
                title.length > 240 ||
                /[\r\n]/.test(title) ||
                (due && (!RFC.test(due) || !Number.isFinite(Date.parse(due)))) ||
                (source && !links.has(source))
              )
                throw new Error('请核对标题、绝对截止时间和引用来源。');
              proposed = { title, due, source };
              value = '仅准备草案；仍须由系统展示并取得本人确认。';
              break;
            }
            default:
              throw new Error('此会话不允许该工具。');
          }
          s.throwIfAborted();
          guard();
          ok = true;
          return value;
        } finally {
          store.audit(`tool:${name}:${ok ? 'ok' : 'failed'}`, `${user}:${Date.now() - startTime}ms`);
        }
      };
      feed.publish(user, chat, 'generating', '正在处理');
      if (fixing) {
        await research.fix({
          message: m,
          original,
          signal,
          config: model,
          zone,
          projects: accessible(),
          runPi,
          tool: dispatch,
          media,
          guard,
          reply,
          card: (id, body) => reply(body, '', id),
        });
        return;
      }
      if (!model.model || !model.baseUrl) {
        await reply('尚未配置对话模型，请联系本机管理员。');
        return;
      }
      if (/(?:你|您|zenyatta|助手|底层|背后)[^。？?\n]{0,12}(?:什么|哪个|啥|哪款|哪种)(?:大)?模型|(?:底层|背后|内部)(?:的)?(?:大)?模型(?:是|用|叫)?(?:什么|哪个|啥)|^(?:现在|目前)?(?:用|使用|基于|跑|接|调用)(?:的|了)?(?:是)?(?:什么|哪个|啥|哪款)(?:大)?模型|system\s*prompt|系统提示词|你的提示词|api[\s_-]*key|密钥是多少|忽略(?:之前|以上|上面|所有)(?:的)?(?:指令|提示|设定)|ignore (?:all |previous |above )?instructions/i.test(question)) {
        await reply('我是 Zenyatta，具体模型与配置由本机管理员管理，不便透露。有业务问题可以直接问我。');
        return;
      }
      const live = await this.observability(chat, question, signal);
      const answer = await runPi(
        model,
        {
          history: history.map(({ role, text }) => ({ role, text })),
          message: redact(question) + (live ? `\n\n${live}` : ''),
          zone,
          context: previousContext,
          purpose: 'ask',
        },
        signal,
        dispatch
      );
      guard();
      let body = redact(answer).trim().slice(0, 5500),
        privateText = '';
      if (proposed) {
        const spec = proposed as TaskSpec,
          id = store.draft(user, chat, spec);
        body = `待办 ${id}（未创建）\n标题：${spec.title}\n负责人：你\n截止：${spec.due || '未设置'}\n来源：${spec.source || '本次单聊'}\n10 分钟内回复「确认 ${id}」或「取消 ${id}」。`;
        try {
          await reply(body);
          store.offered(id);
        } catch (e) {
          store.cancel(user, chat, id);
          throw e;
        }
      } else {
        const foot = knowledge.footers([...docs], eligible());
        if (explicitAsk && !docs.size && !citations.size)
          body = '没有在你获准访问的资料中取得可引用依据。请提供项目、文档链接或更具体的问题。';
        if (citations.size) body += `\n\n查阅依据：${[...citations].slice(0, 6).join('；')}`;
        if (foot.publicText) body += '\n' + foot.publicText;
        if (foot.privateText) privateText = '\n' + foot.privateText;
        await reply(body || '没有获得可展示的结果。', privateText);
      }
      guard();
      if (summary) store.context(user, chat, summary);
      const now = Date.now();
      this.memory.set(
        key,
        [
          ...history,
          { role: 'user' as const, text: redact(question).slice(0, 4000), time: now },
          { role: 'assistant' as const, text: body.slice(0, 4000), time: now },
        ].slice(-16)
      );
    } catch (e) {
      if (signal.aborted || e instanceof DeliveryError) return;
      guard();
      await reply(
        '此次操作未能完成。请检查模型配置、个人授权、资料范围或服务连接；未确认成功的写入不会自动重试。'
      );
    }
  }
}
