import { Repository } from './repository.ts';

export class ChatGate extends Repository {
  initialize() {
    // Older versions reset gate.since even on a normal exit. Only an explicit
    // operator stop, not a zero timestamp, should disable startup on upgrade.
    this.db.exec(`CREATE TABLE IF NOT EXISTS chat_preferences (
      id INTEGER PRIMARY KEY CHECK(id=1), emergency_stop INTEGER NOT NULL CHECK(emergency_stop IN (0,1))
    )`);
    if (!this.one('SELECT 1 FROM chat_preferences WHERE id=1')) {
      const last = this.one<{ action: string }>(
        "SELECT action FROM audit WHERE target='assistant' AND action IN ('stop','resume') ORDER BY rowid DESC LIMIT 1"
      );
      this.run('INSERT INTO chat_preferences VALUES(1,?)', Number(last?.action === 'stop'));
    }
    this.reset();
  }

  canStart() {
    return !!this.one('SELECT 1 FROM chat_preferences WHERE id=1 AND emergency_stop=0');
  }

  reset() {
    this.run('UPDATE gate SET since=0 WHERE id=1');
  }

  emergencyStop() {
    this.run('UPDATE chat_preferences SET emergency_stop=1 WHERE id=1');
    this.reset();
  }

  resume(since: number) {
    this.transaction(() => {
      this.run('UPDATE chat_preferences SET emergency_stop=0 WHERE id=1');
      this.run('UPDATE gate SET since=? WHERE id=1', since);
    });
  }
}
