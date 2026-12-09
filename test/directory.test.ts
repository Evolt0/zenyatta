import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queryDirectory } from '../src/directory.ts';
import type { DirectoryQuery } from '../src/access-contracts.ts';
import { SettingsError } from '../src/settings-contracts.ts';

const contact = '/open-apis/contact/v3',
  chats = '/open-apis/im/v1/chats';
const roots = `${contact}/scopes`,
  tenant = '/open-apis/tenant/v2/tenant/query',
  bot = '/open-apis/bot/v3/info';
const success = (data: unknown) => ({ ok: true, identity: 'bot', data });
async function fixture(t: TestContext, routes: Record<string, unknown>) {
  const credentials = await mkdtemp(join(tmpdir(), 'zen-picker-')),
    home = join(credentials, 'bot'),
    bin = join(credentials, 'fixture.cjs');
  t.after(() => rm(credentials, { force: true, recursive: true }));
  await mkdir(home);
  await writeFile(
    join(home, 'routes'),
    JSON.stringify({
      [tenant]: success({ tenant: { tenant_key: 'org' } }),
      [bot]: success({ open_id: 'ou_bot' }),
      ...routes,
    })
  );
  await writeFile(
    bin,
    `#!${process.execPath}
const fs=require('node:fs'), a=process.argv.slice(2);
fs.appendFileSync('calls',JSON.stringify(a)+'\\n');
if (fs.realpathSync('.')!==fs.realpathSync(process.env.HOME) || a[0]!=='api' || a[1]!=='GET' || a[3]!=='--as' || a[4]!=='bot') process.exit(1);
const res=JSON.parse(fs.readFileSync('routes'))[a[2]];
if(!res){console.error('sensitive provider diagnostic'); process.exit(1);}
if(res.ok===false){console.error(JSON.stringify(res));process.exitCode=3;}else console.log(JSON.stringify(res));`,
    { mode: 0o700 }
  );
  const cfg = { credentials, tenant: 'org', bin, zone: 'UTC' };
  return {
    query: (q: DirectoryQuery, signal = new AbortController().signal) => queryDirectory(cfg, q, signal),
    calls: async (): Promise<string[][]> =>
      (await readFile(join(home, 'calls'), 'utf8'))
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s)),
  };
}

test('scope page enriches only permitted IDs by ID, preserves hidden names and never expands a contact group', async (t) => {
  const { query, calls } = await fixture(t, {
    [roots]: success({
      has_more: true,
      page_token: 'new+/=',
      department_ids: ['od-a'],
      user_ids: ['ou_a', 'ou_b', 'ou_bot', 'un_bad'],
      group_ids: ['oc_not_chat'],
    }),
    [`${contact}/users/batch`]: success({
      items: [
        { open_id: 'ou_other', name: 'Unrequested' },
        { open_id: 'ou_b', name: 'Bo', email: 'sensitive', mobile: 'sensitive' },
      ],
    }),
  });
  assert.deepEqual(await query({ kind: 'roots', cursor: 'old+/=' }), {
    items: [
      { kind: 'department', id: 'od-a', name: 'od-a' },
      { kind: 'user', id: 'ou_a', name: 'ou_a' },
      { kind: 'user', id: 'ou_b', name: 'Bo' },
    ],
    next: 'new+/=',
    contactGroupCount: 1,
  });
  const invoked = await calls();
  assert.deepEqual(invoked.slice(0,3).map(a=>a[2]),[tenant,bot,roots]);
  assert.deepEqual(invoked.slice(3).map(a=>a[2]).sort(),[`${contact}/departments/batch`,`${contact}/users/batch`]);
  assert.deepEqual(JSON.parse(invoked[2]![6]!), {
    page_size: 30,
    page_token: 'old+/=',
    user_id_type: 'open_id',
    department_id_type: 'open_department_id',
  });
  assert.deepEqual(JSON.parse(invoked.find(a=>a[2]===`${contact}/users/batch`)![6]!).user_ids, ['ou_a', 'ou_b']);
});

test('browsing reads only immediate children and users, preserves distinct identities with duplicate names', async (t) => {
  const deps = `${contact}/departments/od-a/children`,
    users = `${contact}/users/find_by_department`;
  const { query, calls } = await fixture(t, {
    [deps]: success({
      has_more: false,
      items: [{ open_department_id: 'od-b', department_id: 'custom', name: '子部门' }],
    }),
    [users]: success({
      has_more: false,
      items: [
        { open_id: 'ou_a', name: 'Li' },
        { open_id: 'ou_b', name: 'Li' },
        { user_id: 'ou_wrong', nickname: 'Li' },
      ],
    }),
  });
  assert.deepEqual(await query({ kind: 'departments', parent: 'od-a' }), {
    items: [{ kind: 'department', id: 'od-b', name: '子部门' }],
    next: null,
  });
  assert.deepEqual(
    (await query({ kind: 'users', parent: 'od-a' })).items.map((x) => x.id),
    ['ou_a', 'ou_b']
  );
  const commands = await calls();
  assert.equal(JSON.parse(commands[2]![6]!).fetch_child, false);
  assert.equal(JSON.parse(commands[5]![6]!).department_id, 'od-a');
});

