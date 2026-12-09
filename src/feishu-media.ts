import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Incoming } from './contracts.ts';
import type { Evidence, MediaPort } from './developer-contracts.ts';
import { cliEnv, listenBotEvents, verifyBot, type FeishuConfig } from './feishu.ts';

const cardKey = 'card.action.trigger';
const messageID = /^om_[\w-]{1,120}$/, chatID = /^oc_[\w-]{1,100}$/, userID = /^ou_[\w-]{1,100}$/;
const imageKey = /^img_[\w-]{1,200}$/, uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const maxBytes = 8 * 1024 * 1024, lifetime = 2 * 60 * 60_000;
const unreadable = () => new Error('无法读取所给消息、引用或截图；请重新发送文字或 PNG、JPEG、WebP 截图（最多 4 张，共 8 MiB）。');
const cardError = () => new Error('无法向原私聊发送修复确认卡。');
function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function matches(value: unknown, pattern: RegExp): value is string { return typeof value === 'string' && pattern.test(value); }
type BotCall = (args: string[], signal: AbortSignal) => Promise<unknown>;
type ImageRef = { message: string; key: string };

// Only typed body.content fields in a message returned by GET are resource capabilities.
// Text/Markdown links and rendered [Image: ...] markers are never interpreted as keys.
function material(row: Record<string, unknown>, id: string, refs: ImageRef[]): string {
  const raw = obj(row.body).content;
  if (typeof raw !== 'string' || raw.length > 256_000) throw unreadable();
  const body = obj(JSON.parse(raw));
  const add = (key: unknown) => {
    if (!matches(key, imageKey)) throw unreadable();
    if (refs.some(r => r.message === id && r.key === key)) return;
    if (refs.length >= 4) throw unreadable();
    refs.push({message: id, key});
  };
  if (row.msg_type === 'text' && typeof body.text === 'string' && body.text.trim()) return body.text;
  if (row.msg_type === 'image') { add(body.image_key); return ''; }
  if (row.msg_type === 'interactive') return cardText(body);
  if (row.msg_type !== 'post' || (Array.isArray(body.files) && body.files.length)) throw unreadable();
  // Both the GET result's unwrapped locale and Feishu's localized post form occur in practice.
  const post = 'content' in body || 'content_v2' in body ? body : obj(body.zh_cn ?? body.en_us ?? body.ja_jp);
  const paragraphs = Array.isArray(post.content) && post.content.length ? post.content : post.content_v2;
  if (!Array.isArray(paragraphs)) throw unreadable();
  const lines: string[] = typeof post.title === 'string' && post.title ? [post.title] : [];
  const initialCount = refs.length;
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) throw unreadable();
    let line = '';
    for (const item of paragraph) {
      const span = obj(item);
      switch (span.tag) {
        case 'img': add(span.image_key); break;
        case 'text': case 'code_block': case 'a': case 'md':
          if (typeof span.text !== 'string') throw unreadable();
          line += span.text; break;
        case 'at': if (typeof span.user_name === 'string') line += '@' + span.user_name; break;
        case 'hr': line += '\n'; break;
        case 'emotion': break;
        default: throw unreadable();
      }
    }
    if (line) lines.push(line);
  }
  const text = lines.join('\n');
  if (!text.trim() && refs.length === initialCount) throw unreadable();
  return text;
}

function cardText(value: unknown, depth = 0): string {
  if (depth > 4) return '';
  const card = obj(value), body = obj(card.body), elements = Array.isArray(body.elements) ? body.elements : [];
  const parts: string[] = [];
  const header = obj(card.header), title = obj(header.title);
  if (typeof title.content === 'string' && title.content) parts.push(title.content);
  const walk = (items: unknown[]) => {
    for (const item of items.slice(0, 60)) {
      const element = obj(item);
      if (typeof element.content === 'string' && (element.tag === 'markdown' || element.tag === 'plain_text')) parts.push(element.content);
      else if (element.tag === 'div') {
        const text = obj(element.text);
        if (typeof text.content === 'string') parts.push(text.content);
      }
      if (Array.isArray(element.elements)) walk(element.elements);
      if (Array.isArray(element.columns)) walk(element.columns);
    }
  };
  walk(elements);
  return parts.join('\n').slice(0, 8000);
}

