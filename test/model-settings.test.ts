import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ModelConfig } from '../src/contracts.ts';
import { makeModelSettings } from '../src/model-settings.ts';
import { SettingsError } from '../src/settings-contracts.ts';

const empty: ModelConfig = { model: '', baseUrl: '', local: false, apiKey: '' };
const form = { model: 'team/model:small', baseUrl: 'https://models.example.invalid/v1', local: false };
const mount = { ...form, apiKey: 'synthetic-mounted' };
function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zen-model-settings-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test('metadata changes preserve write-only mounted credentials and use rotations only for the same URL', t => {
  const root = directory(t), models = makeModelSettings(root, mount);
  assert.deepEqual(models.view(), { ...form, hasApiKey: true });
  const fields = { ...form, model: 'new-model' };
  models.save(models.resolve(fields));
  const path = join(root, 'console-model.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!readFileSync(path, 'utf8').includes(mount.apiKey));
  const rotated = { ...mount, apiKey: 'synthetic-rotated' };
  assert.deepEqual(makeModelSettings(root, rotated).current, { ...fields, apiKey: rotated.apiKey });
  const moved = makeModelSettings(root, { ...rotated, baseUrl: form.baseUrl + '/elsewhere' });
  assert.deepEqual(moved.current, { ...fields, apiKey: '' });
  assert.deepEqual(moved.view(), { ...fields, hasApiKey: false });
});

test('explicit replacement (including equal bytes) and clear persist over the bootstrap key', t => {
  const root = directory(t), models = makeModelSettings(root, mount);
  models.save(models.resolve({ ...form, apiKey: mount.apiKey }));
  const restarted = makeModelSettings(root, { ...mount, apiKey: 'other-mounted' });
  assert.equal(restarted.current.apiKey, mount.apiKey);
  const changed = { ...form, baseUrl: form.baseUrl + '/new' };
  restarted.save(restarted.resolve({ ...changed, apiKey: 'synthetic-override' }));
  const replaced = makeModelSettings(root, mount);
  replaced.save(replaced.resolve({ ...changed, model: 'renamed' }));
  assert.deepEqual(makeModelSettings(root, empty).current, { ...changed, model: 'renamed', apiKey: 'synthetic-override' });
  replaced.save(replaced.resolve({ ...form, apiKey: '' }));
  assert.deepEqual(makeModelSettings(root, mount).current, { ...form, apiKey: '' });
  assert.ok(!readFileSync(join(root, 'console-model.json'), 'utf8').includes('synthetic-override'));
});

test('omitted keys cannot move to a different destination', t => {
  const models = makeModelSettings(directory(t), mount);
  for (const baseUrl of [form.baseUrl + '/other', form.baseUrl + '/', form.baseUrl.replace('/v1', ':9000/v1'), 'https://elsewhere.invalid/v1']) {
    assert.throws(() => models.resolve({ ...form, baseUrl }), (e: unknown) => e instanceof SettingsError && e.status === 400);
    assert.equal(models.resolve({ ...form, baseUrl, apiKey: '' }).apiKey, '');
    assert.equal(models.resolve({ ...form, baseUrl, apiKey: 'resupplied' }).apiKey, 'resupplied');
  }
  assert.equal(models.resolve({ ...form, model: 'new' }).apiKey, mount.apiKey);
  assert.deepEqual(models.current, mount);
});

test('startup may be empty but drafts require valid fields and cannot mislabel a remote destination', t => {
  const models = makeModelSettings(directory(t), empty);
  assert.deepEqual(models.current, empty);
  for (const draft of [
    empty, { ...form, model: '' }, { ...form, model: 'a b' }, { ...form, model: 'x'.repeat(257) },
    { ...form, baseUrl: '' }, { ...form, baseUrl: 'v1' }, { ...form, baseUrl: 'https:////somewhere' },
    { ...form, local: true }, { ...form, baseUrl: 'ftp://localhost/v1' }, { ...form, baseUrl: 'http://192.168.1.1/v1' },
    { ...form, baseUrl: 'http://host.docker.internal.example/v1' }, { ...form, baseUrl: 'http://[::ffff:192.168.1.1]/' },
    { ...form, baseUrl: 'https://who@models.invalid/' }, { ...form, baseUrl: 'https://@models.invalid/' },
    { ...form, baseUrl: form.baseUrl + '?key=synthetic-private' }, { ...form, baseUrl: form.baseUrl + '#' },
    { ...form, baseUrl: 'https://models.invalid\\@127.0.0.1' }, { ...form, apiKey: 'x'.repeat(8193) },
    { ...form, apiKey: 'synthetic-private\r\nX: 1' },
  ]) {
    assert.throws(() => models.resolve(draft), (e: unknown) => e instanceof SettingsError && e.status === 400 && !e.message.includes('synthetic-private'));
  }
  for (const host of ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal']) {
    const local = { ...form, local: true, baseUrl: `http://${host}:11434/v1` };
    assert.deepEqual(models.resolve(local), { ...local, apiKey: '' });
    assert.deepEqual(models.resolve({ ...local, local: false }), { ...local, local: false, apiKey: '' });
  }
});

test('invalid persisted settings fail closed without exposing parser or credential data', t => {
  const root = directory(t), path = join(root, 'console-model.json');
  for (const text of [
    '{synthetic-private:not json}', 'null', '[]', JSON.stringify({ version: 1, ...form, apiKey: null }),
    JSON.stringify({ version: 1, ...form, local: true, apiKey: 'synthetic-private' }),
    JSON.stringify({ version: 1, ...form, kee: 'synthetic-private' }),
    JSON.stringify({ version: 2, ...form }), ' '.repeat(32 * 1024 + 1),
  ]) {
    writeFileSync(path, text);
    assert.throws(() => makeModelSettings(root, mount), (e: unknown) => e instanceof SettingsError && e.status === 500 && !e.message.includes('synthetic-private'));
  }
  rmSync(path);
  symlinkSync(join(root, 'not-present'), path);
  assert.throws(() => makeModelSettings(root, mount), SettingsError);
});

test('rename failure leaves active credentials unchanged and no staged key behind', t => {
  const root = directory(t), models = makeModelSettings(root, mount);
  mkdirSync(join(root, 'console-model.json'));
  assert.throws(() => models.save(models.resolve({ ...form, apiKey: 'failed-replacement' })),
    (e: unknown) => e instanceof SettingsError && e.status === 500 && !e.message.includes('failed-replacement'));
  assert.deepEqual(models.current, mount);
  assert.deepEqual(readdirSync(root), ['console-model.json']);
});

test('probe sends one synthetic chat turn and checks the actual response without persisting, redirecting, or echoing it', async t => {
  const root = directory(t), models = makeModelSettings(root, empty);
  const requests: { path?: string; method?: string; authorization?: string; body: string }[] = [];
  const reply = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'private-provider-reply' } }] };
  const pending = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    switch (req.url) {
      case '/pending/chat/completions': res.write(' '); pending.resolve(); break;
      case '/redirect/chat/completions': res.writeHead(307, { Location: '/unexpected' }).end(); break;
      case '/error/chat/completions': res.writeHead(401).end('private-provider-reply'); break;
      case '/invalid/chat/completions': res.end('private-provider-reply'); break;
      case '/no-message/chat/completions': res.end(JSON.stringify({ data: [reply] })); break;
      case '/no-content/chat/completions': res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' } }] })); break;
      case '/tool/chat/completions': res.end(JSON.stringify({ choices: [{ message: { ...reply.choices[0]!.message, tool_calls: [{}] } }] })); break;
      case '/oversize/chat/completions': res.end(JSON.stringify(reply) + ' '.repeat(64 * 1024)); break;
      default: res.end(JSON.stringify(reply));
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => { server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const config = models.resolve({ ...mount, baseUrl: base + '/v1/', local: true });
  const signal = new AbortController().signal;
  const latency = await models.test(config, signal);
  assert.ok(Number.isInteger(latency) && latency >= 0);
  const [request] = requests;
  assert.equal(request!.path, '/v1/chat/completions');
  assert.equal(request!.method, 'POST');
  assert.equal(request!.authorization, `Bearer ${mount.apiKey}`);
  const payload = JSON.parse(request!.body);
  assert.equal(payload.model, form.model);
  assert.deepEqual(payload.messages, [{ role: 'user', content: 'Reply with OK.' }]);
  assert.equal(payload.tools, undefined);
  for (const path of ['redirect', 'error', 'invalid', 'no-message', 'no-content', 'tool', 'oversize']) {
    const candidate = models.resolve({ ...form, baseUrl: `${base}/${path}` });
    await assert.rejects(models.test(candidate, signal), (e: unknown) => e instanceof SettingsError && e.status === 502
      && !e.message.includes('private-provider-reply') && !e.message.includes(mount.apiKey));
  }
  assert.ok(!requests.some(r => r.path === '/unexpected'));
  assert.ok(requests.slice(1).every(r => !r.authorization));
  const cancel = new AbortController();
  const aborted = assert.rejects(models.test(models.resolve({ ...form, baseUrl: base + '/pending' }), cancel.signal),
    (e: unknown) => e instanceof SettingsError && e.status === 408 && !e.message.includes('synthetic-secret-reason'));
  await pending.promise;
  cancel.abort('synthetic-secret-reason');
  await aborted;
  assert.deepEqual(models.current, empty);
  assert.deepEqual(readdirSync(root), []);
});
