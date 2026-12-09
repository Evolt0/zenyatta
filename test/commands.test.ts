import test from 'node:test';
import assert from 'node:assert/strict';
import type { LiveEvent } from '../src/contracts.ts';
import { fixture } from './fixture.ts';

test('help explains live viewing; resets and the two-hour window clear history without closing the DM', async (t) => {
  const lines: string[][] = [];
  const f = fixture(t, async (_c, turn) => {
    lines.push(turn.history.map((x) => x.text));
    return '答复';
  });
  f.control.resume();
  const u = 'ou_a';
  f.allow(u);
  const help = await f.send(u, '/help');
  for (const cmd of ['/ask', '/fix', '/new', '/clear', '/help']) assert.ok(help.includes(cmd));
  assert.equal(help.match(/管理员可实时查看/g)?.length, 1);
  assert.match(help, /配置的模型处理/);
  assert.equal(lines.length, 0);
  for (const cmd of ['/clear', '/new']) {
    await f.send(u, '旧信息');
    await f.send(u, cmd);
    await f.send(u, '新问题');
    assert.deepEqual(lines.at(-1), []);
    assert.equal(f.sent.at(-1)?.text, '答复');
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 7200001 });
  await f.send(u, '过两小时');
  assert.deepEqual(lines.at(-1), []);
  assert.match(await f.send(u, '/help'), /管理员可实时查看/);
});

test('document access codes delivered only in private reply; absent from model, memory and admin stream', async (t) => {
  const outputs: string[] = [];
  const f = fixture(t, async (_c, turn, s, call) => {
    outputs.push(JSON.stringify(turn));
    const data = await call('find_docs', { query: '订单 API' }, s);
    outputs.push(data);
    return '请参见订单 API 指南。';
  });
  f.cfg.knowledge = {
    lookup: () => ({ text: '订单指南 https://team.feishu.cn/docx/Orders', sources: ['orders'] }),
    footers: (ids) =>
      ids.length
        ? { publicText: '来源：订单指南', privateText: '文档访问码：TEST-DOC-CODE' }
        : { publicText: '', privateText: '' },
  };
  f.control.resume();
  const u = 'ou_a';
  f.allow(u);
  const events: LiveEvent[] = [];
  assert.match(await f.send(u, '/ask 订单 API'), /来源：订单指南[\s\S]*TEST-DOC-CODE/);
  t.after(f.control.watch(u, 'oc_' + u, 0, (e) => events.push(e)));
  await f.send(u, '再问');
  assert.ok(!JSON.stringify(events).includes('TEST-DOC-CODE'));
  assert.ok(!outputs.join('').includes('TEST-DOC-CODE'));
  assert.doesNotMatch(outputs.join(''), /管理员可实时查看/);
});

test('a first repair request delivers the notice on the confirmation card, not as a separate message', async (t) => {
  const f = fixture(t, async () => '已定位问题', { targets: { orders: { repo: 'team/orders', ref: 'main' } } });
  const cards: string[] = [];
  f.cfg.media.evidence = async (m) => ({ text: m.text, images: [] });
  f.cfg.media.card = async (_m, _id, body) => { cards.push(body); };
  f.control.resume();
  f.allow('ou_member');
  f.store.setProject({ folder: 'orders', label: '订单', enabled: true, external: false, users: ['ou_member'] });
  await f.send('ou_member', '/fix orders 查询失败');
  assert.equal(f.sent.length, 0);
  assert.equal(cards.length, 1);
  assert.match(cards[0]!, /已定位问题[\s\S]*确认[\s\S]*管理员可实时查看/);
  const status = await f.send('ou_member', '/fix 状态');
  assert.match(status, /待本人确认/);
  assert.doesNotMatch(status, /管理员可实时查看/);
});
