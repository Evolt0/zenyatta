import type { LiveEvent } from './contracts.ts';

export function redact(text: string) {
  return text
    .replace(
      /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g,
      '[密钥已隐藏]'
    )
    .replace(/\b(?:Bearer\s+|sk-|gh[pousr]_|github_pat_)[\w./+=-]{8,}/gi, '[凭据已隐藏]')
    .replace(
      /((?:app_secret|access_token|refresh_token|password|访问密码|密码)\s*[：:=]\s*)\S+/gi,
      '$1[已隐藏]'
    );
}

export class LiveFeed {
  private events: LiveEvent[] = [];
  private persist?: (event: LiveEvent) => void;
  constructor(persist?: (event: LiveEvent) => void) {
    this.persist = persist;
  }
  private watchers = new Set<{ user: string; chat: string; emit: (e: LiveEvent) => void }>();
  private floor = Date.now() * 1000;
  private seq = this.floor;
  private timer = setInterval(() => this.trim(), 60_000).unref();
  private trim() {
    const before = Date.now() - 5 * 60000;
    let n = 0;
    while (n < this.events.length && (this.events[n].time < before || this.events.length - n > 512)) n++;
    if (n) {
      this.floor = this.events[n - 1].seq;
      this.events.splice(0, n);
    }
  }
  publish(user: string, chat: string, kind: LiveEvent['kind'], text: string) {
    const event: LiveEvent = {
      seq: ++this.seq,
      user,
      chat,
      kind,
      time: Date.now(),
      text: redact(text).slice(0, 8192),
    };
    this.events.push(event);
    if (this.persist && event.kind !== 'gap' && event.kind !== 'generating') {
      try { this.persist(event); } catch {}
    }
    this.trim();
    for (const w of this.watchers) if ((w.user === user || w.user === '') && w.chat === chat) w.emit(event);
  }
  get tail() {
    return this.seq;
  }
  watch(user: string, chat: string, after: number, emit: (e: LiveEvent) => void) {
    this.trim();
    if (after && (after < this.floor || after > this.seq))
      emit({
        seq: this.floor,
        time: Date.now(),
        user,
        chat,
        kind: 'gap',
        text: '连接中断，部分历史消息不可用。',
      });
    for (const e of this.events)
      if ((e.user === user || user === '') && e.chat === chat && (e.seq > after)) emit(e);
    const watcher = { user, chat, emit };
    this.watchers.add(watcher);
    return () => {
      this.watchers.delete(watcher);
    };
  }
  forget(user: string, chat?: string) {
    this.events = this.events.filter((e) => e.user !== user || (chat !== undefined && e.chat !== chat));
    for (const w of this.watchers)
      if ((w.user === user || w.user === '') && (!chat || w.chat === chat)) {
        if (w.user === '') continue; // Group streams have no personal context to revoke.
        w.emit({
          seq: ++this.seq,
          user,
          chat: w.chat,
          kind: 'gap',
          time: Date.now(),
          text: '此会话的观察记录已清除。',
        });
        if (!chat) this.watchers.delete(w);
      }
  }
  close() {
    clearInterval(this.timer);
    this.watchers.clear();
    this.events = [];
  }
}
