import { setTimeout as delay } from 'node:timers/promises';
import type { WorkJob } from '../../contracts.ts';
import { HostAgentError } from '../../integrations/host-agent.ts';
import { redact } from '../../live.ts';
import { evolve, isEvolutionCommand } from './evolution.ts';
import type { ConversationSetup, PrivateTurn } from './conversation.ts';

// Reserved by the host launcher, never a chat-supplied project or a public read mount.
const SELF = '@self';

function workStatus(job: WorkJob) {
  const labels: Record<string, string> = { queued: '排队中', running: '执行中', succeeded: '已完成', failed: '失败', canceled: '已停止', timed_out: '已超时', unknown: '结果待核对' };
  const duration = job.durationMs === undefined ? '' : ` · ${Math.round(job.durationMs / 1000)} 秒`;
  const code = job.code === undefined ? '' : ` · 退出码 ${job.code}`;
  return `任务 ${job.id} · ${labels[job.state]}\n${job.agent} · ${job.project}${code}${duration}${job.summary ? `\n${job.summary}` : ''}`;
}

export class WorkCommands {
  private readonly monitors = new Map<AbortController, string>();

  stopMonitors(user?: string) {
    for (const [monitor, owner] of this.monitors) {
      if (user && owner !== user) continue;
      monitor.abort();
      this.monitors.delete(monitor);
    }
  }

  async run(turn: PrivateTurn) {
    const { setup, message, original, text, signal, delivery: { reply } } = turn;
    const { hostAgent, store } = setup;
    const { user, chat } = message;
    if (!original.direct || !original.human || original.fixAction || !store.workspace.canUseHostAgent(user))
      return reply('仅已开通实机代理的用户可在本人单聊中操作。');
    if (isEvolutionCommand(text))
      return evolve(turn, (agent, prompt) => this.submit(turn, agent, SELF, prompt));
    if (!hostAgent?.enabled) return reply('宿主代理尚未配置。');

    const query = /^\/work\s+(list|status|logs)(?:\s+([^\s]+))?(?:\s+(\d{1,10}))?\s*$/.exec(text);
    if (query) {
      const [, operation, id, offset] = query;
      try {
        if (operation === 'list') {
          if (id) throw new Error('用法：/work list');
          const jobs = await hostAgent.list(user, signal);
          await reply(jobs.length ? jobs.slice(0, 20).map(workStatus).join('\n\n') : '还没有实机任务。');
        } else if (operation === 'status') {
          if (!id || offset) throw new Error('用法：/work status <任务ID>');
          await reply(workStatus(await hostAgent.get(id, user, signal)));
        } else {
          if (!id) throw new Error('用法：/work logs <任务ID> [偏移]');
          const log = await hostAgent.logs(id, Number(offset ?? 0), 8000, user, signal);
          if (!store.workspace.canUseHostAgent(user)) return;
          await reply(`${redact(log.output) || '（暂无输出）'}${log.next < log.total ? `\n\n继续：/work logs ${log.id} ${log.next}` : ''}${log.truncated ? '\n仅保留有界日志，最早部分已淘汰。' : ''}`);
        }
      } catch (error) {
        await reply(error instanceof Error ? error.message : '实机任务查询失败。');
      }
      return;
    }

    const match = /^\/work\s+(omp|agy)\s+([A-Za-z0-9._-]{1,100})\s+([\s\S]{1,12000})$/.exec(text);
    if (!match)
      return reply('用法：/work <omp|agy> <项目目录> <任务描述>；查询：/work list、/work status <ID>、/work logs <ID> [偏移]。');
    const [, agent, project, description] = match;
    if (!store.enabledProjects().some((item) => item.folder === project)) return reply('该项目未启用。');
    return this.submit(turn, agent === 'agy' ? 'agy' : 'omp', project, description.trim());
  }

  private async submit(turn: PrivateTurn, agent: WorkJob['agent'], project: string, prompt: string) {
    const { setup, message, jobId, signal, guard, delivery: { reply, showThinking } } = turn;
    const { user, chat } = message;
    const { hostAgent, store, media } = setup;
    const self = project === SELF;
    guard();
    if (!hostAgent?.enabled) return reply('宿主代理尚未配置。');
    let job: WorkJob;
    try {
      job = await hostAgent.create({ owner: user, project, agent, prompt }, signal);
    } catch (error) {
      return reply(error instanceof HostAgentError ? error.message : '实机任务提交结果待核对，请先用 /work list 查询，不要重复提交。');
    }
    if (jobId) store.workspace.linkWork(jobId, job, user, chat);
    guard();
    if (!store.workspace.canUseHostAgent(user)) return;
    const label = self ? '自进化 · Zenyatta' : job.project;
    if (jobId) await media.progress?.(message, jobId, `${label} · ${job.agent}\n${prompt.slice(0, 400)}`, signal).catch(() => {});
    await showThinking();
    await reply(`${self ? '自进化代码' : '实机'}任务已提交：${job.id}\n${job.agent} · ${label}${self ? '（未发布）' : ''}\n使用 /work status ${job.id} 查询，/stop ${jobId ?? job.id} 停止。`);
    void this.monitorWork(setup, job.id, user, chat);
  }

  private async monitorWork(setup: ConversationSetup, id: string, user: string, chat: string) {
    const host = setup.hostAgent;
    if (!host) return;
    const abort = new AbortController();
    this.monitors.set(abort, user);
    const { signal } = abort;
    let final: string;
    try {
      for (;;) {
        try {
          const job = await host.get(id, user, signal);
          if (job.state === 'queued' || job.state === 'running') {
            await delay(3000, undefined, { signal });
            continue;
          }
          if (job.project === SELF) {
            final = `${workStatus(job)}\n自进化代码任务不自动发布。使用 /work logs ${id} 查看修改与验证结果。`;
            break;
          }
          const log = await host.logs(id, 0, 5200, user, signal).catch(() => undefined);
          const output = log?.output.trim();
          final = `${workStatus(job)}${output ? `\n\n\`\`\`\n${output}\n\`\`\`` : ''}${log && log.next < log.total ? `\n\n继续读取：/work logs ${id} ${log.next}` : ''}`;
        } catch {
          if (signal.aborted) return;
          final = `任务 ${id} 状态暂不可读；请稍后使用 /work status ${id} 核对，不要重复提交。`;
        }
        break;
      }
      if (signal.aborted) return;
      const anchor = setup.store.workspace.canUseHostAgent(user) && setup.store.privateAnchor(user);
      if (!anchor || anchor.chat !== chat) return;
      await setup.feishu.sendPrivateMessage?.(user, chat, redact(final).slice(0, 8000), `work-result-${id}`, signal).catch(() => {});
    } finally {
      this.monitors.delete(abort);
    }
  }
}
