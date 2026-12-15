import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FeishuPort, BriefingSubscription } from '../src/contracts.ts';
import { BriefingRunner } from '../src/modules/briefing/runner.ts';
import { Store } from '../src/store.ts';

function setup(t: test.TestContext, failSend = false) {
  const dir = mkdtempSync(join(tmpdir(), 'zen-briefing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'state.sqlite'), 'tenant');
  const user = 'ou_user', chat = 'oc_chat';
  store.setUser({ id:user, label:'甲', enabled:true });
  store.beginPrivateTurn(user, chat, 'om_anchor');
  store.office.setBriefing(user, chat, '08:30', true);
  let sends = 0;
  const feishu = {
    agenda: async () => JSON.stringify([{ start:'2026-12-09T09:00:00+08:00', title:'站会' }]),
    listTasks: async () => ({ items:[{ guid:'b4285712-2295-49d7-a361-b4690918cf45', title:'写周报', completed:false }], hasMore:false }),
    sendPrivateMessage: async (_user: string, _chat: string, body: string) => {
      sends++;
      assert.match(body, /站会/);
      assert.match(body, /写周报/);
      if (failSend) throw new Error('network');
      return 'om_sent';
    },
  } as unknown as FeishuPort;
  const runner = new BriefingRunner({ store, feishu, zone:'Asia/Shanghai', allowed:() => true });
  t.after(() => runner.close());
  const subscription = store.office.briefing(user) as BriefingSubscription;
  return { store, runner, subscription, sends: () => sends };
}

test('a subscribed brief sends once per local day and includes only its own agenda and tasks', async (t) => {
  const f = setup(t);
  await f.runner.run(f.subscription, AbortSignal.timeout(5000));
  await f.runner.run(f.subscription, AbortSignal.timeout(5000));
  assert.equal(f.sends(), 1);
  assert.equal(f.store.office.briefing(f.subscription.user)?.lastStatus, 'sent');
});

test('an unknown brief receipt is not retried as a duplicate', async (t) => {
  const f = setup(t, true);
  await f.runner.run(f.subscription, AbortSignal.timeout(5000));
  await f.runner.run(f.subscription, AbortSignal.timeout(5000));
  assert.equal(f.sends(), 1);
  assert.equal(f.store.office.briefing(f.subscription.user)?.lastStatus, 'failed');
});
