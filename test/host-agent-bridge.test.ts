import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const bridgePath = resolve('ops/host-agent/bridge.mjs');
type Job = {
  id: string;
  owner: string;
  project: string;
  agent: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'timed_out' | 'unknown';
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  timeoutMs: number;
  result: { code: number; durationMs: number } | null;
};
type Output = {
  id: string;
  offset: number;
  nextOffset: number;
  total: number;
  retained: number;
  truncated: boolean;
  done: boolean;
  output: string;
};
class Bridge {
  child: ChildProcess | undefined;
  origin = '';
  logs = '';
  private stopping: Promise<unknown> | undefined;
  readonly dir: string;
  readonly bin: string;
  readonly options: { maxOutput?: number; global?: number; perUser?: number };
  constructor(dir: string, bin: string, options: { maxOutput?: number; global?: number; perUser?: number } = {}) {
    this.dir = dir;
    this.bin = bin;
    this.options = options;
  }

  async start() {
    const port = await freePort();
    const env: Record<string, string> = {};
    for (const key of ['PATH', 'HOME']) if (process.env[key]) env[key] = process.env[key]!;
    env.HOME = this.dir;
    this.child = spawn(process.execPath, [bridgePath], {
      env: {
        ...env,
        ZEN_HOST_AGENT_TOKEN_FILE: join(this.dir, 'token'),
        ZEN_HOST_AGENT_PORT: String(port),
        ZEN_HOST_AGENT_STATE: join(this.dir, 'state'),
        ZEN_HOST_AGENT_PROJECTS: JSON.stringify({ demo: join(this.dir, 'project') }),
        ZEN_HOST_AGENT_SELF_ROOT: this.dir,
        ZEN_HOST_AGENT_MAX_CONCURRENT: String(this.options.global ?? 2),
        ZEN_HOST_AGENT_MAX_CONCURRENT_PER_USER: String(this.options.perUser ?? 1),
        ZEN_HOST_AGENT_MAX_OUTPUT: String(this.options.maxOutput ?? 30_000),
        OMP_BIN: this.bin,
        AGY_BIN: this.bin,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.origin = `http://127.0.0.1:${port}`;
    this.stopping = new Promise((resolveExit, rejectExit) => {
      this.child!.once('error', rejectExit);
      this.child!.once('exit', resolveExit);
    });
    this.child.stdout!.setEncoding('utf8');
    this.child.stderr!.setEncoding('utf8');
    this.child.stdout!.on('data', (value) => { this.logs += value; });
    this.child.stderr!.on('data', (value) => { this.logs += value; });
    try {
      await waitFor(async () => {
        try { return (await this.request('/health')).status === 200; } catch { return false; }
      });
    } catch (error) {
      await this.stop();
      throw new Error(`bridge did not start: ${this.logs}`, { cause: error });
    }
  }

  request(path: string, method = 'GET', body?: unknown, auth = true) {
    return fetch(this.origin + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(auth ? { Authorization: 'Bearer bridge-test-token' } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
  }

  async create(owner = 'alice', agent: 'omp' | 'agy' = 'omp', extra: Record<string, unknown> = {}) {
    const response = await this.request('/jobs', 'POST', { owner, project: 'demo', agent, prompt: 'run test', ...extra });
    if (response.status !== 202) assert.fail(await response.text());
    return await response.json() as Job;
  }

  async job(id: string) {
    const response = await this.request(`/jobs/${id}`);
    assert.equal(response.status, 200);
    return await response.json() as Job;
  }

  async output(id: string, query = '') {
    const response = await this.request(`/jobs/${id}/output${query}`);
    if (response.status !== 200) assert.fail(await response.text());
    return await response.json() as Output;
  }

  async wait(id: string) {
    await waitFor(async () => {
      const job = await this.job(id);
      return !['queued', 'running'].includes(job.state);
    });
    return this.job(id);
  }

  async stop() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const stopped = this.stopping;
    child.kill('SIGKILL');
    await stopped;
    this.child = undefined;
  }

  async restart() {
    await this.stop();
    await this.start();
  }
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return address.port;
}

async function waitFor(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error('condition did not become true');
}

async function fixture(t: TestContext, script: string, options: { maxOutput?: number; global?: number; perUser?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'zen-host-bridge-'));
  mkdirSync(join(dir, 'project'));
  const bin = join(dir, 'fake-agent.mjs');
  writeFileSync(join(dir, 'token'), 'bridge-test-token\n', { mode: 0o600 });
  writeFileSync(bin, `#!${process.execPath}\n${script}`);
  chmodSync(bin, 0o755);
  const bridge = new Bridge(dir, bin, options);
  await bridge.start();
  t.after(async () => {
    await bridge.stop();
    spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      for (let i = 0; i < 100 && !fs.existsSync(process.argv[1]); i++) {
        try { fs.rmSync(process.argv[1], { recursive: true, force: true }); return; }
        catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'EBUSY') throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
      }
    `, dir], { stdio: 'ignore' });
  });
  return { bridge, dir, bin };
}

test('jobs authenticate, validate, execute and expose list/status/result', async (t) => {
  const { bridge } = await fixture(t, `
    console.log('hello from fake agent');
    console.error('diagnostic');
  `);
  assert.equal((await bridge.request('/jobs', 'GET', undefined, false)).status, 401);
  assert.equal((await bridge.request('/jobs/demo', 'GET', undefined, false)).status, 401);
  assert.equal((await bridge.request('/jobs/demo/output', 'GET', undefined, false)).status, 401);
  assert.equal((await bridge.request('/jobs/demo/cancel', 'POST', undefined, false)).status, 401);
  const created = await bridge.create('alice', 'agy');
  assert.equal(created.state, 'queued');
  assert.equal(created.owner, 'alice');
  assert.equal(created.project, 'demo');
  assert.equal(created.agent, 'agy');
  assert.equal(created.result, null);
  assert.equal(created.startedAt, null);
  const done = await bridge.wait(created.id);
  assert.equal(done.state, 'succeeded');
  assert.deepEqual(done.result?.code, 0);
  assert.ok(done.startedAt && done.finishedAt && done.createdAt <= done.startedAt && done.startedAt <= done.finishedAt);
  assert.equal((await bridge.output(done.id)).output, 'hello from fake agent\ndiagnostic\n');
  const list = await (await bridge.request('/jobs')).json() as { jobs: Job[] };
  assert.deepEqual(list.jobs.map((job) => job.id), [created.id]);
  assert.equal(list.jobs[0]!.state, 'succeeded');
  assert.equal((await bridge.request('/jobs/missing')).status, 404);
  assert.equal((await bridge.request('/jobs', 'POST', { owner: '', project: 'demo', agent: 'omp', prompt: 'x' })).status, 400);
  assert.equal((await bridge.request('/jobs', 'POST', { owner: 'alice', project: 'other', agent: 'omp', prompt: 'x' })).status, 400);
  assert.equal((await bridge.request('/jobs', 'POST', { owner: 'alice', project: 'demo', agent: 'shell', prompt: 'x' })).status, 400);
  assert.equal((await bridge.request('/jobs', 'POST', { owner: 'alice', project: 'demo', agent: 'omp', prompt: '' })).status, 400);
  assert.equal((await bridge.request('/jobs', 'POST', { owner: 'alice', project: 'demo', agent: 'omp', prompt: 'x', timeoutMs: 0 })).status, 400);
  assert.equal((await bridge.request(`/jobs/${created.id}/output?offset=nope`)).status, 400);
  assert.doesNotMatch(bridge.logs, /bridge-test-token|run test/);
});

test('self-development runs in the launcher checkout, never in a requested project path', async t => {
  const { bridge, dir } = await fixture(t, `console.log(process.cwd());`);
  const job = await bridge.create('alice', 'omp', { project: '@self', cwd: join(dir, 'project') });
  assert.equal((await bridge.wait(job.id)).state, 'succeeded');
  assert.equal((await bridge.output(job.id)).output.trim(), realpathSync(dir));
  assert.equal((await bridge.request('/work', 'POST', { project: '@self', agent: 'omp', prompt: 'run' })).status, 400);
});

test('omp job output mirrors live transcript tool activity before the final answer', async (t) => {
  const { bridge } = await fixture(t, `
    import { mkdirSync, appendFileSync } from 'node:fs';
    import { join } from 'node:path';
    const cwd = process.argv[process.argv.indexOf('--cwd') + 1];
    const sessions = join(process.env.HOME, '.omp', 'agent', 'sessions', cwd.replace(/[^A-Za-z0-9]+/g, '-'));
    mkdirSync(sessions, { recursive: true });
    const file = join(sessions, new Date().toISOString().slice(0, 10) + 'T00-00-00-000Z_test.jsonl');
    const entry = (message) => appendFileSync(file, JSON.stringify({ type: 'message', message }) + '\\n');
    entry({ role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: { path: 'src/a.ts:1-20' } }] });
    entry({ role: 'toolResult', toolName: 'read', isError: false, content: [{ type: 'text', text: 'secret file body' }] });
    // Real delays: the bridge polls transcripts on a 2s wall-clock interval in another process.
    await new Promise((r) => setTimeout(r, 2600));
    entry({ role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'go test ./...' } }] });
    entry({ role: 'toolResult', toolName: 'bash', isError: true, content: [{ type: 'text', text: 'boom' }] });
    await new Promise((r) => setTimeout(r, 2600));
    console.log('FINAL ANSWER');
  `);
  const created = await bridge.create('alice', 'omp');
  await waitFor(async () => (await bridge.output(created.id)).output.includes('· read src/a.ts:1-20'));
  const mid = await bridge.output(created.id);
  assert.equal((await bridge.job(created.id)).state, 'running');
  assert.doesNotMatch(mid.output, /secret file body|FINAL ANSWER/);
  const done = await bridge.wait(created.id);
  assert.equal(done.state, 'succeeded');
  const output = (await bridge.output(done.id)).output;
  assert.match(output, /· read src\/a\.ts:1-20/);
  assert.match(output, /· bash go test \.\/\.\.\./);
  assert.match(output, /· bash 失败/);
  assert.match(output, /FINAL ANSWER/);
  assert.doesNotMatch(output, /secret file body|boom/);
  assert.ok(output.indexOf('· read') < output.indexOf('FINAL ANSWER'));
});

test('output pages by character offsets and preserves complete retained output', async (t) => {
  const { bridge } = await fixture(t, `process.stdout.write('0123456789中文xyz\\n')`);
  const job = await bridge.create();
  await bridge.wait(job.id);
  const first = await bridge.output(job.id, '?offset=0&limit=7');
  assert.equal(first.output, '0123456');
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 7);
  assert.equal(first.total, 16);
  assert.equal(first.retained, 16);
  assert.equal(first.done, false);
  const second = await bridge.output(job.id, `?offset=${first.nextOffset}&limit=5`);
  assert.equal(second.output, '789中文');
  const third = await bridge.output(job.id, `?offset=${second.nextOffset}`);
  assert.equal(third.output, 'xyz\n');
  assert.equal(third.nextOffset, third.total);
  assert.equal(third.done, true);
  assert.equal(first.output + second.output + third.output, '0123456789中文xyz\n');
});

test('output is bounded in host state and metadata exposes truncation', async (t) => {
  const { bridge, dir } = await fixture(t, `process.stdout.write('x'.repeat(120))`, { maxOutput: 32 });
  const job = await bridge.create();
  await bridge.wait(job.id);
  const page = await bridge.output(job.id, '?offset=0&limit=1000');
  assert.equal(page.total, 120);
  assert.equal(page.retained, 32);
  assert.equal(page.truncated, true);
  assert.equal(page.offset, 88);
  assert.equal(page.nextOffset, 120);
  assert.equal(page.output, 'x'.repeat(32));
  assert.equal(page.done, true);
  assert.equal(readFileSync(join(dir, 'state', 'jobs', `${job.id}.output`), 'utf8'), 'x'.repeat(32));
  const metadata = JSON.parse(readFileSync(join(dir, 'state', 'jobs', `${job.id}.json`), 'utf8')) as { prompt?: string; outputStart: number; outputEnd: number };
  assert.equal(metadata.prompt, undefined);
  assert.equal(metadata.outputStart, 88);
  assert.equal(metadata.outputEnd, 120);
  await bridge.restart();
  assert.deepEqual(await bridge.output(job.id), page);
});

test('global and per-user limits admit work and process groups cancel idempotently', async (t) => {
  const { bridge, dir } = await fixture(t, `
    import { appendFileSync, existsSync } from 'node:fs';
    import { spawn } from 'node:child_process';
    const args = process.argv.slice(2);
    const id = args.find(value => value.startsWith('-p='))?.slice(3) ?? args.at(-1);
    appendFileSync(process.env.HOME + '/events', 'start:' + id + '\\n');
    if (id === 'a') spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
    process.on('SIGTERM', () => process.exit(143));
    while (!existsSync(process.env.HOME + '/release-' + id)) await new Promise(resolve => setTimeout(resolve, 20));
  `, { global: 2, perUser: 1 });
  const a = await bridge.create('alice', 'omp', { prompt: 'a' });
  const b = await bridge.create('alice', 'omp', { prompt: 'b' });
  const c = await bridge.create('bob', 'omp', { prompt: 'c' });
  const d = await bridge.create('bob', 'omp', { prompt: 'd' });
  await waitFor(() => {
    try { return readFileSync(join(dir, 'events'), 'utf8').trim().split('\n').length === 2; } catch { return false; }
  });
  assert.equal((await bridge.job(a.id)).state, 'running');
  assert.equal((await bridge.job(b.id)).state, 'queued');
  assert.equal((await bridge.job(c.id)).state, 'running');
  assert.equal((await bridge.job(d.id)).state, 'queued');
  assert.equal((await bridge.request(`/jobs/${a.id}/cancel`, 'POST')).status, 200);
  const canceled = await bridge.wait(a.id);
  assert.equal(canceled.state, 'canceled');
  assert.equal(canceled.result?.code, 130);
  const repeated = await (await bridge.request(`/jobs/${a.id}/cancel`, 'POST')).json() as Job;
  assert.equal(repeated.state, 'canceled');
  assert.equal(repeated.finishedAt, canceled.finishedAt);
  await waitFor(async () => (await bridge.job(b.id)).state === 'running');
  assert.equal((await bridge.job(d.id)).state, 'queued');
  writeFileSync(join(dir, 'release-b'), '');
  assert.equal((await bridge.wait(b.id)).state, 'succeeded', JSON.stringify(await bridge.job(b.id)));
  writeFileSync(join(dir, 'release-c'), '');
  assert.equal((await bridge.wait(c.id)).state, 'succeeded');
  await waitFor(async () => (await bridge.job(d.id)).state === 'running');
  writeFileSync(join(dir, 'release-d'), '');
  assert.equal((await bridge.wait(d.id)).state, 'succeeded');
  const events = readFileSync(join(dir, 'events'), 'utf8');
  assert.match(events, /start:a/);
  assert.match(events, /start:b/);
  assert.match(events, /start:c/);
  assert.match(events, /start:d/);
  await bridge.stop();
  const after = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const rows = spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' }).stdout.trim().split('\\n');
    const escaped = JSON.stringify(process.argv[1]);
    const matches = rows.filter(row => row.includes(escaped) && !row.includes('const fs ='));
    fs.writeFileSync(process.argv[2], matches.join('\\n'));
  `, bridge.bin, join(dir, 'leftovers')], { encoding: 'utf8' });
  assert.equal(after.status, 0, after.stderr);
  assert.equal(readFileSync(join(dir, 'leftovers'), 'utf8'), '');
  assert.match(bridge.logs, /job-end/);
  assert.doesNotMatch(bridge.logs, /bridge-test-token|"a"|"b"/);
});

