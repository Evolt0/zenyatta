import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFeishu, receiveKey, verifyBot } from '../src/feishu.ts';
import type { Incoming } from '../src/contracts.ts';

const user = 'ou_sender', chat = 'oc_chat', tenant = 'tenant_example';
const signal = new AbortController().signal;
const start = '2026-06-12T14:00:00+08:00', end = '2026-06-12T18:00:00+08:00';
const guid = 'b4285712-2295-49d7-a361-b4690918cf45';
const spec = {title:'First follow-up',source:'https://a.feishu.cn/docx/record',due:end};
// The normalized, flat stdout fixture mirrors events/im/message_receive_test.go
// at v1.0.100 (content has ALREADY been decoded; no tenant field is emitted).
const event = {type:receiveKey,event_id:'ev_test_text',id:'om_text_001',message_id:'om_text_001',
  timestamp:'1776409469273',create_time:'1776409468987',chat_id:chat,chat_type:'p2p',message_type:'text',
  sender_type:'user',sender_id:user,reply_to:'om_parent_001',content:'hello @Alice',mentions:[{key:'@_user_1',id:'ou_bot',name:'Alice'}]};
const message: Incoming = {id:event.message_id,tenant,user,chat,text:event.content,direct:true,human:true,time:Number(event.create_time)};
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),'zen-cli-')); t.after(() => rm(root,{recursive:true,force:true}));
  const bin = join(root,'test-cli.cjs'), bot = join(root,'bot'), userDir = join(root,'users',user), home = join(userDir,'g-ABC123');
  await mkdir(bot); await mkdir(home,{recursive:true}); await writeFile(join(userDir,'active'),'g-ABC123');
  // Black-box subprocess, never contacts Feishu; the ONLY injected input is bin
  // and a disposable credential root. Do not inherit host profiles or tokens.
  await writeFile(bin, `#!${await realpath(process.execPath)}
const fs=require('node:fs'),p=require('node:path');
const a=process.argv.slice(2),root=__dirname,i=a.at(-1),mode=fs.existsSync(p.join(root,'mode'))?fs.readFileSync(p.join(root,'mode'),'utf8'):'';
fs.appendFileSync(p.join(root,'calls'),JSON.stringify({a,home:process.env.HOME,config:process.env.LARKSUITE_CLI_CONFIG_DIR,data:process.env.LARKSUITE_CLI_DATA_DIR})+'\\n');
const send=d=>console.log(JSON.stringify({ok:true,identity:i,data:d,_notice:'not model input'}));
if(a[2]==='/open-apis/authen/v1/user_info')send({open_id:mode==='wrong-user'?'ou_wrong':${JSON.stringify(user)},tenant_key:mode==='wrong-tenant'?'other':${JSON.stringify(tenant)}});
else if(a[2]==='/open-apis/tenant/v2/tenant/query' && mode==='query-failed'){console.error('sensitive-cli-detail');process.exit(1)}
else if(a[2]==='/open-apis/tenant/v2/tenant/query')send({tenant:{tenant_key:${JSON.stringify(tenant)}}});
else if(a[2]==='/open-apis/bot/v3/info')send({open_id:'ou_bot'});
else if(a[0]==='auth' && a[1]==='status'){console.log(JSON.stringify({identities:{user:{openId:${JSON.stringify(user)},scope:'offline_access search:docs:read task:task:read task:task:write',tokenStatus:mode==='expired'?'expired':'valid',status:mode==='expired'?'missing':mode==='invalid-token'?'verify_failed':'ready',available:mode!=='expired'&&mode!=='invalid-token',verified:mode!=='expired'&&mode!=='invalid-token'}}}))}
else if(a[0]==='auth' && a[1]==='logout'){if(mode==='logout-failed'){console.error('secret logout diagnostic');process.exit(1)}console.log(JSON.stringify({ok:true,loggedOut:true}))}
else if(a[0]==='config' && a[1]==='init'){if(fs.readFileSync(0,'utf8').trim()!=='fixture-only')process.exit(1);console.log('{}')}
else if(a[0]==='auth' && a[1]==='login'){
 console.log(JSON.stringify({event:'device_authorization',verification_uri_complete:'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=fixture'}));
 console.log(JSON.stringify({event:'authorization_complete',user_open_id:${JSON.stringify(user)},granted:a[a.indexOf('--scope')+1].split(' '),refresh_token_issued:true}));
}
else if(a[0]==='event'&&a[1]==='consume'){
 const events=JSON.parse(fs.readFileSync(p.join(root,'events'),'utf8'));
 if(!fs.existsSync(p.join(root,'lost'))){fs.writeFileSync(p.join(root,'lost'),'yes');process.exit(4)}
 console.error('[event] ready event_key='+a[2]);
 console.error('[source] feishu-websocket: reconnecting (attempt 1)');
 console.error('[source] feishu-websocket: connected');
 // A closed stdin would make a real unbounded CLI exit before further events.
 process.stdin.resume(); process.stdin.on('end',()=>process.exit());
 for(const m of events)console.log(JSON.stringify(m));
} else if(a[1]==='stop')console.log('{}');
else if(a[0]==='api' && /^\\/open-apis\\/im\\/v1\\/chats\\/oc_/.test(a[2]))send({chat_mode:mode==='group-chat'?'group':'p2p',p2p_target_id:${JSON.stringify(user)},name:mode==='unnamed'?'':mode==='dirty-name'?'bad\\u0007name':'研发一群'});
else if(a[0]==='im') {fs.writeFileSync(p.join(root,'reply'),fs.readFileSync(0));send({message_id:a[1]==='+messages-send'?'om_brief':'om_reply',chat_id:${JSON.stringify(chat)}})}
else if(a[0]==='calendar')send(mode==='empty'?[]:[{summary:'Review',start_time:{datetime:${JSON.stringify(start)}},end_time:{datetime:${JSON.stringify(end)}},description:'private notes',attendees:['not needed']}]);
else if(a[0]==='docs'&&a[1]==='+search')send({has_more:true,page_token:'doc-next',results:[{title_highlighted:'<h>Review</h> notes',summary_highlighted:'Private <hb>summary</hb>',result_meta:{doc_types:'docx',url:'https://a.feishu.cn/docx/record',update_time_iso:${JSON.stringify(end)}},private_comment:'not returned'}]});
else if(a[0]==='docs'){if(mode==='hang'){fs.writeFileSync(p.join(root,'pid'),String(process.pid));require('node:net').connect(p.join(root,'ready.sock'))}else send({document:{content:a[a.indexOf('--doc')+1].endsWith('#share-section')?'Selected action':'Action B',reference_map:{comments:'unrelated private comment'}}})}
else if(a[0]==='task'&&a[1]==='+get-my-tasks')send({has_more:true,page_token:'task-next',items:[{guid:${JSON.stringify(guid)},summary:'First follow-up',completed:false,due_at:${JSON.stringify(end)},url:'https://a.feishu.cn/todo/task',private:'not returned'}]});
else if(a[0]==='task'&&a[1]==='+update')send({updated_fields:['summary','due'],tasks:[{guid:${JSON.stringify(guid)},confirmed:{summary:'Updated follow-up',due:{timestamp:'1770000000000'}}}]});
else if(a[0]==='task'&&a[1]==='+complete')send({guid:${JSON.stringify(guid)},status:'done',completed_at:'1770000000000',already_completed:false});
else if(a[0]==='task'){if(mode==='ambiguous'){console.error('secret diagnostic from provider');process.exit(1)}else if(mode==='no-id')send({url:'unverified'});else send({guid:${JSON.stringify(guid)}})}
else process.exit(2);
`,{mode:0o700});
  const cfg = {bin,credentials:root,tenant,zone:'Asia/Shanghai'};
  return {cfg,cli:makeFeishu(cfg),root,bot,home,mode:(s:string)=>writeFile(join(root,'mode'),s),
    calls:async ():Promise<{a:string[];home:string;config:string;data:string}[]> => (await readFile(join(root,'calls'),'utf8')).trim().split('\n').map(s=>JSON.parse(s))};
}

