import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.ts';
import type { LiveEvent } from '../src/contracts.ts';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

test('bound chat starts once, preserves DM and group admission, and stops both listeners', async t => {
  const f = fixture(t, async (_config, turn) => `回答：${turn.message}`);
  f.allow('ou_member');
  const group = { direct: false, mentioned: true, chat: 'oc_group' };
  const messageListener = t.mock.method(f.feishu, 'listen');
  const cardListener = t.mock.method(f.cfg.media, 'listen');
  f.control.startIfEnabled();
  f.control.startIfEnabled();
  assert.equal(messageListener.mock.callCount(), 1);
  assert.equal(cardListener.mock.callCount(), 1);
  assert.match(await f.send('ou_member', '单聊问题'), /回答：单聊问题/);
  assert.match(await f.send('ou_group_member', '群聊问题', group), /回答：群聊问题/);
  const sent = f.sent.length;
  await f.send('ou_unknown', '名单之外');
  await f.send('ou_member', '不在所选群', { ...group, chat: 'oc_other' });
  await f.send('ou_member', '没有提及', { ...group, mentioned: false });
  await f.send('ou_member', '旧消息', { time: Date.now() - 60_000 });
  f.control.stop();
  f.control.startIfEnabled();
  await f.send('ou_member', '停止后的单聊');
  await f.send('ou_member', '停止后的群聊', group);
  assert.equal(f.sent.length, sent);
  assert.equal(messageListener.mock.calls[0].arguments[0].aborted, true);
  assert.equal(cardListener.mock.calls[0].arguments[0].aborted, true);
});

test('normal shutdown allows automatic startup; an explicit stop survives reopen until manual resume', async t => {
  const f = fixture(t);
  const path = join(f.dir, 'restart.sqlite');
  const open = () => new Store(path, f.cfg.tenant);
  const first = open();
  first.gate.resume(Date.now());
  first.pause('shutdown');
  first.close();
  const second = open();
  assert.equal(second.gate.canStart(), true);
  second.pause('emergency');
  second.pause('shutdown');
  second.close();
  const stopped = open();
  assert.equal(stopped.gate.canStart(), false);
  stopped.gate.resume(Date.now());
  stopped.close();
  const resumed = open();
  try { assert.equal(resumed.gate.canStart(), true); } finally { resumed.close(); }
});

test('upgrade respects the most recent admin action, not the previous process shutdown timestamp', async t => {
  const f = fixture(t, undefined, { seedStore(path) {
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE audit(time INTEGER NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL);
      INSERT INTO audit VALUES(1,'resume','assistant'),(2,'stop','assistant'),(3,'resume','other');`);
    old.close();
  }});
  f.allow('ou_member');
  f.control.startIfEnabled();
  await f.send('ou_member', '/help');
  assert.equal(f.sent.length, 0);
  f.control.resume();
  assert.match(await f.send('ou_member', '/help'), /问答/);
});

test('an unbound startup stays available for configuration without starting chat', async t => {
  const f = fixture(t);
  f.cfg.tenant = '';
  f.control.startIfEnabled();
  assert.equal((await f.control.snapshot()).mode, 'stopped');
  assert.throws(() => f.control.resume(), /飞书机器人/);
  await f.control.configure(new AbortController().signal, async () => { f.cfg.tenant = 'tenant-test'; });
  f.control.startIfEnabled();
  assert.equal((await f.control.snapshot()).mode, 'running');
});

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
  const reply = f.feishu.reply, patch = f.feishu.patch;
  f.feishu.reply = async () => {
    throw new Error('not delivered');
  };
  f.feishu.patch = async () => {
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
  f.feishu.patch = patch;
  assert.match(await f.send('ou_a', '再试'), /业务答复/);
  assert.equal(await f.send('ou_a', '继续'), '业务答复');
});

test('stopSession cancels only the targeted conversation; group turns are watchable chat-wide', async (t) => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture(t, async (_c, turn, signal) => {
    if (turn.message === '慢') {
      started.resolve();
      await release.promise;
      signal.throwIfAborted();
    }
    return '完成';
  });
  f.control.resume();
  f.allow('ou_a');
  await f.send('ou_a', '/help');
  const pending = f.send('ou_a', '慢');
  await started.promise;
  assert.equal(f.control.stopSession('ou_b', 'oc_ou_b'), 0);
  assert.equal(f.control.stopSession('ou_a', 'oc_ou_a'), 1);
  release.resolve();
  await pending;
  assert.ok(!f.sent.some((x) => x.text === '完成'));
  assert.match(await f.send('ou_a', '快'), /完成/);
  // Group turns publish to the chat-wide feed and persist as a group session.
  const events: LiveEvent[] = [];
  await f.send('ou_public', '群里的问题', { direct: false, chat: 'oc_group', mentioned: true });
  const unwatch = f.control.watch('', 'oc_group', 0, (e) => events.push(e));
  t.after(unwatch);
  await f.send('ou_other', '第二问', { direct: false, chat: 'oc_group', mentioned: true });
  assert.deepEqual(events.map((e) => e.kind), ['user', 'generating', 'sent', 'user', 'generating', 'sent']);
  assert.match(events[0]!.text, /ou_public：群里的问题/);
  assert.match(events[3]!.text, /ou_other：第二问/);
  const history = f.control.history('', 'oc_group', 0, 50);
  assert.deepEqual(history.map((e) => e.kind), ['user', 'sent', 'user', 'sent']);
  assert.ok((await f.control.snapshot()).groupSessions.some((g) => g.chat === 'oc_group'));
  assert.throws(() => f.control.history('', 'oc_unknown', 0, 50));
  assert.throws(() => f.control.watch('', 'oc_unknown', 0, () => {}));
});

test('group sessions pick up the Feishu group title once and keep it across turns', async (t) => {
  const f = fixture(t, async (_c, turn) => `答:${turn.message}`);
  let lookups = 0;
  f.feishu.chatName = async (chat) => {
    lookups++;
    return chat === 'oc_group' ? '研发一群' : undefined;
  };
  f.control.setGroupPolicy({ mode: 'all', chats: [] });
  f.control.resume();
  await f.send('ou_a', '第一问', { direct: false, chat: 'oc_group', mentioned: true });
  await f.send('ou_b', '第二问', { direct: false, chat: 'oc_group', mentioned: true });
  assert.equal(lookups, 1);
  const snapshot = await f.control.snapshot();
  assert.deepEqual(snapshot.groupSessions.map(({ chat, name }) => ({ chat, name })), [{ chat: 'oc_group', name: '研发一群' }]);
  // A failing lookup must not break the answer or the session.
  f.feishu.chatName = async () => { throw new Error('offline'); };
  assert.match(await f.send('ou_a', '第三问', { direct: false, chat: 'oc_other', mentioned: true }), /答:第三问/);
  assert.ok((await f.control.snapshot()).groupSessions.some((g) => g.chat === 'oc_other' && g.name === ''));
});