test('joined groups and members exclude foreign tenants and unverified identities', async (t) => {
  const path = `${chats}/oc_a/members`,
    member = { member_id_type: 'open_id', member_id: 'ou_a', tenant_key: 'org', name: 'A' };
  const { query, calls } = await fixture(t, {
    [chats]: success({
      has_more: false,
      items: [
        { chat_id: 'oc_a', tenant_key: 'org', name: 'Team', owner_id: 'private' },
        { chat_id: 'oc_other', tenant_key: 'other' },
      ],
    }),
    [path]: success({
      has_more: false,
      items: [
        member,
        { ...member, member_id: 'ou_bot' },
        { ...member, member_id_type: 'union_id', member_id: 'ou_wrong' },
        { ...member, tenant_key: 'other', member_id: 'ou_other' },
      ],
    }),
  });
  assert.deepEqual(await query({ kind: 'chats' }), {
    items: [{ kind: 'chat', id: 'oc_a', name: 'Team' }],
    next: null,
  });
  assert.deepEqual(await query({ kind: 'members', parent: 'oc_a' }), {
    items: [{ kind: 'user', id: 'ou_a', name: 'A' }],
    next: null,
  });
  assert.equal(JSON.parse((await calls()).at(-1)![6]!).member_id_type, 'open_id');
});

test('unsafe parents/cursors, missing rights, stale pagination and alternate identities cannot become empty success pages', async (t) => {
  const { query } = await fixture(t, {
    [roots]: success({ has_more: true, page_token: 'same' }),
    [chats]: { ok: true, identity: 'user', data: { has_more: false, items: [] } },
  });
  for (const input of [
    { kind: 'members', parent: 'oc_a/../info' },
    { kind: 'departments', parent: 'od-a?fetch_child=true' },
    { kind: 'users', parent: '0', cursor: '\n--as user' },
  ] as const) {
    await assert.rejects(query(input), (e) => e instanceof SettingsError && e.status === 400);
  }
  await assert.rejects(query({ kind: 'roots', cursor: 'same' }), /响应不完整/);
  await assert.rejects(query({ kind: 'chats' }), /响应不完整/);
  await assert.rejects(
    query({ kind: 'users', parent: '0' }),
    (e) => e instanceof SettingsError && e.message.includes('已加入的群') && !e.message.includes('sensitive')
  );
});

test('wrong tenant and cancellation fail closed without directory reads or returning abort diagnostics', async (t) => {
  const { query, calls } = await fixture(t, { [tenant]: success({ tenant: { tenant_key: 'other' } }) });
  await assert.rejects(query({ kind: 'roots' }), /租户不匹配/);
  await assert.rejects(
    query({ kind: 'roots' }, AbortSignal.abort(new Error('private reason'))),
    (e) => e instanceof SettingsError && e.status === 409 && !e.message.includes('private')
  );
  assert.deepEqual(
    (await calls()).map((a) => a[2]),
    [tenant]
  );
});

test('an optional label deadline does not hide the only directly visible member', async t=>{
  const {query}=await fixture(t,{[roots]:success({has_more:false,user_ids:['ou_only']}),[`${contact}/users/batch`]:success({items:[{open_id:'ou_only',name:'Late lookup'}]})});
  t.mock.method(AbortSignal,'timeout',()=>AbortSignal.abort(new DOMException('Deadline', 'TimeoutError')));
  assert.deepEqual(await query({kind:'roots'}),{items:[{kind:'user',id:'ou_only',name:'ou_only'}],next:null});
});

test('required directory failures report upstream categories and codes, never an empty page or raw diagnostics', async t=>{
  const failure=(type:string,subtype:string,code:number)=>({ok:false,identity:'bot',error:{type,subtype,code,message:'private provider detail',hint:'do not copy this value'}});
  const {query}=await fixture(t,{
    [roots]:failure('authorization','missing_scope',99991679),
    [chats]:failure('api','rate_limit',99991400),
    [`${contact}/users/find_by_department`]:failure('authentication','invalid_token',99991663),
  });
  for(const [request,status,code] of [[{kind:'roots'},403,99991679],[{kind:'chats'},429,99991400],[{kind:'users',parent:'0'},502,99991663]] as const){
    await assert.rejects(query(request), err=>err instanceof SettingsError && err.status===status && err.message.includes(String(code)) && !/private provider|do not copy/.test(err.message));
  }
  await assert.rejects(query({kind:'roots'},AbortSignal.abort(new DOMException('Deadline','TimeoutError'))),err=>err instanceof SettingsError && err.status===504);
});