test('tenant verification suggests the exact scope without leaking CLI diagnostics', async t => {
  const f = await fixture(t); await f.mode('query-failed');
  await assert.rejects(verifyBot(f.cfg, f.bot, signal), (e: Error & { status?: number }) =>
    e.status === 502 && e.message.includes('tenant:tenant:readonly') && !e.message.includes('sensitive-cli-detail'));
});

test('consumes flat, ready-gated, reconnecting output; checks actual bot mention and original creation time', {timeout:7000}, async t=>{
  const f=await fixture(t), states:string[]=[], received:Incoming[]=[], stop=new AbortController();
  await writeFile(join(f.root,'events'),JSON.stringify([
    { ...event,tenant_key:'wrong'}, {...event,message_id:'../invalid'}, {...event,create_time:undefined}, event,
    {...event,message_id:'om_other',content:'@Alice',mentions:[{key:'@_user_1',name:'Alice',id:'ou_other'}]},
    {...event,message_id:'om_image',message_type:'image',content:'[Image: img_v3_key]',mentions:[],chat_type:'group'},
    {...event,chat_type:'group',message_id:'om_group',content:'@Alice /help @Bob',mentions:[...event.mentions,{key:'@_user_2',name:'Bob',id:'ou_other'}]},
    {...event,chat_type:'group',message_type:'post',content:'<at user_id="ou_bot">Alice</at>/fix error'},
    {...event,message_id:'om_bot',sender_id:'ou_bot'}
  ]));
  await f.cli.listen(stop.signal,m=>{received.push(m); if(received.length===6)stop.abort();},s=>states.push(s));
  assert.deepEqual(received[0],{...message,mentioned:true,parent:'om_parent_001'});
  assert.equal(received[1]?.mentioned,false); assert.equal(received[2]?.imageKey,'img_v3_key');
  assert.equal(received[2]?.direct,false); assert.equal(received[4]?.text,'/fix error'); assert.equal(received[5]?.human,false);
  assert.equal(received[3]?.mentioned,true); assert.equal(received[3]?.text,'/help @Bob');
  assert.ok(states.indexOf('reconnecting')<states.indexOf('ready')); assert.equal(states.at(-1),'stopped');
  const calls=await f.calls(); assert.equal(calls.filter(c=>c.a[1]==='consume').length,2);
  assert.ok(calls.every(c=>c.home===f.bot)); assert.deepEqual(calls.at(-1)?.a,['event','stop','--json']);
});

