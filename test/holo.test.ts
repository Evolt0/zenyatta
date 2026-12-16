import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHoloSQL, formatHoloResult, HoloClient, toHoloQueryError } from '../src/integrations/hologres.ts';
import { fixture } from './fixture.ts';

test('SQL guard admits single read-only SELECT/WITH and refuses everything else', () => {
  assert.equal(checkHoloSQL('select 1'), 'select 1');
  assert.equal(checkHoloSQL('  SELECT a FROM dwd.t WHERE x=1 LIMIT 10;  '), 'SELECT a FROM dwd.t WHERE x=1 LIMIT 10');
  assert.equal(checkHoloSQL('WITH s AS (SELECT 1 AS n) SELECT n FROM s'), 'WITH s AS (SELECT 1 AS n) SELECT n FROM s');
  assert.equal(checkHoloSQL("select 'a;b' as v"), "select 'a;b' as v");
  assert.equal(checkHoloSQL('select 1 -- trailing comment'), 'select 1');
  for (const bad of [
    '', '   ', 42, null,
    'delete from t', 'update t set a=1', 'insert into t values (1)', 'drop table t',
    'select 1; drop table t', 'select 1;select 2;',
    '/* hi */ truncate table t', 'select 1 -- x\n; delete from t',
    'set statement_timeout=0', 'copy t to stdout', 'call p()', 'begin',
    'select * into t2 from t', 'select * from t for update',
    'select pg_sleep(60)', 'select pg_read_file(\'/etc/passwd\')',
    'select * from dblink(\'x\',\'y\')', 'with d as (delete from t returning *) select * from d',
    'x'.repeat(4001),
  ]) {
    assert.throws(() => checkHoloSQL(bad), { name: 'Error' }, `should refuse: ${String(bad).slice(0, 60)}`);
  }
});

test('result formatting truncates cells, caps rows and marks empty results', () => {
  assert.equal(formatHoloResult({ columns: ['a'], rows: [], truncated: false }), '查询成功，0 行。');
  const long = 'x'.repeat(300);
  const out = formatHoloResult({ columns: ['a', 'b'], rows: [[long, null]], truncated: true });
  assert.match(out, /a \| b/);
  assert.match(out, /x{200}…/);
  assert.match(out, /∅/);
  assert.match(out, /截断/);
  assert.ok(!out.includes('x'.repeat(201)));
});

test('disabled client refuses queries without touching the network', async () => {
  const client = new HoloClient({ host: '', port: 80, database: '', userFile: '', passwordFile: '' });
  assert.equal(client.enabled, false);
  await assert.rejects(client.query('select 1', AbortSignal.timeout(1000)), /未配置/);
  // Guard runs before connection setup even when enabled-looking config points nowhere.
  const fake = new HoloClient({ host: 'x', port: 80, database: 'd', userFile: '/nonexistent-u', passwordFile: '/nonexistent-p' });
  await assert.rejects(fake.query('drop table t', AbortSignal.timeout(1000)), /只允许/);
});

test('holo errors keep SQL diagnostics but hide connection details and credentials', () => {
  const sqlState = Object.assign(new Error('relation "dwd.missing" does not exist\nline 1'), { code: '42P01' });
  const hint = toHoloQueryError(sqlState).message;
  assert.match(hint, /42P01.*表名/);
  assert.doesNotMatch(hint, /dwd\.missing|line 1/);
  for (const code of ['22P02', '28P01', '08006']) {
    const error = Object.assign(new Error('数据库返回的私有内容'), { code });
    assert.doesNotMatch(toHoloQueryError(error).message, /私有内容/);
  }
  assert.throws(() => checkHoloSQL('drop table t'), (error: unknown) => {
    assert.match(toHoloQueryError(error).message, /只允许 SELECT/);
    return true;
  });
  const secret = toHoloQueryError(new Error('connect ECONNREFUSED 10.0.0.1 password=abc token: xyz'));
  assert.equal(secret.message, 'Hologres 查询失败，请检查连接、权限或稍后重试。');
});

test('holo tool dispatches in DM and group, cites the warehouse, and refuses when unconfigured', async (t) => {
  const seen: { sql: unknown; group: boolean }[] = [];
  const f = fixture(t, async (_c, turn, s, call) => {
    const out = await call('holo', { sql: 'select count(*) from dwd.t' }, s);
    return `结果：${out}`;
  });
  f.cfg.holo = {
    enabled: true,
    query: async (sql) => {
      seen.push({ sql, group: false });
      return { columns: ['count'], rows: [['7']], truncated: false };
    },
  };
  f.control.resume();
  f.allow('ou_a');
  const dm = await f.send('ou_a', '数一下');
  assert.match(dm, /count/);
  assert.match(dm, /7/);
  assert.match(dm, /Hologres 数仓查询/);
  const group = await f.send('ou_public', '群里数一下', { direct: false, chat: 'oc_group', mentioned: true });
  assert.match(group, /7/);
  assert.equal(seen.length, 2);
  f.cfg.holo = { enabled: false, query: async () => { throw new Error('should not run'); } };
  const off = await f.send('ou_a', '再数');
  assert.doesNotMatch(off, /count/);
});