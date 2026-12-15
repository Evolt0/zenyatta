import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.ts';
import { Store } from '../src/store.ts';
import { join } from 'node:path';

const doc = 'https://team.feishu.cn/docx/TestDoc';
test('office reads use sender identity and only explicitly supplied document URLs', async (t) => {
  const f = fixture(t, async (_c, turn, s, call) =>
    turn.message.includes('文档')
      ? await call('read_doc', { url: doc }, s)
      : await call('agenda', { start: '2026-12-07T00:00:00+08:00', end: '2026-12-08T00:00:00+08:00' }, s)
  );
  f.feishu.agenda = async (u) => (u === 'ou_a' ? '甲的会议' : '没有安排');
  f.feishu.document = async (u) => (u === 'ou_a' ? '原文依据' : Promise.reject(new Error('未授权')));
  f.control.resume();
  f.allow('ou_a');
  f.allow('ou_b');
  assert.match(await f.send('ou_a', '日程'), /甲的会议/);
  assert.match(await f.send('ou_b', '日程'), /没有安排/);
  assert.doesNotMatch(await f.send('ou_a', '文档'), /原文依据/);
  assert.match(await f.send('ou_a', '文档 ' + doc), /原文依据/);
  assert.doesNotMatch(await f.send('ou_b', '文档 ' + doc), /原文依据/);
});

test('only acknowledged same-user drafts can write, duplicate confirmations do not repeat a task', async (t) => {
  const f = fixture(t, async (_c, _turn, s, call) => call('propose_task', { title: '提交评审意见' }, s));
  const a = 'ou_a',
    b = 'ou_b';
  let writes = 0;
  f.feishu.createTask = async (user, spec) => {
    assert.equal(user, a);
    assert.equal(spec.title, '提交评审意见');
    writes++;
    return 'task-verified';
  };
  f.control.resume();
  f.allow(a);
  f.allow(b);
  const preview = await f.send(a, '创建待办');
  const id = Number(/待办 (\d+)/.exec(preview)![1]);
  assert.equal(writes, 0);
  await f.send(b, '确认 ' + id);
  await f.send(a, '取消 ' + id);
  await f.send(a, '确认 ' + id);
  assert.equal(writes, 0);
  const next = Number(/待办 (\d+)/.exec(await f.send(a, '再拟待办'))![1]);
  const event = f.message(a, '确认 ' + next);
  await f.control.receive(event);
  await f.control.receive(event);
  await f.send(a, '确认 ' + next);
  assert.equal(writes, 1);
  assert.match(f.sent.at(-1)!.text, /task-verified/);
  const uncertain = Number(/待办 (\d+)/.exec(await f.send(a, '拟另一项'))![1]);
  f.feishu.createTask = async () => {
    writes++;
    throw new Error('connection lost');
  };
  await f.send(a, '确认 ' + uncertain);
  await f.send(a, '确认 ' + uncertain);
  assert.equal(writes, 2);
  assert.match(f.sent.at(-1)!.text, /待核对/);
});

test('expires by time and never retries in-flight writes after restart', async (t) => {
  const f = fixture(t);
  const p = join(f.dir, 'recovery.sqlite');
  const db = new Store(p, 'T');
  const spec = { title: 'task', due: '', source: '' };
  const id = db.office.draft('ou_a', 'c', spec);
  db.office.offered(id);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 600001 });
  assert.equal(db.office.claim('ou_a', 'c', id), false);
  const id2 = db.office.draft('ou_a', 'c', spec);
  db.office.offered(id2);
  assert.equal(db.office.claim('ou_a', 'c', id2), true);
  db.close();
  const next = new Store(p, 'T');
  try {
    assert.equal(next.office.getDraft('ou_a', 'c', id2)?.state, 'unknown');
    assert.equal(next.office.claim('ou_a', 'c', id2), false);
  } finally {
    next.close();
  }
});

test('redelivering an unacknowledged task receipt cannot reopen a revoked DM', async (t) => {
  const f = fixture(t, async (_c, _turn, s, call) => call('propose_task', { title: '核对订单' }, s));
  const user = 'ou_member';
  let writes = 0;
  f.feishu.createTask = async () => `receipt-${++writes}`;
  f.control.resume();
  f.allow(user);
  const preview = await f.send(user, '拟待办');
  const confirm = f.message(user, '确认 ' + /待办 (\d+)/.exec(preview)![1]);
  const reply = f.feishu.reply;
  f.feishu.reply = async () => {
    throw new Error('receipt not delivered');
  };
  await f.control.receive(confirm);
  assert.equal(writes, 1);
  f.control.setUser({ id: user, label: user, enabled: false });
  f.allow(user);
  f.feishu.reply = reply;
  await f.control.receive(confirm);
  assert.equal(f.sent.length, 1);
  assert.equal(f.store.privateAnchor(user), undefined);
  assert.equal(writes, 1);
  assert.throws(() => f.control.watch(user, confirm.chat, 0, () => {}));
});
