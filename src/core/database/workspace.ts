import type { WorkJob } from '../../contracts.ts';
import { Repository } from './repository.ts';

export class WorkspaceStore extends Repository {
  hostAgentUsers(): string[] {
    return this.many<{ user: string }>('SELECT user FROM host_agent_users ORDER BY user').map((row) => row.user);
  }
  linkWork(localId: number, job: WorkJob, user: string, chat: string, prompt: string) {
    this.run('INSERT INTO work_links VALUES(?,?,?,?,?,?,?,?)', localId, job.id, user, chat, job.project, job.agent, prompt, Date.now());
  }
  workOwner(localId: number, user: string, chat: string) {
    return this.one<{ remote_id: string }>('SELECT remote_id FROM work_links WHERE local_id=? AND user=? AND chat=?', localId, user, chat)?.remote_id;
  }
  setHostAgentUsers(users: string[]) {
    this.transaction(() => {
      this.run('DELETE FROM host_agent_users');
      for (const user of users) this.run('INSERT INTO host_agent_users(user) VALUES(?)', user);
    });
    return this.hostAgentUsers();
  }
}
