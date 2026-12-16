import { randomUUID } from 'node:crypto';
import type { ReplyMode, WorkJob } from '../../contracts.ts';
import { Repository } from './repository.ts';

export type EvolutionChange = { kind: 'reply'; value: ReplyMode } | { kind: WorkJob['agent']; value: string };

export class WorkspaceStore extends Repository {
  hostAgentUsers(): string[] {
    return this.many<{ user: string }>('SELECT user FROM host_agent_users ORDER BY user').map((row) => row.user);
  }
  canUseHostAgent(user: string) {
    return !!this.one('SELECT 1 FROM host_agent_users h JOIN users u ON u.id=h.user WHERE h.user=? AND u.enabled=1', user);
  }
  nextWorkId() {
    return this.one<{ id: number }>('SELECT COALESCE(MAX(local_id),0)+1 AS id FROM work_links')!.id;
  }
  linkWork(localId: number, job: WorkJob, user: string, chat: string) {
    // Stopping a job needs its ownership mapping, never a copy of its prompt.
    this.run("INSERT INTO work_links VALUES(?,?,?,?,?,?,'',?)", localId, job.id, user, chat, job.project, job.agent, Date.now());
  }
  workOwner(localId: number, user: string, chat: string) {
    return this.one<{ remote_id: string }>('SELECT remote_id FROM work_links WHERE local_id=? AND user=? AND chat=?', localId, user, chat)?.remote_id;
  }
  setHostAgentUsers(users: string[]) {
    this.transaction(() => {
      // Removing a grant also invalidates its drafts, even if later re-granted.
      const added = new Set(users);
      for (const user of this.hostAgentUsers()) {
        if (!added.delete(user)) this.run('DELETE FROM host_agent_users WHERE user=?', user);
      }
      for (const user of added) this.run('INSERT INTO host_agent_users(user) VALUES(?)', user);
    });
    return this.hostAgentUsers();
  }

  replyPolicy() {
    return this.one<{ version: number; mode: ReplyMode }>('SELECT version,mode FROM reply_versions ORDER BY version DESC LIMIT 1')
      ?? { version: 0, mode: 'auto' as const };
  }
  replyModeAt(version: number): ReplyMode | undefined {
    return version === 0 ? 'auto' : this.one<{ mode: ReplyMode }>('SELECT mode FROM reply_versions WHERE version=?', version)?.mode;
  }
  proposeEvolution(user: string, chat: string, change: EvolutionChange, base: number) {
    const code = randomUUID().slice(0, 8);
    this.run('INSERT OR REPLACE INTO evolution_drafts(user,chat,code,kind,value,base,expires) VALUES(?,?,?,?,?,?,?)',
      user, chat, code, change.kind, change.value, base, Date.now() + 600_000);
    return code;
  }
  offeredEvolution(user: string, chat: string, code: string) {
    this.run('UPDATE evolution_drafts SET offered=1 WHERE user=? AND chat=? AND code=?', user, chat, code);
  }
  cancelEvolution(user: string, chat: string, code: string) {
    return !!this.run('DELETE FROM evolution_drafts WHERE user=? AND chat=? AND code=?', user, chat, code).changes;
  }
  claimEvolution(user: string, chat: string, code: string) {
    return this.transaction(() => {
      if (!this.canUseHostAgent(user)) return;
      // Claim before handing off to the bridge. An uncertain submission must never be retried by replaying the confirmation.
      const draft = this.one<EvolutionChange & { base: number }>(
        'DELETE FROM evolution_drafts WHERE user=? AND chat=? AND code=? AND offered=1 AND expires>? RETURNING kind,value,base',
        user, chat, code, Date.now()
      );
      if (!draft || draft.kind !== 'reply') return draft;
      if (draft.base !== this.replyPolicy().version) return 'stale' as const;
      this.run('INSERT INTO reply_versions(mode,user,time) VALUES(?,?,?)', draft.value, user, Date.now());
      return draft;
    });
  }
}
