import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture.ts';

const group = { chat: 'oc_group', direct: false, mentioned: true };

test('policy changes cancel active and queued mentions even if the model ignores abort', async (t) => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const questions: string[] = [];
  const f = fixture(t, async (_cfg, turn) => {
    questions.push(turn.message);
    entered.resolve();
    await release.promise;
    return turn.message;
  });
  f.control.resume();
  const first = f.send('ou_public', 'first', group);
  await entered.promise;
  const queued = f.send('ou_public', 'queued', group);
  f.control.setGroupPolicy({ mode: 'off', chats: [] });
  f.control.setGroupPolicy({ mode: 'all', chats: [] });
  release.resolve();
  await Promise.all([first, queued]);
  assert.deepEqual(questions, ['first']);
  assert.equal(f.sent.length, 0);
  await f.send('ou_public', 'new question', { ...group, chat: 'oc_new' });
  assert.equal(f.sent.at(-1)?.message.chat, 'oc_new');
});

test('group fix commands stay in the group and card callbacks cannot create or replace a human DM anchor', async (t) => {
  const f = fixture(t);
  f.control.resume();
  const outsider = await f.send('ou_outside', '/fix example', group);
  assert.match(outsider, /单聊/);
  assert.equal(f.sent.length, 1);
  f.allow('ou_member');
  await f.send('ou_member', '/fix before-first-dm', group);
  assert.equal(f.sent.at(-1)?.message.chat, group.chat);
  const callback = { fixAction: { id: 'unknown', confirm: true } };
  await f.send('ou_member', '', callback);
  assert.deepEqual(f.store.sessions(), []);
  assert.equal(f.store.privateAnchor('ou_member'), undefined);
  const first = f.message('ou_member', '/help');
  await f.control.receive(first);
  await f.send('ou_member', '', callback);
  assert.equal(f.store.privateAnchor('ou_member')?.anchor, first.id);
  const count = f.sent.length;
  await f.send('ou_member', '/ask https://example.feishu.cn/docx/private', group);
  assert.match(f.sent.at(-1)!.text, /单聊/);
  await f.send('ou_member', '/fix 确认 secret', { ...group, parent: 'om_parent' });
  await f.send('ou_member', '确认 123', { ...group, parent: 'om_parent' });
  assert.deepEqual(
    f.sent.slice(count).map((x) => x.message.chat),
    [group.chat, group.chat, group.chat]
  );
  assert.equal(f.store.privateAnchor('ou_member')?.anchor, first.id);
});

test('invalid policy update leaves the previous selected-chat boundary active', async (t) => {
  const f = fixture(t, async () => 'answer');
  f.control.resume();
  assert.throws(() => f.control.setGroupPolicy({ mode: 'typo', chats: [] }));
  await f.send('ou_public', 'denied', { ...group, chat: 'oc_unselected' });
  await f.send('ou_public', 'allowed', group);
  assert.deepEqual(
    f.sent.map((x) => x.message.text),
    ['allowed']
  );
});

test('spoofed, stale, replayed and forged group actions cannot open a private or public turn', async (t) => {
  const f = fixture(t, async () => 'answer');
  f.control.resume();
  const m = f.message('ou_public', 'question', group);
  for (const overrides of [
    { tenant: 'wrong' },
    { human: false },
    { mentioned: false },
    { time: 1 },
    { fixAction: { id: 'forged', confirm: true } },
  ])
    await f.control.receive({ ...m, ...overrides });
  await f.control.receive(m);
  await f.control.receive(m);
  assert.deepEqual(
    f.sent.map((x) => x.message.id),
    [m.id]
  );
  await f.send('ou_public', 'private question');
  assert.equal(f.sent.length, 1);
});
