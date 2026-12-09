import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { test, type TestContext } from 'node:test';
import { projectCandidates, projectInventory, runProjectTool } from '../src/projects.ts';
import type { Args } from '../src/contracts.ts';

async function setup(t: TestContext) {
  // A short POSIX temp path also fits macOS's UNIX socket address limit.
  const base = await mkdtemp('/tmp/zen-project-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'mounts'), project = join(root, 'demo');
  await mkdir(project, { recursive: true });
  const run = (tool: Parameters<typeof runProjectTool>[2], args: Args = {}, folder = 'demo') =>
    runProjectTool(root, folder, tool, args, new AbortController().signal);
  return { base, root, project, run };
}

test('candidates are sorted, real direct directories; missing mounts are empty, symlink collections are not', async t => {
  const { base, root, project, run } = await setup(t);
  await Promise.all([
    mkdir(join(root, 'alpha')), mkdir(join(root, '.hidden')), mkdir(join(project, 'sub')),
    writeFile(join(root, 'file'), 'x'), symlink(project, join(root, 'alias')),
    symlink(root, join(base, 'alias')),
  ]);
  assert.deepEqual(await projectCandidates(join(base, 'absent')), []);
  assert.deepEqual(await projectInventory(''), { candidates: [], blockedMounts: [] });
  assert.deepEqual(await projectInventory(join(base, 'absent')), { candidates: [], blockedMounts: [] });
  assert.deepEqual(await projectCandidates(root), ['alpha', 'demo']);
  await assert.rejects(projectCandidates(join(base, 'alias')), /unavailable/);
  for (const folder of ['.hidden', 'alias', 'demo/sub', '../mounts/demo', project, '']) {
    await assert.rejects(run('list_files', {}, folder), /unavailable/);
  }
});

test('traversal, symlink components, hardlinks and special files never expose another project', async t => {
  const { root, project, run } = await setup(t);
  const other = join(root, 'other');
  await mkdir(other);
  await writeFile(join(other, 'plan'), 'other project data');
  await Promise.all([
    symlink(other, join(project, 'jump')), symlink(join(other, 'plan'), join(project, 'link')),
    link(join(other, 'plan'), join(project, 'hard')), writeFile(join(project, 'real'), 'safe'),
  ]);
  const socket = createServer();
  const listening = once(socket, 'listening');
  socket.listen(join(project, 's'));
  await listening;
  t.after(() => socket[Symbol.asyncDispose]());
  await assert.rejects(run('read_file', { path: 's' }), /unavailable/);
  for (const path of ['jump/plan', 'link', 'hard', '../other/plan', '/etc/hosts', 'C:\\dir\\file', 'sub/../real', 'bad\0name', 'missing']) {
    await assert.rejects(run('read_file', { path }), (err: Error) => err.message.includes('unavailable') && !err.message.includes(root));
  }
  await assert.rejects(run('search_files', { path: 'jump', query: 'other' }), /unavailable/);
  assert.equal(await run('list_files'), 'real');
  assert.match(await run('search_files', { query: 'other' }), /^No matching lines/);
});

test('only eligible UTF-8 text is exposed by any operation', async t => {
  const { project, run } = await setup(t);
  const blocked = ['.env', 'id_ed25519', 'vault.PEM', 'credentials.json', 'deployment.p12', 'key-material.txt',
    'settings.json', 'image.bin', 'invalid-utf8', 'large.txt', 'vendor/lib.js', 'build/out', '.git/config'];
  await Promise.all(['vendor', 'build', '.git'].map(dir => mkdir(join(project, dir))));
  await Promise.all(blocked.map(p => writeFile(join(project, p),
    p === 'key-material.txt' ? '-----BEGIN OPENSSH PRIVATE KEY-----\nneedle' :
    p === 'settings.json' ? '{"client_secret":"fixture-value-not-a-real-secret"}' :
    p === 'image.bin' ? 'needle\0' : p === 'invalid-utf8' ? Buffer.from([255]) : p === 'large.txt' ? 'needle'.repeat(60000) : 'needle')));
  await writeFile(join(project, 'docs.txt'), 'needle');
  for (const path of blocked) await assert.rejects(run('read_file', { path }), /unavailable/);
  assert.equal(await run('list_files'), 'docs.txt');
  assert.equal(await run('search_files', { query: 'needle' }), 'docs.txt:1: needle');
});

test('literal search, directory scoping and read ranges give ordered project-relative line citations', async t => {
  const { project, run } = await setup(t);
  await mkdir(join(project, 'src'));
  await Promise.all([
    writeFile(join(project, 'src', 'z.ts'), 'last a.b'),
    writeFile(join(project, 'src', 'a.ts'), 'axb\r\nfirst a.b\r\nsecond a.b\r\n'),
    writeFile(join(project, 'root.txt'), 'outside a.b'),
  ]);
  assert.equal(await run('list_files', { path: 'src' }), 'src/a.ts\nsrc/z.ts');
  assert.equal(await run('search_files', { path: 'src', query: 'a.b' }), 'src/a.ts:2: first a.b\nsrc/a.ts:3: second a.b\nsrc/z.ts:1: last a.b');
  assert.equal(await run('search_files', { path: 'src/z.ts', query: 'a.b' }), 'src/z.ts:1: last a.b');
  assert.equal(await run('read_file', { path: 'src/a.ts', start: 2, count: 2 }), 'src/a.ts:2: first a.b\nsrc/a.ts:3: second a.b');
  assert.match(await run('read_file', { path: 'src/a.ts', start: 1, count: 1 }), /Results clipped/);
  assert.match(await run('read_file', { path: 'src/a.ts', start: 4 }), /No lines/);
  await assert.rejects(run('read_file', { path: 'src/a.ts', count: -1 }), /positive/);
  await assert.rejects(run('search_files', { query: '' }), /search string/);
});

test('clips excessive matches, preserves long-line match context and distinguishes incomplete searches from no results', async t => {
  const { project, run } = await setup(t);
  await writeFile(join(project, 'rows.txt'), 'x'.repeat(4000) + 'hit\n' + 'hit\n'.repeat(400));
  const result = await run('search_files', { query: 'hit' });
  assert.match(result.split('\n')[0]!, /^rows.txt:1: …x+hit$/);
  assert.match(result, /Results clipped/);
  assert.doesNotMatch(result, /rows.txt:401:/);
  const deep = join(project, ...Array<string>(17).fill('dir'));
  await mkdir(deep, { recursive: true });
  await writeFile(join(deep, 'file'), 'hidden by depth budget');
  const incomplete = await run('search_files', { query: 'hidden by depth budget' });
  assert.match(incomplete, /clipped/);
  assert.doesNotMatch(incomplete, /No matching lines/);
});

test('cancellation rejects even with a result available, without returning partial content', async t => {
  const { root, project } = await setup(t);
  await writeFile(join(project, 'data'), 'keep local');
  const c = new AbortController();
  const pending = runProjectTool(root, 'demo', 'read_file', { path: 'data' }, c.signal);
  c.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(runProjectTool(root, 'demo', 'list_files', {}, c.signal), { name: 'AbortError' });
});
