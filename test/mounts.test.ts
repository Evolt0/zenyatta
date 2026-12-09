import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseProjectMounts } from '../src/mounts.ts';
import { projectCandidates, projectInventory, runProjectTool } from '../src/projects.ts';

const root = '10 1 0:1 / / ro,relatime - overlay overlay ro\n';
function entry(
  id: number,
  parent: number,
  destination: string,
  mode = 'ro',
  source = '/work/repos/demo',
  fs = 'ext4'
): string {
  return `${id} ${parent} 8:1 ${source} ${destination} ${mode},nosuid,nodev shared:23 - ${fs} /dev/vda rw\n`;
}

test('only an explicit read-only collection or an immediate read-only child admits a project', () => {
  assert.equal(parseProjectMounts(root)('demo'), undefined);
  assert.equal(parseProjectMounts(root + entry(11, 10, '/projects-backup'))('demo'), undefined);
  const individuals = parseProjectMounts(
    root + entry(11, 10, '/projects/demo') + entry(12, 10, '/projects/demo-plus', 'rw')
  );
  assert.equal(individuals('demo'), '11');
  for (const name of ['demo-plus', 'dem', 'demo-other']) assert.equal(individuals(name), undefined);
  const collection = parseProjectMounts(
    root + entry(11, 10, '/projects') + entry(12, 11, '/projects/changed', 'rw')
  );
  assert.equal(collection('demo'), '11');
  assert.equal(collection('changed'), undefined);
  assert.equal(parseProjectMounts(root + entry(11, 10, '/projects', 'rw'))('demo'), undefined);
});

test('escaped names are matched on path boundaries; any nested mount blocks its containing project', () => {
  for (const mode of ['rw', 'ro']) {
    const policy = parseProjectMounts(
      root +
        entry(11, 10, '/projects/with\\040space') +
        entry(12, 10, '/projects') +
        entry(13, 12, '/projects/a\\040b/docs/extra', mode) +
        entry(14, 12, '/projects/also\\040ok')
    );
    assert.equal(policy('a b'), undefined);
    assert.equal(policy('a b2'), '12');
    assert.equal(policy('also ok'), '14');
    assert.equal(policy('with space'), undefined); // hidden beneath the newer collection mount
  }
});

test('ambiguous, sensitive or non-data mounts cannot grant even when their flags say ro', () => {
  for (const table of [
    root + entry(11, 10, '/projects/demo', 'ro', '/'),
    root + entry(11, 10, '/projects', 'ro', '/Users/person'),
    root + entry(11, 10, '/projects/demo', 'ro', '/private/etc'),
    root + entry(11, 10, '/projects/demo', 'ro', '/home/person/.ssh'),
    root + entry(11, 10, '/projects/demo', 'ro', '/work', 'proc'),
    root + entry(11, 10, '/projects/demo') + entry(12, 11, '/projects/demo'),
    root + entry(11, 10, '/projects', 'rw') + entry(12, 11, '/projects/demo') + entry(13, 11, '/projects'),
  ])
    assert.equal(parseProjectMounts(table)('demo'), undefined);
});

test('relabeling the credential or state volume or its parent does not make it project data', () => {
  for (const target of ['/data', '/credentials']) {
    const privateMount = entry(12, 10, target, 'rw', '/volumes/store');
    for (const alias of ['/volumes', '/volumes/store', '/volumes/store/alias']) {
      assert.equal(
        parseProjectMounts(root + entry(11, 10, '/projects/demo', 'ro', alias) + privateMount)('demo'),
        undefined
      );
    }
    assert.equal(
      parseProjectMounts(root + entry(11, 10, '/projects/demo', 'ro', '/volumes/store2') + privateMount)(
        'demo'
      ),
      '11'
    );
  }
});

test('invalid or incomplete kernel records cannot authorize a good-looking earlier mount', () => {
  const good = root + entry(11, 10, '/projects/demo');
  for (const table of [
    '',
    good.trimEnd(),
    good + 'broken\n',
    good + entry(12, 10, '/projects/a\\04'),
    good + entry(12, 10, '/other', 'ro,rw'),
    good + entry(11, 10, '/other'),
    entry(11, 10, '/projects'),
  ]) {
    assert.throws(() => parseProjectMounts(table), /Cannot verify project mounts/);
  }
});

test(
  'a saved folder grant cannot bypass its live Docker mount (explicit isolated fixture only)',
  {
    skip: process.env.ZEN_TEST_MOUNT_FIXTURE !== '1',
  },
  async () => {
    const allowed = ['good'],
      blocked = ['bad', 'nested'];
    assert.deepEqual(await projectInventory('/projects'), { candidates: allowed, blockedMounts: blocked });
    assert.deepEqual(await projectCandidates('/projects'), allowed);
    const useSavedGrant = (folder: string) =>
      runProjectTool('/projects', folder, 'read_file', { path: 'note.txt' }, new AbortController().signal);
    assert.equal(await useSavedGrant('good'), 'note.txt:1: fixture');
    for (const folder of [...blocked, 'missing']) await assert.rejects(useSavedGrant(folder), /unavailable/);
  }
);
