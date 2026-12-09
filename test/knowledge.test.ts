import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadKnowledge } from '../src/knowledge.ts';

const codeA = 'Qm68', codeB = 'Kr59';
const design = { id: 'profile', project: 'alpha', title: '用户资料加载', url: 'https://docs.example.org/profile', kind: 'design', description: '头像不可用时展示默认图标。', password: codeA };
const api = { id: 'profile-api', project: 'beta', title: '用户资料 API', url: 'https://docs.example.org/private-api', kind: 'openapi', description: '另一个项目的接口。', password: codeB };
async function file(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'zen-catalog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'catalog.json');
}

test('lookup and private footer independently enforce current grants; codes never enter search or source refs', async t => {
  const path = await file(t);
  await writeFile(path, JSON.stringify([design, api]));
  const catalog = loadKnowledge(path);
  const result = catalog.lookup('为什么用户资料加载失败？', ['alpha']);
  assert.deepEqual(result.sources, ['profile']);
  assert.match(result.text, /默认图标/); assert.ok(result.text.includes(design.url));
  assert.ok(!result.text.includes(codeA)); assert.ok(!result.text.includes(api.url));
  assert.deepEqual(catalog.lookup(codeA, ['alpha']), { text: '', sources: [] });
  assert.deepEqual(catalog.lookup('用户资料', []), { text: '', sources: [] });
  const sent = catalog.footers([...result.sources, 'profile', api.id, 'invented'], ['alpha']);
  assert.ok(sent.privateText.includes(codeA)); assert.ok(!sent.publicText.includes(codeA));
  assert.ok(!sent.privateText.includes(codeB)); assert.ok(!sent.publicText.includes(api.url));
  assert.equal(sent.publicText.split(design.url).length - 1, 1);
  assert.deepEqual(catalog.footers(result.sources, ['beta']), { publicText: '', privateText: '' });
});

test('an unset or explicitly empty catalog has no fabricated sources; missing explicit file is an error', async t => {
  const path = await file(t);
  assert.throws(() => loadKnowledge(path), /知识目录配置无效/);
  await writeFile(path, '[]');
  for (const config of ['', path]) {
    const catalog = loadKnowledge(config);
    assert.deepEqual(catalog.lookup('OpenAPI', ['alpha']), { text: '', sources: [] });
    assert.deepEqual(catalog.footers(['profile'], ['alpha']), { publicText: '', privateText: '' });
  }
});

test('bad metadata cannot smuggle credentials into links, text or configuration errors', async t => {
  const path = await file(t);
  const cases = ['{"broken":"Qm68"', JSON.stringify([design, design]), ...[
    { url: 'https://user@example.org/design' }, { url: 'https://example.org/design?code=Qm68' },
    { description: `access code ${codeA}` }, { title: 'invalid\nQm68' }, { project: '../alpha' },
    { kind: 'secrets' }, { apiToken: 'Qm68' },
  ].map(extra => JSON.stringify([{ ...design, ...extra }]))];
  for (const content of cases) {
    await writeFile(path, content);
    assert.throws(() => loadKnowledge(path), (err: unknown) => err instanceof Error && /知识目录配置无效/.test(err.message) && !err.message.includes(codeA));
  }
});
