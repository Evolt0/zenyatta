import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Incoming, RunPi } from '../src/contracts.ts';
import type { ResearchContext, WorkflowPort } from '../src/developer-contracts.ts';
import { makeResearch } from '../src/research.ts';

const targets = { alpha: { repo: 'example/alpha', ref: 'main' }, beta: { repo: 'example/beta', ref: 'stable' } };
const diff = '--- a/src/format.ts\n+++ b/src/format.ts\n@@ -1 +1 @@\n-export const format = 1;\n+export const format = 2;\n';
const success = 'https://github.com/Example/Alpha/pull/23'; // GitHub uses its canonical repository casing.
const image = { mimeType: 'image/png', data: 'aWNvbg==' };
const actor: Incoming = { user: 'alice', chat: 'dm-a', tenant: 'org', id: 'm1', text: '/fix 展示错误', direct: true, human: true, time: 1 };
function fixture(t: TestContext, path = ':memory:', workflow?: WorkflowPort) {
  const cards: { id: string; text: string }[] = [], replies: string[] = [], reads: string[] = [], evidence: string[] = [];
  let runs = 0;
  const service = makeResearch(path, targets, { async run(...args) {
    runs++; assert.deepEqual(args[0], targets.alpha); assert.equal(args[2], diff);
    return workflow ? workflow.run(...args) : success;
  } });
  t.after(() => service.close());
  const grants = [{ folder: 'alpha', external: 0, label: 'Alpha' }];
  const runPi: RunPi = async (_config, turn, signal, call) => {
    if (turn.purpose === 'triage') return '显示异常。核对 src/format.ts 中的格式常量。';
    assert.equal(turn.purpose, 'patch'); assert.ok(!turn.images?.length);
    await call('read_file', { project: 'alpha', path: 'src/format.ts' }, signal);
    await call('submit_patch', { patch: diff }, signal);
    return '普通文本不是工作流回执';
  };
  const context = (text: string, message: Partial<Incoming> = {}, overrides: Partial<ResearchContext> = {}): ResearchContext => {
    const m = { ...actor, text, ...message };
    return { message: m, original: m, signal: new AbortController().signal, config: { local: true, apiKey: '', baseUrl: '', model: 'test' },
      zone: 'UTC', projects: grants, runPi, guard() {},
      media: { async listen() { throw Error('not the listener'); }, async card() { throw Error('must use private card route'); },
        async evidence(original) { evidence.push(original.id); return { text: '引用：格式异常', images: [image] }; } },
      async tool(name, args) { reads.push(`${args.project}:${name}`); return 'src/format.ts:1: export const format = 1;'; },
      async card(id, body) { cards.push({ id, text: body }); }, async reply(body) { replies.push(body); }, ...overrides };
  };
  return { service, context, cards, replies, reads, evidence, runs: () => runs };
}

test('a routed screenshot uses the original evidence and private card; tool authority never extends to sibling grants', async t => {
  const f = fixture(t);
  const original = { ...actor, id: 'group-message', chat: 'group', direct: false, mentioned: true, text: '/fix alpha', imageKey: 'img' };
  const grants = [{ folder: 'alpha', external: 0, label: '' }, { folder: 'beta', external: 1, label: '' }];
  await f.service.fix(f.context('/fix alpha', {}, { original, projects: grants, runPi: async (_cfg, turn, sig, call) => {
    assert.equal(turn.purpose, 'triage'); assert.deepEqual(turn.images, [image]); assert.match(turn.message, /引用：格式异常/);
    for (const name of ['submit_patch', 'find_docs', 'read_doc', 'list_projects'] as const) await assert.rejects(call(name, {}, sig), /只读范围/);
    await assert.rejects(call('read_file', { project: 'beta', path: 'hidden' }, sig), /只读范围/);
    return '仅调整格式常量';
  } }));
  assert.deepEqual(f.evidence, ['group-message']); assert.deepEqual(f.reads, []);
  const card = f.cards[0]!; assert.match(card.text, /example\/alpha@main/); assert.match(card.text, /外部 GitHub Actions/);
  assert.doesNotMatch(card.text, /aWNvbg|引用：格式异常/);
  // No effect from an action in the group, another DM, user or tenant, even with the valid opaque ID.
  const confirm = `/fix 确认 ${card.id}`;
  const button = { fixAction: { id: card.id, confirm: true } };
  for (const wrong of [{ user: 'bob' }, { tenant: 'other' }, { chat: 'dm-b' }]) await f.service.fix(f.context('', { ...wrong, ...button }));
  await f.service.fix(f.context(confirm, {}, { original: { ...original, text: confirm } }));
  await f.service.fix(f.context(confirm, {}, { projects: [] }));
  assert.equal(f.runs(), 0); assert.deepEqual(f.reads, []);
  await Promise.all([f.service.fix(f.context('', button)), f.service.fix(f.context(confirm))]);
  assert.equal(f.runs(), 1); assert.deepEqual(f.reads, ['alpha:read_file']); assert.ok(f.replies.some(r => r.includes(success)));
  await f.service.fix(f.context('/fix 状态', { user: 'bob' })); assert.ok(!f.replies.at(-1)!.includes(card.id));
});

