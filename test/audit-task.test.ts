import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.ts';

test('scheduled audit settings persist and stop disables the next run', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-audit-task-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const first = new Store(path, 'tenant');
  try {
    assert.deepEqual(first.schedules.auditTask(), {
      enabled: false, time: '09:50', chat: '', runSeq: 0, stopSeq: 0, lastRun: 0, lastStatus: '', lastReport: '', heartbeat: 0,
    });
    first.schedules.setAuditTask({ enabled: true, time: '18:05', chat: 'oc_ops' });
    assert.deepEqual(first.schedules.requestAuditRun(), {
      enabled: true, time: '18:05', chat: 'oc_ops', runSeq: 1, stopSeq: 0, lastRun: 0, lastStatus: '', lastReport: '', heartbeat: 0,
    });
    const stopped = first.schedules.stopAuditTask();
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.stopSeq, 1);
  } finally {
    first.close();
  }
  const reopened = new Store(path, 'tenant');
  try {
    const saved = reopened.schedules.auditTask();
    assert.equal(saved.time, '18:05');
    assert.equal(saved.chat, 'oc_ops');
    assert.equal(saved.runSeq, 1);
    assert.equal(saved.stopSeq, 1);
    assert.equal(saved.enabled, false);
  } finally {
    reopened.close();
  }
});

test('schedule and office changes roll back together on the shared connection', t => {
  const store = new Store(':memory:', 'tenant');
  t.after(() => store.close());
  store.setUser({ id: 'ou_member', label: '成员', enabled: true });
  assert.throws(() => store.transaction(() => {
    store.schedules.setAuditTask({ enabled: true, time: '12:00', chat: 'oc_team' });
    store.office.setBriefing('ou_member', 'oc_dm', '08:30', true);
    throw new Error('cancel both');
  }), /cancel both/);
  assert.equal(store.schedules.auditTask().enabled, false);
  assert.equal(store.office.briefing('ou_member'), undefined);
});


test('host agent users persist and are removed with their user', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-host-agent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const store = new Store(path, 'tenant');
  try {
    store.setUser({ id: 'ou_alice', label: '甲', enabled: true });
    assert.deepEqual(store.workspace.setHostAgentUsers(['ou_alice']), ['ou_alice']);
    assert.deepEqual(store.workspace.hostAgentUsers(), ['ou_alice']);
    store.removeUser('ou_alice');
    assert.deepEqual(store.workspace.hostAgentUsers(), []);
  } finally { store.close(); }
});

test('upgrades an audit task table created before the heartbeat column', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-audit-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE audit_task(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, at_time TEXT NOT NULL,
    chat TEXT NOT NULL, run_seq INTEGER NOT NULL, stop_seq INTEGER NOT NULL, last_run INTEGER NOT NULL,
    last_status TEXT NOT NULL, last_report TEXT NOT NULL);
    INSERT INTO audit_task VALUES(1,1,'08:00','oc_old',4,2,1,'ok','/tmp/report.md');`);
  old.close();
  const store = new Store(path, 'tenant');
  try {
    const task = store.schedules.auditTask();
    assert.equal(task.enabled, true);
    assert.equal(task.time, '08:00');
    assert.equal(task.chat, 'oc_old');
    assert.equal(task.runSeq, 4);
    assert.equal(task.heartbeat, 0);
  } finally {
    store.close();
  }
});


test('chat history persists, pages backwards and clears per chat', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const store = new Store(path, 'tenant');
  try {
    store.appendHistory('ou_a', 'oc_1', 'user', '第一条');
    store.appendHistory('ou_a', 'oc_1', 'sent', '第二条');
    store.appendHistory('ou_a', 'oc_2', 'user', '别的会话');
    const all = store.history('ou_a', 'oc_1', 0, 200);
    assert.deepEqual(all.map((e) => e.text), ['第一条', '第二条']);
    const older = store.history('ou_a', 'oc_1', all[1]!.seq, 200);
    assert.deepEqual(older.map((e) => e.text), ['第一条']);
    store.clearHistory('ou_a', 'oc_1');
    assert.deepEqual(store.history('ou_a', 'oc_1', 0, 200), []);
    assert.equal(store.history('ou_a', 'oc_2', 0, 200).length, 1);
  } finally { store.close(); }
  const reopened = new Store(path, 'tenant');
  try {
    assert.equal(reopened.history('ou_a', 'oc_2', 0, 200).length, 1);
  } finally { reopened.close(); }
});