test('uses sender context, returns only relevant agenda/doc data, and requires an original-chat reply receipt',async t=>{
  const f=await fixture(t);
  assert.deepEqual(JSON.parse(await f.cli.agenda(user,start,end,signal)),[{start,end,title:'Review'}]);
  await f.mode('empty'); assert.deepEqual(JSON.parse(await f.cli.agenda(user,start,end,signal)),[]);
  assert.equal(await f.cli.document(user,'https://a.feishu.cn/docx/record?from=share',signal),'Action B');
  assert.equal(await f.cli.document(user,'https://a.feishu.cn/docx/record?from=share#share-section',signal),'Selected action');
  const body='@./not-a-file'; await f.cli.reply(message,body,signal);
  const calls=await f.calls();
  assert.ok(calls.slice(0,-1).every(c=>c.home===f.home && c.config===join(f.home,'config') && c.data===join(f.home,'data') && c.a.at(-1)==='user'));
  assert.deepEqual(calls.find(c=>c.a[0]==='calendar')?.a,['calendar','+agenda','--calendar-id','primary','--start',start,'--end',end,'--format','json','--as','user']);
  const reply = calls.at(-1)!.a;
  assert.deepEqual(reply.slice(0,7),['im','+messages-reply','--message-id','om_text_001','--msg-type','interactive','--content']);
  assert.deepEqual(JSON.parse(reply[7]!), { schema: '2.0', header: { title: { tag: 'plain_text', content: 'Zenyatta' }, template: 'blue' }, body: { elements: [{ tag: 'markdown', content: body }] } });
  assert.equal(reply[8], '--as'); assert.equal(reply[9], 'bot');
  assert.equal(calls.at(-1)?.home,f.bot);
  await assert.rejects(f.cli.reply({...message,chat:'oc_wrong'},'wrong chat',signal));
  await f.cli.reply({...message,direct:false,mentioned:true},'群回复',signal);
  await assert.rejects(f.cli.reply({...message,direct:false,mentioned:true,chat:'oc_wrong'},'群回复',signal));
  await assert.rejects(f.cli.reply({...message,direct:false,mentioned:false},'群回复',signal));
});

