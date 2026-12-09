import type { GroupPolicy } from './access-contracts.ts';
import type {
  AdminPort, AuditTaskView, HostAgentClient, Incoming, LiveEvent, ProjectRule, Snapshot, UserRule, WorkJob, WorkLog,
} from './contracts.ts';
import { Conversations, isFixRequest, type ConversationSetup } from './conversation.ts';
import { projectCandidates, projectInventory } from './projects.ts';
import type { AuditRunner } from './audit-runner.ts';
import { SettingsError } from './settings-contracts.ts';
import { HostAgentError } from './host-agent.ts';
import { withMessageRequest } from './requests.ts';

export interface ControlSetup extends ConversationSetup {
  tenant: string;
  mentionChats: ReadonlySet<string>;
}
interface Job {
  id: number;
  user: string;
  chat: string;
  group: boolean;
  abort: AbortController;
  done: Promise<void>;
}
const OPEN_ID = /^ou_[A-Za-z0-9_-]{1,96}$/;

export class Control implements AdminPort {
  private cfg: ControlSetup;
  private groupPolicy: GroupPolicy;
  private conversations: Conversations;
  private since = 0;
  private epoch = 0;
  private jobs = new Set<Job>();
  private nextJobId = 1;
  private reactions = new Map<string, Promise<string | undefined>>();
  private tails = new Map<string, Promise<void>>();
  private connection?: { abort: AbortController; done: Promise<void> };
  private maintenance?: { abort: AbortController; done: Promise<unknown>; user?: string };
  private connector = ['未连接', '未连接'];
  private prune: NodeJS.Timeout;
  constructor(cfg: ControlSetup) {
    this.cfg = cfg;
    this.groupPolicy = cfg.store.groupPolicy(cfg.mentionChats);
    this.conversations = new Conversations(cfg);
    cfg.research.invalidate();
    this.prune = setInterval(() => cfg.store.prune(), 3600000).unref();
  }
  async snapshot(): Promise<Snapshot> {
    const { store, model, projectRoot } = this.cfg;
    return {
      mode: this.since
        ? 'running'
        : this.jobs.size || this.connection || this.maintenance?.abort.signal.aborted
          ? 'stopping'
          : 'stopped',
      active: this.jobs.size,
      connector: `消息：${this.connector[0]}；卡片：${this.connector[1]}`,
      model: model.model || '未配置',
      users: store.users(),
      projects: store.projects(),
      ...(await projectInventory(projectRoot)),
      groupPolicy: structuredClone(this.groupPolicy),
      sessions: store.sessions(),
      groupSessions: store.groupSessions().map((g) => ({
        ...g,
        name: g.name || this.groupPolicy.chats.find((c) => c.id === g.chat)?.name || '',
      })),
      feedSeq: this.cfg.feed.tail,
    };
  }
  auditTask(): AuditTaskView {
    return this.cfg.store.auditTask();
  }
  setAuditTask(input: { enabled: boolean; time: string; chat: string }): AuditTaskView {
    const task = this.cfg.store.setAuditTask(input);
    if (!task.enabled) this.cfg.audit?.stop();
    this.cfg.audit?.wake();
    return task;
  }
  requestAuditRun(): AuditTaskView {
    const task = this.cfg.store.requestAuditRun();
    this.cfg.audit?.runNow();
    return task;
  }
  hostAgentUsers(): string[] {
    return this.cfg.store.hostAgentUsers();
  }
  setHostAgentUsers(users: string[]): string[] {
    const known = new Set(this.cfg.store.users().filter((user) => user.enabled).map((user) => user.id));
    if (users.some((user) => !known.has(user))) throw new Error('实机代理用户必须是已启用的单聊用户。');
    return this.cfg.store.setHostAgentUsers(users);
  }
  hostAgentEnabled(): boolean {
    return !!this.cfg.hostAgent?.enabled;
  }
  acceptsWork() { return !!this.since; }
  revokeUserContext(user: string) { this.invalidate(user, false); }
  private async hostOperation<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      throw new SettingsError(502, error instanceof HostAgentError ? error.message : '宿主代理操作失败；请检查宿主桥、令牌和网络。');
    }
  }
  async workJobs() {
    if (!this.cfg.hostAgent?.enabled) throw new SettingsError(409, '宿主代理尚未配置。');
    return this.hostOperation(() => this.cfg.hostAgent!.list(undefined, AbortSignal.timeout(15_000)));
  }
  async workLogs(id: string, offset: number, limit: number): Promise<WorkLog> {
    if (!this.cfg.hostAgent?.enabled) throw new SettingsError(409, '宿主代理尚未配置。');
    return this.hostOperation(() => this.cfg.hostAgent!.logs(id, offset, limit, undefined, AbortSignal.timeout(15_000)));
  }
  async cancelWork(id: string): Promise<WorkJob> {
    if (!this.cfg.hostAgent?.enabled) throw new SettingsError(409, '宿主代理尚未配置。');
    return this.hostOperation(() => this.cfg.hostAgent!.cancel(id, undefined, AbortSignal.timeout(15_000)));
  }
  stopAuditTask(): AuditTaskView {
    this.cfg.audit?.stop();
    return this.cfg.store.stopAuditTask();
  }
  setGroupPolicy(policy: unknown) {
    this.groupPolicy = this.cfg.store.setGroupPolicy(policy);
    for (const job of this.jobs) if (job.group) job.abort.abort();
  }
  private allowsChat(chat: string) {
    return (
      this.groupPolicy.mode === 'all' ||
      (this.groupPolicy.mode === 'selected' && this.groupPolicy.chats.some((entry) => entry.id === chat))
    );
  }
  audit(action: string, target: string) {
    this.cfg.store.audit(action, target);
  }
  private invalidate(user: string, forgetSession: boolean) {
    if (this.maintenance?.user === user) this.maintenance.abort.abort();
    for (const j of this.jobs) if (j.user === user) j.abort.abort();
    this.conversations.stopMonitors(user);
    this.conversations.forget(user);
    if (forgetSession) this.cfg.store.clearHistory(user);
    this.cfg.store.clearUser(user, forgetSession);
  }
  setUser(r: UserRule) {
    if (
      !OPEN_ID.test(r.id) ||
      typeof r.label !== 'string' ||
      r.label.length > 100 ||
      typeof r.enabled !== 'boolean'
    )
      throw new Error('无效的用户规则。');
    const { store } = this.cfg;
    store.transaction(() => {
      store.setUser({ ...r, label: r.label.trim() });
      if (!r.enabled) this.invalidate(r.id, true);
    });
  }
  removeUser(id: string) {
    if (!OPEN_ID.test(id)) throw new Error('无效的用户标识。');
    const { store } = this.cfg;
    store.transaction(() => {
      this.invalidate(id, true);
      store.removeUser(id);
    });
  }
  async setProject(r: ProjectRule) {
    if (
      typeof r.label !== 'string' ||
      !r.label.trim() ||
      r.label.length > 100 ||
      typeof r.external !== 'boolean' ||
      typeof r.enabled !== 'boolean'
    )
      throw new Error('无效的项目规则。');
    const { store, projectRoot } = this.cfg,
      candidates = await projectCandidates(projectRoot);
    const old = store.projects().find((p) => p.folder === r.folder);
    if (!candidates.includes(r.folder) && !(old && !r.enabled)) throw new Error('项目不在只读挂载范围内。');
    store.transaction(() => {
      store.setProject({ ...r, label: r.label.trim() });
      // Narrowing access must drop every cached answer and pending output derived from it.
      if (old?.enabled && (!r.enabled || (old.external && !r.external)))
        for (const u of store.users()) this.invalidate(u.id, false);
    });
  }
  removeProject(folder: string) {
    const { store } = this.cfg,
      p = store.projects().find((p) => p.folder === folder);
    if (!p) return;
    store.transaction(() => {
      store.removeProject(folder);
      for (const u of store.users()) this.invalidate(u.id, false);
    });
  }
  history(user: string, chat: string, before: number, limit: number): LiveEvent[] {
    if (user === '') {
      if (!this.cfg.store.groupSessions().some((g) => g.chat === chat))
        throw new Error('该群聊尚未建立会话。');
      return this.cfg.store.history('', chat, before, limit);
    }
    if (!this.cfg.store.allowed(user) || !this.cfg.store.session(user, chat))
      throw new Error('该用户未获准或尚未建立此单聊。');
    return this.cfg.store.history(user, chat, before, limit);
  }
  watch(user: string, chat: string, after: number, emit: (e: LiveEvent) => void) {
    if (user === '') {
      if (!this.cfg.store.groupSessions().some((g) => g.chat === chat))
        throw new Error('该群聊尚未建立会话。');
      return this.cfg.feed.watch('', chat, after, emit);
    }
    if (!this.cfg.store.allowed(user) || !this.cfg.store.session(user, chat))
      throw new Error('该用户未获准或尚未建立此单聊。');
    return this.cfg.feed.watch(user, chat, after, emit);
  }
  stopSession(user: string, chat: string): number {
    const targets = [...this.jobs].filter((j) => j.user === user && j.chat === chat);
    for (const job of targets) {
      job.abort.abort();
      const remote = this.cfg.store.workOwner(job.id, user, chat);
      if (remote && this.cfg.hostAgent)
        void this.cfg.hostAgent.cancel(remote, user, AbortSignal.timeout(10_000)).catch(() => {});
    }
    this.cfg.store.audit('stop.session', JSON.stringify({ user, chat, ids: targets.map((j) => j.id) }));
    return targets.length;
  }
  // Keep a connector restart or a new Pi turn from racing profile promotion.
  configure<T>(parent: AbortSignal, action: (signal: AbortSignal) => Promise<T>, user?: string): Promise<T> {
    if (this.since || this.connection || this.jobs.size)
      throw new SettingsError(409, '请先全局急停，并等待所有工作退出后再配置。');
    if (this.maintenance) throw new SettingsError(409, '已有配置或授权操作正在进行。');
    parent.throwIfAborted();
    const abort = new AbortController();
    const signal = AbortSignal.any([parent, abort.signal]);
    const done = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return action(signal);
      })
      .finally(() => {
        if (this.maintenance?.abort === abort) this.maintenance = undefined;
      });
    this.maintenance = { abort, done, user };
    return done;
  }
  resetConfigurationContext() {
    this.cfg.store.transaction(() => {
      for (const user of this.cfg.store.users()) this.invalidate(user.id, true);
    });
  }
  resume() {
    if (this.since) return;
    if (this.maintenance) throw new SettingsError(409, '配置或个人授权尚未结束，请等待或取消后再恢复。');
    if (this.connection || this.jobs.size) throw new Error('请等待本地工作退出。');
    if (!this.cfg.tenant) throw new SettingsError(409, '请先到「系统设置」配置并验证飞书机器人。');
    const now = Date.now();
    this.cfg.store.resume(now);
    this.since = now;
    this.epoch++;
    const abort = new AbortController();
    this.connector = ['连接中', '连接中'];
    const receive = (m: Incoming) => {
      void this.receive(m).catch(() => this.cfg.store.audit('ingress:failed', ''));
    };
    const done = Promise.allSettled(
      [this.cfg.feishu, this.cfg.media].map(async (p, i) => {
        try {
          await p.listen(abort.signal, receive, (s) => {
            if (!abort.signal.aborted) this.connector[i] = s;
          });
        } finally {
          this.connector[i] = abort.signal.aborted ? '未连接' : '连接已断开';
        }
      })
    ).then(() => {
      if (this.connection?.abort === abort) this.connection = undefined;
    });
    this.connection = { abort, done };
  }
  stop() {
    this.since = 0;
    this.epoch++;
    this.maintenance?.abort.abort();
    for (const j of this.jobs) j.abort.abort();
    this.conversations.stopMonitors();
    this.connection?.abort.abort();
    this.cfg.store.transaction(() => this.cfg.store.pause());
    this.cfg.research.invalidate();
  }
  private mark(messageId: string) {
    const react = this.cfg.feishu.react?.bind(this.cfg.feishu);
    if (!react) return;
    this.reactions.set(messageId, react(messageId, 'Get', AbortSignal.timeout(10_000)).catch(() => undefined));
  }
  private async finish(messageId: string) {
    const pending = this.reactions.get(messageId);
    this.reactions.delete(messageId);
    const reaction = await pending?.catch(() => undefined);
    const unreact = this.cfg.feishu.unreact?.bind(this.cfg.feishu);
    const react = this.cfg.feishu.react?.bind(this.cfg.feishu);
    if (!react) return;
    if (reaction && unreact) await unreact(messageId, reaction, AbortSignal.timeout(10_000)).catch(() => {});
    await react(messageId, 'DONE', AbortSignal.timeout(10_000)).catch(() => {});
  }

  private async stopJobs(m: Incoming): Promise<void> {
    const match = /^\/stop(?:\s+([A-Za-z0-9_-]{1,100}))?$/.exec(m.text.trim());
    const raw = match?.[1];
    const id = raw && /^\d{1,12}$/.test(raw) ? Number(raw) : undefined;
    if (raw && id === undefined && this.cfg.hostAgent) {
      const job = await this.cfg.hostAgent.cancel(raw, m.user, AbortSignal.timeout(10_000)).catch(() => undefined);
      await this.cfg.feishu.reply(m, job ? `已请求停止任务 ${job.id}，当前状态：${job.state}。` : '没有找到该实机任务，或停止请求未送达；请查询状态核对。', AbortSignal.timeout(10_000));
      return;
    }
    const targets = [...this.jobs].filter((job) =>
      job.user === m.user && job.chat === m.chat && (id === undefined || job.id === id)
    );
    if (!targets.length) {
      const remote = id === undefined ? undefined : this.cfg.store.workOwner(id, m.user, m.chat);
      if (remote && this.cfg.hostAgent) {
        const job = await this.cfg.hostAgent.cancel(remote, m.user, AbortSignal.timeout(10_000)).catch(() => undefined);
        await this.cfg.feishu.reply(m, job ? `已请求停止任务 ${job.id}，当前状态：${job.state}。` : `没有找到任务 #${id}，或停止请求未送达；请查询状态核对。`, AbortSignal.timeout(10_000));
        return;
      }
      await this.cfg.feishu.reply(m, id ? `没有找到任务 #${id}。` : '当前没有运行中或排队中的任务。', AbortSignal.timeout(10_000));
      return;
    }
    for (const job of targets) {
      job.abort.abort();
      const remote = this.cfg.store.workOwner(job.id, job.user, job.chat);
      if (remote && this.cfg.hostAgent) await this.cfg.hostAgent.cancel(remote, job.user, AbortSignal.timeout(10_000)).catch(() => {});
    }
    this.cfg.store.audit('stop', JSON.stringify({ user: m.user, ids: targets.map((job) => job.id) }));
    const label = targets.length === 1 ? `任务 #${targets[0]!.id}` : `${targets.length} 个任务`;
    await this.cfg.feishu.reply(m, `已停止${label}。`, AbortSignal.timeout(10_000));
  }

  async receive(original: Incoming): Promise<void> {
    const { store, tenant } = this.cfg;
    if (
      !this.since ||
      original.tenant !== tenant ||
      !original.human ||
      !original.id ||
      !original.chat ||
      !OPEN_ID.test(original.user) ||
      !Number.isFinite(original.time) ||
      original.time < this.since ||
      original.time > Date.now() + 30000 ||
      original.text.length > 16000 ||
      (original.direct
        ? !store.allowed(original.user)
        : !original.mentioned || !!original.fixAction || !this.allowsChat(original.chat))
    )
      return;
    let m = original;
    const fix = !original.direct && isFixRequest(original);
    if (fix && store.allowed(original.user)) {
      const dm = store.privateAnchor(original.user);
      if (dm) m = { ...original, id: dm.anchor, chat: dm.chat, direct: true };
    }
    const key = `${m.user}:${m.chat}`;
    const duplicate = store.seen(original.id, original.time);
    if (duplicate) {
      const c = /^确认\s*(\d{1,12})$/.exec(original.text.trim());
      if (!c || !original.direct) return;
      const d = store.getDraft(m.user, m.chat, Number(c[1]));
      if (d?.state !== 'success' || d.delivered) return;
    }
    if (original.direct && /^\/stop(?:\s|$)/.test(m.text.trim())) {
      await this.stopJobs(m);
      return;
    }
    if (original.direct && /^(?:\/clear|\/new|清除会话)$/.test(m.text.trim()))
      for (const j of this.jobs) if (j.user === m.user && j.chat === m.chat) j.abort.abort();
    if (this.jobs.size >= 64 || [...this.jobs].filter((j) => j.user === m.user).length >= 8) {
      store.audit('queue:full', m.user);
      return;
    }
    const abort = new AbortController(),
      epoch = this.epoch,
      jobId = this.nextJobId++;
    const hostWork = /^\/work\s+(?:omp|agy)(?:\s|$)/i.test(m.text.trim());
    const signal = AbortSignal.any([
      abort.signal,
      AbortSignal.timeout(hostWork ? 35 * 60000 : m.fixAction || /^\/fix\s+确认/.test(m.text) ? 20 * 60000 : 120000),
    ]);
    const guard = () => {
      signal.throwIfAborted();
      if (
        !this.since ||
        this.epoch !== epoch ||
        (m.direct && !store.allowed(m.user)) ||
        (!original.direct && !this.allowsChat(original.chat))
      )
        throw new Error('执行许可失效。');
    };
    const previous = this.tails.get(key) ?? Promise.resolve();
    const done = withMessageRequest(original.fixAction ? 'card' : original.direct ? 'dm' : 'group', () =>
      previous.catch(() => {}).then(async () => {
        if (signal.aborted) return;
        guard();
        if (!original.direct) {
          await this.conversations.group(original, fix, signal, guard);
          if (!m.direct) return;
          guard();
        }
        await this.conversations.process(original, m, signal, guard, !duplicate, jobId);
      })
    );
    const job = { id: jobId, user: m.user, chat: m.chat, group: !original.direct, abort, done };
    this.jobs.add(job);
    this.tails.set(key, done);
    if (!original.fixAction) this.mark(original.id);
    try {
      await done;
    } catch {
      if (!signal.aborted) store.audit('turn:failed', m.user);
    } finally {
      this.jobs.delete(job);
      if (this.tails.get(key) === done) this.tails.delete(key);
      if (!original.fixAction) await this.finish(original.id);
    }
  }
  async close() {
    this.stop();
    clearInterval(this.prune);
    await Promise.allSettled([
      ...[...this.jobs].map((j) => j.done),
      this.connection?.done,
      this.maintenance?.done,
    ]);
    await this.cfg.audit?.close();
    this.conversations.close();
    this.cfg.briefing?.close();
    this.cfg.feed.close();
    this.cfg.research.close();
    this.cfg.store.close();
  }
}
