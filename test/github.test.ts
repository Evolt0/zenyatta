import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorkflow } from '../src/github.ts';

const target = { repo: 'team/project', ref: 'main' };
const id = 'e82d0372-b9f4-46f5-b913-e236f574feed';
const patch = '--- a/src/message.txt\n+++ b/src/message.txt\n@@ -1 +1 @@\n-before\n+after\n';
const digest = createHash('sha256').update(patch).digest('hex');
const parent = 'a'.repeat(40), head = 'b'.repeat(40);
const branch = `zenyatta/fix-${id}`;
const url = 'https://github.com/team/project/pull/19';
const workflow = { id: 4, path: '.github/workflows/zenyatta-fix.yml', state: 'active' };

function api(t: TestContext, variant: 'success' | 'wrong-fork' | 'wrong-run' | 'failed' | 'lost' | 'stop' | 'moved-head' | 'unprotected') {
  const ctl = new AbortController();
  const writes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, options: RequestInit) => {
    const endpoint = new URL(input);
    assert.equal(endpoint.origin, 'https://api.github.com');
    assert.ok(endpoint.pathname === '/repos/team/project' || endpoint.pathname.startsWith('/repos/team/project/'));
    assert.equal(options.redirect, 'error');
    const path = endpoint.pathname.slice('/repos/team/project'.length);
    if (options.method !== 'GET') writes.push(path);
    switch (path) {
      case '': return Response.json({ id: 11, full_name: target.repo, default_branch: 'main' });
      case '/branches/main': return Response.json({ protected: variant !== 'unprotected', name: 'main' });
      case '/actions/workflows/zenyatta-fix.yml': return Response.json(workflow);
      case '/actions/workflows/4/dispatches':
        assert.deepEqual(JSON.parse(String(options.body)), { ref: 'main', inputs: { request_id: id, patch } });
        if (variant === 'lost') throw Error('Response connection lost');
        if (variant === 'stop') ctl.abort();
        return Response.json({ workflow_run_id: 25, run_url: 'https://api.github.com/repos/team/project/actions/runs/25' });
      case '/actions/runs/25': return Response.json({ id: 25, repository: { id: 11 }, path: workflow.path, workflow_id: 4,
        head_branch: 'main', head_sha: parent, run_attempt: 1, event: 'workflow_dispatch', display_title: variant === 'wrong-run' ? 'different run' : `Zenyatta fix ${id}`,
        status: 'completed', conclusion: variant === 'failed' ? 'failure' : 'success' });
      case '/actions/runs/25/cancel': return new Response(null, { status: 202 });
      case '/actions/runs/25/attempts/1/jobs': return Response.json({ jobs: [{ run_id: 25, head_sha: parent, conclusion: 'success',
        steps: [{name: `Publish tested commit ${variant === 'moved-head' ? 'c'.repeat(40) : head}`, conclusion: 'success'}] }] });
      case '/pulls':
        assert.equal(endpoint.searchParams.get('head'), `team:${branch}`);
        assert.equal(endpoint.searchParams.get('base'), 'main');
        return Response.json([{ number: 19, state: 'open', html_url: url, user: { login: 'github-actions[bot]' },
          head: { ref: branch, repo: { id: variant === 'wrong-fork' ? 444 : 11 }, sha: head }, base: { ref: 'main', repo: { id: 11 } } }]);
      case `/git/commits/${head}`: return Response.json({ sha: head, parents: [{ sha: parent }], message: `Zenyatta fix ${id}\n\nPatch-SHA256: ${digest}\n` });
      default: throw Error('Unexpected endpoint');
    }
  });
  return { run: () => makeWorkflow('test-only').run(target, id, patch, ctl.signal), writes };
}

test('returns only the verified open PR for the dispatched, passing commit', async t => {
  const { run, writes } = api(t, 'success');
  assert.equal(await run(), url);
  assert.deepEqual(writes, ['/actions/workflows/4/dispatches']);
});
for (const [variant, reason] of [['failed', /did not pass/], ['wrong-run', /unknown/], ['wrong-fork', /identity mismatch/], ['moved-head', /no longer points/], ['lost', /unknown/]] as const) {
  test(`withholds PR receipt on ${variant}; never replays dispatch`, async t => {
    const { run, writes } = api(t, variant);
    await assert.rejects(run, reason);
    assert.deepEqual(writes, ['/actions/workflows/4/dispatches']);
  });
}
test('stop racing an accepted dispatch requests cancellation, not a second run', async t => {
  const { run, writes } = api(t, 'stop');
  await assert.rejects(run, /unknown/);
  assert.deepEqual(writes, ['/actions/workflows/4/dispatches', '/actions/runs/25/cancel']);
});
test('unprotected default branch is never dispatched', async t => {
  const { run, writes } = api(t, 'unprotected');
  await assert.rejects(run, /protected/);
  assert.deepEqual(writes, []);
});
test('rejects traversal, hidden files, malformed hunks, oversized UTF-8, and ambiguous targets before sending data', async t => {
  const net = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network'); });
  const port = makeWorkflow('test-only'), signal = new AbortController().signal;
  for (const text of [patch.replaceAll('src/message.txt','src/../other'), patch.replaceAll('src/message.txt','.github/workflows/run.yml'), patch.replace('-before\n',''), patch.replace('after','字'.repeat(17000)), patch + 'rename from old\nrename to new\n']) {
    await assert.rejects(port.run(target,id,text,signal), /unified diff/);
  }
  await assert.rejects(port.run({repo:'org/..',ref:'main'},id,patch,signal), /configuration/);
  assert.equal(net.mock.callCount(), 0);
});

