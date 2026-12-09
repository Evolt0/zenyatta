import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { AuditTaskView, BriefingSubscription, LiveEvent, ProjectRule, SessionView, TaskSpec, UserRule, WorkJob } from './contracts.ts';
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

type DraftState = 'preview' | 'pending' | 'cancelled' | 'executing' | 'unknown' | 'success';
export interface Draft extends TaskSpec {
  id: number;
  state: DraftState;
  token: string;
  receipt: string;
  delivered: number;
  expires: number;
}

export class Store {
  private db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  constructor(path: string, tenant: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS gate(id INTEGER PRIMARY KEY CHECK(id=1), tenant TEXT NOT NULL, since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_identity(id INTEGER PRIMARY KEY CHECK(id=1), app TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_reply_policy(id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, label TEXT NOT NULL, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS projects(folder TEXT PRIMARY KEY, label TEXT NOT NULL, enabled INTEGER NOT NULL, external INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(user TEXT REFERENCES users ON DELETE CASCADE, chat TEXT, context TEXT NOT NULL DEFAULT '', context_at INTEGER NOT NULL DEFAULT 0, time INTEGER NOT NULL, anchor TEXT NOT NULL, notice_due INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user,chat));
      CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY, time INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS seen_time ON seen(time);
      CREATE TABLE IF NOT EXISTS drafts(id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, chat TEXT NOT NULL, title TEXT NOT NULL, due TEXT NOT NULL, source TEXT NOT NULL, token TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL, receipt TEXT NOT NULL DEFAULT '', delivered INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS drafts_owner ON drafts(user,chat,state);
      CREATE TABLE IF NOT EXISTS audit(time INTEGER NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL); CREATE INDEX IF NOT EXISTS audit_time ON audit(time);
      CREATE TABLE IF NOT EXISTS host_agent_users(user TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE);      CREATE TABLE IF NOT EXISTS chat_history(seq INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, chat TEXT NOT NULL, kind TEXT NOT NULL, time INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_links(local_id INTEGER PRIMARY KEY, remote_id TEXT UNIQUE NOT NULL, user TEXT NOT NULL, chat TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL, prompt TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS work_links_owner ON work_links(user,chat,updated);
      CREATE TABLE IF NOT EXISTS briefing_subscriptions(user TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE, chat TEXT NOT NULL, at_time TEXT NOT NULL, enabled INTEGER NOT NULL, last_sent TEXT NOT NULL DEFAULT '', last_status TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS task_actions(id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, chat TEXT NOT NULL, guid TEXT NOT NULL, action TEXT NOT NULL, due TEXT NOT NULL DEFAULT '', expires INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending');
      CREATE INDEX IF NOT EXISTS chat_history_chat ON chat_history(user,chat,seq);
      CREATE TABLE IF NOT EXISTS group_chats(chat TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', time INTEGER NOT NULL);

      CREATE TABLE IF NOT EXISTS audit_task(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, at_time TEXT NOT NULL, chat TEXT NOT NULL, run_seq INTEGER NOT NULL, stop_seq INTEGER NOT NULL, last_run INTEGER NOT NULL, last_status TEXT NOT NULL, last_report TEXT NOT NULL, heartbeat INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO audit_task(id,enabled,at_time,chat,run_seq,stop_seq,last_run,last_status,last_report) VALUES(1,0,'09:50','',0,0,0,'','');`);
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
      this.pause();
      this.run("UPDATE drafts SET state='unknown' WHERE state='executing'");
      this.prune();
    });
  }
  private stmt(sql: string) {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }
  private run(sql: string, ...args: SQLInputValue[]) {
    return this.stmt(sql).run(...args);
  }
  private one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.stmt(sql).get(...args) as T | undefined;
  }
  private many<T>(sql: string, ...args: SQLInputValue[]) {
    return this.stmt(sql).all(...args) as T[];
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  close() {
    this.db.close();
  }
  prune() {
    const now = Date.now();
    this.run('DELETE FROM seen WHERE time<?', now - 2 * 86400000);
    this.run('DELETE FROM audit WHERE time<?', now - 30 * 86400000);
    this.run('DELETE FROM chat_history WHERE time<?', now - 30 * 86400000);
    this.run("UPDATE task_actions SET state='cancelled' WHERE expires<=? AND state='pending'", now);
    this.run("UPDATE drafts SET state='cancelled',title='',due='',source='' WHERE expires<=? AND state IN ('preview','pending')", now);
    this.run("DELETE FROM drafts WHERE expires<? AND state IN ('success','cancelled')", now - 30 * 86400000);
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
  auditTask(): AuditTaskView {
    const row = this.one<Omit<AuditTaskView, 'enabled'> & { enabled: number }>(
      'SELECT enabled,at_time AS time,chat,run_seq AS runSeq,stop_seq AS stopSeq,last_run AS lastRun,last_status AS lastStatus,last_report AS lastReport,heartbeat FROM audit_task WHERE id=1'
    )!;
    return { ...row, enabled: !!row.enabled };
  }
  setAuditTask(input: { enabled: boolean; time: string; chat: string }) {
    this.run('UPDATE audit_task SET enabled=?,at_time=?,chat=? WHERE id=1', +input.enabled, input.time, input.chat);
    return this.auditTask();
  }
  requestAuditRun() {
    this.run('UPDATE audit_task SET run_seq=run_seq+1 WHERE id=1');
    return this.auditTask();
  }
  hostAgentUsers(): string[] {
    return this.many<{ user: string }>('SELECT user FROM host_agent_users ORDER BY user').map((row) => row.user);
  }
  linkWork(localId: number, job: WorkJob, user: string, chat: string, prompt: string) {
    this.run('INSERT INTO work_links VALUES(?,?,?,?,?,?,?,?)', localId, job.id, user, chat, job.project, job.agent, prompt, Date.now());
  }
  workOwner(localId: number, user: string, chat: string) {
    return this.one<{ remote_id: string }>('SELECT remote_id FROM work_links WHERE local_id=? AND user=? AND chat=?', localId, user, chat)?.remote_id;
  }
  setBriefing(user: string, chat: string, time: string, enabled: boolean) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new SettingsError(400, '晨报时间无效。');
    this.run('INSERT INTO briefing_subscriptions(user,chat,at_time,enabled) VALUES(?,?,?,?) ON CONFLICT(user) DO UPDATE SET chat=excluded.chat,at_time=excluded.at_time,enabled=excluded.enabled', user, chat, time, +enabled);
  }
  briefings(): BriefingSubscription[] {
    return this.many<{user:string;chat:string;at_time:string;enabled:number;last_sent:string;last_status:string}>('SELECT * FROM briefing_subscriptions WHERE enabled=1').map(row => ({ user:row.user, chat:row.chat, time:row.at_time, enabled:true, lastSent:row.last_sent, lastStatus:row.last_status }));
  }
  briefing(user: string): BriefingSubscription | undefined {
    const row = this.one<{chat:string;at_time:string;enabled:number;last_sent:string;last_status:string}>('SELECT * FROM briefing_subscriptions WHERE user=?', user);
    return row ? { user, chat:row.chat, time:row.at_time, enabled:!!row.enabled, lastSent:row.last_sent, lastStatus:row.last_status } : undefined;
  }
  markBriefing(user: string, date: string, status: 'sending' | 'sent' | 'failed') {
    if (status === 'sending') return !!this.run("UPDATE briefing_subscriptions SET last_sent=?,last_status='sending' WHERE user=? AND last_sent<>?", date, user, date).changes;
    this.run('UPDATE briefing_subscriptions SET last_status=? WHERE user=? AND last_sent=?', status, user, date);
    return true;
  }
  proposeTaskAction(user: string, chat: string, guid: string, action: 'done' | 'due', due = '') {
    this.run("UPDATE task_actions SET state='cancelled' WHERE user=? AND chat=? AND state='pending'", user, chat);
    return Number(this.run('INSERT INTO task_actions(user,chat,guid,action,due,expires) VALUES(?,?,?,?,?,?)', user, chat, guid, action, due, Date.now() + 600_000).lastInsertRowid);
  }
  claimTaskAction(user: string, chat: string, id: number) {
    const action = this.one<{guid:string;action:'done'|'due';due:string}>('SELECT guid,action,due FROM task_actions WHERE id=? AND user=? AND chat=? AND state=\'pending\' AND expires>?', id, user, chat, Date.now());
    if (!action) return undefined;
    if (!this.run("UPDATE task_actions SET state='executing' WHERE id=? AND state='pending'", id).changes) return undefined;
    return action;
  }
  finishTaskAction(id: number, success: boolean) {
    this.run('UPDATE task_actions SET state=? WHERE id=? AND state=\'executing\'', success ? 'success' : 'unknown', id);
  }
  setHostAgentUsers(users: string[]) {
    this.transaction(() => {
      this.run('DELETE FROM host_agent_users');
      for (const user of users) this.run('INSERT INTO host_agent_users(user) VALUES(?)', user);
    });
    return this.hostAgentUsers();
  }
  stopAuditTask() {
    this.run('UPDATE audit_task SET enabled=0,stop_seq=stop_seq+1 WHERE id=1');
    return this.auditTask();
  }
  heartbeatAuditTask() {
    this.run('UPDATE audit_task SET heartbeat=? WHERE id=1', Date.now());
  }
  recordAudit(status: string, report: string) {
    this.run('UPDATE audit_task SET last_run=?,last_status=?,last_report=? WHERE id=1', Date.now(), status, report);
  }
  audit(action: string, target: string) {
    this.run('INSERT INTO audit VALUES(?,?,?)', Date.now(), action, target);
  }
  pause() {
    this.run('UPDATE gate SET since=0 WHERE id=1');
    this.run("UPDATE task_actions SET state='cancelled' WHERE state IN ('pending','executing')");
    this.run("UPDATE drafts SET state='cancelled',title='',source='',due='' WHERE state IN ('pending','preview')");
  }
  resume(since: number) {
    this.run('UPDATE gate SET since=? WHERE id=1', since);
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
    this.run("UPDATE task_actions SET state='cancelled' WHERE user=? AND chat=? AND state IN ('pending','executing')", user, chat);
    this.run("UPDATE drafts SET state='cancelled',title='',source='',due='' WHERE user=? AND chat=? AND state IN ('pending','preview')", user, chat);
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
    this.run("UPDATE task_actions SET state='cancelled' WHERE user=? AND state IN ('pending','executing')", user);
    if (forgetSession) this.run('DELETE FROM sessions WHERE user=?', user);
    else this.run("UPDATE sessions SET context='' WHERE user=?", user);
    this.run(
      "UPDATE drafts SET title='',source='',due='',state=CASE WHEN state IN ('pending','preview') THEN 'cancelled' ELSE state END WHERE user=?",
      user
    );
  }
  draft(user: string, chat: string, spec: TaskSpec) {
    return this.transaction(() => {
      this.run(
        "UPDATE drafts SET state='cancelled',title='',source='',due='' WHERE user=? AND chat=? AND state IN ('preview','pending')",
        user,
        chat
      );
      return Number(
        this.run(
          "INSERT INTO drafts(user,chat,title,due,source,token,expires,state) VALUES(?,?,?,?,?,?,?,'preview')",
          user,
          chat,
          spec.title,
          spec.due,
          spec.source,
          randomUUID(),
          Date.now() + 600000
        ).lastInsertRowid
      );
    });
  }
  offered(id: number) {
    this.run("UPDATE drafts SET state='pending' WHERE id=? AND state='preview'", id);
  }
  getDraft(user: string, chat: string, id: number) {
    return this.one<Draft>('SELECT * FROM drafts WHERE id=? AND user=? AND chat=?', id, user, chat);
  }
  cancel(user: string, chat: string, id: number) {
    return !!this.run(
      "UPDATE drafts SET state='cancelled',title='',source='',due='' WHERE id=? AND user=? AND chat=? AND state IN ('preview','pending')",
      id,
      user,
      chat
    ).changes;
  }
  claim(user: string, chat: string, id: number) {
    return !!this.run(
      "UPDATE drafts SET state='executing' WHERE id=? AND user=? AND chat=? AND state='pending' AND expires>?",
      id,
      user,
      chat,
      Date.now()
    ).changes;
  }
  finish(id: number, receipt?: string) {
    this.run(
      "UPDATE drafts SET state=?,receipt=?,title='',due='',source='' WHERE id=? AND state='executing'",
      receipt ? 'success' : 'unknown',
      receipt ?? '',
      id
    );
  }
  delivered(id: number) {
    this.run("UPDATE drafts SET delivered=1 WHERE id=? AND state='success'", id);
  }
}
