import { randomUUID } from 'node:crypto';
import type { BriefingSubscription, TaskSpec } from '../../contracts.ts';
import { SettingsError } from '../../settings-contracts.ts';
import { Repository } from './repository.ts';

type DraftState = 'preview' | 'pending' | 'cancelled' | 'executing' | 'unknown' | 'success';
export interface Draft extends TaskSpec {
  id: number;
  state: DraftState;
  token: string;
  receipt: string;
  delivered: number;
  expires: number;
}

export class OfficeStore extends Repository {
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
  prune(now: number) {
    this.run("UPDATE task_actions SET state='cancelled' WHERE expires<=? AND state='pending'", now);
    this.run("UPDATE drafts SET state='cancelled',title='',due='',source='' WHERE expires<=? AND state IN ('preview','pending')", now);
    this.run("DELETE FROM drafts WHERE expires<? AND state IN ('success','cancelled')", now - 30 * 86400000);
  }
  cancelPending() {
    this.run("UPDATE task_actions SET state='cancelled' WHERE state IN ('pending','executing')");
    this.run("UPDATE drafts SET state='cancelled',title='',source='',due='' WHERE state IN ('pending','preview')");
  }
  recover() {
    this.run("UPDATE drafts SET state='unknown' WHERE state='executing'");
  }
  clearSession(user: string, chat: string) {
    this.run("UPDATE task_actions SET state='cancelled' WHERE user=? AND chat=? AND state IN ('pending','executing')", user, chat);
    this.run("UPDATE drafts SET state='cancelled',title='',source='',due='' WHERE user=? AND chat=? AND state IN ('pending','preview')", user, chat);
  }
  clearUser(user: string) {
    this.run("UPDATE task_actions SET state='cancelled' WHERE user=? AND state IN ('pending','executing')", user);
    this.run(
      "UPDATE drafts SET title='',source='',due='',state=CASE WHEN state IN ('pending','preview') THEN 'cancelled' ELSE state END WHERE user=?",
      user
    );
  }
}