test('timeout and process exit use distinct durable states', async (t) => {
  const { bridge } = await fixture(t, `
    const prompt = process.argv.at(-1);
    if (prompt === 'timeout') setTimeout(() => console.log('late'), 10000);
    else process.exit(7);
  `);
  const failed = await bridge.create('alice', 'omp', { prompt: 'fail' });
  const timedOut = await bridge.create('alice', 'omp', { prompt: 'timeout', timeoutMs: 120 });
  assert.equal((await bridge.wait(failed.id)).state, 'failed');
  assert.equal((await bridge.wait(failed.id)).result?.code, 7);
  const timeout = await bridge.wait(timedOut.id);
  assert.equal(timeout.state, 'timed_out', JSON.stringify({ timeout, output: (await bridge.output(timedOut.id)).output }));
  assert.equal(timeout.result?.code, 124);
});

test('restart persists terminal jobs and marks queued/running jobs unknown without resuming', async (t) => {
  const { bridge, dir } = await fixture(t, `setTimeout(() => {}, 10000)`);
  const running = await bridge.create('alice', 'omp', { prompt: 'sensitive-running-prompt' });
  await waitFor(async () => (await bridge.job(running.id)).state === 'running');
  await bridge.stop();
  const second = new Bridge(dir, bridge.bin);
  await second.start();
  t.after(() => second.stop());
  const unknown = await second.job(running.id);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.result, null);
  assert.ok(unknown.finishedAt);
  assert.equal((await second.request(`/jobs/${unknown.id}/cancel`, 'POST')).status, 200);
  assert.equal((await second.job(unknown.id)).state, 'unknown');
  await second.stop();
  const completed = await new Bridge(dir, bridge.bin);
  await completed.start();
  t.after(() => completed.stop());
  const queued = await completed.create('bob');
  const list = await (await completed.request('/jobs')).json() as { jobs: Job[] };
  assert.equal(list.jobs.length, 2);
  await completed.stop();
  const recovered = new Bridge(dir, bridge.bin);
  await recovered.start();
  t.after(() => recovered.stop());
  assert.equal((await recovered.job(queued.id)).state, 'unknown');
  assert.equal((await recovered.job(running.id)).state, 'unknown');
});

