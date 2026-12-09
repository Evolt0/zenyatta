import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { cliJSON, FeishuCLIError } from '../src/feishu.ts';
import { withMessageRequest } from '../src/requests.ts';

const sentinel = 'trace-fixture-private-value';
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), sentinel));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'synthetic.cjs');
  await writeFile(bin, `#!${process.execPath}\nconst input = JSON.parse(process.argv.at(-1));
if (input.mode === 'success') console.log(JSON.stringify({ok:true, data:input.private}));
else if (input.mode === 'invalid') console.log(input.private);
else if (input.mode === 'hang') setInterval(() => {}, 1000);
else {
  const {type,subtype,code} = input;
  process.stderr.write(JSON.stringify({ok:false,error:{type,subtype,code,message:input.private,hint:input.private,
    missing_scopes:[input.private],log_id:input.private,details:input.mode === 'overflow' ? 'x'.repeat(32000) : ''}}));
  process.exitCode = 1;
}`, { mode: 0o700 });
  const log: string[] = [];
  t.mock.method(console, 'info', (s: string) => log.push(s));
  const cfg = { tenant: sentinel, bin, credentials: home, zone: 'UTC' };
  return { log, call: (args: string[], input: object, signal = new AbortController().signal, timeout = 3000) =>
    cliJSON(cfg, home, [...args, JSON.stringify({ ...input, private: sentinel })], signal, { stdin: sentinel, timeout }) };
}

test('concurrent admitted messages keep distinct IDs through asynchronous Feishu calls', async t => {
  const { call, log } = await fixture(t);
  const gate = Promise.withResolvers<void>();
  const dm = withMessageRequest('dm', async () => {
    await gate.promise;
    return call(['api', 'GET', `/open-apis/im/v1/chats/oc_${sentinel}/members`], { mode: 'success' });
  });
  const card = withMessageRequest('card', async () => {
    gate.resolve();
    return call(['im', '+messages-reply', '--message-id', `om_${sentinel}`], { type: 'authorization', subtype: 'missing_scope', code: 99991679 });
  });
  const [value] = await Promise.all([dm, assert.rejects(card, (err: unknown) =>
    err instanceof FeishuCLIError && err.kind === 'permission' && err.upstreamCode === 99991679 && !err.message.includes(sentinel))]);
  assert.deepEqual(value, { ok: true, data: sentinel });
  const events = log.map(s => JSON.parse(s));
  const ids = events.filter(v => v.event === 'message_start').map(v => v.requestId);
  assert.equal(new Set(ids).size, 2);
  for (const [index, op, outcome] of [[0, 'directory.members', 'ok'], [1, 'im.reply', 'error']] as const) {
    const group = events.filter(v => v.requestId === ids[index]);
    assert.deepEqual(group.map(v => v.event), ['message_start', 'feishu_start', 'feishu_end', 'message_end']);
    assert.equal(group[1].op, op);
    assert.deepEqual(group[2], { event: 'feishu_end', requestId: ids[index], durationMs: group[2].durationMs, op, outcome,
      ...(outcome === 'error' && { cause: 'permission', upstreamCode: 99991679 }) });
    assert.ok(Number.isInteger(group[2].durationMs) && group[2].durationMs >= 0);
    assert.equal(group[3].outcome, outcome);
  }
  assert.ok(!log.join('\n').includes(sentinel));
});

test('only stable CLI envelope categories and numeric codes survive failures, cancellation and timeout', async t => {
  const { call, log } = await fixture(t);
  for (const [input, kind, code] of [
    [{ type: 'authentication', code: 123 }, 'auth', 123],
    [{ type: 'network', subtype: 'dns' }, 'network', undefined],
    [{ type: 'network', subtype: 'timeout' }, 'timeout', undefined],
    [{ type: 'api', subtype: 'rate_limit' }, 'rate_limit', undefined],
    [{ type: sentinel, subtype: sentinel, code: sentinel }, 'upstream', undefined],
    [{ mode: 'overflow', type: 'authorization', code: 123 }, 'upstream', undefined],
    [{ mode: 'invalid' }, 'upstream', undefined],
    [{ mode: 'hang' }, 'timeout', undefined],
  ] as const) {
    const work = call([sentinel], input, undefined, 'mode' in input && input.mode === 'hang' ? 10 : 3000);
    await assert.rejects(work, (e: unknown) => e instanceof FeishuCLIError && e.kind === kind && e.upstreamCode === code && !e.message.includes(sentinel));
    const end = JSON.parse(log.at(-1)!);
    assert.equal(end.op, 'other'); assert.equal(end.outcome, 'error'); assert.equal(end.cause, kind); assert.equal(end.upstreamCode, code);
  }
  const controller = new AbortController();
  const cancelled = call([sentinel], { mode: 'hang' }, controller.signal);
  controller.abort(new Error(sentinel));
  await assert.rejects(cancelled, (e: unknown) => e instanceof FeishuCLIError && e.kind === 'cancelled' && e.message === '飞书操作已停止。');
  assert.equal(JSON.parse(log.at(-1)!).cause, 'cancelled');
  assert.ok(!log.join('\n').includes(sentinel));
});
