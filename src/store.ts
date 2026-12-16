import { DatabaseSync } from 'node:sqlite';
import type { LiveEvent, ProjectRule, SessionView, UserRule } from './contracts.ts';
import { ChatGate } from './core/database/chat-gate.ts';
import { OfficeStore } from './core/database/office.ts';
import { Repository } from './core/database/repository.ts';
import { ScheduleStore } from './core/database/schedules.ts';
import { initializeSchema } from './core/database/schema.ts';
import { WorkspaceStore } from './core/database/workspace.ts';
import { SettingsError } from './settings-contracts.ts';
import type { GroupPolicy } from './access-contracts.ts';

function parseGroupPolicy(input: unknown): GroupPolicy {
  if (
    !input ||
    typeof input !== 'object' ||
    !('mode' in input) ||
    !('chats' in input) ||
    (input.mode !== 'all' && input.mode !== 'selected' && input.mode !== 'off') ||
    !Array.isArray(input.chats) ||
    input.chats.length > 100
  )
    throw new SettingsError(400, '群聊模式无效，或群数量超过 100。');
  const chats: GroupPolicy['chats'] = [],
    seen = new Set<string>();
  for (const entry of input.chats) {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      !/^oc_[A-Za-z0-9_-]{1,100}$/.test(entry.id) ||
      seen.has(entry.id) ||
      typeof entry.name !== 'string' ||
      entry.name.trim().length === 0 ||
      entry.name.length > 100 ||
      /[\p{Cc}\p{Cf}]/u.test(entry.name)
    )
      throw new SettingsError(400, '请提供有效且不重复的飞书群 ID 与名称。');
    seen.add(entry.id);
    chats.push({ id: entry.id, name: entry.name.trim() });
  }
  if (input.mode === 'selected' && !chats.length)
    throw new SettingsError(400, '限定群模式至少需要选择一个群。');
  return { mode: input.mode, chats };
}

const recentContext = "CASE WHEN context_at>? THEN context ELSE '' END AS context";
type PrivateTurn = { context: string; notice_due: number };

export class Store extends Repository {
  readonly gate = new ChatGate(this.db);
  readonly schedules = new ScheduleStore(this.db);
  readonly office = new OfficeStore(this.db);
  readonly workspace = new WorkspaceStore(this.db);

