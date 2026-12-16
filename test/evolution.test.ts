import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostAgentClient, ReplyMode, WorkJob } from '../src/contracts.ts';
import { fixture } from './fixture.ts';
import { workspaceAdmin } from '../src/modules/workspace/admin.ts';
import { Store } from '../src/store.ts';
import { join } from 'node:path';

const member = 'ou_member';
const other = 'ou_other';
const group = { direct: false, mentioned: true, chat: 'oc_group' };

function confirmation(preview: string) {
  const match = /确认自进化 [a-f0-9]{8}/.exec(preview);
  assert.ok(match, preview);
  return match[0];
}

function setup(t: Parameters<typeof fixture>[0]) {
  const turns: string[] = [];
  const f = fixture(t, async (_config, turn) => { turns.push(turn.message); return '普通回答'; });
  const jobs: Parameters<HostAgentClient['create']>[0][] = [];
  const job: WorkJob = { id: 'dev-1', owner: member, project: '@self', agent: 'omp', state: 'succeeded', createdAt: 1, summary: '' };
  const host: HostAgentClient = {
    enabled: true,
    async create(input) { jobs.push(input); return { ...job, ...input }; },
    async get() { return job; },
    async list() { return [job]; },
    async cancel() { return { ...job, state: 'canceled' }; },
    async logs() { throw new Error('not expected'); },
  };
  f.cfg.hostAgent = host;
  f.control.resume();
  f.allow(member);
  f.allow(other);
  const admin = workspaceAdmin(f.store, host);
  admin.setHostAgentUsers([member]);
  return { ...f, admin, jobs, turns };
}

test('only the authorized human in the original DM can confirm a single code change', async t => {
  const f = setup(t);
  assert.match(await f.send(other, '自进化 新增消息翻译'), /实机代理/);
  assert.match(await f.send(member, '自进化 新增消息翻译', group), /单聊/);
  assert.match(await f.send(member, '/evolve 新增消息翻译', group), /单聊/);
  const preview = await f.send(member, '自进化：新增消息翻译');
  assert.match(preview, /尚未执行[\s\S]*修改源码[\s\S]*新增消息翻译/);
  const confirm = confirmation(preview);
  f.admin.setHostAgentUsers([member, other]);
  assert.match(await f.send(other, confirm), /有效草案/);
  assert.match(await f.send(member, confirm, { chat: 'oc_other_dm' }), /有效草案/);
  assert.match(await f.send(member, confirm, group), /单聊/);
  await f.send(member, confirm, { fixAction: { id: 'not-a-dm', confirm: true } });
  assert.equal(f.jobs.length, 0);
  assert.deepEqual(f.turns, []);
  const sent = await f.send(member, confirm);
  assert.match(sent, /自进化代码任务已提交：dev-1/);
  assert.match(await f.send(member, confirm), /有效草案/);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0]?.owner, member);
  assert.equal(f.jobs[0]?.project, '@self');
  assert.match(f.jobs[0]!.prompt, /新增消息翻译/);
  assert.match(await f.send(member, '/work status dev-1'), /已完成/);
  const history = f.control.history(member, `oc_${member}`, 0, 200);
  assert.ok(history.some(event => event.text.includes('自进化请求已隐藏')));
  assert.doesNotMatch(JSON.stringify(history), /新增消息翻译|dev-1/);
  assert.ok(!JSON.stringify(history).includes(confirm.slice(-8)));
  assert.doesNotMatch(JSON.stringify(f.control.history('', group.chat, 0, 200)), /新增消息翻译|确认自进化/);
  assert.match(await f.send(member, '/work omp @self another'), /用法/);
  assert.equal(f.jobs.length, 1);
});

test('revocation, expiry, replacement, clear, stop and cancellation invalidate the private draft', async t => {
  const f = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const propose = async () => confirmation(await f.send(member, '/evolve agy 新增周报图表'));
  let confirm = await propose();
  f.admin.setHostAgentUsers([]);
  assert.match(await f.send(member, confirm), /实机代理/);
  f.admin.setHostAgentUsers([member]);
  assert.match(await f.send(member, confirm), /有效草案/);
  confirm = await propose();
  t.mock.timers.tick(600_001);
  assert.match(await f.send(member, confirm), /有效草案/);
  confirm = await propose();
  const replacement = await propose();
  assert.match(await f.send(member, confirm), /有效草案/);
  assert.match(await f.send(member, replacement.replace('确认', '取消')), /已取消/);
  assert.match(await f.send(member, replacement), /有效草案/);
  confirm = await propose();
  await f.send(member, '/clear');
  assert.match(await f.send(member, confirm), /有效草案/);
  confirm = await propose();
  f.control.stop();
  await new Promise<void>(resolve => setImmediate(resolve));
  f.control.resume();
  assert.match(await f.send(member, confirm), /有效草案/);
  assert.deepEqual(f.jobs, []);
});

test('Card 2.0 and Markdown affect real reply paths; stale changes cannot overwrite a newer version', async t => {
  const f = setup(t);
  const modes: (ReplyMode | undefined)[] = [];
  const reply = f.feishu.reply;
  f.feishu.reply = async (m, text, signal, mode) => { modes.push(mode); await reply(m, text, signal, mode); };
  f.admin.setHostAgentUsers([member, other]);
  const card = confirmation(await f.send(member, '自进化 让 AI 支持飞书card2.0'));
  const stale = confirmation(await f.send(other, '自进化 Markdown'));
  await f.send(member, '问题', group);
  assert.equal(modes.at(-1), 'auto');
  assert.match(await f.send(member, card), /全局 v1/);
  assert.match(await f.send(other, stale), /未覆盖/);
  await f.send(other, '问题', group);
  assert.equal(modes.at(-1), 'card');
  const markdown = confirmation(await f.send(member, '/evolve markdown'));
  assert.match(await f.send(member, markdown), /全局 v2/);
  await f.send(other, '只有一条回复');
  assert.equal(modes.at(-1), 'markdown');
  assert.equal(f.sent.at(-1)?.text, '普通回答');
  const revert = confirmation(await f.send(member, '自进化 回退'));
  assert.match(await f.send(member, revert), /Card 2.0（全局 v3/);
  assert.deepEqual(f.jobs, []);
  const reopened = new Store(join(f.dir, 'control.sqlite'), f.cfg.tenant);
  try {
    assert.deepEqual({ ...reopened.workspace.replyPolicy() }, { version: 3, mode: 'card' });
  } finally { reopened.close(); }
});

test('a failed preview or uncertain work submission cannot result in a replay', async t => {
  const f = setup(t);
  let failedPreview = '';
  const reply = f.feishu.reply;
  f.feishu.reply = async (_m, text) => { failedPreview = text; throw new Error('undelivered'); };
  await f.send(member, '自进化 支持飞书 Card 2.0');
  f.feishu.reply = reply;
  assert.match(await f.send(member, confirmation(failedPreview)), /有效草案/);
  const confirm = confirmation(await f.send(member, '/evolve agy 增加文件预览'));
  const host = f.cfg.hostAgent!;
  host.create = async input => { f.jobs.push(input); throw new Error('private remote diagnostic'); };
  assert.match(await f.send(member, confirm), /待核对/);
  assert.match(await f.send(member, confirm), /有效草案/);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0]!.agent, 'agy');
});
