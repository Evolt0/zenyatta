import type { BriefingSubscription, FeishuPort } from '../../contracts.ts';
import type { Store } from '../../store.ts';

interface BriefingConfig {
  store: Store;
  feishu: FeishuPort;
  zone: string;
  allowed(): boolean;
}
function dayAndTime(now: Date, zone: string) {
  const values = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (type: string) => values.find(part => part.type === type)?.value || '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}
export class BriefingRunner {
  private timer: NodeJS.Timeout;
  private readonly config: BriefingConfig;
  private readonly active = new Map<string, Promise<void>>();
  private readonly shutdown = new AbortController();
  constructor(config: BriefingConfig) {
    this.config = config;
    this.timer = setInterval(() => void this.tick(), 20_000);
    this.timer.unref();
  }
  start() { void this.tick(); }
  wake() { void this.tick(); }
  async run(subscription: BriefingSubscription, signal: AbortSignal) {
    const { store, feishu, zone } = this.config;
    const now = dayAndTime(new Date(), zone);
    if (!store.allowed(subscription.user) || !store.privateAnchor(subscription.user) ||
        store.privateAnchor(subscription.user)?.chat !== subscription.chat) return;
    if (!store.office.markBriefing(subscription.user, now.date, 'sending')) return;
    const report = [`## Zenyatta 晨报 · ${now.date}`];
    const bounds = { start: `${now.date}T00:00:00+00:00`, end: `${now.date}T23:59:59+00:00` };
    try {
      const agenda = JSON.parse(await feishu.agenda(subscription.user, bounds.start, bounds.end, signal)) as {start?:string;title?:string}[];
      report.push('', '### 今日日程', ...(agenda.length ? agenda.map(item => `- ${item.start || ''} · ${item.title || '（无标题）'}`) : ['没有日程。']));
    } catch { report.push('', '### 今日日程', '查询失败；请检查本人日历授权。'); }
    if (feishu.listTasks) {
      try {
        const tasks = await feishu.listTasks(subscription.user, {}, signal);
        report.push('', '### 未完成任务', ...(tasks.items.length ? tasks.items.slice(0, 30).map(item => `- ${item.title || '（无标题）'}${item.due ? ` · 截止 ${item.due}` : ''}`) : ['没有未完成任务。']));
      } catch { report.push('', '### 未完成任务', '查询失败；请检查本人任务授权。'); }
    } else report.push('', '### 未完成任务', '当前适配器不支持任务查询。');
    const body = report.join('\n').slice(0, 8000);
    try {
      if (!feishu.sendPrivateMessage) throw new Error('send unsupported');
      signal.throwIfAborted();
      await feishu.sendPrivateMessage(subscription.user, subscription.chat, body, `briefing-${now.date}`, signal);
      store.office.markBriefing(subscription.user, now.date, 'sent');
    } catch {
      // last_sent remains claimed: an unknown receipt never triggers a duplicate report.
      store.office.markBriefing(subscription.user, now.date, 'failed');
    }
  }
  private tick() {
    if (this.shutdown.signal.aborted || !this.config.allowed()) return;
    const now = dayAndTime(new Date(), this.config.zone);
    for (const subscription of this.config.store.office.briefings()) {
      const user = subscription.user;
      if (subscription.lastSent === now.date || now.time < subscription.time || this.active.has(user)) continue;
      const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(60_000)]);
      this.active.set(user, this.run(subscription, signal).finally(() => this.active.delete(user)));
    }
  }
  async close() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await Promise.allSettled(this.active.values());
  }
}
