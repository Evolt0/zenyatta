import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.ts';
import type { LiveEvent } from '../src/contracts.ts';

test('stop cancels active and queued work, no late sends, resume ignores pre-stop events', async (t) => {
  const started = Promise.withResolvers<void>(),
    finished = Promise.withResolvers<void>();
  let calls = 0;
  const f = fixture(t, async (_c, turn, signal) => {
    calls++;
    if (turn.message === '慢') {
      started.resolve();
      await finished.promise;
      signal.throwIfAborted();
    }
    return '完成';
  });
  f.control.resume();
  const a = 'ou_a';
  f.allow(a);
  await f.send(a, '/help');
  const events: LiveEvent[] = [];
  const unwatch = f.control.watch(a, 'oc_' + a, 0, (e) => events.push(e));
  t.after(unwatch);
  const active = f.send(a, '慢');
  await started.promise;
  const queued = f.send(a, '排队');
  const old = f.message(a, '旧消息', { time: Date.now() - 1000 });
  f.control.stop();
  assert.equal((await f.control.snapshot()).mode, 'stopping');
  assert.throws(() => f.control.resume());
  finished.resolve();
  await Promise.all([active, queued]);
  assert.equal((await f.control.snapshot()).mode, 'stopped');
  assert.equal(calls, 1);
  assert.ok(!events.some((e) => e.text === '完成'));
  f.control.resume();
  await f.control.receive(old);
  await f.send(a, '新消息');
  assert.equal(calls, 2);
  assert.equal(f.sent.at(-1)!.text, '完成');
});

test('a failed first reply leaves the real DM watchable but never marks it sent or loses its notice', async (t) => {
  const f = fixture(t, async () => '业务答复');
  f.control.resume();
  f.allow('ou_a');
  const events: LiveEvent[] = [];
  const reply = f.feishu.reply;
  f.feishu.reply = async () => {
    throw new Error('not delivered');
  };
  const first = f.message('ou_a', '试试');
  await f.control.receive(first);
  assert.equal(f.store.privateAnchor('ou_a')?.anchor, first.id);
  t.after(f.control.watch('ou_a', first.chat, 0, (e) => events.push(e)));
  assert.throws(() => f.control.watch('ou_b', first.chat, 0, () => {}));
  assert.deepEqual(events.map((e) => e.kind), ['user', 'generating', 'failed']);
  assert.equal(events[0]?.text, first.text);
  f.feishu.reply = reply;
  assert.match(await f.send('ou_a', '再试'), /业务答复[\s\S]*管理员可实时查看/);
  assert.equal(await f.send('ou_a', '继续'), '业务答复');
});
