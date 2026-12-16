import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { FeishuPort, Incoming, ReplyMode } from './contracts.ts';
import { buildReplyCard, shouldUseCard, splitReply } from './feishu-reply.ts';
import { SettingsError } from './settings-contracts.ts';
import { elapsed, inRequest } from './requests.ts';

export interface FeishuConfig { tenant: string; bin: string; credentials: string; zone: string }
export interface FeishuDocumentHit {
  title: string;
  url: string;
  type?: string;
  summary?: string;
  updatedAt?: string;
}
export interface FeishuDocumentSearch {
  items: FeishuDocumentHit[];
  hasMore: boolean;
  pageToken?: string;
}
export interface FeishuTask {
  guid: string;
  title: string;
  completed: boolean;
  due?: string;
  url?: string;
}
export interface FeishuTaskList {
  items: FeishuTask[];
  hasMore: boolean;
  pageToken?: string;
}
export interface FeishuTaskUpdate {
  title?: string;
  due?: string;
  description?: string;
}
export interface FeishuTaskWriteReceipt {
  guid: string;
  confirmed: Record<string, unknown>;
  alreadyCompleted?: boolean;
}
export type FeishuAuthorizationStatus = 'valid' | 'expired' | 'identity_mismatch' | 'token_invalid' | 'unavailable';
export interface FeishuAuthorization {
  user: string;
  status: FeishuAuthorizationStatus;
  scopes: string[];
  tokenStatus?: string;
  verified: boolean;
}
export interface FeishuRevocation {
  loggedOut: boolean;
  upstreamConfirmed: false;
}
export const receiveKey = 'im.message.receive_v1';
const OPEN = /^ou_[a-zA-Z0-9_-]{1,100}$/;
const MSG = /^om_[a-zA-Z0-9_-]{1,120}$/;
const CHAT = /^oc_[a-zA-Z0-9_-]{1,100}$/;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const generation = /^g-[A-Za-z0-9]{6}$/;
const unavailable = () => new Error('飞书请求未完成；请检查连接、绑定和应用权限。');
const invalid = () => new Error('飞书请求参数无效。');
function record(x: unknown): Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {};
}
function matches(x: unknown, re: RegExp): x is string { return typeof x === 'string' && re.test(x); }
function text(x: unknown, max: number): x is string { return typeof x === 'string' && x.trim() !== '' && x.length <= max && !x.includes('\0'); }
export function userDirectory(credentials: string, user: string) {
  if (!isAbsolute(credentials) || !matches(user, OPEN)) throw invalid();
  return join(credentials, 'users', user);
}
export async function activeUserHome(credentials: string, user: string) {
  const dir = userDirectory(credentials, user);
  const id = await readFile(join(dir, 'active'), 'utf8').catch(() => '');
  if (!generation.test(id)) throw new Error('个人飞书账号未绑定，请联系管理员。');
  return join(dir, id);
}
export function cliEnv(home: string, zone: string): NodeJS.ProcessEnv {
  return { HOME: home, TZ: zone, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    LARKSUITE_CLI_CONFIG_DIR: join(home, 'config'), LARKSUITE_CLI_DATA_DIR: join(home, 'data'),
    LARKSUITE_CLI_LOG_DIR: '/dev/null', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' };
}

type Failure = 'timeout' | 'cancelled' | 'permission' | 'auth' | 'rate_limit' | 'network' | 'upstream';
export class FeishuCLIError extends Error {
  readonly kind: Failure;
  readonly upstreamCode?: number;
  constructor(kind: Failure, upstreamCode?: number) {
    super(kind === 'cancelled' ? '飞书操作已停止。' : '飞书请求未完成；请检查连接、绑定和应用权限。');
    this.kind = kind;
    this.upstreamCode = upstreamCode;
  }
}

// Translate only known commands and path shapes. The fallback must never be argv.
function operation([command, verb, path = '']: string[]) {
  if (command === 'api' && verb === 'GET') {
    switch (path) {
      case '/open-apis/authen/v1/user_info': return 'user.verify';
      case '/open-apis/tenant/v2/tenant/query': return 'tenant.verify';
      case '/open-apis/bot/v3/info': return 'bot.verify';
      case '/open-apis/contact/v3/scopes': return 'directory.scopes';
      case '/open-apis/contact/v3/departments/batch': return 'directory.department_names';
      case '/open-apis/contact/v3/users/batch': return 'directory.user_names';
      case '/open-apis/contact/v3/users/find_by_department': return 'directory.users';
      case '/open-apis/im/v1/chats': return 'directory.chats';
    }
    if (/^\/open-apis\/contact\/v3\/departments\/[^/]+\/children$/.test(path)) return 'directory.departments';
    if (/^\/open-apis\/im\/v1\/chats\/[^/]+\/members$/.test(path)) return 'directory.members';
    if (/^\/open-apis\/im\/v1\/chats\/[^/]+$/.test(path)) return 'im.chat';
    if (/^\/open-apis\/im\/v1\/messages\/[^/]+$/.test(path)) return 'im.message';
  }
  if (command === 'im' && (verb === '+messages-reply' || verb === '+messages-send')) return verb === '+messages-send' ? 'im.send' : 'im.reply';
  if (command === 'im' && verb === 'messages' && path === 'patch') return 'im.patch';
  if (command === 'calendar' && verb === '+agenda') return 'calendar.agenda';
  if (command === 'docs' && verb === '+fetch') return 'docs.fetch';
  if (command === 'docs' && verb === '+search') return 'docs.search';
  if (command === 'task' && verb === '+create') return 'task.create';
  if (command === 'task' && verb === '+get-my-tasks') return 'task.list';
  if (command === 'task' && (verb === '+update' || verb === '+complete')) return verb === '+update' ? 'task.update' : 'task.complete';
  if (command === 'auth' && (verb === 'status' || verb === 'logout')) return `auth.${verb}`;
  if (command === 'event' && verb === 'stop') return 'event.stop';
  if (command === 'config' && verb === 'init') return 'config.init';
  return 'other';
}

function exitFailure(exit: number | null, envelope?: unknown) {
  const row = record(envelope);
  const e = record(row.ok === false ? row.error : undefined);
  const code = typeof e.code === 'number' && Number.isSafeInteger(e.code) ? e.code : undefined;
  let kind: Failure = 'upstream';
  switch (e.type) {
    case 'authorization': case 'policy': kind = 'permission'; break;
    case 'authentication': case 'config': kind = 'auth'; break;
    case 'network': kind = e.subtype === 'timeout' ? 'timeout' : 'network'; break;
    case 'api': if (e.subtype === 'rate_limit') kind = 'rate_limit'; break;
    default: if (exit === 4) kind = 'network'; // Exit 3 alone cannot distinguish auth from permission.
  }
  return new FeishuCLIError(kind, code);
}

type CLIOptions = { stdin?: string | Buffer | 'operator-fd'; timeout?: number; cwd?: string };
const stopped = (signal: AbortSignal) => new FeishuCLIError(
  signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError' ? 'timeout' : 'cancelled');

// Retain a bounded envelope only. Never forward stderr, arbitrary stdout, path IDs,
// spawn failures (which contain argv), or parse errors (which quote their input).
async function executeCLI(cfg: FeishuConfig, home: string, args: string[], signal: AbortSignal, opts: CLIOptions) {
  if (signal.aborted) throw stopped(signal);
  const fromOperator = opts.stdin === 'operator-fd';
  const child = spawn(cfg.bin, args, { env: cliEnv(home, cfg.zone), cwd: opts.cwd ?? home,
    stdio: [fromOperator ? 0 : 'pipe', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [], diagnostics: Buffer[] = [];
  let size = 0, diagnosticSize = 0, failure: FeishuCLIError | undefined, inputFailed = false;
  function stop(reason: FeishuCLIError) {
    if (failure) return;
    failure = reason;
    chunks.length = diagnostics.length = 0;
    child.kill('SIGKILL');
  }
  const cancel = () => stop(stopped(signal));
  const timer = setTimeout(() => stop(new FeishuCLIError('timeout')), opts.timeout ?? 25_000);
  signal.addEventListener('abort', cancel, { once: true });
  child.once('error', () => { failure ??= new FeishuCLIError('upstream'); });
  child.stdin?.on('error', () => { inputFailed = true; });
  if (!fromOperator) child.stdin?.end(opts.stdin);
  child.stdout!.on('data', (buf: Buffer) => {
    if (failure) return;
    size += buf.length;
    if (size > 1024 * 1024) stop(new FeishuCLIError('upstream'));
    else chunks.push(buf);
  });
  child.stderr!.on('data', (buf: Buffer) => {
    if (failure || diagnosticSize > 16 * 1024) return;
    diagnosticSize += buf.length;
    if (diagnosticSize > 16 * 1024) diagnostics.length = 0;
    else diagnostics.push(buf);
  });
  const closed = Promise.withResolvers<number | null>();
  child.once('close', closed.resolve);
  const code = await closed.promise;
  clearTimeout(timer); signal.removeEventListener('abort', cancel);
  if (failure) throw failure;
  if (code !== 0) {
    let envelope: unknown;
    if (diagnostics.length) {
      try { envelope = JSON.parse(Buffer.concat(diagnostics, diagnosticSize).toString()); } catch { /* unstructured */ }
    }
    throw exitFailure(code, envelope);
  }
  if (inputFailed) throw new FeishuCLIError('upstream');
  const result: unknown = JSON.parse(Buffer.concat(chunks, size).toString());
  if (record(result).ok === false) throw exitFailure(code, result);
  return result;
}

export function cliJSON(cfg: FeishuConfig, home: string, args: string[], signal: AbortSignal,
  opts: CLIOptions = {}): Promise<unknown> {
  if (!isAbsolute(cfg.bin) || !isAbsolute(home)) throw invalid();
  return inRequest(async requestId => {
    const op = operation(args), start = performance.now();
    console.info(JSON.stringify({ event: 'feishu_start', requestId, op }));
    let failure: FeishuCLIError | undefined;
    try { return await executeCLI(cfg, home, args, signal, opts); }
    catch (e) { failure = e instanceof FeishuCLIError ? e : new FeishuCLIError('upstream'); throw failure; }
    finally {
      console.info(JSON.stringify({ event: 'feishu_end', requestId, op, durationMs: elapsed(start),
        outcome: failure ? 'error' : 'ok', cause: failure?.kind, upstreamCode: failure?.upstreamCode }));
    }
  });
}
function payload(response: unknown, identity: 'bot' | 'user') {
  const row = record(response);
  if (row.ok !== true || row.identity !== identity || !('data' in row)) throw unavailable();
  return row.data;
}
export async function verifyUser(cfg: FeishuConfig, home: string, user: string, signal: AbortSignal) {
  const data = record(payload(await cliJSON(cfg, home, ['api', 'GET', '/open-apis/authen/v1/user_info', '--as', 'user'], signal), 'user'));
  if (!cfg.tenant || data.open_id !== user || data.tenant_key !== cfg.tenant) throw new Error('个人飞书身份不匹配，请重新绑定。');
}
export async function userAuthorization(cfg: FeishuConfig, home: string, user: string, signal: AbortSignal): Promise<FeishuAuthorization> {
  const status = record(await cliJSON(cfg,home,['auth','status','--json','--verify'],signal));
  const identity = record(record(status.identities).user);
  if (identity.openId !== user) return {user,status:'identity_mismatch',scopes:[],verified:false};
  const scopes = typeof identity.scope === 'string' ? identity.scope.split(/\s+/).filter(s => /^[a-z][a-z0-9_.:-]{1,200}$/i.test(s)).slice(0,100) : [];
  const tokenStatus = typeof identity.tokenStatus === 'string' && /^(?:valid|needs_refresh|expired|ready)$/.test(identity.tokenStatus)
    ? identity.tokenStatus : undefined;
  if (identity.status === 'missing') return {user,status:'expired',scopes,...(tokenStatus && {tokenStatus}),verified:false};
  if (identity.verified === false || identity.status === 'verify_failed') return {user,status:'token_invalid',scopes,...(tokenStatus && {tokenStatus}),verified:false};
  if (identity.verified !== true || identity.available !== true) return {user,status:'unavailable',scopes,...(tokenStatus && {tokenStatus}),verified:false};
  // The status command verifies the token but does not authenticate its open_id;
  // only the normal user_info check can rule out a switched OAuth account.
  await verifyUser(cfg,home,user,signal);
  return {user,status:'valid',scopes,...(tokenStatus && {tokenStatus}),verified:true};
}
export async function revokeUser(cfg: FeishuConfig, home: string, user: string, signal: AbortSignal): Promise<FeishuRevocation> {
  const authorization = await userAuthorization(cfg,home,user,signal);
  if (authorization.status === 'identity_mismatch') throw new Error('个人飞书身份不匹配，请重新绑定。');
  const result = record(await cliJSON(cfg,home,['auth','logout','--json'],signal));
  if (result.ok !== true || typeof result.loggedOut !== 'boolean') throw unavailable();
  // v1.0.100 attempts an upstream revoke but intentionally ignores its error.
  // Never describe the successful local logout as confirmed server revocation.
  return {loggedOut:result.loggedOut,upstreamConfirmed:false};
}
export const tenantKeyPattern = /^[a-zA-Z0-9_-]{1,128}$/;

export async function discoverBotIdentity(cfg: FeishuConfig, home: string, signal: AbortSignal) {
  const get = async (url: string) => record(payload(await cliJSON(cfg, home, ['api', 'GET', url, '--as', 'bot'], signal), 'bot'));
  const data = await get('/open-apis/tenant/v2/tenant/query').catch((err: unknown) => {
    if (signal.aborted) throw stopped(signal);
    const problem = new SettingsError(502, '无法核验应用租户。请检查应用凭据和网络，并确认已开通应用身份权限 tenant:tenant:readonly、发布并生效。');
    if (err instanceof FeishuCLIError) problem.cause = err;
    throw problem;
  });
  const tenant = record(data.tenant).tenant_key;
  if (!matches(tenant, tenantKeyPattern)) throw new SettingsError(502, '飞书没有返回有效的企业信息，机器人未通过验证。');
  if (cfg.tenant && tenant !== cfg.tenant) throw new Error('飞书应用租户不匹配。');
  const id = (await get('/open-apis/bot/v3/info')).open_id;
  if (!matches(id, OPEN)) throw unavailable();
  return { tenant, openId: id };
}

export async function verifyBot(cfg: FeishuConfig, home: string, signal: AbortSignal) {
  if (!cfg.tenant) throw new SettingsError(409, '请先在系统设置中验证并保存飞书应用。');
  return (await discoverBotIdentity(cfg, home, signal)).openId;
}

function incoming(line: string, tenant: string, bot: string): Incoming | undefined {
  let evt;
  try { evt = record(JSON.parse(line)); } catch { return; }
  if (evt.type !== receiveKey || ('tenant_key' in evt && evt.tenant_key !== tenant) ||
      !matches(evt.message_id, MSG) || !matches(evt.chat_id, CHAT) || !matches(evt.sender_id, OPEN) ||
      !matches(evt.create_time, /^\d{13}$/) || !text(evt.content, 24_000) ||
      (evt.chat_type !== 'p2p' && evt.chat_type !== 'group') ||
      (evt.message_type !== 'text' && evt.message_type !== 'post' && evt.message_type !== 'image')) return;
  const image = evt.message_type === 'image' && /^\[Image: (img_[\w-]{1,200})\]$/.exec(evt.content);
  const mentions = Array.isArray(evt.mentions) ? evt.mentions.map(record) : [];
  const mentioned = mentions.some(x => x.id === bot);
  let content = evt.content;
  if (evt.chat_type === 'group' && mentioned) {
    for (const { id, key, name } of mentions) {
      if (id !== bot) continue;
      const tokens: string[] = [];
      if (matches(key, /^@_user_\d+$/)) tokens.push(key);
      if (text(name, 200)) tokens.push(`<at user_id="${bot}">${name}</at>`);
      if (text(name, 200) && !mentions.some(other => other.id !== bot && other.name === name)) tokens.push('@' + name);
      for (const token of tokens) {
        if (!text(token, 512)) continue;
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = new RegExp(`(^|\\s)${escaped}(?=\\s|/|$)`, 'u');
        if (match.test(content)) { content = content.replace(match, '$1').trim(); break; }
      }
    }
  }
  const thread = typeof evt.thread_id === 'string' && /^[\w-]{1,160}$/.test(evt.thread_id);
  return { tenant, id: evt.message_id, chat: evt.chat_id, user: evt.sender_id, time: Number(evt.create_time),
    text: content, direct: evt.chat_type === 'p2p', human: evt.sender_type === 'user' && evt.sender_id !== bot,
    mentioned, ...(matches(evt.reply_to, MSG) && { parent: evt.reply_to }), ...(image && { imageKey: image[1] }), ...(thread && { thread: true }) };
}

// Unlike readline, cap a single unterminated line. Stream encoding preserves split UTF-8 sequences.
function lines(stream: NodeJS.ReadableStream, consume: (s: string) => void, overflow: () => void) {
  let tail = '';
  stream.setEncoding('utf8');
  stream.on('data', (s: string) => {
    let pos = 0;
    for (;;) {
      const end = s.indexOf('\n', pos);
      if (tail.length + (end === -1 ? s.length : end) - pos > 128 * 1024) { overflow(); return; }
      if (end < 0) { tail += s.slice(pos); return; }
      consume(tail + s.slice(pos, end).replace(/\r$/, '')); tail = ''; pos = end + 1;
    }
  });
}

// The CLI daemon owns the WebSocket. A ready marker confirms consumer registration;
// [source] frames report transport loss/recovery independently of process exit.
function consume(cfg: FeishuConfig, home: string, key: string, signal: AbortSignal,
  onLine: (s: string) => void, state: (s: string) => void): Promise<void> {
  signal.throwIfAborted();
  const {promise,resolve} = Promise.withResolvers<void>();
  const child = spawn(cfg.bin, ['event', 'consume', key, '--as', 'bot'],
    { env: cliEnv(home, cfg.zone), cwd: home, stdio: 'pipe' });
  let ready = false, stopping = false, force: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true; child.stdin.end(); child.kill('SIGTERM'); force = setTimeout(() => child.kill('SIGKILL'), 800);
  };
  const timeout = setTimeout(stop, 35_000);
  signal.addEventListener('abort', stop, { once: true });
  child.on('error', () => {}); child.stdin.on('error', () => {});
  // Retain bytes the OS delivered before the matching stderr ready chunk.
  child.stdout.pause();
  lines(child.stdout, line => { if (ready && !stopping && !signal.aborted) onLine(line); }, stop);
  lines(child.stderr, line => {
    if (stopping || signal.aborted) return;
    if (line === `[event] ready event_key=${key}`) {
      ready = true; clearTimeout(timeout); state('ready'); child.stdout.resume();
    } else if (/^\[source\] feishu-websocket: (disconnected|reconnecting)( |$)/.test(line)) state('reconnecting');
    else if (ready && line === '[source] feishu-websocket: connected') state('ready');
  }, stop);
  child.once('close', () => { clearTimeout(timeout); clearTimeout(force); signal.removeEventListener('abort', stop); resolve(); });
  return promise;
}

export async function listenBotEvents(cfg: FeishuConfig, key: typeof receiveKey | 'card.action.trigger', signal: AbortSignal,
  onLine: (line: string, botOpenId: string) => void, state: (s: string) => void) {
  if (key !== receiveKey && key !== 'card.action.trigger') throw invalid();
  const home = join(cfg.credentials,'bot');
  let backoff = 500, startedBus = false;
  try {
    while (!signal.aborted) {
      state('connecting');
      const start = Date.now();
      try {
        const bot = await verifyBot(cfg, home, signal);
        startedBus = true;
        await consume(cfg, home, key, signal, line => onLine(line,bot), state);
      } catch { /* no raw CLI diagnostics leave this boundary */ }
      if (signal.aborted) break;
      state('reconnecting');
      if (Date.now() - start > 60_000) backoff = 500;
      try { await delay(backoff, undefined, {signal}); } catch { break; }
      backoff = Math.min(30_000, backoff * 2);
    }
  } finally {
    // Never --all / --force: another consumer may still be attached. The
    // pinned daemon also exits 30s after its last consumer disconnects.
    if (startedBus) await cliJSON(cfg, home, ['event','stop','--json'], AbortSignal.timeout(7_000)).catch(() => {});
    state('stopped');
  }
}
function dateValue(s: string, day = false): number {
  if (!matches(s, /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/) || (!day && s.length === 10)) throw invalid();
  const date = new Date(`${s.slice(0,10)}T00:00:00Z`), t = Date.parse(s);
  if (!Number.isFinite(t) || !Number.isFinite(+date) || date.toISOString().slice(0,10) !== s.slice(0,10)) throw invalid();
  return t;
}
function docURL(raw: string) {
  if (!text(raw, 2048)) throw invalid();
  let url; try { url = new URL(raw); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^(?:[a-z\d-]+\.)*(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(url.hostname) ||
      !/^\/(docx|wiki)\/[a-zA-Z0-9]{1,128}\/?$/.test(url.pathname)) throw invalid();
  if (url.hash && !/^#[a-zA-Z0-9_-]{1,200}$/.test(url.hash)) throw invalid();
  return url.origin + url.pathname + url.hash;
}
function taskKey(tenant: string, user: string, key: string) {
  if (!text(key, 256)) throw invalid();
  if (UUID.test(key)) return key;
  const b = createHash('sha256').update(JSON.stringify([tenant,user,key])).digest();
  b[6] = (b[6]! & 15) | 128; b[8] = (b[8]! & 63) | 128;
  const h = b.toString('hex'); return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;
}
const pageToken = /^[\x21-\x7e]{1,2048}$/;
function optionalPageToken(value: unknown) {
  if (value === undefined || value === '') return undefined;
  if (!matches(value,pageToken)) throw unavailable();
  return value;
}
function searchURL(value: unknown) {
  if (!text(value,2048)) throw unavailable();
  let url; try { url = new URL(value); } catch { throw unavailable(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^(?:[a-z\d-]+\.)*(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(url.hostname)) throw unavailable();
  return url.href;
}
function cleanHighlight(value: unknown, max: number) {
  return typeof value === 'string' && value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value)
    ? value.replace(/<\/?(?:h|hb)>/g,'').trim().slice(0,max) : undefined;
}
function documentHits(data: unknown): FeishuDocumentSearch {
  const row = record(data);
  if (!Array.isArray(row.results) || row.results.length > 20 || typeof row.has_more !== 'boolean') throw unavailable();
  const items = row.results.map(value => {
    const item = record(value), meta = record(item.result_meta);
    const title = cleanHighlight(item.title_highlighted,500) ?? cleanHighlight(item.title,500);
    const type = cleanHighlight(meta.doc_types,40) ?? cleanHighlight(item.entity_type,40);
    const summary = cleanHighlight(item.summary_highlighted,1000);
    const updatedAt = cleanHighlight(meta.update_time_iso,60);
    if (!title) throw unavailable();
    return {title,url:searchURL(meta.url),...(type && {type}),...(summary && {summary}),...(updatedAt && {updatedAt})};
  });
  const next = optionalPageToken(row.page_token);
  return {items,hasMore:row.has_more,...(next && {pageToken:next})};
}
function taskTime(value: unknown) {
  if (value === undefined) return undefined;
  if (!text(value,60)) throw unavailable();
  dateValue(value,true);
  return value;
}
function taskItems(data: unknown): FeishuTaskList {
  const row = record(data);
  if (!Array.isArray(row.items) || row.items.length > 250 || typeof row.has_more !== 'boolean') throw unavailable();
  const items = row.items.map(value => {
    const item = record(value);
    if (!matches(item.guid,UUID) || !text(item.summary,300) || typeof item.completed !== 'boolean') throw unavailable();
    return {guid:item.guid,title:item.summary,completed:item.completed,
      ...(item.due_at !== undefined && {due:taskTime(item.due_at)}),
      ...(item.url !== undefined && item.url !== '' && {url:searchURL(item.url)})};
  });
  const next = optionalPageToken(row.page_token);
  return {items,hasMore:row.has_more,...(next && {pageToken:next})};
}
function taskWriteReceipt(data: unknown, guid: string): FeishuTaskWriteReceipt {
  const row = record(data);
  if (row.guid !== guid) throw unavailable();
  return {guid,confirmed:record(row.confirmed),...(typeof row.already_completed === 'boolean' && {alreadyCompleted:row.already_completed})};
}
// Feishu rejects oversized message bodies; split long answers into sequential replies.
const MAX_BODY = 200_000;
async function withReplyDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'zen-feishu-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function useCard(body: string, mode: ReplyMode = 'auto') {
  return mode === 'card' || (mode === 'auto' && shouldUseCard(body));
}
export function makeFeishu(cfg: FeishuConfig): FeishuPort & { botCall(args: string[], signal: AbortSignal): Promise<unknown> } {
  if (!isAbsolute(cfg.credentials) || !isAbsolute(cfg.bin)) throw invalid();
  const botHome = join(cfg.credentials,'bot');
  const personal = async (user: string, args: string[], signal: AbortSignal) => {
    const home = await activeUserHome(cfg.credentials, user);
    await verifyUser(cfg, home, user, signal);
    return payload(await cliJSON(cfg, home, [...args,'--as','user'], signal), 'user');
  };
  async function writeTemp(dir: string, name: string, content: string) {
    await writeFile(join(dir, name), content, { mode: 0o600 });
  }
  async function sendReplyFile(
    anchor: string, file: string, card: boolean, key: string, signal: AbortSignal, cwd: string,
    thread: boolean, expectedChat?: string
  ) {
    const args = [
      'im', '+messages-reply', '--as', 'bot', '--message-id', anchor,
      ...(card ? ['--msg-type', 'interactive', '--content'] : ['--markdown']),
      `@./${file}`, '--idempotency-key', key, ...(thread ? ['--reply-in-thread'] : []),
    ];
    const data = record(payload(await cliJSON(cfg, botHome, args, signal, { cwd }), 'bot'));
    if (!matches(data.message_id, MSG) || (expectedChat !== undefined && data.chat_id !== expectedChat)) throw unavailable();
    return data.message_id as string;
  }
  async function replyChunk(
    anchor: string, chunk: string, index: number, complex: boolean, signal: AbortSignal, dir: string,
    thread: boolean, expectedChat?: string
  ) {
    const key = randomUUID();
    const markdownFile = `reply-${index}.md`;
    await writeTemp(dir, markdownFile, chunk);
    if (!complex) return sendReplyFile(anchor, markdownFile, false, key, signal, dir, thread, expectedChat);
    const cardFile = `card-${index}.json`;
    await writeTemp(dir, cardFile, JSON.stringify(buildReplyCard(chunk)));
    try {
      return await sendReplyFile(anchor, cardFile, true, key, signal, dir, thread, expectedChat);
    } catch (error) {
      if (signal.aborted) throw error;
      return sendReplyFile(anchor, markdownFile, false, key, signal, dir, thread, expectedChat);
    }
  }
  return {
    listen(signal, receive, state) {
      return listenBotEvents(cfg, receiveKey, signal, (line,bot) => {
        const m = incoming(line,cfg.tenant,bot); if (m) receive(m);
      },state);
    },
    async chatName(chat, signal) {
      if (!matches(chat, CHAT)) throw invalid();
      const data = record(payload(await cliJSON(cfg, botHome, ['api', 'GET', `/open-apis/im/v1/chats/${chat}`, '--as', 'bot'], signal), 'bot'));
      const name = data.name;
      return typeof name === 'string' && name.trim() && !/[\p{Cc}\p{Cf}]/u.test(name) ? name.trim().slice(0, 100) : undefined;
    },
    async reply(m, body, signal, mode) {
      if (m.tenant !== cfg.tenant || (!m.direct && (!m.mentioned || m.fixAction)) || !m.human || !matches(m.id, MSG) || !matches(m.chat,CHAT) || !body.trim() || body.length > MAX_BODY) throw invalid();
      const chunks = splitReply(body), complex = useCard(body, mode);
      await withReplyDir(async dir => {
        let anchor = m.id;
        for (let index = 0; index < chunks.length; index++) {
          anchor = await replyChunk(anchor, chunks[index]!, index, complex, signal, dir, !!m.thread, m.chat);
        }
      });
    },
    async pending(m, signal) {
      if (m.tenant !== cfg.tenant || !m.direct || !m.human || !matches(m.id, MSG) || !matches(m.chat, CHAT)) throw invalid();
      return withReplyDir(async dir => {
        await writeTemp(dir, 'card.json', JSON.stringify(buildReplyCard('思考中…', {
          template: 'grey',
          widthMode: 'compact',
          subtitle: '正在处理请求',
          tags: [{ text: '处理中', color: 'neutral' }],
        })));
        return sendReplyFile(m.id, 'card.json', true, randomUUID(), signal, dir, !!m.thread, m.chat);
      });
    },
    async patch(messageId, body, signal, mode) {
      if (!matches(messageId, MSG) || !body.trim() || body.length > MAX_BODY) throw invalid();
      const chunks = splitReply(body), complex = useCard(body, mode);
      await withReplyDir(async dir => {
        await writeTemp(dir, 'patch-0.json', JSON.stringify({ content: JSON.stringify(buildReplyCard(chunks[0]!)) }));
        await writeTemp(dir, 'reply-0.md', chunks[0]!);
        let anchor = messageId;
        try {
          await cliJSON(cfg, botHome, ['im','messages','patch','--message-id',messageId,'--data','@./patch-0.json','--as','bot'], signal, { cwd: dir });
        } catch (error) {
          if (signal.aborted) throw error;
          anchor = await sendReplyFile(messageId, 'reply-0.md', false, randomUUID(), signal, dir, false);
        }
        for (let index = 1; index < chunks.length; index++) {
          anchor = await replyChunk(anchor, chunks[index]!, index, complex, signal, dir, false);
        }
      });
    },
    async agenda(user, start, end, signal) {
      const span = dateValue(end) - dateValue(start);
      if (span <= 0 || span > 31*86400_000) throw invalid();
      const data = await personal(user,['calendar','+agenda','--calendar-id','primary','--start',start,'--end',end,'--format','json'],signal);
      if (!Array.isArray(data) || data.length > 200) throw unavailable();
      return JSON.stringify(data.map(item => {
        const row = record(item), a = record(row.start_time), b = record(row.end_time);
        const from = a.datetime ?? a.date, to = b.datetime ?? b.date;
        if (!text(from,60) || !text(to,60)) throw unavailable();
        return { start: from, end: to, title: typeof row.summary === 'string' ? row.summary.slice(0,300) : '（无标题）' };
      }));
    },
    async document(user, url, signal) {
      const data = record(await personal(user,['docs','+fetch','--doc',docURL(url),'--doc-format','markdown'],signal));
      const content = record(data.document).content;
      if (typeof content !== 'string') throw unavailable();
      return content.length <= 32000 ? content : content.slice(0,32000) + '\n[文档已截断，只能依据以上片段回答]';
    },
    async searchDocuments(user, query, signal) {
      if (!text(query,200) || [...query].length > 30) throw invalid();
      const data = await personal(user,['docs','+search','--query',query,'--page-size','20','--format','json'],signal);
      return documentHits(data);
    },
    async listTasks(user, options, signal) {
      if (options.query !== undefined && (!text(options.query,300) || [...options.query].length > 30)) throw invalid();
      if (options.pageToken !== undefined && !matches(options.pageToken,pageToken)) throw invalid();
      const args = ['task','+get-my-tasks','--complete','false','--page-limit','5','--format','json'];
      if (options.query !== undefined) args.push('--query',options.query);
      if (options.dueEnd !== undefined) { dateValue(options.dueEnd); args.push('--due-end',options.dueEnd); }
      if (options.pageToken !== undefined) args.push('--page-token',options.pageToken);
      return taskItems(await personal(user,args,signal));
    },
    async updateTask(user, guid, update, signal) {
      if (!matches(guid,UUID) || Object.values(update).every(value => value === undefined)) throw invalid();
      const args = ['task','+update','--task-id',guid,'--format','json'];
      if (update.title !== undefined) {
        if (!text(update.title,300)) throw invalid();
        args.push('--summary',update.title);
      }
      if (update.due !== undefined) { dateValue(update.due,true); args.push('--due',update.due); }
      if (update.description !== undefined) {
        if (!text(update.description,4096)) throw invalid();
        args.push('--description',update.description);
      }
      const data = record(await personal(user,args,signal));
      if (!Array.isArray(data.tasks) || data.tasks.length !== 1) throw unavailable();
      return taskWriteReceipt(data.tasks[0],guid);
    },
    async completeTask(user, guid, signal) {
      if (!matches(guid,UUID)) throw invalid();
      const data = record(await personal(user,['task','+complete','--task-id',guid,'--format','json'],signal));
      if (data.status !== 'done' || !text(data.completed_at,60) || data.completed_at === '0') throw unavailable();
      return taskWriteReceipt(data,guid);
    },
    async sendPrivateMessage(user, chat, body, key, signal) {
      if (!matches(user,OPEN) || !matches(chat,CHAT) || !body.trim() || body.length > MAX_BODY || !matches(key,/^[A-Za-z0-9_-]{1,50}$/)) throw invalid();
      const detail = record(payload(await cliJSON(cfg,botHome,['api','GET',`/open-apis/im/v1/chats/${chat}`,'--as','bot'],signal),'bot'));
      if (detail.chat_mode !== 'p2p' || detail.p2p_target_id !== user) throw invalid();
      const chunks = splitReply(body);
      let first = '';
      for (const [index, chunk] of chunks.entries()) {
        const data = record(payload(await cliJSON(cfg,botHome,['im','+messages-send','--chat-id',chat,'--markdown','-',
          '--idempotency-key',chunks.length > 1 ? `${key}-${index}` : key,'--as','bot'],signal,{stdin:chunk}),'bot'));
        if (!matches(data.message_id,MSG) || data.chat_id !== chat) throw unavailable();
        if (!index) first = data.message_id as string;
      }
      return first;
    },
    async react(messageId, emoji, signal) {
      if (!matches(messageId, MSG) || (emoji !== 'Get' && emoji !== 'DONE')) throw invalid();
      const data = record(payload(await cliJSON(cfg, botHome, [
        'im', 'reactions', 'create',
        '--params', JSON.stringify({ message_id: messageId }),
        '--data', JSON.stringify({ reaction_type: { emoji_type: emoji } }),
        '--as', 'bot',
      ], signal), 'bot'));
      if (typeof data.reaction_id !== 'string' || !/^[\w-]{1,200}$/.test(data.reaction_id)) throw unavailable();
      return data.reaction_id;
    },
    async unreact(messageId, reactionId, signal) {
      if (!matches(messageId, MSG) || !/^[\w-]{1,200}$/.test(reactionId)) throw invalid();
      await cliJSON(cfg, botHome, ['im', 'reactions', 'delete',
        '--params', JSON.stringify({ message_id: messageId, reaction_id: reactionId }), '--as', 'bot'], signal);
    },
    async createTask(user, spec, key, signal) {
      if (!text(spec.title,300) || !text(spec.source,2048)) throw invalid();
      dateValue(spec.due,true);
      const data = record(await personal(user,['task','+create','--summary',spec.title,'--due',spec.due,'--assignee',user,
        '--description',spec.source,'--idempotency-key',taskKey(cfg.tenant,user,key),'--format','json'],signal));
      if (!matches(data.guid,UUID)) throw unavailable();
      return data.guid;
    },
    async botCall(args, signal) {
      if (!allowedMediaCall(args)) throw invalid();
      return payload(await cliJSON(cfg, botHome, [...args,'--as','bot'],signal),'bot');
    }
  };
}

function allowedMediaCall(args: string[]): boolean {
  // Only exact shapes constructed by the trusted card/quoted-message adapter.
  if (args[0] === 'api' && args[1] === 'GET' && args.length === 3)
    return /^\/open-apis\/im\/v1\/messages\/om_[\w-]{1,120}$/.test(args[2]!);
  return args.length === 8 && args[0] === 'im' && args[1] === '+messages-reply' && args[2] === '--message-id' &&
    matches(args[3], MSG) && args[4] === '--msg-type' && args[5] === 'interactive' && args[6] === '--content' &&
    text(args[7],24000) && args[7].startsWith('{');
}
