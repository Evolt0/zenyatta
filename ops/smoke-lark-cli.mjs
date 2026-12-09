#!/usr/bin/env node
// Opt-in integration check against the actual pinned binary and a dedicated test app.
// Deliberately not imported by node:test or the default test command.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { cliEnv, cliJSON, FeishuCLIError, makeFeishu, verifyBot, verifyUser } from '../src/feishu.ts';

const version = '1.0.100';
const openID = /^ou_[a-zA-Z0-9_-]{1,100}$/;
const tenantKey = /^[a-zA-Z0-9_-]{1,128}$/;
const appID = /^cli_[a-zA-Z0-9]{1,80}$/;
const messageID = /^om_[a-zA-Z0-9_-]{1,120}$/;
const chatID = /^oc_[a-zA-Z0-9_-]{1,100}$/;
const guid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const usage = `Zenyatta lark-cli ${version} Linux smoke test (live network and test tenant only)

Usage:
  node --disable-warning=ExperimentalWarning ops/smoke-lark-cli.mjs

Required environment:
  ZEN_SMOKE_LARK=1             Explicit opt-in; no default test/CI hookup.
  ZEN_SMOKE_APP_ID             Dedicated test app ID (not a production app).
  ZEN_SMOKE_APP_SECRET_FILE    Readable secret file; never put a secret in argv.
  ZEN_SMOKE_USER               Test user's open_id in this app.
  ZEN_SMOKE_TENANT             Expected tenant_key.
  ZEN_SMOKE_DOC_URL            Readable https://<tenant>.feishu.cn/docx/... or /wiki/... URL.
  ZEN_SMOKE_DOC_MARKER         Non-sensitive text expected in that document.
  ZEN_LARK_BIN                 Absolute path to the installed lark-cli binary.

Optional environment:
  ZEN_SMOKE_USER_HOME          Existing disposable CLI home containing only this test
                               user's completed OAuth login. Mutually exclusive with
                               ZEN_SMOKE_USER_GRANTS.
  ZEN_SMOKE_USER_GRANTS        Comma-separated subset of calendar,doc,task for interactive
                               device OAuth; defaults to calendar,doc,task.
  ZEN_SMOKE_TIMEOUT_MS         Per-call and event-observation timeout, 1000..120000
                               (default 30000).
  ZEN_ZONE                     IANA timezone (default Asia/Shanghai).

The run initializes a temporary bot home, receives one fresh direct message, replies
with and patches a card, reads the card back, checks user identity and selected scopes,
queries today's agenda, reads the configured document, creates and completes a temporary
task, and checks a harmless structured validation error. It prints no CLI payloads.

The test user must send the bot a direct message containing the nonce printed at runtime.
Do not use production credentials, a production chat, or a production document. See
docs/runbooks/lark-cli-compatibility.md before running. --help performs no checks.`;