// Exercise the shipped shell steps, not a second implementation of their Git or Docker behavior.
const template = readFileSync(new URL('../ops/zenyatta-fix.yml', import.meta.url), 'utf8');
function step(name: string) {
  const start = template.indexOf(`      - name: ${name}`);
  assert.notEqual(start, -1);
  const body = /\n        run: \|\n((?:          [^\n]*\n)+)/.exec(template.slice(start));
  assert.ok(body);
  return body[1].replace(/^          /gm, '');
}
function checkout(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'zenyatta-workflow-'));
  t.after(() => rmSync(temp, { force: true, recursive: true }));
  const work = join(temp, 'repo');
  mkdirSync(join(work, 'src'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: temp, GIT_CONFIG_NOSYSTEM:'1', GITHUB_WORKSPACE:work, RUNNER_TEMP:temp,
    GITHUB_EVENT_PATH:join(temp,'event.json'), GITHUB_OUTPUT:join(temp,'outputs'), PATCH_ROOT:'src', GITHUB_SHA:'' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio:['ignore','pipe','pipe'] });
  git('init','-q');
  writeFileSync(join(work,'src/message.txt'), 'before\n');
  git('add','--','src/message.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@invalid.example','commit','-qm','base');
  env.GITHUB_SHA = git('rev-parse','HEAD').trim();
  const stage = (text: string) => {
    writeFileSync(env.GITHUB_EVENT_PATH,JSON.stringify({inputs:{request_id:id,patch:text}}));
    execFileSync('bash',['-c',step('Stage only regular source-file changes')], {env, stdio:'pipe'});
    return readFileSync(env.GITHUB_OUTPUT,'utf8').trim().split('=').at(-1)!;
  };
  return { env, git, stage, work };
}
test('runner stages the reviewed diff in a candidate commit without touching the original checkout', t => {
  const {stage,git,work} = checkout(t);
  const candidate = stage(patch);
  assert.equal(git('show',`${candidate}:src/message.txt`),'after\n');
  assert.equal(git('show','-s','--format=%B',candidate).trimEnd(),`Zenyatta fix ${id}\n\nPatch-SHA256: ${digest}`);
  assert.equal(git('diff-tree','--no-commit-id','--name-only','-r',candidate),'src/message.txt\n');
  assert.equal(readFileSync(join(work,'src/message.txt'),'utf8'),'before\n');
  assert.equal(git('diff','--cached','--name-only'),'');
});
test('runner independently rejects out-of-root files and symlinks even on direct dispatch', t => {
  const {stage} = checkout(t);
  const create = '--- /dev/null\n+++ b/.github/workflows/other.yml\n@@ -0,0 +1 @@\n+bad\n';
  assert.throws(() => stage(create));
  assert.throws(() => stage('diff --git a/src/link b/src/link\nnew file mode 120000\n--- /dev/null\n+++ b/src/link\n@@ -0,0 +1 @@\n+somewhere\n\\ No newline at end of file\n'));
});
const image = process.env.ZENYATTA_TEST_CI_IMAGE;
test('offline container gets only a disposable source copy, never checkout, environment, or build mutations', {skip: !image && 'Requires a local disposable Linux Docker host with ZENYATTA_TEST_CI_IMAGE preloaded'}, t => {
  assert.ok(image && /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image));
  const {env,stage,work} = checkout(t);
  // Require the exact digest locally. Do not let a test depend on registry access.
  execFileSync('docker',['image','inspect',image],{env,stdio:'ignore'});
  execFileSync('bash',['-c',step('Compile and unit-test independent copies offline')],{stdio:'pipe',env:{...env, IMAGE:image, CANDIDATE:stage(patch), GH_TOKEN:'fixture-only',
    COMPILE:'test "$(cat src/message.txt)" = after && echo corrupted > src/message.txt',
    UNIT_TEST:'test "$(cat src/message.txt)" = after && test "$(id -u)" = 65534 && test ! -e .git && test ! -e /var/run/docker.sock && test -z "${GH_TOKEN-}${GITHUB_WORKSPACE-}" && test "$(ls /sys/class/net)" = lo' }});
  assert.equal(readFileSync(join(work,'src/message.txt'),'utf8'),'before\n');
});
