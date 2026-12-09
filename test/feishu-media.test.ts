import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Incoming } from '../src/contracts.ts';
import { makeMedia } from '../src/feishu-media.ts';

const human: Incoming = { tenant:'tenant', chat:'oc_chat_001', user:'ou_operator', id:'om_origin', direct:true, human:true, time:1776409469273, text:'/fix' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=';
const signal = new AbortController().signal;
function row(message_id:string, msg_type:string, body:unknown) {
  return { message_id, msg_type, chat_id:human.chat, sender:{sender_type:'user',id:human.user,id_type:'open_id',tenant_key:'tenant'},
    body:{content:JSON.stringify(body)} };
}

// Only the transport executable is replaced. The protocol fixtures are the v1.0.100
// events/im/card_action_test.go flattened shape, im_messages_reply.go receipt, and
// shortcuts/im/convert_lib/{text,resource_extract}_test.go message content forms.
async function setup(t:TestContext) {
  const root = await mkdtemp(join(tmpdir(),'zen-media-test-')), home = join(root,'bot'), bin = join(root,'lark');
  t.after(() => rm(root,{recursive:true,force:true}));
  await mkdir(home);
  await writeFile(join(home,'bot-id'),'ou_bot');
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2), h = process.env.HOME, read = n => fs.readFileSync(path.join(h,n),'utf8');
const out = (data,identity='bot') => process.stdout.write(JSON.stringify({ok:true,identity,data})+'\\n');
if (a.join(' ') === 'api GET /open-apis/tenant/v2/tenant/query --as bot') out({tenant:{tenant_key:'tenant'}});
else if (a.join(' ') === 'api GET /open-apis/bot/v3/info --as bot') out({open_id:read('bot-id')});
else if (a.join(' ') === 'event stop --json') out({});
else if (a.join(' ') === 'event consume card.action.trigger --as bot') {
  process.stderr.write('[event] ready event_key=card.action.trigger\\n'); process.stdout.write(read('events')); process.stdin.resume();
} else if (a[0]==='im' && a[1]==='+messages-resources-download' && a[2]==='--message-id' && a[4]==='--file-key' && a.slice(6).join(' ')==='--type image --output image.bin --as bot') {
  const key=a[5], f=path.join(process.cwd(),'image.bin');
  fs.appendFileSync(path.join(h,'downloads'),JSON.stringify({owner:a[3],key,dir:process.cwd()})+'\\n');
  if(key==='img_wait') { require('node:net').connect(Number(read('ready-port')),'127.0.0.1'); }
  else {
    const bytes=Buffer.from(read(key),'base64'); fs.writeFileSync(f,bytes);
    out({saved_path:key==='img_path'?path.join(h,key):f, size_bytes:key==='img_size'?bytes.length+1:bytes.length},key==='img_identity'?'user':'bot');
  }
} else process.exit(2);\n`, {mode:0o700});
  return { home, cfg:{tenant:'tenant',zone:'UTC',credentials:root,bin} };
}

test('empty tenant allows the local console to boot but cannot read content or subscribe', async t => {
  const {cfg}=await setup(t);
  const media=makeMedia({...cfg,tenant:''},async()=>assert.fail('unconfigured media must not call Feishu'));
  await assert.rejects(media.evidence({...human,tenant:''},signal),/无法读取/);
  await assert.rejects(media.listen(signal,()=>assert.fail(),()=>assert.fail()),/验证并保存飞书应用/);
});

test('reads only the original and its same-chat direct parent; never follows literal markers, links or grandparents', async t => {
  const {home,cfg} = await setup(t), calls:string[] = [];
  await writeFile(join(home,'img_123'),png);
  const rows = [
    {...row(human.id,'text',{text:'/fix 调查 [Image: img_untrusted] https://example.org/error.png'}), parent_id:'om_parent'},
    {...row('om_parent','post',{zh_cn:{title:'Traceback',content:[[ {tag:'code_block',language:'go',text:'line 1\nline 2'} ],
      [{tag:'img',image_key:'img_123'}, {tag:'img',image_key:'img_123'}], [{tag:'a',text:'logs',href:'file:///etc/passwd'}]]}}),parent_id:'om_grandparent'},
  ];
  const media = makeMedia(cfg,async args => {
    assert.deepEqual(args.slice(0,2),['api','GET']); calls.push(args[2]);
    return {items:rows.filter(r => args[2] === `/open-apis/im/v1/messages/${r.message_id}`)};
  });
  const result = await media.evidence({...human,parent:'om_parent'},signal);
  assert.equal(result.text,'/fix 调查 [Image: img_untrusted] https://example.org/error.png\n\n引用：\nTraceback\nline 1\nline 2\nlogs');
  assert.deepEqual(result.images,[{mimeType:'image/png',data:png}]);
  assert.deepEqual(calls,['/open-apis/im/v1/messages/om_origin','/open-apis/im/v1/messages/om_parent']);
  const download = JSON.parse((await readFile(join(home,'downloads'),'utf8')).trim());
  assert.equal(download.owner,'om_parent'); assert.equal(download.key,'img_123');
  await assert.rejects(access(download.dir),{code:'ENOENT'});
});

test('rejects missing identity, cross-chat quotes, unrelated images and excess resources before any download', async t => {
  const {home,cfg} = await setup(t);
  const orig = {...row(human.id,'text',{text:'/fix'}),parent_id:'om_parent'};
  const quote = row('om_parent','image',{image_key:'img_x'});
  for (const [origin,parent] of [
    [{...orig,sender:{id:'ou_other',sender_type:'user'}},quote], [{...orig,chat_id:''},quote], [orig,{...quote,sender:{}}],
    [orig,{...quote,chat_id:'oc_other'}], [orig,{...quote,deleted:true}], [orig,{...quote,message_id:'om_other'}],
    [{...orig,parent_id:'om_changed'},quote], [orig,row('om_parent','image',{image_key:'../../credential'})],
    [orig,row('om_parent','post',{content:[Array.from({length:5},(_,i)=>({tag:'img',image_key:'img_'+i}))]})],
    [orig,row('om_parent','file',{file_key:'file_123',file_name:'logs.txt'})],
  ]) {
    const media = makeMedia(cfg, async args => ({items:[args[2].endsWith(human.id) ? origin : parent]}));
    await assert.rejects(media.evidence({...human,parent:'om_parent'},signal), /无法读取/);
  }
  const direct = makeMedia(cfg,async()=>({items:[row(human.id,'image',{image_key:'img_right'})]}));
  await assert.rejects(direct.evidence({...human,imageKey:'img_other'},signal),/无法读取/);
  let unauthorizedCalls = 0;
  const guarded = makeMedia(cfg,async()=>{unauthorizedCalls++; return {};});
  for (const m of [{...human,user:''},{...human,chat:''},{...human,tenant:'other'},{...human,direct:false},{...human,human:false}])
    await assert.rejects(guarded.evidence(m,signal));
  assert.equal(unauthorizedCalls,0);
  await assert.rejects(access(join(home,'downloads')),{code:'ENOENT'});
});

test('accepts four referenced screenshots in a permitted group, identifying each by its bytes', async t => {
  const {home,cfg}=await setup(t);
  // White 1×1 WebP and 2×2 JPEG, encoded from pixels rather than file-name/MIME hints.
  const webp=Buffer.from('524946461e000000574542505650384c110000002f0000000007d0fffef7bfff8188e87f0000','hex').toString('base64');
  const jpeg='/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEsAAQEAAAAAAAAAAAAAAAAAAAAHAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgACAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8Av4AP/9k=';
  const contents=[webp,jpeg,png,png];
  const elements=contents.map((_,i)=>({tag:'img',image_key:'img_'+i}));
  await Promise.all(contents.map((data,i)=>writeFile(join(home,elements[i].image_key),data)));
  const media=makeMedia(cfg,async()=>({items:[row(human.id,'post',{content:[elements]})]}));
  const evidence=await media.evidence({...human,direct:false,mentioned:true},signal);
  assert.deepEqual(evidence.images,['image/webp','image/jpeg','image/png','image/png'].map((mimeType,i)=>({mimeType,data:contents[i]})));
});

test('validates signature, output path, bot receipt, byte count and cumulative limit; always removes downloaded files', async t => {
  const {home,cfg} = await setup(t);
  const media = (keys:string[]) => makeMedia(cfg,async()=>({items:[row(human.id,'post',{content:[keys.map(key=>({tag:'img',image_key:key}))]})]}));
  for (const k of ['img_bad','img_size','img_path','img_identity']) {
    await writeFile(join(home,k),k==='img_bad' ? Buffer.from('<svg>not an image</svg>').toString('base64') : png);
    await assert.rejects(media([k]).evidence(human,signal),/无法读取/);
  }
  const large = Buffer.alloc(4*1024*1024+1);
  large.set(Buffer.from(png,'base64')); large.write('IEND',large.length-8,'ascii');
  for (const k of ['img_large1','img_large2']) await writeFile(join(home,k),large.toString('base64'));
  await assert.rejects(media(['img_large1','img_large2']).evidence(human,signal),/无法读取/);
  for (const line of (await readFile(join(home,'downloads'),'utf8')).trim().split('\n'))
    await assert.rejects(access(JSON.parse(line).dir),{code:'ENOENT'});
});

test('cancelling an in-flight resource download terminates the child and removes its private directory', async t => {
  const {home,cfg} = await setup(t), abort = new AbortController();
  const media = makeMedia(cfg,async()=>({items:[row(human.id,'image',{image_key:'img_wait'})]}));
  const ready = createServer(peer => {peer.resume();abort.abort();});
  ready.listen(0,'127.0.0.1'); await once(ready,'listening'); t.after(()=>{ready.close();});
  const addr=ready.address(); assert.ok(addr && typeof addr==='object');
  await writeFile(join(home,'ready-port'),String(addr.port));
  await assert.rejects(media.evidence(human,AbortSignal.any([abort.signal,AbortSignal.timeout(6000)])),{name:'AbortError'});
  const download = JSON.parse((await readFile(join(home,'downloads'),'utf8')).trim());
  await assert.rejects(access(download.dir),{code:'ENOENT'});
});

test('flattened bot button events are bound to the app, message, chat and operator; callbacks carry no update token or card text', async t => {
  const {home,cfg} = await setup(t);
  const ids = ['43fd420a-32e7-46a3-a007-f67ffb949761','c8bc7289-f924-4d03-be7c-0360fc5e14ee','a094a075-e39c-488f-bcc6-e4c918553469'];
  const values:{id:string;action:string}[][] = [];
  const media = makeMedia(cfg,async args=>{
    if (args[0] === 'api') return {items:[row(human.id,'text',{text:'/fix'})]};
    assert.deepEqual(args.slice(0,7),['im','+messages-reply','--message-id',human.id,'--msg-type','interactive','--content']);
    const c=JSON.parse(args[7]); assert.equal(c.schema,'2.0'); assert.equal(c.body.elements[0].text.tag,'plain_text');
    values.push(c.body.elements.slice(1).map((b:{behaviors:{type:string;value:{id:string;action:string}}[]})=>{
      assert.equal(b.behaviors[0].type,'callback'); assert.deepEqual(Object.keys(b.behaviors[0].value).sort(),['action','id']); return b.behaviors[0].value;
    }));
    return {message_id:'om_card_'+values.length,chat_id:human.chat};
  });
  await assert.rejects(media.card({...human,direct:false},ids[0],'分支与 PR',signal));
  await assert.rejects(media.card({...human,chat:'oc_stale'},ids[0],'分支与 PR',signal));
  await writeFile(join(home,'bot-id'),'ou_other_app_bot');
  await media.card(human,ids[0],'分支与 PR',signal);
  await writeFile(join(home,'bot-id'),'ou_bot');
  await media.card(human,ids[1],'分支与 PR',signal); await media.card(human,ids[2],'分支与 PR',signal);
  const flat = (n:number, action:number, event_id:string) => ({type:'card.action.trigger',event_id,timestamp:'1776409469273',
    operator_id:'ou_operator',message_id:'om_card_'+n,chat_id:'oc_chat_001',host:'im_message',token:'not-for-receiver',
    action_tag:'button',action_value:JSON.stringify(values[n-1][action]),checked:false,card_content:'private DSL'});
  const first=flat(2,0,'ev_btn_001'), invalid=flat(2,1,'ev_reject'), cancel=flat(3,1,'ev_btn_002');
  const refused = [flat(1,0,'ev_other_bot'),{...invalid,operator_id:''},{...invalid,operator_id:'ou_other'}, {...invalid,chat_id:''},
    {...invalid,message_id:'om_origin'}, {...invalid,chat_id:'oc_other'}, {...invalid,tenant_key:'other'}, {...invalid,event_id:''},
    {...invalid,form_value:'{"field":"value"}'},{...invalid,action_tag:'input'}, {...invalid,host:'im_top_notice'},
    {...invalid,action_value:JSON.stringify({id:values[1][0].id,action:['confirm']})}];
  await writeFile(join(home,'events'),[...refused,first,first,flat(2,1,'ev_again'),flat(3,0,first.event_id),cancel].map(e=>JSON.stringify(e)).join('\n')+'\n');
  const abort = new AbortController(), received:Incoming[]=[];
  await media.listen(AbortSignal.any([abort.signal,AbortSignal.timeout(6000)]), m=>{received.push(m); if(m.id==='om_card_3') abort.abort();},()=>{});
  assert.deepEqual(received,[{...human,id:'om_card_2',text:'',fixAction:{id:ids[1],confirm:true}},
    {...human,id:'om_card_3',text:'',fixAction:{id:ids[2],confirm:false}}]);
});