  constructor(path: string, tenant: string) {
    super(new DatabaseSync(path));
    initializeSchema(this.db);
    this.run('INSERT OR IGNORE INTO gate VALUES(1,?,0)', tenant);
    const previous = this.one<{ tenant: string }>('SELECT tenant FROM gate WHERE id=1')!.tenant;
    if (previous && tenant && previous !== tenant) {
      this.close();
      throw new Error('此数据卷属于其他飞书租户；请使用独立数据卷。');
    }
    if (!previous && tenant) this.run('UPDATE gate SET tenant=? WHERE id=1', tenant);
    this.transaction(() => {
      if (this.one("SELECT 1 FROM pragma_table_info('sessions') WHERE name='consent'")) {
        // Only previously established conversations with a real DM anchor survive the upgrade.
        this.db.exec(`DELETE FROM sessions WHERE consent<>2 OR anchor='';
          ALTER TABLE sessions DROP COLUMN consent;
          ALTER TABLE sessions ADD COLUMN notice_due INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!this.one("SELECT 1 FROM pragma_table_info('audit_task') WHERE name='heartbeat'"))
        this.db.exec('ALTER TABLE audit_task ADD COLUMN heartbeat INTEGER NOT NULL DEFAULT 0');
      // Enabled projects are readable by every admitted DM user and allowed group; per-user grants are retired.
      this.db.exec('DROP TABLE IF EXISTS grants');
      this.gate.initialize();
      this.office.cancelPending();
      this.run('DELETE FROM evolution_drafts');
      this.office.recover();
      this.prune();
    });
  }
  close() {
    this.db.close();
  }
  prune() {
    const now = Date.now();
    this.run('DELETE FROM seen WHERE time<?', now - 2 * 86400000);
    this.run('DELETE FROM audit WHERE time<?', now - 30 * 86400000);
    this.run('DELETE FROM chat_history WHERE time<?', now - 30 * 86400000);
    this.run('DELETE FROM evolution_drafts WHERE expires<=?', now);
    this.office.prune(now);
  }
  pinBot(tenant: string, app: string) {
    this.transaction(() => {
      const previous = this.one<{ tenant: string }>('SELECT tenant FROM gate WHERE id=1')!.tenant;
      const identity = this.one<{ app: string }>('SELECT app FROM bot_identity WHERE id=1');
      if (!tenant || !app || (previous && previous !== tenant) || (identity && identity.app !== app))
        throw new SettingsError(409, '本数据卷已绑定其他飞书租户或应用，不能复用原用户和项目授权。');
      if (!previous) this.run('UPDATE gate SET tenant=? WHERE id=1', tenant);
      if (!identity) this.run('INSERT INTO bot_identity VALUES(1,?)', app);
    });
  }
  audit(action: string, target: string) {
    this.run('INSERT INTO audit VALUES(?,?,?)', Date.now(), action, target);
  }
  pause(reason: 'emergency' | 'shutdown') {
    this.transaction(() => {
      if (reason === 'emergency') this.gate.emergencyStop();
      else this.gate.reset();
      this.office.cancelPending();
      this.run('DELETE FROM evolution_drafts');
    });
  }
  groupPolicy(legacyChats: ReadonlySet<string>): GroupPolicy {
    const saved = this.one<{ policy: string }>('SELECT policy FROM group_reply_policy WHERE id=1');
    try {
      if (saved) return parseGroupPolicy(JSON.parse(saved.policy));
      return legacyChats.size
        ? parseGroupPolicy({ mode: 'selected', chats: [...legacyChats].map((id) => ({ id, name: id })) })
        : { mode: 'all', chats: [] };
    } catch {
      // A damaged policy or malformed legacy restriction must never open every group.
      return { mode: 'off', chats: [] };
    }
  }
  setGroupPolicy(input: unknown): GroupPolicy {
    const policy = parseGroupPolicy(input);
    this.run(
      'INSERT INTO group_reply_policy VALUES(1,?) ON CONFLICT(id) DO UPDATE SET policy=excluded.policy',
      JSON.stringify(policy)
    );
    return policy;
  }
  allowed(id: string) {
    return !!this.one('SELECT 1 FROM users WHERE id=? AND enabled=1', id);
  }
  users(): UserRule[] {
    return this.many<UserRule>('SELECT * FROM users ORDER BY id').map((r) => ({
      ...r,
      enabled: !!r.enabled,
    }));
  }
  setUser(r: UserRule) {
    this.run(
      'INSERT INTO users VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,enabled=excluded.enabled',
      r.id,
      r.label,
      +r.enabled
    );
  }
  removeUser(id: string) {
    this.run('DELETE FROM users WHERE id=?', id);
  }
  projects(): ProjectRule[] {
    return this.many<Omit<ProjectRule, 'enabled' | 'external'> & { enabled: number; external: number }>(
      'SELECT * FROM projects ORDER BY folder'
    ).map((r) => ({ ...r, enabled: !!r.enabled, external: !!r.external }));
  }
  // Enabled projects are readable in every admitted DM and allowed group; no per-user grants.
  enabledProjects() {
    return this.many<{ folder: string; label: string; external: number }>(
      'SELECT folder,label,external FROM projects WHERE enabled=1 ORDER BY folder'
    );
  }
  setProject(r: ProjectRule) {
    this.run(
      'INSERT INTO projects VALUES(?,?,?,?) ON CONFLICT(folder) DO UPDATE SET label=excluded.label,enabled=excluded.enabled,external=excluded.external',
      r.folder,
      r.label,
      +r.enabled,
      +r.external
    );
  }
  removeProject(folder: string) {
    this.run('DELETE FROM projects WHERE folder=?', folder);
  }
  seen(id: string, time: number) {
    return !this.run('INSERT OR IGNORE INTO seen VALUES(?,?)', id, time).changes;
  }
  session(user: string, chat: string) {
    return this.one<{ context: string; time: number }>(
      `SELECT ${recentContext},time FROM sessions WHERE user=? AND chat=?`,
      Date.now() - 7200000,
      user,
      chat
    );
  }
  privateAnchor(user: string) {
    return this.one<{ chat: string; anchor: string }>(
      'SELECT chat,anchor FROM sessions WHERE user=? ORDER BY time DESC LIMIT 1',
      user
    );
  }
  beginPrivateTurn(user: string, chat: string, newHumanMessageId?: string) {
    const now = Date.now(),
      cutoff = now - 7200000;
    if (newHumanMessageId === undefined)
      return this.one<PrivateTurn>(
        `SELECT ${recentContext},notice_due FROM sessions WHERE user=? AND chat=?`,
        cutoff,
        user,
        chat
      );
    return this.one<PrivateTurn>(
      `INSERT INTO sessions(user,chat,time,anchor,notice_due) VALUES(?,?,?,?,1)
       ON CONFLICT(user,chat) DO UPDATE SET time=excluded.time,anchor=excluded.anchor
       RETURNING ${recentContext},notice_due`,
      user,
      chat,
      now,
      newHumanMessageId,
      cutoff
    );
  }
  noticeDelivered(user: string, chat: string) {
    this.run('UPDATE sessions SET notice_due=0 WHERE user=? AND chat=?', user, chat);
  }
  clearSession(user: string, chat: string) {
    this.context(user, chat, '');
    this.office.clearSession(user, chat);
    this.run('DELETE FROM evolution_drafts WHERE user=? AND chat=?', user, chat);
  }
  context(user: string, chat: string, summary: string) {
    const now = Date.now();
    this.run(
      'UPDATE sessions SET context=?,context_at=?,time=? WHERE user=? AND chat=?',
      summary,
      now,
      now,
      user,
      chat
    );
  }
  appendHistory(user: string, chat: string, kind: string, text: string) {
    this.run('INSERT INTO chat_history(user,chat,kind,time,text) VALUES(?,?,?,?,?)', user, chat, kind, Date.now(), text.slice(0, 8192));
    this.run('DELETE FROM chat_history WHERE user=? AND chat=? AND seq NOT IN (SELECT seq FROM chat_history WHERE user=? AND chat=? ORDER BY seq DESC LIMIT 2000)', user, chat, user, chat);
  }
  history(user: string, chat: string, before: number, limit: number): LiveEvent[] {
    return this.many<LiveEvent>(
      `SELECT seq,time,user,chat,kind,text FROM chat_history WHERE chat=? AND (CAST(? AS TEXT)='' OR user=?) AND (CAST(? AS INTEGER)=0 OR seq<CAST(? AS INTEGER)) ORDER BY seq DESC LIMIT ?`,
      chat, user, user, before, before, limit
    ).reverse();
  }
  touchGroupChat(chat: string, name?: string) {
    this.run(
      `INSERT INTO group_chats(chat,name,time) VALUES(?,?,?) ON CONFLICT(chat) DO UPDATE SET time=excluded.time,name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE group_chats.name END`,
      chat,
      name ?? '',
      Date.now()
    );
  }
  groupSessions(): { chat: string; name: string; time: number }[] {
    return this.many<{ chat: string; name: string; time: number }>(
      'SELECT chat,name,time FROM group_chats ORDER BY time DESC'
    );
  }
  clearHistory(user: string, chat?: string) {
    if (chat) this.run('DELETE FROM chat_history WHERE user=? AND chat=?', user, chat);
    else this.run('DELETE FROM chat_history WHERE user=?', user);
  }
  sessions(): SessionView[] {
    return this.many<SessionView>('SELECT user,chat,time FROM sessions ORDER BY time DESC');
  }
  clearUser(user: string, forgetSession: boolean) {
    this.office.clearUser(user);
    this.run('DELETE FROM evolution_drafts WHERE user=?', user);
    if (forgetSession) this.run('DELETE FROM sessions WHERE user=?', user);
    else this.run("UPDATE sessions SET context='' WHERE user=?", user);
  }
}