class SmokeError extends Error {
  constructor(step, cause = '') { super(cause ? `${step}: ${cause}` : step); this.step = step; }
}
const fail = (step, cause = '') => { throw new SmokeError(step, cause); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const payload = (response, identity) => {
  const row = object(response);
  if (row.ok !== true || row.identity !== identity || !('data' in row)) fail('protocol', 'success envelope mismatch');
  return row.data;
};
const required = (env, name) => {
  const value = env[name];
  if (typeof value !== 'string' || !value.trim()) fail('config', `missing ${name}`);
  return value.trim();
};
const wait = (ms, signal) => new Promise((resolveWait, reject) => {
  const timer = setTimeout(resolveWait, ms);
  const cancel = () => { clearTimeout(timer); reject(new SmokeError('timeout')); };
  signal.addEventListener('abort', cancel, { once: true });
});

function timeout(env) {
  const raw = env.ZEN_SMOKE_TIMEOUT_MS || '30000';
  if (!/^\d+$/.test(raw)) fail('config', 'ZEN_SMOKE_TIMEOUT_MS must be an integer');
  const value = Number(raw);
  if (value < 1000 || value > 120000) fail('config', 'ZEN_SMOKE_TIMEOUT_MS is outside 1000..120000');
  return value;
}

async function fileOnly(path, label) {
  if (!isAbsolute(path)) fail('config', `${label} must be absolute`);
  const info = await stat(path).catch(() => fail('config', `${label} is not readable`));
  if (!info.isFile()) fail('config', `${label} is not a regular file`);
  return path;
}

async function configured(env) {
  if (process.platform !== 'linux') fail('platform', 'Linux is required');
  if (env.ZEN_SMOKE_LARK !== '1') fail('config', 'set ZEN_SMOKE_LARK=1 explicitly');
  const id = required(env, 'ZEN_SMOKE_APP_ID');
  if (!appID.test(id)) fail('config', 'ZEN_SMOKE_APP_ID is invalid');
  const user = required(env, 'ZEN_SMOKE_USER');
  if (!openID.test(user)) fail('config', 'ZEN_SMOKE_USER is invalid');
  const tenant = required(env, 'ZEN_SMOKE_TENANT');
  if (!tenantKey.test(tenant)) fail('config', 'ZEN_SMOKE_TENANT is invalid');
  const bin = required(env, 'ZEN_LARK_BIN');
  if (!isAbsolute(bin)) fail('config', 'ZEN_LARK_BIN must be absolute');
  const info = await stat(bin).catch(() => fail('binary', 'ZEN_LARK_BIN is not accessible'));
  if (!info.isFile() || !(info.mode & 0o111)) fail('binary', 'ZEN_LARK_BIN is not an executable file');
  const secretFile = await fileOnly(required(env, 'ZEN_SMOKE_APP_SECRET_FILE'), 'ZEN_SMOKE_APP_SECRET_FILE');
  const secret = await readFile(secretFile);
  try {
    if (!secret.length || secret.length > 4096 || !/^[!-~\r\n\t ]+$/.test(secret.toString('utf8')) || !secret.toString('utf8').trim()) {
      fail('config', 'ZEN_SMOKE_APP_SECRET_FILE is empty or invalid');
    }
  } catch (error) { secret.fill(0); throw error; }
  const docURL = required(env, 'ZEN_SMOKE_DOC_URL');
  const marker = required(env, 'ZEN_SMOKE_DOC_MARKER');
  if (marker.length > 300) fail('config', 'ZEN_SMOKE_DOC_MARKER is too long');
  const existingHome = env.ZEN_SMOKE_USER_HOME?.trim();
  const rawGrants = env.ZEN_SMOKE_USER_GRANTS?.trim() || 'calendar,doc,task';
  if (existingHome && env.ZEN_SMOKE_USER_GRANTS !== undefined) fail('config', 'user home and grants are mutually exclusive');
  const grants = rawGrants.split(',');
  const allowed = ['calendar', 'doc', 'task'];
  if (!grants.length || grants.some(value => !allowed.includes(value)) || new Set(grants).size !== grants.length) {
    fail('config', 'ZEN_SMOKE_USER_GRANTS must be a unique subset of calendar,doc,task');
  }
  let userHome;
  if (existingHome) {
    if (!isAbsolute(existingHome)) fail('config', 'ZEN_SMOKE_USER_HOME must be absolute');
    const root = resolve(existingHome);
    if (root === '/' || root === resolve(tmpdir()) || root === resolve(env.HOME || '/') || root === resolve('/credentials')) {
      fail('config', 'ZEN_SMOKE_USER_HOME must be a dedicated disposable directory');
    }
    const rootInfo = await stat(root).catch(() => fail('config', 'ZEN_SMOKE_USER_HOME is not accessible'));
    if (!rootInfo.isDirectory()) fail('config', 'ZEN_SMOKE_USER_HOME is not a directory');
    userHome = await realpath(root);
  }
  return { bin, id, secret, user, tenant, docURL, marker, grants, userHome,
    zone: env.ZEN_ZONE || 'Asia/Shanghai', timeout: timeout(env) };
}

// Captured bytes are never printed. This runner returns only an exit code and
// deliberately discards provider messages that can contain identifiers or tokens.
function raw(bin, home, zone, args, ms, input) {
  return new Promise(resolveRun => {
    const child = spawn(bin, args, { env: cliEnv(home, zone), cwd: home, stdio: ['pipe', 'pipe', 'pipe'] });
    let size = 0, errorSize = 0, settled = false;
    const stdout = [], stderr = [];
    const done = result => { if (!settled) { settled = true; clearTimeout(timer); resolveRun(result); } };
    const stop = () => { child.kill('SIGKILL'); done({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: true }); };
    const timer = setTimeout(stop, ms);
    child.once('error', () => done({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.stdout.on('data', chunk => { size += chunk.length; if (size <= 1024 * 1024) stdout.push(chunk); else stop(); });
    child.stderr.on('data', chunk => { errorSize += chunk.length; if (errorSize <= 64 * 1024) stderr.push(chunk); else stop(); });
    child.once('close', code => done({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
  });
}

async function login(bin, home, zone, user, grants, show) {
  const scopes = { calendar: 'calendar:calendar.event:read', doc: 'docx:document:readonly', task: 'task:task:write' };
  const requested = grants.map(name => scopes[name]);
  return new Promise((resolveLogin, reject) => {
    const child = spawn(bin, ['auth', 'login', '--scope', requested.join(' '), '--json'],
      { env: cliEnv(home, zone), cwd: home, stdio: ['ignore', 'pipe', 'ignore'] });
    let tail = '', authorized = false, shown = false, failed = false;
    const stop = () => { failed = true; child.kill('SIGKILL'); };
    const timer = setTimeout(stop, 12 * 60_000);
    const interrupt = () => stop();
    process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
    child.once('error', stop);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (failed) return;
      tail += chunk;
      if (tail.length > 64 * 1024) { stop(); return; }
      let end;
      while (!failed && (end = tail.indexOf('\n')) >= 0) {
        const line = tail.slice(0, end); tail = tail.slice(end + 1);
        try {
          const event = JSON.parse(line);
          if (event.event === 'device_authorization' && !shown) {
            if (typeof event.verification_uri_complete !== 'string') throw Error();
            const url = new URL(event.verification_uri_complete);
            if (url.origin !== 'https://accounts.feishu.cn' || url.pathname !== '/oauth/v1/device/verify' || !url.searchParams.get('user_code')) throw Error();
            show(url.href); shown = true;
          } else if (event.event === 'authorization_complete' && shown) {
            authorized = event.refresh_token_issued === true && event.user_open_id === user && Array.isArray(event.granted) &&
              requested.every(scope => event.granted.includes(scope));
            if (!authorized) stop();
          } else stop();
        } catch { stop(); }
      }
    });
    child.once('close', code => {
      clearTimeout(timer); process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
      if (code === 0 && authorized && !failed && !tail) resolveLogin();
      else reject(new SmokeError('user.oauth', 'device authorization failed or timed out'));
    });
  });
}

async function main() {
  if (process.argv.length === 3 && (process.argv[2] === '--help' || process.argv[2] === '-h')) {
    process.stdout.write(usage + '\n'); return;
  }
  if (process.argv.length !== 2) fail('usage', 'use --help for usage');
  process.umask(0o077);
  const cfg = await configured(process.env);
  const credentials = await mkdtemp(join(tmpdir(), 'zenyatta-lark-smoke-'));
  const botHome = join(credentials, 'bot');
  const userHome = cfg.userHome || join(credentials, 'users', cfg.user, 'g-SMOKE1');
  const base = { bin: cfg.bin, credentials, tenant: cfg.tenant, zone: cfg.zone };
  const cli = makeFeishu(base);
  const stop = new AbortController();
  const interrupt = () => stop.abort(new Error('interrupted'));
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  const children = new Set();
  let listener, taskGuid, eventsStarted = false;
  let primaryFailure;
  const callSignal = () => AbortSignal.any([stop.signal, AbortSignal.timeout(cfg.timeout)]);
  const step = (name, detail = '') => process.stdout.write(JSON.stringify({ event: 'smoke', step: name, status: 'ok', ...(detail && { detail }) }) + '\n');
  const cleanupErrors = [];
  try {
    const versionRun = await raw(cfg.bin, credentials, cfg.zone, ['--version'], cfg.timeout);
    if (versionRun.code !== 0 || versionRun.timedOut || !new RegExp(`(?:^|\\D)${version.replaceAll('.', '\\.')}(?:\\D|$)`).test(versionRun.stdout.toString('utf8').trim())) {
      fail('binary.version', `expected ${version}`);
    }
    step('binary.version', version);
    await cliJSON(base, botHome, ['config', 'init', '--app-id', cfg.id, '--app-secret-stdin', '--brand', 'feishu'], callSignal(), { stdin: cfg.secret });
    step('bot.config');
    const bot = await verifyBot(base, botHome, callSignal());
    if (!openID.test(bot)) fail('bot.identity');
    step('bot.identity'); step('bot.tenant');

    // Consume readiness is a barrier: no request to the operator before the daemon
    // has acknowledged this exact consumer. Stop only this disposable profile's bus.
    const received = Promise.withResolvers();
    const eventState = Promise.withResolvers();
    const nonce = randomUUID();
    const probe = `zenyatta-lark-smoke:${nonce}`;
    listener = cli.listen(stop.signal, message => {
      if (message.direct && message.human && message.user === cfg.user && message.text.trim() === probe) received.resolve(message);
    }, state => { if (state === 'ready') eventState.resolve(); });
    listener.catch(() => {}); // Failure is reported by the bounded barrier below.
    children.add(listener);
    eventsStarted = true;
    await Promise.race([eventState.promise, wait(cfg.timeout, AbortSignal.timeout(cfg.timeout))]);
    step('event.ready');
    process.stdout.write(`ACTION: From the configured test user, send this exact direct message to the test bot:\n${probe}\n`);
    const incoming = await Promise.race([received.promise, wait(cfg.timeout, AbortSignal.timeout(cfg.timeout))]);
    step('event.receive');
    stop.abort();
    await listener;

    const pending = await cli.pending(incoming, callSignal());
    if (!messageID.test(pending) || pending === incoming.id) fail('bot.reply');
    step('bot.reply');
    const patched = `Zenyatta CLI smoke passed ${nonce}`;
    await cli.patch(pending, patched, callSignal());
    const fetched = object(payload(await cli.botCall(['api', 'GET', `/open-apis/im/v1/messages/${pending}`], callSignal()), 'bot'));
    const items = Array.isArray(fetched.items) ? fetched.items : [];
    const bodies = items.map(item => object(object(item).body).content).filter(value => typeof value === 'string');
    if (!bodies.some(content => { try { return JSON.stringify(JSON.parse(content)).includes(nonce); } catch { return false; } })) fail('bot.patch', 'patched card was not read back');
    step('bot.patch');

    if (!cfg.userHome) {
      await login(cfg.bin, userHome, cfg.zone, cfg.user, cfg.grants,
        url => process.stdout.write(`ACTION: The configured test user only must open this one-time device authorization URL:\n${url}\n`));
      step('user.oauth');
    } else step('user.home', 'configured disposable home');
    await verifyUser(base, userHome, cfg.user, callSignal());
    step('user.identity'); step('user.tenant');
    if (cfg.grants.includes('calendar')) {
      const now = Date.now(), start = new Date(now).toISOString(), end = new Date(now + 86400_000).toISOString();
      await cli.agenda(cfg.user, start, end, callSignal());
      step('user.scope.calendar'); step('user.agenda');
    }
    if (cfg.grants.includes('doc')) {
      const document = await cli.document(cfg.user, cfg.docURL, callSignal());
      if (!document.includes(cfg.marker)) fail('user.doc', 'configured marker not found');
      step('user.scope.doc'); step('user.doc');
    }
    if (cfg.grants.includes('task')) {
      taskGuid = await cli.createTask(cfg.user, {
        title: `Zenyatta CLI smoke ${nonce}`, due: new Date(Date.now() + 86400_000).toISOString(), source: 'Zenyatta pinned CLI smoke test',
      }, nonce, callSignal());
      if (!guid.test(taskGuid)) fail('user.task');
      step('user.scope.task'); step('user.task');
    }
    if (taskGuid) {
      const completed = object(payload(await cliJSON(base, userHome, ['task', '+complete', '--task-id', taskGuid, '--format', 'json', '--as', 'user'], callSignal()), 'user'));
      if (completed.guid !== taskGuid || completed.status !== 'done') fail('task.cleanup');
      taskGuid = undefined; step('task.cleanup');
    }

    const invalid = await raw(cfg.bin, botHome, cfg.zone, ['__zenyatta_smoke_invalid__', '--as', 'bot'], cfg.timeout);
    let envelope;
    try { envelope = JSON.parse(invalid.stderr.toString('utf8')); } catch { /* checked below */ }
    const error = object(object(envelope).error);
    if (invalid.code !== 2 || invalid.timedOut || object(envelope).ok !== false || error.type !== 'validation' || error.subtype !== 'invalid_argument') {
      fail('error.structured', 'expected validation/invalid_argument with exit 2 on stderr');
    }
    step('error.structured');
    process.stdout.write('SMOKE PASS: all configured live lark-cli checks passed.\n');
  } catch (error) {
    const safe = error instanceof SmokeError ? error.message :
      error instanceof FeishuCLIError ? `CLI request failed (${error.kind})` :
      error instanceof Error && error.name === 'TimeoutError' ? 'operation timed out' :
      'adapter contract mismatch';
    fail('smoke.failed', safe);
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    stop.abort();
    if (listener) await Promise.race([listener, wait(2000, AbortSignal.timeout(2000))]).catch(() => {});
    if (eventsStarted) await cliJSON(base, botHome, ['event', 'stop', '--json'], AbortSignal.timeout(7000)).catch(() => {});
    if (taskGuid) {
      await cliJSON(base, userHome, ['task', '+complete', '--task-id', taskGuid, '--format', 'json', '--as', 'user'], AbortSignal.timeout(7000)).catch(() => {});
    }
    cfg.secret.fill(0);
    await rm(credentials, { recursive: true, force: true, maxRetries: 2 });
    if (cfg.userHome) await rm(join(cfg.userHome, 'config', 'events', cfg.id, 'bus.log'), { force: true }).catch(() => {});
  }
}

if (import.meta.main) await main().catch(error => {
  process.stderr.write(`${error instanceof SmokeError ? error.message : 'smoke.failed: invalid configuration or environment'}\n`);
  process.exitCode = 1;
});
