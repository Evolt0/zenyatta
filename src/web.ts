import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AdminPort, AuditTaskView, LiveEvent, ProjectRule } from './contracts.ts';
import { SettingsError, type ConsoleSettings, type Capability, type ModelDraft } from './settings-contracts.ts';
import { elapsed, newRequest } from './requests.ts';
import type { DirectoryQuery } from './access-contracts.ts';

const lifetime = 8 * 60 * 60 * 1000;
const cookieName = 'zenyatta_admin';
const bodyLimit = 64 * 1024;
const securityHeaders = new Map([
  ['Cache-Control', 'no-store'], ['X-Content-Type-Options', 'nosniff'], ['X-Frame-Options', 'DENY'],
  ['Referrer-Policy', 'no-referrer'], ['Cross-Origin-Resource-Policy', 'same-origin'],
  ['Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"],
]);
const routes = {
  '/': true, '/console.css': true, '/login.js': true, '/console.js': true, '/settings.js': true, '/access.js': true,
  '/api/directory': true, '/api/settings': true, '/api/settings/authorization': true, '/api/snapshot': true,
  '/api/events': true, '/api/history': true, '/api/login': true, '/api/logout': true, '/api/stop': true, '/api/resume': true,
  '/api/users': true, '/api/group-policy': true, '/api/projects': true, '/api/audit': true, '/api/host-agent': true,
  '/api/audit/run': true, '/api/audit/stop': true, '/api/settings/model': true,
  '/api/settings/model/test': true, '/api/settings/feishu': true, '/api/settings/feishu/test': true,
  '/api/settings/authorization/verify': true, '/api/settings/authorization/revoke': true,
  '/api/host-agent/jobs': true, '/api/host-agent/jobs/output': true, '/api/host-agent/jobs/cancel': true,
} as const;
interface DirectoryTrace { kind?: DirectoryQuery['kind'] | 'unknown'; count?: number; more?: boolean }
const hash = (value: string) => createHash('sha256').update(value).digest();
class Problem extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
function reject(status: number, message: string): never { throw new Problem(status, message); }
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
function localOrigin(req: IncomingMessage) {
  const host = req.headers.host;
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) reject(403, '仅允许通过本机回环地址访问。');
  const url = URL.parse(`http://${host}`);
  if (!url) reject(403, '无效的本机地址。');
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if ((origin !== undefined && origin !== url.origin) || (site !== undefined && site !== 'none' && site !== 'same-origin') ||
      (req.headers.referer !== undefined && URL.parse(req.headers.referer)?.origin !== url.origin) ||
      (req.method !== 'GET' && origin !== url.origin)) reject(403, '来源不匹配，请从本机管理页操作。');
  return url.origin;
}
async function jsonBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) reject(415, '请使用 JSON 请求。');
  const tooLarge = () => { res.setHeader('Connection', 'close'); req.resume(); return reject(413, '请求内容过大。'); };
  if (Number(req.headers['content-length']) > bodyLimit) tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) tooLarge();
    chunks.push(chunk);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
  catch { reject(400, 'JSON 格式不正确。'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) reject(400, '请求内容必须是对象。');
  return parsed as Record<string, unknown>;
}
function text(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/u.test(value)) reject(400, '标识或名称无效。');
  return value;
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') reject(400, '缺少有效的开关值。');
  return value;
}
function optionalSecret(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value)) reject(400, '密钥格式无效。');
  return value;
}
function auditTime(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) reject(400, '请选择有效的执行时间。');
  return value;
}
function auditChat(value: unknown): string {
  if (value === '') return '';
  if (typeof value !== 'string' || !/^oc_[A-Za-z0-9_-]{1,100}$/.test(value)) reject(400, '接收会话 ID 无效。');
  return value;
}
function modelDraft(body: Record<string, unknown>): ModelDraft {
  return { model: text(body.model, 256), baseUrl: text(body.baseUrl, 2048), local: flag(body.local), apiKey: optionalSecret(body.apiKey) };
}
interface Session {
  origin: string; expires: number; timer: NodeJS.Timeout;
  abort: AbortController;
  streams: Map<ServerResponse, { user?: string; close(): void }>;
}

