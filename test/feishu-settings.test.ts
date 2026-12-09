import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, readlink, rm, stat, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { makeFeishuSettings } from '../src/feishu-settings.ts';
import { SettingsError } from '../src/settings-contracts.ts';

const tenant = 'tenant_example', appId = 'cli_example', user = 'ou_sender', url = 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=fixture&user_code=example';
const users = [{id:user,label:'Selected'}], draft = {appId,appSecret:'fixture-secret-1'};
const signal = new AbortController().signal, noop = () => {};
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),'zen-binding-')); t.after(() => rm(root,{recursive:true,force:true}));
  const bin = join(root,'cli.cjs'), credentials = join(root,'credentials');
  const bootstrap = {credentials,tenant:'',bin,zone:'Asia/Shanghai'};
  // The child has no network implementation. It intentionally emits unsafe
  // diagnostics and device codes which the settings boundary must discard.
  await writeFile(bin,`#!${await realpath(process.execPath)}
const fs=require('node:fs'), p=require('node:path'), a=process.argv.slice(2), home=process.env.HOME, base=__dirname;
const mode=fs.existsSync(p.join(base,'mode'))?fs.readFileSync(p.join(base,'mode'),'utf8'):'';
const out=x=>console.log(JSON.stringify(x)), privateData='private-provider-data';
const fail=()=>{console.error(privateData);out({error:privateData});process.exit(1)};
if(fs.realpathSync(home)!==fs.realpathSync(process.cwd()) || process.env.LARKSUITE_CLI_CONFIG_DIR!==p.join(home,'config') || process.env.LARKSUITE_CLI_DATA_DIR!==p.join(home,'data') || process.env.LARKSUITE_CLI_LOG_DIR!=='/dev/null') fail();
fs.appendFileSync(p.join(base,'calls'),JSON.stringify({a,home})+'\\n');
const api=d=>out({ok:true,identity:a.at(-1),data:d});
if(a[0]==='config' && a.slice(1).join(' ')==='init --app-id cli_example --app-secret-stdin --brand feishu') {
  if(!['fixture-secret-1','fixture-secret-2','operator-fd'].includes(fs.readFileSync(0,'utf8').trim())) fail();
  fs.writeFileSync(p.join(home,'fixture-initialized'),'yes');out({});
} else if (!fs.existsSync(p.join(home,'fixture-initialized'))) fail();
else if(a[2]==='/open-apis/tenant/v2/tenant/query') api({tenant:{tenant_key:mode==='wrong-tenant'?'other-org':mode==='missing-tenant'?undefined:mode==='bad-tenant'?'invalid key':${JSON.stringify(tenant)}}});
else if(a[2]==='/open-apis/bot/v3/info') { if(mode==='no-bot') fail(); api({open_id:'ou_bot'}) }
else if(a[2]==='/open-apis/authen/v1/user_info') api({tenant_key:mode==='wrong-tenant'?'wrong':'tenant_example',open_id:mode==='wrong-user'?'ou_wrong':'ou_sender'});
else if(a[0]==='auth' && a[1]==='status') out({identities:{user:{openId:mode==='wrong-user'?'ou_wrong':'ou_sender',scope:'offline_access search:docs:read task:task:read task:task:write',tokenStatus:mode==='expired'?'expired':'valid',status:mode==='expired'?'missing':mode==='invalid-token'?'verify_failed':'ready',available:mode!=='expired'&&mode!=='invalid-token',verified:mode!=='expired'&&mode!=='invalid-token'}}});
else if(a[0]==='auth' && a[1]==='logout') { if(mode==='logout-failed') fail(); out({ok:true,loggedOut:true}); }
else if(a[0]==='auth' && a[1]==='login') {
 let url=${JSON.stringify(url)};
 if(mode==='bad-host') url=url.replace('accounts.feishu.cn','accounts.feishu.cn.attacker.example');
 if(mode==='bad-query') url+='&access_token=private-provider-data';
 if(mode==='bad-page') url=url.replace('/oauth/v1/device/verify','/docs');
 out({event:'device_authorization',verification_uri_complete:url,device_code:privateData});
 if(mode==='hang') fs.watch(home,()=>{}); // Hold the child open until cancelled, without a delay.
 else out({event:'authorization_complete',user_open_id:'ou_sender',granted:mode==='missing-scope'?[]:a[a.indexOf('--scope')+1].split(' '),refresh_token_issued:mode!=='no-refresh'});
} else fail();`,{mode:0o700});
  const syntax = spawnSync(process.execPath,['--check',bin],{encoding:'utf8'});
  assert.equal(syntax.status,0,syntax.stderr);
  return {root,bootstrap,settings:makeFeishuSettings(bootstrap),mode:(s:string)=>writeFile(join(root,'mode'),s),
    calls:async ():Promise<{a:string[];home:string}[]> => (await readFile(join(root,'calls'),'utf8')).trim().split('\n').map(s=>JSON.parse(s))};
}
const safeFailure = (err:unknown) => err instanceof SettingsError && !/fixture-secret|private-provider-data|user_code=|zen-binding-/.test(err.message);

