import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Store } from '../src/store.ts';
import { settingsFixture } from './settings-fixture.ts';

const live = new AbortController().signal;
const draft = { model: 'another-model', baseUrl: 'https://model.example/v1', local: false, apiKey: '' };

test('model changes require a stop; after reset the next allowed DM uses the new model without old context', async (t) => {
  const f = settingsFixture(t),
    user = 'ou_config';
  f.control.resume();
  f.allow(user);
  await f.send(user, '/help');
  const group = { direct: false, mentioned: true, chat: 'oc_group' };
  f.cfg.runPi = async () => '旧模型的群聊内容';
  assert.match(await f.send('ou_public', '本机群聊', group), /旧模型的群聊内容/);
  await assert.rejects(async () => f.settings.saveModel(draft, live), /急停/);
  assert.equal(f.cfg.model.model, 'test');
  f.control.stop();
  while ((await f.control.snapshot()).mode !== 'stopped') await tick();
  f.store.context(user, 'oc_' + user, 'Private local project context');
  assert.equal(f.store.session(user, 'oc_' + user)?.context, 'Private local project context');
  await f.settings.saveModel(draft, live);
  const state = await f.control.snapshot();
  assert.equal(state.mode, 'stopped');
  assert.equal(state.model, draft.model);
  assert.ok(f.store.allowed(user));
  assert.equal(f.store.session(user, 'oc_' + user), undefined);
  assert.equal(f.cfg.model.local, false);
  assert.equal((await f.settings.view()).model.hasApiKey, false);
  const actual: string[] = [];
  f.cfg.runPi = async (config, turn) => {
    actual.push(`${config.model}@${config.baseUrl}`);
    assert.equal(turn.context, '');
    return '模型已切换';
  };
  f.control.resume();
  assert.match(await f.send(user, '新话题'), /模型已切换/);
  assert.deepEqual(actual, [`${draft.model}@${draft.baseUrl}`]);
  f.cfg.runPi = async (_config, turn) => JSON.stringify(turn.history);
  assert.equal(await f.send('ou_public', '切换后', group), '[]');
});

test('OAuth link and cancellation belong to the initiating admin session; no resume or reconfiguration during binding', async (t) => {
  const f = settingsFixture(t),
    user = 'ou_person';
  f.control.setUser({ id: user, label: '本人', enabled: true });
  const waiting = Promise.withResolvers<void>(),
    settled = Promise.withResolvers<void>();
  t.mock.method(
    f.bots,
    'authorize',
    async (_u: string, _scopes: string[], s: AbortSignal, show: (url: string) => void, guard: () => void) => {
      guard();
      show('https://accounts.feishu.cn/verify?code=test-only');
      waiting.resolve();
      const exit = Promise.withResolvers<void>();
      s.addEventListener('abort', () => exit.resolve(), { once: true });
      await exit.promise;
      settled.resolve();
      guard();
    }
  );
  const job = f.settings.startAuthorization('first', user, ['doc'], live);
  await waiting.promise;
  assert.equal(f.settings.authorization('first')?.state, 'waiting');
  assert.match(f.settings.authorization('first')!.url!, /accounts\.feishu\.cn/);
  assert.equal(f.settings.authorization('other'), null);
  assert.throws(() => f.settings.cancelAuthorization('other', job.id), /没有/);
  assert.throws(() => f.control.resume(), /授权/);
  await assert.rejects(async () => f.settings.saveModel(draft, live), /正在进行/);
  f.settings.endSession('first');
  await settled.promise;
  assert.equal(f.settings.authorization('first'), null);
});

test('removing an allowed user during OAuth prevents activation even if a device already approved', async (t) => {
  const f = settingsFixture(t),
    user = 'ou_lost';
  f.control.setUser({ id: user, label: '临时用户', enabled: true });
  const challenge = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    exited = Promise.withResolvers<void>();
  let promoted = false;
  t.mock.method(
    f.bots,
    'authorize',
    async (
      _u: string,
      _scopes: string[],
      _s: AbortSignal,
      show: (url: string) => void,
      guard: () => void
    ) => {
      show('https://accounts.feishu.cn/verify?code=test-only');
      challenge.resolve();
      await release.promise;
      try {
        guard();
        promoted = true;
      } finally {
        exited.resolve();
      }
    }
  );
  f.settings.startAuthorization('admin', user, ['calendar'], live);
  await challenge.promise;
  f.control.removeUser(user);
  release.resolve();
  await exited.promise;
  assert.equal(promoted, false);
  assert.equal(f.settings.authorization('admin'), null);
});

test('first bot save starts chat after maintenance, but saving during a stop never clears the stop', async t => {
  const f = settingsFixture(t);
  const tenant = f.cfg.tenant;
  f.cfg.tenant = '';
  t.mock.method(f.bots, 'install', async (_draft: unknown, _signal: AbortSignal, pin: (tenant: string) => void) => { pin(tenant); });
  await f.settings.saveBot({ appId: 'cli_example' }, live);
  assert.equal(f.control.acceptsWork(), true);
  f.control.stop();
  while ((await f.control.snapshot()).mode !== 'stopped') await tick();
  await f.settings.saveBot({ appId: 'cli_example' }, live);
  assert.equal(f.control.acceptsWork(), false);
});

test('the state volume pins both tenant and Feishu app after a restart', (t) => {
  const f = settingsFixture(t),
    path = join(f.dir, 'identity.sqlite');
  const first = new Store(path, '');
  first.pinBot('tenant-one', 'cli_A');
  first.close();
  const second = new Store(path, '');
  try {
    assert.throws(() => second.pinBot('tenant-one', 'cli_B'), /其他飞书/);
    assert.throws(() => second.pinBot('tenant-two', 'cli_A'), /其他飞书/);
    second.pinBot('tenant-one', 'cli_A');
  } finally {
    second.close();
  }
});
