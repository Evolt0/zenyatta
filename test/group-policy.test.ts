import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.ts';

test('saved group policy survives restart and is independent of private chat permission', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-group-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const first = new Store(path, 'tenant');
  try {
    assert.deepEqual(first.groupPolicy(new Set()), { mode: 'all', chats: [] });
    assert.deepEqual(first.groupPolicy(new Set(['oc_existing'])), {
      mode: 'selected',
      chats: [{ id: 'oc_existing', name: 'oc_existing' }],
    });
    assert.equal(first.groupPolicy(new Set(['invalid-old-restriction'])).mode, 'off');
    first.setUser({ id: 'ou_a', label: '甲', enabled: true });
    first.setGroupPolicy({ mode: 'off', chats: [{ id: 'oc_chat', name: '试点' }] });
    for (const malformed of [
      { mode: 'selected', chats: [] },
      { mode: 'invalid', chats: [] },
      { mode: 'all', chats: [{ id: 'ou_a', name: '甲' }] },
    ]) {
      assert.throws(() => first.setGroupPolicy(malformed));
    }
  } finally {
    first.close();
  }
  const second = new Store(path, 'tenant');
  try {
    assert.deepEqual(second.groupPolicy(new Set(['oc_other'])), {
      mode: 'off',
      chats: [{ id: 'oc_chat', name: '试点' }],
    });
    assert.equal(second.allowed('ou_a'), true);
    assert.equal(second.allowed('ou_unknown'), false);
  } finally {
    second.close();
  }
});