test('chatName reads the bot-visible group title, sanitizing control characters and blanks', async t => {
  const f = await fixture(t);
  assert.equal(await f.cli.chatName!(chat, signal), '研发一群');
  const calls = await f.calls();
  assert.deepEqual(calls.at(-1)!.a, ['api', 'GET', '/open-apis/im/v1/chats/oc_chat', '--as', 'bot']);
  assert.equal(calls.at(-1)!.home, f.bot);
  await f.mode('unnamed');
  assert.equal(await f.cli.chatName!(chat, signal), undefined);
  await f.mode('dirty-name');
  assert.equal(await f.cli.chatName!(chat, signal), undefined);
  await assert.rejects(f.cli.chatName!('../wrong', signal));
});

test('long replies are split into sequential cards instead of being rejected', async t => {
  const f = await fixture(t);
  const long = ('第一行结论\n' + '补充说明文字\n'.repeat(3000)); // ~21000 chars > CHUNK 18000
  await f.cli.reply(message, long, signal);
  const calls = (await f.calls()).filter(c => c.a[0] === 'im' && c.a[1] === '+messages-reply');
  assert.equal(calls.length, 2);
  const first = JSON.parse(calls[0]!.a[7]!);
  const second = JSON.parse(calls[1]!.a[7]!);
  assert.ok(first.body.elements[0].content.length <= 18_000);
  assert.match(second.body.elements[0].content, /^（续 2）/);
  // second card replies to the first card's message id, keeping the thread ordered
  assert.equal(calls[1]!.a[3], 'om_reply');
  const joined = first.body.elements[0].content + second.body.elements[0].content.replace(/^（续 2）\n/, '');
  assert.equal(joined, long);
  await assert.rejects(f.cli.reply(message, 'x'.repeat(200_001), signal));
});

test('never substitutes a user, borrows bot auth, or executes across tenants',async t=>{
  const f=await fixture(t);
  for(const mode of ['wrong-user','wrong-tenant']){
    await f.mode(mode); await assert.rejects(f.cli.createTask(user,spec,'draft27',signal),/身份不匹配/);
  }
  await assert.rejects(f.cli.agenda('ou_unbound',start,end,signal),/未绑定/);
  await assert.rejects(f.cli.agenda('../bot',start,end,signal));
  await assert.rejects(f.cli.agenda(user,start,'2027-06-15T00:00Z',signal));
  await assert.rejects(f.cli.document(user,'https://a.feishu.cn.attacker.example/wiki/doc',signal));
  await assert.rejects(f.cli.document(user,'file:///credentials',signal));
  assert.ok((await f.calls()).every(c=>c.a[2]==='/open-apis/authen/v1/user_info'));
});

test('task has explicit sender, concrete due date and stable UUID; no retries or optimistic receipt',async t=>{
  const f=await fixture(t);
  assert.equal(await f.cli.createTask(user,spec,'draft27',signal),guid);
  await f.mode('ambiguous'); await assert.rejects(f.cli.createTask(user,spec,'draft27',signal),(e:Error)=>!e.message.includes('secret diagnostic'));
  await f.mode('no-id'); await assert.rejects(f.cli.createTask(user,spec,'draft27',signal));
  await assert.rejects(f.cli.createTask(user,{...spec,due:'Friday'},'draft27',signal));
  const calls=(await f.calls()).filter(c=>c.a[0]==='task'); assert.equal(calls.length,3);
  const argv=calls[0]!.a, key=argv[argv.indexOf('--idempotency-key')+1];
  assert.match(key!,/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/);
  assert.equal(argv[argv.indexOf('--assignee')+1],user); assert.equal(argv[argv.indexOf('--due')+1],end);
  assert.equal(argv[argv.indexOf('--description')+1],spec.source); assert.deepEqual(calls[1]!.a,argv);
});

test('abort waits for the specific CLI process to exit and never returns a stale result',{timeout:5000},async t=>{
  const f=await fixture(t), stop=new AbortController(); await f.mode('hang');
  const server = createServer(); server.listen(join(f.root,'ready.sock'));
  await once(server,'listening');
  const started = once(server,'connection');
  t.after(()=>{server.close(); stop.abort();});
  const done=assert.rejects(f.cli.document(user,spec.source,stop.signal));
  await started;
  const pid = await readFile(join(f.root,'pid'),'utf8');
  stop.abort(); await done; assert.throws(()=>process.kill(Number(pid),0),{code:'ESRCH'});
});

