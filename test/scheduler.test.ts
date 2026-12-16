import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { DailyScheduler } from '../src/core/scheduler/daily.ts';
import { AuditRunner } from '../src/modules/audit/runner.ts';

test('a tick at local midnight runs the new day even when the UTC date has not changed', async (t) => {
  const midnight = Date.parse('2026-04-07T16:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: midnight - 20_000 });
  const task = { enabled: true, time: '00:00', lastRun: midnight - 60_000 };
  const runs: number[] = [];
  let heartbeat = 0;
  const scheduler = new DailyScheduler({
    zone: 'Asia/Shanghai', task: () => task,
    heartbeat() { heartbeat = Date.now(); },
    async run() { task.lastRun = Date.now(); runs.push(task.lastRun); },
  });
  t.after(() => scheduler.close());
  scheduler.start();
  t.mock.timers.tick(19_999);
  assert.deepEqual(runs, []);
  assert.equal(heartbeat, midnight - 20_000);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(runs, [midnight]);
  scheduler.wake();
  t.mock.timers.tick(20_000);
  assert.equal(heartbeat, midnight + 20_000);
  assert.deepEqual(runs, [midnight]);
});

test('automatic runs catch up after a skipped clock hour but never repeat a local day', async (t) => {
  // New York jumps from 01:59 to 03:00; there is no 02:30 tick.
  const jump = Date.parse('2026-03-08T07:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: jump - 20_000 });
  const task = { enabled: true, time: '02:30', lastRun: 0, heartbeat: 0 };
  const runs: number[] = [];
  const scheduler = new DailyScheduler({
    zone: 'America/New_York', task: () => task,
    heartbeat() { task.heartbeat = Date.now(); },
    async run() { task.lastRun = Date.now(); runs.push(task.lastRun); },
  });
  t.after(() => scheduler.close());
  scheduler.start();
  assert.deepEqual(runs, []);
  t.mock.timers.tick(20_000);
  await settle();
  assert.deepEqual(runs, [jump]);
  // A new UTC day is still the evening of the same local day.
  t.mock.timers.setTime(Date.parse('2026-03-09T00:05:00Z'));
  scheduler.wake();
  assert.equal(task.heartbeat, Date.parse('2026-03-09T00:05:00Z'));
  assert.deepEqual(runs, [jump]);
});

test('manual requests bypass schedule gates but never overlap a stopping run', async (t) => {
  const now = Date.parse('2026-05-02T09:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const task = { enabled: true, time: '08:30', lastRun: 0, org: '', heartbeat: 0 };
  const release = Promise.withResolvers<void>();
  const runs: AbortSignal[] = [];
  const scheduler = new DailyScheduler({
    zone: 'UTC', task: () => task,
    heartbeat() { task.heartbeat = Date.now(); },
    canSchedule: (current) => !!current.org,
    async run(_, signal) { runs.push(signal); await release.promise; },
  });
  t.after(async () => { release.resolve(); await scheduler.close(); });
  scheduler.start();
  assert.equal(runs.length, 0);
  task.enabled = false;
  task.time = '19:30';
  task.lastRun = now;
  scheduler.runNow();
  assert.equal(runs.length, 1);
  scheduler.stop();
  assert.ok(runs[0]!.aborted);
  Object.assign(task, { enabled: true, time: '08:30', lastRun: 0, org: 'ops' });
  t.mock.timers.tick(20_000);
  scheduler.runNow();
  assert.equal(task.heartbeat, now + 20_000);
  assert.equal(runs.length, 1);
  assert.ok(scheduler.running());
  release.resolve();
  await settle();
  assert.equal(scheduler.running(), false);
  scheduler.wake();
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.aborted, false);
});

test('close aborts and drains only its own job and seals it against later requests', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-04-07T12:00:00Z') });
  const release = Promise.withResolvers<void>();
  const runs: AbortSignal[] = [];
  const beats: string[] = [];
  const create = (id: string) => new DailyScheduler({
    zone: 'UTC', task: () => ({ enabled: true, time: '09:00', lastRun: 0 }),
    heartbeat() { beats.push(id); },
    async run(_, signal) { runs.push(signal); await release.promise; },
  });
  const first = create('first'), second = create('second');
  t.after(async () => { release.resolve(); await Promise.all([first.close(), second.close()]); });
  first.start();
  second.start();
  let closed = false;
  const closing = first.close().then(() => { closed = true; });
  await settle();
  assert.equal(closed, false);
  assert.deepEqual(runs.map((signal) => signal.aborted), [true, false]);
  release.resolve();
  await closing;
  assert.equal(first.running(), false);
  first.wake();
  first.runNow();
  t.mock.timers.tick(20_000);
  assert.deepEqual(beats, ['first', 'second', 'second']);
  assert.equal(runs.length, 3);
});

test('a partial audit keeps successful sources, records attention and consumes the configured day', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-04-07T02:00:00Z') });
  const reportDir = mkdtempSync(join(tmpdir(), 'zen-daily-audit-'));
  const task = {
    enabled: true, time: '20:00', chat: '', runSeq: 0, stopSeq: 0, lastRun: 0, lastStatus: '', lastReport: '', heartbeat: 0,
  };
  const records: string[] = [];
  const windows: { service: string; minutes: number }[] = [];
  const runner = new AuditRunner({
    auditTask: () => task,
    heartbeatAuditTask() { task.heartbeat = Date.now(); },
    recordAudit(status, path) { task.lastRun = Date.now(); task.lastReport = path; records.push(status); },
  }, {
    zone: 'America/Bogota', reportDir,
    observability: {
      services: ['orders', 'search'],
      async querySentry() { throw new Error('Sentry HTTP 503'); },
      async queryErrors(service, minutes) {
        windows.push({ service, minutes });
        if (service === 'search') throw new Error('Grafana HTTP 502');
        return [{ level: 'critical', text: 'queue unavailable' }];
      },
    },
  });
  t.after(async () => { await runner.close(); rmSync(reportDir, { recursive: true, force: true }); });
  runner.start();
  await settle();
  runner.wake();
  await settle();
  assert.deepEqual(records, ['attention']);
  assert.equal(task.lastReport, join(reportDir, '2026-04-06.md'));
  const report = readFileSync(task.lastReport, 'utf8');
  assert.match(report, /部分不可用/);
  assert.match(report, /数据窗口：Loki 近 24 小时错误级样本/);
  assert.match(report, /## prod 错误级样本（近 24 小时）/);
  assert.deepEqual(windows, [{ service: 'orders', minutes: 1440 }, { service: 'search', minutes: 1440 }]);
  assert.match(report, /未查询：Sentry HTTP 503/);
  assert.match(report, /### orders\n\n- critical · queue unavailable/);
  assert.match(report, /### search\n\n查询失败：Grafana HTTP 502/);
});