test('new jobs survive client disconnect while legacy /work remains synchronous', async (t) => {
  const { bridge } = await fixture(t, `
    const args = process.argv.slice(2);
    const prompt = args.find(value => value.startsWith('-p='))?.slice(3) ?? args.at(-1);
    if (prompt === 'work') console.log('legacy output');
    else setTimeout(() => console.log('durable output'), 100);
  `);
  const durable = await bridge.create('alice', 'omp', { prompt: 'durable' });
  await fetch(`${bridge.origin}/jobs/${durable.id}`, {
    headers: { Authorization: 'Bearer bridge-test-token' },
    signal: AbortSignal.timeout(1),
  }).then(async response => { await response.arrayBuffer(); }).catch(() => undefined);
  const done = await bridge.wait(durable.id);
  assert.equal(done.state, 'succeeded');
  assert.equal((await bridge.output(done.id)).output, 'durable output\n');
  const legacy = await bridge.request('/work', 'POST', { project: 'demo', agent: 'agy', prompt: 'work', timeoutMs: 1000 });
  assert.equal(legacy.status, 200);
  const legacyResult = await legacy.json() as { ok: boolean; code: number; output: string; durationMs: number };
  assert.equal(legacyResult.ok, true);
  assert.equal(legacyResult.code, 0);
  assert.equal(legacyResult.output, 'legacy output\n', JSON.stringify(legacyResult));
  assert.ok(legacyResult.durationMs >= 0);
});
