import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixture.ts';

test('enabled projects are shared by admitted users and groups subject to model opt-in', async (t) => {
  const seen: { purpose?: string; message: string; history: string[] }[] = [];
  const f = fixture(t, async (_c, turn, s, call) => {
    seen.push({ purpose: turn.purpose, message: turn.message, history: turn.history.map((h) => h.text) });
    if (turn.message === '慢读') {
      const output = await call('read_file', { project: 'orders', path: 'entry.ts' }, s);
      return output;
    }
    if (turn.purpose === 'group') {
      const list = await call('list_projects', {}, s);
      if (!list.includes('orders')) return '没有可查询的项目';
      return call('read_file', { project: 'orders', path: 'entry.ts' }, s);
    }
    return call('read_file', { project: 'orders', path: 'entry.ts' }, s);
  });
  mkdirSync(join(f.root, 'orders'));
  writeFileSync(join(f.root, 'orders', 'entry.ts'), 'ordersEntry');
  f.control.resume();
  const a = 'ou_a',
    b = 'ou_b';
  f.allow(a);
  f.allow(b);
  const rule = { folder: 'orders', label: '订单', enabled: true, external: false };
  await f.control.setProject(rule);
  // No per-user grants: both admitted users read the enabled project.
  assert.match(await f.send(a, '入口'), /ordersEntry/);
  assert.match(await f.send(b, '入口'), /ordersEntry/);
  // Cloud model without the project's external opt-in: DM reads stay closed.
  f.cfg.model.local = false;
  assert.doesNotMatch(await f.send(a, '入口'), /ordersEntry/);
  f.cfg.model.local = true;
  // Group members need no DM admission at all.
  const groupReply = await f.send('ou_public', '入口在哪', { direct: false, chat: 'oc_group', mentioned: true });
  assert.match(groupReply, /ordersEntry/);
  assert.match(groupReply, /orders\/entry\.ts:1/);
  assert.ok(f.store.sessions().every((s) => s.user !== 'ou_public'));
  // Revoking in-flight read: disabling the project cancels the pending DM output.
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const original = f.cfg.runPi;
  f.cfg.runPi = async (config, turn, signal, call) => {
    if (turn.message !== '慢读') return original(config, turn, signal, call);
    const output = await call('read_file', { project: 'orders', path: 'entry.ts' }, signal);
    started.resolve();
    await release.promise;
    return output;
  };
  const pending = f.send(a, '慢读');
  await started.promise;
  const before = f.sent.length;
  await f.control.setProject({ ...rule, enabled: false });
  release.resolve();
  await pending;
  assert.equal(f.sent.length, before);
  // Disabled projects disappear from group answers too.
  const closed = await f.send('ou_public', '再看入口', { direct: false, chat: 'oc_group', mentioned: true });
  assert.match(closed, /没有可查询的项目/);
});

test('cloud groups cannot list or read local-only projects, or replay them after revocation', async t => {
  const group = { direct: false, chat: 'oc_group', mentioned: true };
  const pending = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = fixture(t, async (_config, turn, signal, call) => {
    if (turn.message === '读取') return call('read_file', { project: 'demo', path: 'entry.ts' }, signal);
    if (turn.message === '暂缓') {
      pending.resolve();
      await release.promise;
      return '旧授权下的答复';
    }
    const list = await call('list_projects', {}, signal);
    const read = await call('read_file', { project: 'demo', path: 'entry.ts' }, signal).catch(() => '拒绝读取');
    return JSON.stringify([turn.projects, turn.history, list, read]);
  });
  mkdirSync(join(f.root, 'demo'));
  writeFileSync(join(f.root, 'demo', 'entry.ts'), 'localOnlyValue');
  f.cfg.model.local = false;
  f.control.resume();
  const project = { folder: 'demo', label: '本地项目', enabled: true, external: true };
  await f.control.setProject(project);
  assert.match(await f.send('ou_public', '读取', group), /localOnlyValue/);
  const inflight = f.send('ou_public', '暂缓', group);
  await pending.promise;
  await f.control.setProject({ ...project, external: false });
  release.resolve();
  await inflight;
  assert.ok(!f.sent.some(item => item.text.includes('旧授权下的答复')));
  const answer = await f.send('ou_public', '再查', group);
  assert.match(answer, /拒绝读取/);
  assert.doesNotMatch(answer, /demo|本地项目|localOnlyValue/);
});

test('group answers share per-chat memory across members without touching DM context', async (t) => {
  const turns: { message: string; history: { role: string; text: string }[]; context: string }[] = [];
  const f = fixture(t, async (_c, turn) => {
    turns.push({ message: turn.message, history: turn.history, context: turn.context });
    return `答:${turn.message}`;
  });
  f.control.resume();
  f.allow('ou_member');
  f.control.setGroupPolicy({ mode: 'selected', chats: [{ id: 'oc_group', name: '测试群' }, { id: 'oc_other', name: '另一个群' }] });
  await f.send('ou_member', '单聊秘密问题');
  await f.send('ou_a', '第一问', { direct: false, chat: 'oc_group', mentioned: true });
  await f.send('ou_b', '第二问', { direct: false, chat: 'oc_group', mentioned: true });
  const last = turns.at(-1)!;
  assert.equal(last.context, '');
  assert.deepEqual(last.history, [
    { role: 'user', text: '第一问' },
    { role: 'assistant', text: '答:第一问' },
  ]);
  // A different group starts with no memory of the first one.
  await f.send('ou_a', '别的群', { direct: false, chat: 'oc_other', mentioned: true });
  assert.deepEqual(turns.at(-1)!.history, []);
});