export function createAdminServer(admin: AdminPort, password: string, settings: ConsoleSettings): Server {
  if (!password.trim()) throw new Error('未设置管理密码。');
  const expected = hash(password);
  const sessions = new Map<string, Session>();
  const failures: number[] = [];
  const asset = (name: string) => readFileSync(new URL(`../web/${name}`, import.meta.url));
  const loginPage = asset('login.html');
  const dashboard = asset('index.html');
  const style = asset('console.css');
  const loginScript = asset('login.js');
  const script = asset('console.js');
  const settingsScript = asset('settings.js');
  const accessScript = asset('access.js');
  function revoke(key: string) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    clearTimeout(session.timer);
    session.abort.abort(); settings.endSession(key);
    for (const stream of session.streams.values()) stream.close();
  }
  function invalidateWatches(user: string) {
    for (const session of sessions.values()) for (const stream of session.streams.values()) {
      if (stream.user !== undefined && stream.user === user) stream.close();
    }
  }
  function watch(session: Session, res: ServerResponse, user: string, chat: string, after: number) {
    if (session.streams.size >= 12) reject(429, '打开的实时窗口过多，请先关闭其他窗口。');
    admin.audit('watch', JSON.stringify([user, chat]));
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2500\n: connected\n\n');
    let closed = false;
    let detach: (() => void) | undefined;
    const heartbeat = setInterval(() => write(': keepalive\n\n'), 20000).unref();
    function close() {
      if (closed) return;
      closed = true;
      session.streams.delete(res);
      clearInterval(heartbeat);
      detach?.();
      res.end();
    }
    function write(frame: string) {
      if (closed) return;
      if (Date.now() >= session.expires || res.writableLength > 128 * 1024) { close(); return; }
      res.write(frame);
    }
    session.streams.set(res, { ...(user ? { user } : {}), close });
    res.once('close', close);
    try {
      detach = admin.watch(user, chat, after, (e: LiveEvent) => {
        if ((user === '' || e.user === user) && e.chat === chat) write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
      });
      if (closed) detach(); // A slow client can be dropped during synchronous replay.
    } catch (error) { close(); throw error; }
  }
  async function route(req: IncomingMessage, res: ServerResponse, url: URL | null, directory: DirectoryTrace) {
    res.setHeaders(securityHeaders);
    const origin = localOrigin(req);
    if (!url || !req.url?.startsWith('/') || req.url.startsWith('//')) reject(400, '无效的请求地址。');
    if (url.origin !== 'http://localhost' || req.url.startsWith('/\\')) reject(403, '来源不匹配。');
    const path = url.pathname;
    const key = (req.headers.cookie ?? '').split(';').map(v => v.trim()).find(v => v.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) ?? '';
    function authenticated() {
      const session = sessions.get(key);
      if (session && session.expires <= Date.now()) { revoke(key); return undefined; }
      return session?.origin === origin ? session : undefined;
    }
    function requireSession() { return authenticated() ?? reject(401, '请先登录，或重新登录。'); }
    function file(content: Buffer, type: string) { res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }); res.end(content); }
    if (req.method === 'GET') {
      if (path === '/') return file(authenticated() ? dashboard : loginPage, 'text/html');
      if (path === '/console.css') return file(style, 'text/css');
      if (path === '/login.js') return file(loginScript, 'application/javascript');
      const session = requireSession();
      if (path === '/console.js') return file(script, 'application/javascript');
      if (path === '/settings.js') return file(settingsScript, 'application/javascript');
      if (path === '/access.js') return file(accessScript, 'application/javascript');
      if (path === '/api/directory') {
        const kind = directory.kind;
        if (!kind || kind === 'unknown') reject(400, '未知的飞书目录类型。');
        const closed = new AbortController(), cancel = () => closed.abort();
        const deadline = AbortSignal.timeout(15_000);
        const signal = AbortSignal.any([session.abort.signal, closed.signal, deadline]);
        const interrupted = Promise.withResolvers<never>();
        const interrupt = () => interrupted.reject(signal.reason);
        signal.addEventListener('abort', interrupt, { once: true });
        res.once('close', cancel);
        try {
          const page = await Promise.race([interrupted.promise, settings.directory({ kind,
            parent: url.searchParams.get('parent') ?? undefined, cursor: url.searchParams.get('cursor') ?? undefined }, signal)]);
          requireSession();
          if (!res.destroyed) {
            directory.count = page.items.length; directory.more = page.next !== null;
            admin.audit('directory.read', kind); return json(res, 200, page);
          }
        } catch (error) {
          if (closed.signal.aborted) return;
          requireSession();
          if (deadline.aborted) reject(504, '飞书目录查询超时，请检查连接后重试。');
          throw error;
        } finally { res.off('close', cancel); signal.removeEventListener('abort', interrupt); }
        return;
      }
      if (path === '/api/audit') return json(res, 200, admin.auditTask());
      if (path === '/api/host-agent') return json(res, 200, { users: admin.hostAgentUsers(), enabled: admin.hostAgentEnabled() });
      if (path === '/api/audit') return json(res, 200, admin.auditTask());
      if (path === '/api/host-agent/jobs') return json(res, 200, { jobs: await admin.workJobs() });
      if (path === '/api/host-agent/jobs/output') {
        const id = text(url.searchParams.get('id'));
        const offset = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 12000);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000) reject(400, '日志范围无效。');
        return json(res, 200, await admin.workLogs(id, offset, limit));
      }
      if (path === '/api/settings') { const value = await settings.view(); requireSession(); return json(res, 200, value); }
      if (path === '/api/settings/authorization') return json(res, 200, { job: settings.authorization(key) });
      if (path === '/api/snapshot') { const state = await admin.snapshot(); requireSession(); return json(res, 200, state); }
      if (path === '/api/history') {
        const user = url.searchParams.get('user') ?? '', chat = text(url.searchParams.get('chat'));
        const before = url.searchParams.get('before') ?? '0';
        if (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before))) reject(400, '无效的历史游标。');
        const state = await admin.snapshot();
        requireSession();
        if (user === ''
          ? !state.groupSessions.some(g => g.chat === chat)
          : !state.users.some(u => u.id === user && u.enabled) || !state.sessions.some(s => s.user === user && s.chat === chat)) reject(404, '该会话不可查看。');
        admin.audit('history', JSON.stringify([user, chat]));
        return json(res, 200, { events: admin.history(user, chat, Number(before), 200) });
      }
      if (path === '/api/events') {
        const user = url.searchParams.get('user') ?? '', chat = text(url.searchParams.get('chat'));
        const cursor = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
        if (typeof cursor !== 'string' || !/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) reject(400, '无效的会话游标。');
        const state = await admin.snapshot();
        requireSession();
        if (user === ''
          ? !state.groupSessions.some(g => g.chat === chat)
          : !state.users.some(u => u.id === user && u.enabled) || !state.sessions.some(s => s.user === user && s.chat === chat)) reject(404, '该会话不可查看。');
        if (!res.destroyed) watch(session, res, user, chat, Number(cursor));
        return;
      }
      reject(404, '未找到此页面。');
    }
    const cookie = (token: string, age: number) => res.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}`);
    if (req.method === 'POST' && path === '/api/login') {
      const body = await jsonBody(req, res);
      const now = Date.now();
      while (failures.length && failures[0]! <= now - 60000) failures.shift();
      if (failures.length >= 8) { res.setHeader('Retry-After', '60'); reject(429, '尝试过于频繁，请稍后再试。'); }
      if (typeof body.password !== 'string' || !timingSafeEqual(hash(body.password), expected)) {
        failures.push(now); reject(401, '管理密码不正确。');
      }
      admin.audit('login', 'local');
      if (authenticated()) revoke(key);
      if (sessions.size >= 32) revoke(sessions.keys().next().value!);
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, { origin, expires: now + lifetime, timer: setTimeout(() => revoke(token), lifetime).unref(), streams: new Map(), abort: new AbortController() });
      cookie(token, lifetime / 1000);
      return json(res, 200, { ok: true });
    }
    requireSession();
    const body = await jsonBody(req, res);
    const { signal } = requireSession().abort;
    const action = `${req.method} ${path}`;
    switch (action) {
      case 'POST /api/logout':
        revoke(key); cookie('', 0); admin.audit('logout', 'local'); break;
      case 'POST /api/stop': admin.stop(); admin.audit('stop', 'assistant'); break;
      case 'POST /api/stop-session': {
        const user = typeof body.user === 'string' ? body.user : '', chat = text(body.chat);
        const stopped = admin.stopSession(user, chat);
        admin.audit('stop.session.request', JSON.stringify({ user, chat, stopped }));
        return json(res, 200, { stopped });
      }
      case 'POST /api/resume':
        if (body.confirm !== true) reject(400, '请明确确认恢复接收新消息。');
        admin.resume(); admin.audit('resume', 'assistant'); break;
      case 'PUT /api/users': {
        const rule = { id: text(body.id), label: text(body.label), enabled: flag(body.enabled) };
        admin.setUser(rule);
        if (!rule.enabled) invalidateWatches(rule.id);
        admin.audit('setUser', JSON.stringify({ id: rule.id, enabled: rule.enabled })); break;
      }
      case 'DELETE /api/users': {
        const id = text(body.id); admin.removeUser(id); invalidateWatches(id); admin.audit('removeUser', id); break;
      }
      case 'PUT /api/group-policy':
        admin.setGroupPolicy(body); admin.audit('group.policy', 'mentions'); break;      case 'PUT /api/audit': {
        const task: AuditTaskView = admin.setAuditTask({
          enabled: flag(body.enabled), time: auditTime(body.time), chat: auditChat(body.chat),
        });
        admin.audit('audit.schedule', JSON.stringify({ enabled: task.enabled, time: task.time, chat: task.chat }));
        return json(res, 200, task);
      }
      case 'PUT /api/host-agent': {
        if (!Array.isArray(body.users) || body.users.length > 512 || !body.users.every((user) => typeof user === 'string'))
          reject(400, '实机代理用户列表无效。');
        const users = admin.setHostAgentUsers([...new Set(body.users as string[])]);
        admin.audit('hostAgent.users', users.join(','));
        return json(res, 200, { users, enabled: admin.hostAgentEnabled() });
      }
      case 'POST /api/audit/run': {
        const task = admin.requestAuditRun();
        admin.audit('audit.run', 'requested');
        return json(res, 200, task);
      }
      case 'POST /api/audit/stop': {
        const task = admin.stopAuditTask();
        admin.audit('audit.stop', 'requested');
        return json(res, 200, task);
      }

      case 'PUT /api/projects': {
        const rule: ProjectRule = { folder: text(body.folder, 1024), label: text(body.label), enabled: flag(body.enabled),
          external: body.external === undefined ? false : flag(body.external) };
        const state = await admin.snapshot(); requireSession();
        if (!state.candidates.includes(rule.folder) && (rule.enabled || !state.projects.some(p=>p.folder===rule.folder)))
          reject(400, '启用项目必须选择已正确只读挂载的候选目录。');
        await admin.setProject(rule);
        admin.audit('setProject', JSON.stringify({ folder: rule.folder, enabled: rule.enabled, external: rule.external })); break;
      }
      case 'DELETE /api/projects': {
        const folder = text(body.folder, 1024); admin.removeProject(folder); admin.audit('removeProject', folder); break;
      }
      case 'PUT /api/settings/model':
        await settings.saveModel(modelDraft(body), signal); admin.audit('settings.model.save', 'model'); break;
      case 'POST /api/settings/model/test': {
        const latencyMs = await settings.testModel(modelDraft(body), signal); requireSession();
        admin.audit('settings.model.test', 'model'); return json(res, 200, { latencyMs });
      }
      case 'PUT /api/settings/feishu':
        await settings.saveBot({ appId: text(body.appId), appSecret: optionalSecret(body.appSecret) }, signal);
        admin.audit('settings.feishu.save', 'bot'); break;
      case 'POST /api/settings/feishu/test':
        await settings.testBot(signal); admin.audit('settings.feishu.test', 'bot'); break;
      case 'POST /api/settings/authorization': {
        const user = text(body.user);
        if (!Array.isArray(body.scopes) || !body.scopes.length || body.scopes.length > 3 ||
            !body.scopes.every((s): s is Capability => s === 'calendar' || s === 'doc' || s === 'task')) reject(400, '请选择需要的个人权限。');
        const job = settings.startAuthorization(key, user, [...new Set(body.scopes)], signal);
        admin.audit('settings.user.authorize', user); return json(res, 202, { job });
      }
      case 'DELETE /api/settings/authorization':
        settings.cancelAuthorization(key, text(body.id)); admin.audit('settings.user.cancel', 'authorization'); break;
      case 'POST /api/settings/authorization/verify': {
        const user = text(body.user); await settings.verifyUser(user, signal); admin.audit('settings.user.verify', user); break;
      }
      case 'POST /api/host-agent/jobs/cancel':
        return json(res, 200, await admin.cancelWork(text(body.id)));
      case 'DELETE /api/settings/authorization/revoke': {
        const receipt = await settings.revokeUser(text(body.user), signal);
        admin.audit('settings.user.revoke', text(body.user));
        return json(res, 200, receipt);
      }
      default: reject(404, '未找到此操作。');
    }
    json(res, 200, { ok: true });
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000, connectionsCheckingInterval: 5000 }, (req, res) => newRequest(requestId => {
    const start = performance.now();
    res.setHeader('X-Request-Id', requestId);
    const url = req.url?.startsWith('/') && !req.url.startsWith('//') ? URL.parse(req.url, 'http://localhost') : null;
    const path = url?.origin === 'http://localhost' && !req.url?.startsWith('/\\') && Object.hasOwn(routes, url.pathname) ? url.pathname : 'unknown';
    const method = req.method === 'GET' || req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' ? req.method : 'OTHER';
    const directory: DirectoryTrace = {};
    if (path === '/api/directory') {
      const k = url!.searchParams.get('kind');
      directory.kind = k === 'roots' || k === 'departments' || k === 'users' || k === 'chats' || k === 'members' ? k : 'unknown';
    }
    const fields = { requestId, method, route: path, kind: directory.kind };
    if (!(path === '/api/snapshot' && method === 'GET')) console.info(JSON.stringify({ event: 'http_start', ...fields }));
    // Capture fields here, not from the callback's ambient context: session revocation
    // can complete an SSE response from another request. Close fires on finish or abort.
    res.once('close', () => {
      // Routine 4-second dashboard polling would otherwise drown useful request traces.
      if (path === '/api/snapshot' && method === 'GET' && res.writableFinished && res.statusCode < 400) return;
      console.info(JSON.stringify({ event: 'http_end', ...fields, durationMs: elapsed(start),
        status: res.writableFinished ? res.statusCode : 499,
        outcome: !res.writableFinished ? 'aborted' : res.statusCode < 400 ? 'ok' : 'error',
        count: directory.count, more: directory.more }));
    });
    void route(req, res, url, directory).catch((error: unknown) => {
      if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; }
      const known = error instanceof Problem || error instanceof SettingsError;
      if (!res.destroyed) json(res, known ? error.status : 500,
        { requestId, error: known ? error.message : '管理操作失败。请刷新以核对当前状态。' });
    });
  }));
  server.on('close', () => { for (const key of sessions.keys()) revoke(key); });
  return server;
}