test('document search and own-task operations use fixed argument shapes and filtered receipts',async t=>{
  const f=await fixture(t);
  assert.ok(f.cli.searchDocuments && f.cli.listTasks && f.cli.updateTask && f.cli.completeTask);
  assert.deepEqual(await f.cli.searchDocuments(user,'Review notes',signal),{
    hasMore:true,pageToken:'doc-next',items:[{title:'Review notes',summary:'Private summary',type:'docx',url:'https://a.feishu.cn/docx/record',updatedAt:end}]});
  assert.deepEqual(await f.cli.listTasks(user,{query:'follow-up',dueEnd:end},signal),{
    hasMore:true,pageToken:'task-next',items:[{guid,title:'First follow-up',completed:false,due:end,url:'https://a.feishu.cn/todo/task'}]});
  assert.deepEqual(await f.cli.updateTask(user,guid,{title:'Updated follow-up',due:end},signal),{
    guid,confirmed:{summary:'Updated follow-up',due:{timestamp:'1770000000000'}}});
  assert.deepEqual(await f.cli.completeTask(user,guid,signal),{guid,confirmed:{},alreadyCompleted:false});
  await assert.rejects(f.cli.searchDocuments(user,'x'.repeat(31),signal));
  await assert.rejects(f.cli.updateTask(user,'t104121',{title:'Wrong target'},signal));
  await assert.rejects(f.cli.completeTask(user,guid+',b4285712-2295-49d7-a361-b4690918cf45',signal));
  const calls=(await f.calls()).filter(c=>c.a[0]==='docs'||c.a[0]==='task');
  assert.deepEqual(calls[0]?.a,['docs','+search','--query','Review notes','--page-size','20','--format','json','--as','user']);
  assert.deepEqual(calls[1]?.a,['task','+get-my-tasks','--complete','false','--page-limit','5','--format','json','--query','follow-up','--due-end',end,'--as','user']);
  assert.deepEqual(calls[2]?.a,['task','+update','--task-id',guid,'--format','json','--summary','Updated follow-up','--due',end,'--as','user']);
  assert.deepEqual(calls[3]?.a,['task','+complete','--task-id',guid,'--format','json','--as','user']);
});

test('morning brief validates an existing private chat before sending through stdin',async t=>{
  const f=await fixture(t), body='# Morning brief\n- First follow-up';
  assert.ok(f.cli.sendPrivateMessage);
  await f.cli.sendPrivateMessage(user,chat,body,'morning-2026-06-12',signal);
  assert.equal(await readFile(join(f.root,'reply'),'utf8'),body);
  const calls=await f.calls();
  assert.deepEqual(calls[0]?.a,['api','GET',`/open-apis/im/v1/chats/${chat}`,'--as','bot']);
  assert.deepEqual(calls[1]?.a,['im','+messages-send','--chat-id',chat,'--markdown','-','--idempotency-key','morning-2026-06-12','--as','bot']);
  await f.mode('group-chat'); await assert.rejects(f.cli.sendPrivateMessage(user,chat,body,'morning-next',signal));
  assert.equal((await f.calls()).length,3);
});

test('terminal binding discovers the tenant without ZEN_TENANT and never activates a different OAuth user',async t=>{
  const f=await fixture(t), active=join(f.root,'users',user,'active');
  const invoke=(...args:string[])=>spawnSync(process.execPath,['src/bind.ts',...args],{input:'fixture-only\n',encoding:'utf8',timeout:6000,
    env:{ZEN_CREDENTIALS:f.root,ZEN_LARK_BIN:join(f.root,'test-cli.cjs')}});
  assert.equal(invoke('bot','cli_example').status,0);
  await f.mode('wrong-user');
  const denied=invoke('user',user,'calendar'); assert.equal(denied.status,1);
  assert.match(denied.stderr,/身份不匹配/); assert.equal(await readFile(active,'utf8'),'g-ABC123');
  await f.mode('ok');
  const bound=invoke('user',user,'calendar'); assert.equal(bound.status,0);
  assert.ok(!bound.stderr.includes('fixture-only')); assert.ok(!bound.stdout.includes('user_code'));
  assert.notEqual(await readFile(active,'utf8'),'g-ABC123'); assert.equal(invoke('verify',user).status,0);
  const calls=await f.calls();
  assert.ok(calls.filter(c=>c.a[0]==='auth').every(c=>c.a.join(' ')==='auth login --scope calendar:calendar.event:read --json'));
  assert.ok(calls.every(c=>!c.a.includes('fixture-only')));
});
