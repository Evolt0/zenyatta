import { createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

// Host-side bridge. It only runs the two configured agent CLIs inside an
// explicit project root; the container never gets a generic shell.
const tokenFile = process.env.ZEN_HOST_AGENT_TOKEN_FILE || '';
const port = Number(process.env.ZEN_HOST_AGENT_PORT || 8791);
const projects = JSON.parse(process.env.ZEN_HOST_AGENT_PROJECTS || '{}');
const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : '';
const maxOutput = 30_000;
const maxPrompt = 12_000;
const maxSeconds = 30 * 60;
let busy = false;
if (!token) throw new Error('缺少宿主代理令牌。');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效。');
for (const [name, root] of Object.entries(projects)) {
  if (typeof root !== 'string' || !root.startsWith('/')) throw new Error(`项目路径无效：${name}`);
}
const hash = (value) => createHash('sha256').update(value).digest();
const expected = hash(token);
const log = (value) => console.log(JSON.stringify({ time: new Date().toISOString(), ...value }));
const strip = (value) => value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
function authorized(req) {
  const value = req.headers.authorization;
  if (typeof value !== 'string' || !value.startsWith('Bearer ')) return false;
  const provided = hash(value.slice(7));
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) { reject(new Error('请求过大。')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('JSON 无效。')); }
    });
    req.on('error', reject);
  });
}
function run(agent, cwd, prompt, timeoutMs, signal) {
  const omp = agent === 'omp';
  const bin = omp ? (process.env.OMP_BIN || 'omp') : (process.env.AGY_BIN || 'agy');
  const args = omp
    ? ['-p', '--auto-approve', '--cwd', cwd, `--max-time=${Math.ceil(timeoutMs / 1000)}`, prompt]
    : ['--dangerously-skip-permissions', `--print-timeout=${Math.ceil(timeoutMs / 1000)}s`, `-p=${prompt}`];
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(bin, args, {
      cwd, detached: true, env: { ...process.env, TERM: 'dumb', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', settled = false, size = 0;
    const append = (value, chunk) => {
      size += chunk.length;
      if (size > 128 * 1024) return value;
      return (value + chunk).slice(-maxOutput);
    };
    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk.toString('utf8')); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk.toString('utf8')); });
    const kill = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
      resolve({ code, output: strip(stdout + stderr), durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => kill(124), timeoutMs);
    const cancel = () => kill(130);
    signal?.addEventListener('abort', cancel, { once: true });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, output: strip(stdout + stderr), durationMs: Date.now() - started });
    };
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 127, output: `无法启动 ${agent}：${error.message}`, durationMs: Date.now() - started });
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', cancel);
      finish(code);
    });
  });
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
    return json(res, 200, { ok: true, busy, projects: Object.keys(projects) });
  }
  if (req.method !== 'POST' || req.url !== '/work') return json(res, 404, { error: 'not found' });
  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
  if (busy) return json(res, 429, { error: 'busy' });
  let body;
  try { body = await readBody(req); } catch { return json(res, 400, { error: 'invalid body' }); }
  const agent = body.agent;
  const project = body.project;
  const prompt = body.prompt;
  const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || maxSeconds * 1000, 60_000), maxSeconds * 1000);
  if (agent !== 'omp' && agent !== 'agy') return json(res, 400, { error: 'invalid agent' });
  if (typeof project !== 'string' || !Object.hasOwn(projects, project)) return json(res, 400, { error: 'unknown project' });
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > maxPrompt || /[\x00]/.test(prompt)) {
    return json(res, 400, { error: 'invalid prompt' });
  }
  busy = true;
  const cwd = projects[project];
  const abort = new AbortController();
  const cancel = () => { if (!res.writableEnded) abort.abort(); };
  req.once('close', cancel);
  res.once('close', cancel);
  log({ event: 'start', agent, project });
  try {
    const result = await run(agent, cwd, prompt, timeoutMs, abort.signal);
    log({ event: 'end', agent, project, code: result.code, durationMs: result.durationMs });
    return json(res, 200, { ok: result.code === 0, code: result.code, output: result.output.slice(-maxOutput), durationMs: result.durationMs });
  } finally {
    busy = false;
  }
});
server.listen(port, '127.0.0.1', () => log({ event: 'listening', port, projects: Object.keys(projects) }));