test('ambiguous and explicitly ineligible projects refuse before fetching evidence, including cloud-only restrictions', async t => {
  const f = fixture(t);
  const cloud = { local: false, model: 'cloud', baseUrl: '', apiKey: '' };
  const two = [{ folder: 'alpha', label: '', external: 0 }, { folder: 'beta', label: '', external: 1 }];
  await f.service.fix(f.context('/fix 报错', {}, { projects: two })); assert.match(f.replies.at(-1)!, /请指定项目/);
  await f.service.fix(f.context('/fix 报错', {}, { projects: two, config: cloud })); assert.match(f.replies.at(-1)!, /请指定项目/);
  await f.service.fix(f.context('/fix alpha 报错', {}, { config: cloud, projects: two }));
  await f.service.fix(f.context('/fix beta 报错'));
  await f.service.fix(f.context('/fix 报错', {}, { config: cloud }));
  await f.service.fix(f.context('/fix local 报错', {}, { projects: [...two, { folder: 'local', label: '', external: 1 }] }));
  assert.equal(f.evidence.length, 0); assert.equal(f.cards.length, 0);
  await f.service.fix(f.context('/fix beta 报错', {}, { projects: two, config: cloud })); assert.match(f.cards[0]!.text, /example\/beta@stable/);
});

test('expired, cancelled, revoked and previously claimed cards do not authorize later work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const f = fixture(t);
  for (let i = 0; i < 3; i++) await f.service.fix(f.context('/fix 描述'));
  const [expired, cancelled, revoked] = f.cards;
  await f.service.fix(f.context(`/fix 取消 ${cancelled!.id}`));
  await f.service.fix(f.context(`/fix 确认 ${cancelled!.id}`));
  t.mock.timers.tick(15 * 60_000);
  await f.service.fix(f.context(`/fix 确认 ${expired!.id}`));
  assert.equal(f.runs(), 0);
  await f.service.fix(f.context('/fix 描述')); const fresh = f.cards.at(-1)!;
  f.service.invalidate('alice');
  for (const id of [revoked!.id, fresh.id]) await f.service.fix(f.context(`/fix 确认 ${id}`));
  assert.equal(f.runs(), 0); assert.deepEqual(f.reads, []);
});

test('interruption after dispatch leaves a scoped reconciliation record across restart, with no replay or late delivery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zen-fix-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'fix.sqlite');
  const events = new EventEmitter(), entered = once(events, 'started');
  const f = fixture(t, path, { async run() { events.emit('started'); await once(events, 'resume'); return success; } });
  await f.service.fix(f.context('/fix 描述')); const id = f.cards[0]!.id;
  const interrupted = f.service.fix(f.context(`/fix 确认 ${id}`)); await entered;
  f.service.close(); events.emit('resume'); await assert.rejects(interrupted);
  assert.ok(!f.replies.some(r => r.includes(success)));
  const next = fixture(t, path);
  await next.service.fix(next.context(`/fix 状态 ${id}`)); assert.match(next.replies.at(-1)!, /人工核对/);
  assert.ok(next.replies.at(-1)!.includes(id)); assert.match(next.replies.at(-1)!, /example\/alpha@main/);
  await next.service.fix(next.context(`/fix 确认 ${id}`)); assert.equal(next.runs(), 0);
});

test('patch submission requires fresh in-scope source evidence and enforces bytes, not UTF-16 length', async t => {
  const f = fixture(t);
  for (const scenario of ['text-only', 'no-read', 'wrong-project', 'over-bytes']) {
    await f.service.fix(f.context('/fix 描述')); const id = f.cards.at(-1)!.id;
    await f.service.fix(f.context(`/fix 确认 ${id}`, {}, { runPi: async (_cfg, _turn, sig, call) => {
      if (scenario === 'text-only') return `已成功：${success}`;
      if (scenario !== 'no-read') await call('read_file', { project: scenario === 'wrong-project' ? 'beta' : 'alpha', path: 'src/format.ts' }, sig);
      await call('submit_patch', { patch: scenario === 'over-bytes' ? '界'.repeat(17_000) : diff }, sig); return '';
    } }));
    assert.match(f.replies.at(-1)!, /未派发/); assert.ok(!f.replies.at(-1)!.includes(success));
  }
  assert.equal(f.runs(), 0);
});

test('invalid remote receipts never become success; revocation between evidence and triage stops the turn', async t => {
  const f = fixture(t, ':memory:', { async run() { return 'https://github.com/other/repo/pull/23'; } });
  await f.service.fix(f.context('/fix 描述'));
  await f.service.fix(f.context(`/fix 确认 ${f.cards[0]!.id}`));
  assert.match(f.replies.at(-1)!, /人工核对/); assert.ok(!f.replies.at(-1)!.includes('other/repo'));
  const prior = [...f.replies]; const c = f.context('/fix 描述');
  c.media.evidence = async () => { f.service.invalidate('alice'); return { text: 'quote', images: [] }; };
  let calls = 0; c.runPi = async () => { calls++; return 'no'; };
  await assert.rejects(f.service.fix(c)); assert.equal(calls, 0); assert.deepEqual(f.replies, prior); assert.equal(f.cards.length, 1);
});

test('full pending quota refuses before inference; cancellation frees a slot without exposing another user’s cards', async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) await f.service.fix(f.context('/fix 修正格式'));
  assert.equal(f.evidence.length, 4); assert.equal(f.cards.length, 4); assert.match(f.replies.at(-1)!, /队列已满/);
  await f.service.fix(f.context(`/fix 取消 ${f.cards[0]!.id}`, { user: 'bob' }));
  await f.service.fix(f.context('/fix 修正格式')); assert.equal(f.evidence.length, 4);
  await f.service.fix(f.context(`/fix 取消 ${f.cards[0]!.id}`));
  await f.service.fix(f.context('/fix 修正格式')); assert.equal(f.cards.length, 5);
});

test('an image-only request works without text, but an image echoed as a model summary never becomes a private card', async t => {
  const f = fixture(t);
  await f.service.fix(f.context('', { imageKey: 'img' })); assert.equal(f.cards.length, 1);
  await f.service.fix(f.context('', { imageKey: 'img' }, { runPi: async () => `附件原文 ${image.data}` }));
  assert.equal(f.cards.length, 1); assert.match(f.replies.at(-1)!, /安全保存/);
});
