import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { fixture } from './fixture.ts';

test('only an allowed human DM opens a session; the first business message runs once with isolated history', async (t) => {
  const calls: string[][] = [];
  const f = fixture(t, async (_c, turn) => {
    calls.push(turn.history.map((x) => x.text));
    return `答：${turn.message}`;
  });
  const a = 'ou_a',
    b = 'ou_b';
  await f.send(a, '停用时');
  f.control.resume();
  await f.send(a, '陌生人');
  assert.equal(f.sent.length, 0);
  f.allow(a);
  for (const extra of [{ direct: false }, { human: false }, { tenant: 'another' }, { time: 1 }])
    await f.send(a, '不应出现', extra);
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.sessions().length, 0);
  assert.throws(() => f.control.watch(a, 'oc_' + a, 0, () => {}));
  assert.deepEqual(calls, []);
  const first = f.message(a, '甲的内容');
  await Promise.all([f.control.receive(first), f.control.receive(first)]);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /答：甲的内容/);
  assert.doesNotMatch(f.sent[0]!.text, /管理员可实时查看/);
  assert.equal(f.store.privateAnchor(a)?.anchor, first.id);
  f.allow(b);
  await f.send(b, '乙的内容');
  await f.send(a, '继续甲');
  assert.deepEqual(calls.slice(0, 2), [[], []]);
  assert.deepEqual(calls[2], ['甲的内容', '答：甲的内容']);
  assert.equal(f.sent.at(-1)?.text, '答：继续甲');
  const observed: string[] = [];
  t.after(f.control.watch(a, first.chat, 0, (e) => observed.push(e.text)));
  const n = f.sent.length;
  f.control.setUser({ id: a, label: '甲', enabled: false });
  const afterDisable = observed.length;
  await f.send(a, '禁用后');
  assert.equal(observed.length, afterDisable);
  assert.equal(f.store.session(a, first.chat), undefined);
  assert.throws(() => f.control.watch(a, first.chat, 0, () => {}));
  f.control.removeUser(a);
  await f.send(a, '撤权后');
  assert.equal(f.sent.length, n);
  assert.equal(calls.length, 3);
  await f.send(b, '继续乙');
  assert.equal(f.sent.at(-1)!.text, '答：继续乙');
});

test('upgrade preserves established DM context and anchors; pending rows open only on the next real DM', async (t) => {
  const now = Date.now(), active = 'ou_active', pending = 'ou_pending';
  const asked: string[] = [];
  const f = fixture(t, async (_cfg, turn) => { asked.push(turn.message); return '已回答'; }, {
    seedStore(path) {
      const old = new DatabaseSync(path);
      try {
        old.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, label TEXT NOT NULL, enabled INTEGER NOT NULL);
          CREATE TABLE sessions(user TEXT REFERENCES users ON DELETE CASCADE, chat TEXT, consent INTEGER NOT NULL DEFAULT 0,
          context TEXT NOT NULL DEFAULT '', context_at INTEGER NOT NULL DEFAULT 0, time INTEGER NOT NULL, anchor TEXT NOT NULL DEFAULT '', PRIMARY KEY(user,chat));`);
        const user = old.prepare('INSERT INTO users VALUES(?,?,1)'), session = old.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)');
        for (const id of [active, pending]) user.run(id, id);
        session.run(active, 'oc_' + active, 2, '原摘要', now, now, 'om_original');
        session.run(pending, 'oc_' + pending, 1, '未启用', now, now, '');
      } finally { old.close(); }
    },
  });
  assert.deepEqual(f.store.sessions().map((s) => s.user), [active]);
  assert.deepEqual({ ...f.store.session(active, 'oc_' + active) }, { context: '原摘要', time: now });
  assert.equal(f.store.privateAnchor(active)?.anchor, 'om_original');
  assert.equal(f.store.privateAnchor(pending), undefined);
  assert.throws(() => f.control.watch(pending, 'oc_' + pending, 0, () => {}));
  f.control.resume();
  const next = f.message(pending, '新问题');
  await f.control.receive(next);
  assert.deepEqual(asked, ['新问题']);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /已回答/);
  assert.doesNotMatch(f.sent[0]!.text, /管理员可实时查看/);
  assert.equal(await f.send(active, '继续原话题'), '已回答');
  f.control.stop();
  const reopened = new Store(join(f.dir, 'control.sqlite'), f.cfg.tenant);
  try {
    assert.equal(reopened.privateAnchor(pending)?.anchor, next.id);
    assert.equal(reopened.session(pending, next.chat)?.context, '');
    assert.equal(reopened.session(active, 'oc_' + active)?.context, '原摘要');
  } finally { reopened.close(); }
});

test('verified mentions in selected groups need no DM permission or private anchor', async (t) => {
  const asked: string[] = [];
  const f = fixture(t, async (_c, turn) => {
    assert.equal(turn.purpose, 'group');
    assert.deepEqual(turn.history.map((h) => h.text).filter((text) => text.includes('群内问题')), []);
    assert.equal(turn.context, '');
    asked.push(turn.message);
    return '答';
  });
  f.control.resume();
  const u = 'ou_a';
  await f.send(u, '群内问题', { direct: false, chat: 'oc_group', mentioned: false });
  await f.send(u, '群内问题', { direct: false, chat: 'oc_wrong', mentioned: true });
  assert.deepEqual(asked, []);
  await f.send(u, '群内问题', { direct: false, chat: 'oc_group', mentioned: true });
  assert.deepEqual(asked, ['群内问题']);
  assert.equal(f.sent.at(-1)!.message.chat, 'oc_group');
  assert.deepEqual(f.store.sessions(), []);
});
