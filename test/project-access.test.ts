import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixture.ts';

test('grants are per user, cloud use is separate, revoking clears model context and pending output', async (t) => {
  const seen: string[][] = [];
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture(t, async (_c, turn, s, call) => {
    seen.push(turn.history.map((h) => h.text));
    if (turn.message === '回忆') return '新对话';
    const output = await call('read_file', { project: 'orders', path: 'entry.ts' }, s);
    if (turn.message === '慢读') {
      started.resolve();
      await release.promise;
    }
    return output;
  });
  mkdirSync(join(f.root, 'orders'));
  writeFileSync(join(f.root, 'orders', 'entry.ts'), 'ordersEntry');
  f.control.resume();
  const a = 'ou_a',
    b = 'ou_b';
  f.allow(a);
  f.allow(b);
  const rule = { folder: 'orders', label: '订单', enabled: true, external: false, users: [a] };
  await f.control.setProject(rule);
  assert.match(await f.send(a, '入口'), /ordersEntry/);
  assert.doesNotMatch(await f.send(b, '入口'), /ordersEntry/);
  f.cfg.model.local = false;
  assert.doesNotMatch(await f.send(a, '入口'), /ordersEntry/);
  f.cfg.model.local = true;
  const pending = f.send(a, '慢读');
  await started.promise;
  const before = f.sent.length;
  await f.control.setProject({ ...rule, users: [] });
  release.resolve();
  await pending;
  assert.equal(f.sent.length, before);
  await f.send(a, '回忆');
  assert.deepEqual(seen.at(-1), []);
  assert.equal(readFileSync(join(f.root, 'orders', 'entry.ts'), 'utf8'), 'ordersEntry');
});