test('first install discovers the tenant from Feishu and restarts from the verified profile without a manual identifier',async t => {
  const {bootstrap,settings,calls,mode} = await fixture(t);
  assert.deepEqual(await settings.view(users),{appId:'',hasAppSecret:false,bound:false,users:[{id:user,label:'Selected',bound:false,status:'unbound',scopes:[],verified:false}]});
  await assert.rejects(settings.install({appId},signal,noop),safeFailure);
  let promoted = 0;
  for (const reason of ['missing-tenant','bad-tenant','no-bot']) {
    await mode(reason); await assert.rejects(settings.install(draft,signal,() => { promoted++; }),safeFailure);
  }
  await mode('wrong-tenant');
  const pinned = makeFeishuSettings({...bootstrap,tenant});
  await assert.rejects(pinned.install(draft,signal,() => { promoted++; }),/租户不匹配/);
  assert.deepEqual(await readdir(bootstrap.credentials),[]); assert.equal(promoted,0);
  await mode('ok'); let approved: unknown;
  await settings.install(draft,signal,identity => { approved = [identity,settings.current.credentials]; });
  assert.deepEqual(approved,[tenant,bootstrap.credentials]);
  const active = settings.current.credentials, pointer = join(bootstrap.credentials,'active-profile');
  assert.equal(await readFile(pointer,'utf8'),basename(active)); assert.equal((await stat(pointer)).mode & 0o777,0o600);
  assert.equal((await stat(join(active,'app-secret'))).mode & 0o777,0o600);
  assert.equal((await stat(active)).mode & 0o777,0o700);
  assert.equal(await readlink(join(active,'bot','config','events',appId,'bus.log')),'/dev/null');
  const restarted = makeFeishuSettings({...bootstrap,tenant:'different_bootstrap'});
  assert.deepEqual(restarted.current,{...bootstrap,tenant,credentials:active});
  assert.deepEqual(await restarted.view(users),{appId,hasAppSecret:true,bound:true,users:[{id:user,label:'Selected',bound:false,status:'unbound',scopes:[],verified:false}]});
  await restarted.verify(signal);
  await restarted.install({appId},signal,() => { promoted++; }); assert.equal(promoted,0);
  assert.equal(restarted.current.credentials,active);
  await mode('no-bot'); await assert.rejects(restarted.verify(signal),safeFailure);
  const invoked=await calls(); assert.ok(invoked.every(c => !JSON.stringify(c.a).includes(draft.appSecret)));
  assert.deepEqual(invoked.at(-1),{a:['api','GET','/open-apis/bot/v3/info','--as','bot'],home:join(active,'bot')});
});