function imageType(b: Buffer): string {
  if (b.length >= 45 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a &&
      b.readUInt32BE(8) === 13 && b.toString('latin1',12,16) === 'IHDR' && b.toString('latin1',b.length-8,b.length-4) === 'IEND') return 'image/png';
  if (b.length >= 12 && b.readUInt16BE(0) === 0xffd8 && b[2] === 0xff && b.readUInt16BE(b.length-2) === 0xffd9) return 'image/jpeg';
  if (b.length >= 24 && b.toString('latin1',0,4) === 'RIFF' && b.readUInt32LE(4) === b.length - 8 &&
      b.toString('latin1',8,12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(b.toString('latin1',12,16))) return 'image/webp';
  throw unreadable();
}

// The pinned shortcut streams to an atomic temporary file and returns a JSON receipt.
// RLIMIT_FSIZE also constrains that intermediate file (checking only after download is too late).
// No caller-supplied path or command source. All variable values are separate argv entries.
async function screenshot(cfg: FeishuConfig, home: string, ref: ImageRef, remaining: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (remaining <= 0) throw unreadable();
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'zen-fs-media-'));
  try {
    const path = join(dir,'image.bin'), deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
    deadline.throwIfAborted();
    const child = spawn('/bin/sh', ['-c', 'ulimit -c 0 && ulimit -f "$1" && shift && exec "$@"', 'resource',
      String(Math.ceil(remaining / 512)), cfg.bin, 'im', '+messages-resources-download', '--message-id', ref.message,
      '--file-key', ref.key, '--type', 'image', '--output', 'image.bin', '--as', 'bot'],
      { cwd: dir, env: cliEnv(home,cfg.zone), stdio: ['ignore','pipe','ignore'] });
    const kill = () => { child.kill('SIGKILL'); };
    deadline.addEventListener('abort',kill,{once:true});
    let size = 0;
    const output: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 16_384) kill(); else output.push(chunk);
    });
    try {
      const [code] = await once(child,'close');
      deadline.throwIfAborted();
      if (code !== 0 || size > 16_384) throw unreadable();
    } finally { deadline.removeEventListener('abort',kill); }
    const result = obj(JSON.parse(Buffer.concat(output,size).toString())), data = obj(result.data);
    if (result.ok !== true || result.identity !== 'bot' || data.saved_path !== path || typeof data.size_bytes !== 'number' ||
        !Number.isSafeInteger(data.size_bytes) || data.size_bytes <= 0 || data.size_bytes > remaining) throw unreadable();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await file.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size !== data.size_bytes) throw unreadable();
      const bytes = await file.readFile({ signal: deadline });
      if (bytes.length !== st.size) throw unreadable();
      return { image: { mimeType: imageType(bytes), data: bytes.toString('base64') }, size: bytes.length };
    } finally { await file.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function makeMedia(cfg: FeishuConfig, botCall: BotCall): MediaPort {
  if (!isAbsolute(cfg.bin) || !isAbsolute(cfg.credentials)) throw new Error('飞书配置无效。');
  const home = join(cfg.credentials,'bot');
  const pending = new Map<string, { kind:'fix'; id:string; bot:string; card:string; chat:string; user:string; expires:number } | { kind:'stop'; job:number; bot:string; card:string; chat:string; user:string; expires:number }>();
  const seen = new Map<string, number>();
  const scope = (m: Incoming) => !!cfg.tenant && m.human && m.tenant === cfg.tenant && matches(m.id,messageID) && matches(m.chat,chatID) && matches(m.user,userID);
  const get = async (m: Incoming, id: string, signal: AbortSignal) => {
    if (!matches(id,messageID)) throw unreadable();
    const {items} = obj(await botCall(['api','GET',`/open-apis/im/v1/messages/${id}`],signal));
    signal.throwIfAborted();
    if (!Array.isArray(items) || items.length !== 1) throw unreadable();
    const row = obj(items[0]), sender = obj(row.sender);
    if (row.message_id !== id || row.chat_id !== m.chat || row.deleted === true || row.recalled === true ||
        !matches(sender.id,/^[\w-]{1,128}$/) || (sender.sender_type !== 'user' && sender.sender_type !== 'app') ||
        (id === m.id && (sender.sender_type !== 'user' || sender.id !== m.user)) ||
        (sender.tenant_key && sender.tenant_key !== cfg.tenant)) throw unreadable();
    return row;
  };
  return {
    async evidence(m, signal): Promise<Evidence> {
      try {
        signal.throwIfAborted();
        if (!scope(m) || m.fixAction || (!m.direct && !m.mentioned)) throw unreadable();
        const original = await get(m,m.id,signal), parent = original.parent_id || undefined;
        if ((m.parent && parent !== m.parent) || parent === m.id || (parent && !matches(parent,messageID))) throw unreadable();
        const refs: ImageRef[] = [];
        let text = material(original,m.id,refs);
        if (m.imageKey && (original.msg_type !== 'image' || refs[0]?.key !== m.imageKey)) throw unreadable();
        if (matches(parent,messageID)) {
          const quote = material(await get(m,parent,signal),parent,refs);
          if (quote) text += '\n\n引用：\n' + quote;
        }
        if (text.length > 8000) text = text.slice(0,7984) + '\n[文字已截断]';
        let remaining = maxBytes;
        const images: Evidence['images'] = [];
        for (const ref of refs) {
          const { image, size } = await screenshot(cfg,home,ref,remaining,signal);
          remaining -= size; images.push(image);
        }
        signal.throwIfAborted();
        return { text, images };
      } catch { signal.throwIfAborted(); throw unreadable(); }
    },
    async card(m,id,summary,signal) {
      signal.throwIfAborted();
      if (!scope(m) || !m.direct || !matches(id,uuid) || typeof summary !== 'string' || !summary.trim() || summary.length > 8000) throw cardError();
      const now = Date.now();
      for (const [key,p] of pending) if (p.expires <= now) pending.delete(key);
      if (pending.size >= 2048) throw cardError();
      const bot = await verifyBot(cfg,home,signal), nonce = randomUUID();
      // Verify the private reply anchor before disclosing the summary, not just after sending it.
      await get(m,m.id,signal);
      const plain = (content: string) => ({ tag: 'plain_text', content });
      const button = (action: 'confirm'|'cancel', label: string) => ({ tag: 'button', type: action === 'confirm' ? 'primary_filled' : 'default',
        text: plain(label), behaviors: [{ type: 'callback', value: { id: nonce, action } }] });
      const card = { schema: '2.0', header: { title: plain('确认修复操作'), template: 'blue' }, body: { elements: [
        { tag: 'div', text: plain(summary) }, button('confirm','确认'), button('cancel','取消') ] } };
      signal.throwIfAborted();
      const data = obj(await botCall(['im','+messages-reply','--message-id',m.id,'--msg-type','interactive','--content',JSON.stringify(card)],signal));
      signal.throwIfAborted();
      if (!matches(data.message_id,messageID) || data.message_id === m.id || data.chat_id !== m.chat) throw cardError();
      pending.set(nonce,{ kind:'fix', id, bot, card: data.message_id, chat: m.chat, user: m.user, expires: now + lifetime });
    },
    async progress(m, jobId, summary, signal) {
      signal.throwIfAborted();
      if (!scope(m) || !m.direct || !Number.isSafeInteger(jobId) || jobId < 1 || typeof summary !== 'string' || !summary.trim() || summary.length > 1800) throw cardError();
      const now = Date.now();
      for (const [key,p] of pending) if (p.expires <= now) pending.delete(key);
      if (pending.size >= 2048) throw cardError();
      const bot = await verifyBot(cfg,home,signal), nonce = randomUUID();
      await get(m,m.id,signal);
      const plain = (content: string) => ({ tag: 'plain_text', content });
      const card = { schema: '2.0', header: { title: plain(`任务 #${jobId} 进行中`), template: 'blue' }, body: { elements: [
        { tag: 'div', text: plain(summary) },
        { tag: 'button', type: 'danger', text: plain('停止任务'), behaviors: [{ type: 'callback', value: { id: nonce, action: 'stop', job: jobId } }] },
      ] } };
      signal.throwIfAborted();
      const data = obj(await botCall(['im','+messages-reply','--message-id',m.id,'--msg-type','interactive','--content',JSON.stringify(card)],signal));
      signal.throwIfAborted();
      if (!matches(data.message_id,messageID) || data.message_id === m.id || data.chat_id !== m.chat) throw cardError();
      pending.set(nonce,{ kind:'stop', job:jobId, bot, card: data.message_id, chat: m.chat, user: m.user, expires: now + lifetime });
    },
    listen(signal,receive,state) {
      if (!cfg.tenant) return Promise.reject(new Error('请先在系统设置中验证并保存飞书应用。'));
      return listenBotEvents(cfg,cardKey,signal,(line,bot) => {
        let event, value;
        try {
          event = obj(JSON.parse(line));
          if (event.type !== cardKey || event.host !== 'im_message' || event.action_tag !== 'button' || event.form_value ||
              ('tenant_key' in event && event.tenant_key !== cfg.tenant) || !matches(event.event_id,/^[\w-]{1,128}$/) ||
              !matches(event.timestamp,/^\d{13}$/) || typeof event.action_value !== 'string' || event.action_value.length > 150) return;
          value = obj(JSON.parse(event.action_value));
        } catch { return; }
        if (!matches(value.id,uuid) || (value.action !== 'confirm' && value.action !== 'cancel' && value.action !== 'stop')) return;
        const job = value.job;
        if (value.action === 'stop' ? typeof job !== 'number' || !Number.isSafeInteger(job) || job < 1 || Object.keys(value).length !== 3 : Object.keys(value).length !== 2) return;
        const p = pending.get(value.id), now = Date.now();
        if (!p || p.expires <= now || p.bot !== bot || event.operator_id !== p.user || event.chat_id !== p.chat || event.message_id !== p.card) return;
        if (p.kind === 'stop' ? value.action !== 'stop' || job !== p.job : value.action === 'stop') return;
        for (const [key,expiry] of seen) { if (expiry > now) break; seen.delete(key); }
        if (seen.has(event.event_id)) return;
        seen.set(event.event_id,now + lifetime); pending.delete(value.id);
        // Replyable Feishu message ID, never the callback update token or untrusted card_content.
        if (p.kind === 'stop') {
          receive({ tenant: cfg.tenant, id: p.card, chat: p.chat, user: p.user, time: Number(event.timestamp),
            direct: true, human: true, text: `/stop ${p.job}` });
        } else {
          receive({ tenant: cfg.tenant, id: p.card, chat: p.chat, user: p.user, time: Number(event.timestamp),
            direct: true, human: true, text: '', fixAction: { id: p.id, confirm: value.action === 'confirm' } });
        }
      },state).finally(() => { pending.clear(); seen.clear(); });
    },
  };
}
