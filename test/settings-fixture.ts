import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fixture } from './fixture.ts';
import { makeModelSettings } from '../src/model-settings.ts';
import { makeFeishuSettings } from '../src/feishu-settings.ts';
import { Settings } from '../src/settings.ts';

export function settingsFixture(t: TestContext) {
  const runtime = fixture(t);
  const credentials = join(runtime.dir, 'credentials');
  mkdirSync(credentials, { mode: 0o700 });
  const models = makeModelSettings(credentials, runtime.cfg.model);
  const bots = makeFeishuSettings({
    credentials,
    tenant: runtime.cfg.tenant,
    zone: runtime.cfg.zone,
    bin: '/nonexistent-test-cli',
  });
  const settings = new Settings(runtime.control, runtime.cfg, models, bots);
  return { ...runtime, settings, models, bots, credentials };
}