test('same-app rotation is all-or-nothing; a successful switch retires old web user grants but never legacy directories',async t => {
  const {bootstrap,settings,mode} = await fixture(t);
  const oldBot=join(bootstrap.credentials,'bot'), oldUser=join(bootstrap.credentials,'users',user);
  await mkdir(oldBot,{recursive:true}); await mkdir(join(oldUser,'g-ABC123'),{recursive:true});
  await writeFile(join(oldUser,'g-ABC123','fixture-initialized'),'yes');
  await writeFile(join(oldBot,'bound-app'),appId); await writeFile(join(oldUser,'active'),'g-ABC123');
  const legacy = makeFeishuSettings({...bootstrap,tenant});
  assert.deepEqual(await legacy.view(users),{appId,hasAppSecret:false,bound:true,users:[{id:user,label:'Selected',bound:true,status:'valid',scopes:['offline_access','search:docs:read','task:task:read','task:task:write'],tokenStatus:'valid',verified:true}]});
  await assert.rejects(legacy.install({...draft,appId:'cli_other'},signal,noop),safeFailure);
  await assert.rejects(legacy.install({appId},signal,noop),safeFailure);
  await legacy.install(draft,signal,noop);
  const active = settings.current.credentials, pointer = join(bootstrap.credentials,'active-profile');
  await settings.authorize(user,['calendar'],signal,noop,noop);
  await settings.install({appId},signal,noop); assert.equal((await settings.view(users)).users[0]?.bound,true);
  const expected = (await readdir(bootstrap.credentials)).sort();
  let promoted = 0; const commit = () => { promoted++; };
  for (const input of [{...draft,appId:'cli_other'},{...draft,appSecret:'incorrect'}]) {
    await assert.rejects(settings.install(input,signal,commit),safeFailure);
  }
  const rotation = {...draft,appSecret:'fixture-secret-2'};
  for (const reason of ['wrong-tenant','no-bot']) {
    await mode(reason); await assert.rejects(settings.install(rotation,signal,commit),safeFailure);
  }
  await mode('ok'); const stop = new AbortController();
  await assert.rejects(settings.install(rotation,stop.signal,() => stop.abort()),safeFailure);
  await assert.rejects(settings.install(rotation,signal,() => { throw new SettingsError(409,'服务已启动。'); }),safeFailure);
  assert.equal(promoted,0); assert.equal(settings.current.credentials,active);
  assert.deepEqual((await readdir(bootstrap.credentials)).sort(),expected);
  assert.equal(await readFile(pointer,'utf8'),basename(active));
  await settings.verifyUser(user,signal);
  await settings.install(rotation,signal,commit);
  assert.equal(promoted,1); assert.notEqual(settings.current.credentials,active);
  assert.equal((await settings.view(users)).users[0]?.bound,false);
  assert.equal(await readFile(join(oldBot,'bound-app'),'utf8'),appId);
  assert.equal(await readFile(join(oldUser,'active'),'utf8'),'g-ABC123');
  await assert.rejects(stat(active),{code:'ENOENT'});
});

test('OAuth requires the selected grants and live tenant/account, shows only the Feishu verification URI, and preserves the working user',async t => {
  const {bootstrap,settings,calls,mode} = await fixture(t);
  await settings.install({...draft,appSecret:'operator-fd'},signal,noop); // web input is data, never an inherited fd sentinel
  const profile = settings.current.credentials, parent = join(profile,'users',user);
  const links:string[] = [], show=(link:string) => { links.push(link); };
  await settings.authorize(user,['calendar','task'],signal,show,noop); assert.deepEqual(links,[url]);
  const original = await readFile(join(parent,'active'),'utf8');
  assert.deepEqual((await calls()).find(c=>c.a[1]==='login')?.a,['auth','login','--scope','calendar:calendar.event:read task:task:write','--json']);
  const restarted = makeFeishuSettings(bootstrap);
  assert.deepEqual((await restarted.view([{id:'ou_other',label:'Only this user'}])).users,[{id:'ou_other',label:'Only this user',bound:false,status:'unbound',scopes:[],verified:false}]);
  await restarted.verifyUser(user,signal);
  for (const problem of ['bad-host','bad-query','bad-page','missing-scope','no-refresh','wrong-user','wrong-tenant']) {
    await mode(problem); links.length=0;
    await assert.rejects(restarted.authorize(user,['doc'],signal,show,noop),safeFailure);
    assert.deepEqual(links,problem.startsWith('bad-') ? [] : [url]);
  }
  await assert.rejects(restarted.verifyUser(user,signal),safeFailure);
  await mode('ok'); await assert.rejects(restarted.authorize(user,[],signal,show,noop),safeFailure);
  const stop = new AbortController();
  await assert.rejects(restarted.authorize(user,['doc'],stop.signal,show,()=>stop.abort()),safeFailure);
  await mode('hang'); const cancel = new AbortController();
  await assert.rejects(restarted.authorize(user,['doc'],cancel.signal,() => cancel.abort(),noop),safeFailure);
  assert.deepEqual((await readdir(parent)).sort(),['active',original].sort()); assert.equal(await readFile(join(parent,'active'),'utf8'),original);
  await mode('ok'); await restarted.verifyUser(user,signal);
});

