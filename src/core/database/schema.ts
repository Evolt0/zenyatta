import type { DatabaseSync } from 'node:sqlite';

export function initializeSchema(db: DatabaseSync) {
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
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
      CREATE TABLE IF NOT EXISTS host_agent_users(user TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS evolution_drafts(
        user TEXT NOT NULL REFERENCES host_agent_users(user) ON DELETE CASCADE, chat TEXT NOT NULL,
        code TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('reply','omp','agy')), value TEXT NOT NULL,
        base INTEGER NOT NULL, expires INTEGER NOT NULL, offered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user,chat));
      CREATE TABLE IF NOT EXISTS reply_versions(
        version INTEGER PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('auto','card','markdown')), user TEXT NOT NULL, time INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_history(seq INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, chat TEXT NOT NULL, kind TEXT NOT NULL, time INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_links(local_id INTEGER PRIMARY KEY, remote_id TEXT UNIQUE NOT NULL, user TEXT NOT NULL, chat TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL, prompt TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS work_links_owner ON work_links(user,chat,updated);
      CREATE TABLE IF NOT EXISTS briefing_subscriptions(user TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE, chat TEXT NOT NULL, at_time TEXT NOT NULL, enabled INTEGER NOT NULL, last_sent TEXT NOT NULL DEFAULT '', last_status TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS task_actions(id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, chat TEXT NOT NULL, guid TEXT NOT NULL, action TEXT NOT NULL, due TEXT NOT NULL DEFAULT '', expires INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending');
      CREATE INDEX IF NOT EXISTS chat_history_chat ON chat_history(user,chat,seq);
      CREATE TABLE IF NOT EXISTS group_chats(chat TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', time INTEGER NOT NULL);

      CREATE TABLE IF NOT EXISTS audit_task(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, at_time TEXT NOT NULL, chat TEXT NOT NULL, run_seq INTEGER NOT NULL, stop_seq INTEGER NOT NULL, last_run INTEGER NOT NULL, last_status TEXT NOT NULL, last_report TEXT NOT NULL, heartbeat INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO audit_task(id,enabled,at_time,chat,run_seq,stop_seq,last_run,last_status,last_report) VALUES(1,0,'09:50','',0,0,0,'','');
      CREATE TABLE IF NOT EXISTS report_task(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, at_time TEXT NOT NULL, chat TEXT NOT NULL, org TEXT NOT NULL DEFAULT '', days INTEGER NOT NULL DEFAULT 1, run_seq INTEGER NOT NULL, stop_seq INTEGER NOT NULL, last_run INTEGER NOT NULL, last_status TEXT NOT NULL, last_report TEXT NOT NULL, heartbeat INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO report_task(id,enabled,at_time,chat,org,days,run_seq,stop_seq,last_run,last_status,last_report) VALUES(1,0,'10:10','','',1,0,0,0,'','');`);
}