test('authorization view distinguishes identity and token failures; revoke retires only the active generation',async t => {
  const {bootstrap,settings,mode,calls} = await fixture(t);
  await settings.install(draft,signal,noop); await settings.authorize(user,['task'],signal,noop,noop);
  const parent = join(settings.current.credentials,'users',user), active = await readFile(join(parent,'active'),'utf8');
  assert.deepEqual(await settings.scopes(user,signal),{id:user,label:'',bound:true,status:'valid',
    scopes:['offline_access','search:docs:read','task:task:read','task:task:write'],tokenStatus:'valid',verified:true});
  for (const [problem,status] of [['wrong-user','identity_mismatch'],['expired','expired'],['invalid-token','token_invalid']] as const) {
    await mode(problem); const actual = await settings.scopes(user,signal);
    assert.equal(actual.status,status); assert.equal(actual.verified,false);
    if (problem === 'wrong-user') assert.deepEqual(actual.scopes,[]);
  }
  await mode('logout-failed');
  await assert.rejects(settings.revoke(user,signal),safeFailure);
  assert.equal(await readFile(join(parent,'active'),'utf8'),active);
  await mode('ok');
  assert.deepEqual(await settings.revoke(user,signal),{loggedOut:true,upstreamConfirmed:false});
  await assert.rejects(readFile(join(parent,'active'),'utf8'),{code:'ENOENT'});
  await assert.rejects(stat(join(parent,active)),{code:'ENOENT'});
  assert.deepEqual((await settings.view(users)).users[0],{...users[0],bound:false,status:'unbound',scopes:[],verified:false});
  const invoked = await calls();
  assert.ok(invoked.some(c=>c.a.join(' ')==='auth status --json --verify'));
  assert.deepEqual(invoked.filter(c=>c.a[1]==='logout').at(-1)?.a,['auth','logout','--json']);
  assert.ok(invoked.every(c=>!JSON.stringify(c).includes('private-provider-data')));
});

test('operator user/verify target the active web generation and respect stdin without requiring a bootstrap tenant',async t => {
  const {bootstrap,settings} = await fixture(t); await settings.install(draft,signal,noop);
  const invoke = (...args:string[]) => spawnSync(process.execPath,['src/bind.ts',...args],{input:'fixture-secret-1\n',encoding:'utf8',timeout:5000,
    env:{ZEN_CREDENTIALS:bootstrap.credentials,ZEN_LARK_BIN:bootstrap.bin}});
  const result = invoke('user',user,'doc'); assert.equal(result.status,0,result.stderr);
  assert.ok(result.stderr.includes(url)); assert.doesNotMatch(result.stdout + result.stderr,/fixture-secret|private-provider-data/);
  assert.equal((await settings.view(users)).users[0]?.bound,true);
  assert.equal(invoke('verify',user).status,0); await settings.verifyUser(user,signal);
  const scopes = invoke('scopes',user); assert.equal(scopes.status,0,scopes.stderr);
  const scopeJson = scopes.stdout.trim().split('\n').find(line => line.startsWith('{"id":'));
  assert.ok(scopeJson, scopes.stdout); assert.equal(JSON.parse(scopeJson).status,'valid', scopes.stdout); assert.ok(JSON.parse(scopeJson).scopes.includes('task:task:write'));
  const revoked = invoke('revoke',user); assert.equal(revoked.status,0,revoked.stderr);
  assert.match(revoked.stdout,/无法报告上游撤权结果/); assert.doesNotMatch(revoked.stdout + revoked.stderr,/private-provider-data|fixture-secret/);
  assert.equal(invoke('verify',user).status,1);
  assert.equal(invoke('bot','cli_other').status,1);
});
