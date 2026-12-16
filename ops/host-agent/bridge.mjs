import { spawn } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Host-side bridge. It only runs the two configured agent CLIs inside an
// explicit project root; the container never gets a generic shell.
const tokenFile = process.env.ZEN_HOST_AGENT_TOKEN_FILE || '';
const port = Number(process.env.ZEN_HOST_AGENT_PORT || 8791);
const projects = JSON.parse(process.env.ZEN_HOST_AGENT_PROJECTS || '{}');
const selfProject = '@self';
const stateDir = process.env.ZEN_HOST_AGENT_STATE || join(homedir(), '.local/state/zenyatta-host-agent');
const jobsDir = join(stateDir, 'jobs');
const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : '';
const maxPrompt = 12_000;
const maxSeconds = 30 * 60;
function integerEnv(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} 配置无效。`);
  return value;
}
const maxOutput = integerEnv('ZEN_HOST_AGENT_MAX_OUTPUT', 30_000, 1, 1_000_000);
const maxConcurrent = integerEnv('ZEN_HOST_AGENT_MAX_CONCURRENT', 2, 1, 100);
const maxConcurrentPerUser = integerEnv('ZEN_HOST_AGENT_MAX_CONCURRENT_PER_USER', 1, 1, 100);
if (!token) throw new Error('缺少宿主代理令牌。');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效。');
if (!projects || typeof projects !== 'object' || Array.isArray(projects)) throw new Error('项目配置无效。');
if (Object.hasOwn(projects, selfProject)) throw new Error('自进化目标不可由普通项目映射指定。');
if (process.env.ZEN_HOST_AGENT_SELF_ROOT) projects[selfProject] = process.env.ZEN_HOST_AGENT_SELF_ROOT;
if (!stateDir.startsWith('/')) throw new Error('宿主状态路径必须为绝对路径。');
for (const [name, root] of Object.entries(projects)) {
  if (typeof root !== 'string' || !root.startsWith('/') || root.includes('\x00')) throw new Error(`项目路径无效：${name}`);
}
mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
chmodSync(jobsDir, 0o700);

const hash = (value) => createHash('sha256').update(value).digest();
const expected = hash(token);
const log = (value) => console.log(JSON.stringify({ time: new Date().toISOString(), ...value }));
const strip = (value) => value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
const terminal = new Set(['succeeded', 'failed', 'canceled', 'timed_out', 'unknown']);
const jobs = new Map();
const active = new Set();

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
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('请求过大。'));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('JSON 无效。')); }
    });
    req.on('error', reject);
  });
}
function requestUrl(req) {
  const raw = req.url || '/';
  if (req.method === 'GET' && (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('#') || raw.length > 4096)) return null;
  const path = raw.split('?', 1)[0];
  try {
    const url = new URL(raw, 'http://127.0.0.1');
    if (url.origin !== 'http://127.0.0.1' || url.pathname !== path) return null;
    return url;
  } catch { return null; }
}
function atomicWrite(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, value, { mode: 0o600 });
  renameSync(temporary, path);
}
function metadata(job) {
  return {
    id: job.id,
    owner: job.owner,
    project: job.project,
    agent: job.agent,
    state: job.state,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    timeoutMs: job.timeoutMs,
    result: job.result,
    outputStart: job.outputStart,
    outputEnd: job.outputEnd,
  };
}
function save(job) {
  atomicWrite(join(jobsDir, `${job.id}.json`), JSON.stringify(metadata(job)));
}
function saveOutput(job) {
  atomicWrite(join(jobsDir, `${job.id}.output`), job.output);
}
function view(job) {
  return {
    id: job.id,
    owner: job.owner,
    project: job.project,
    agent: job.agent,
    state: job.state,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    endedAt: job.finishedAt,
    timeoutMs: job.timeoutMs,
    result: job.result,
    outputStart: job.outputStart,
    outputEnd: job.outputEnd,
    code: job.result?.code,
    durationMs: job.result?.durationMs,
    summary: job.state === 'unknown' ? '宿主桥重启或状态丢失；未自动重跑。' : '',
  };
}
function sortedJobs() {
  return [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}
function appendOutput(job, value) {
  if (!value) return;
  job.outputEnd += value.length;
  job.output += value;
  if (job.output.length > maxOutput) {
    const dropped = job.output.length - maxOutput;
    job.output = job.output.slice(dropped);
    job.outputStart += dropped;
  }
  saveOutput(job);
  save(job);
}
function loadJobs() {
  for (const name of readdirSync(jobsDir)) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    let record;
    try {
      record = JSON.parse(readFileSync(join(jobsDir, name), 'utf8'));
      if (!record || record.id !== id || typeof record.state !== 'string' || !terminal.has(record.state) && record.state !== 'queued' && record.state !== 'running') throw new Error('invalid');
    } catch {
      log({ event: 'invalid-job-metadata', id });
      continue;
    }
    let output = '';
    try { output = readFileSync(join(jobsDir, `${id}.output`), 'utf8'); } catch {}
    const job = {
      ...record,
      output,
      outputPath: join(jobsDir, `${id}.output`),
      done: Promise.withResolvers(),
      child: null,
      timer: null,
    };
    job.outputStart = Number.isSafeInteger(job.outputStart) && job.outputStart >= 0 ? job.outputStart : 0;
    job.outputEnd = Number.isSafeInteger(job.outputEnd) && job.outputEnd >= 0 ? job.outputEnd : job.outputStart + output.length;
    if (output.length > maxOutput) {
      const dropped = output.length - maxOutput;
      job.output = output.slice(dropped);
      job.outputStart += dropped;
      saveOutput(job);
    }
    save(job);
    if (job.state === 'queued' || job.state === 'running') {
      job.state = 'unknown';
      job.finishedAt = Date.now();
      job.result = null;
      log({ event: 'job-unknown', id: job.id, owner: job.owner });
    }
    save(job);
    jobs.set(job.id, job);
  }
}
function validJobInput(body, legacy = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid body' };
  const agent = body.agent;
  const project = body.project;
  const prompt = body.prompt;
  let owner = 'legacy';
  if (!legacy) {
    if (body.owner !== undefined && body.user !== undefined && body.owner !== body.user) return { error: 'invalid owner' };
    owner = body.owner ?? body.user;
    if (typeof owner !== 'string' || !owner || owner.length > 128 || owner.trim() !== owner || /[\x00-\x1f\x7f]/.test(owner)) {
      return { error: 'invalid owner' };
    }
  }
  const timeoutMs = body.timeoutMs === undefined ? maxSeconds * 1000 : body.timeoutMs;
  if (agent !== 'omp' && agent !== 'agy') return { error: 'invalid agent' };
  if (legacy && project === selfProject) return { error: 'unknown project' };
  if (typeof project !== 'string' || project.length > 100 || !Object.hasOwn(projects, project)) return { error: 'unknown project' };
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > maxPrompt || prompt.includes('\x00')) return { error: 'invalid prompt' };
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxSeconds * 1000) return { error: 'invalid timeout' };
  return { owner, agent, project, prompt, timeoutMs };
}
// Live progress: omp -p prints only its final answer, so mirror tool activity from the
// session transcript into the job output while it runs. Summaries only, never file bodies.
const ompSessions = process.env.OMP_SESSIONS_DIR || join(homedir(), '.omp', 'agent', 'sessions');
function transcriptFor(job) {
  // Session folders are keyed by the project cwd with non-alphanumerics collapsed to '-'.
  const dir = join(ompSessions, projects[job.project].replace(/[^A-Za-z0-9]+/g, '-'));
  const day = new Date(job.startedAt).toISOString().slice(0, 10);
  let best;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl') || !name.startsWith(day) || job.knownTranscripts?.has(name)) continue;
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.mtimeMs < job.startedAt - 2000) continue;
      if (!best || stat.mtimeMs > best.mtimeMs) best = { path, mtimeMs: stat.mtimeMs };
    }
  } catch { return undefined; }
  return best?.path;
}
function progressLines(entry) {
  if (entry?.type !== 'message') return [];
  const message = entry.message;
  if (message?.role === 'assistant' && Array.isArray(message.content)) {
    return message.content.flatMap((part) => {
      if (part?.type !== 'toolCall' || typeof part.name !== 'string') return [];
      const args = part.arguments && typeof part.arguments === 'object' ? part.arguments : {};
      const hint = ['path', 'query', 'pattern', 'command', 'url'].map((key) => args[key]).find((value) => typeof value === 'string' && value.trim());
      return [`· ${part.name}${hint ? ' ' + String(hint).replace(/\s+/g, ' ').slice(0, 120) : ''}\n`];
    });
  }
  if (message?.role === 'toolResult' && message.isError === true)
    return [`· ${typeof message.toolName === 'string' ? message.toolName : '工具'} 失败\n`];
  return [];
}
function pollProgress(job, final = false) {
  if (!job.knownTranscripts || (!final && job.state !== 'running')) return;
  job.transcript ??= transcriptFor(job);
  if (!job.transcript) return;
  let size;
  try { size = statSync(job.transcript).size; } catch { return; }
  if (size <= (job.transcriptOffset ?? 0)) return;
  let chunk;
  try {
    const fd = openSync(job.transcript, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(size - (job.transcriptOffset ?? 0), 256 * 1024));
      readSync(fd, buffer, 0, buffer.length, job.transcriptOffset ?? 0);
      chunk = buffer.toString('utf8');
    } finally { closeSync(fd); }
  } catch { return; }
  const lastBreak = chunk.lastIndexOf('\n');
  if (lastBreak < 0) return;
  job.transcriptOffset = (job.transcriptOffset ?? 0) + Buffer.byteLength(chunk.slice(0, lastBreak + 1));
  let text = '';
  for (const line of chunk.slice(0, lastBreak).split('\n')) {
    try { text += progressLines(JSON.parse(line)).join(''); } catch {}
  }
  appendOutput(job, text);
}
const progressTimer = setInterval(() => { for (const job of jobs.values()) pollProgress(job); }, 2000);
progressTimer.unref();
function createJob(input) {
  const job = {
    id: randomUUID(),
    owner: input.owner,
    project: input.project,
    agent: input.agent,
    prompt: input.prompt,
    state: 'queued',
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    timeoutMs: input.timeoutMs,
    result: null,
    outputStart: 0,
    outputEnd: 0,
    output: '',
    outputPath: '',
    done: Promise.withResolvers(),
    child: null,
    timer: null,
  };
  job.outputPath = join(jobsDir, `${job.id}.output`);
  saveOutput(job);
  save(job);
  jobs.set(job.id, job);
  log({ event: 'job-queued', id: job.id, owner: job.owner, agent: job.agent, project: job.project });
  return job;
}
function finish(job, state, code) {
  if (terminal.has(job.state)) return;
  clearTimeout(job.timer);
  job.state = state;
  job.finishedAt = Date.now();
  job.result = { code, durationMs: job.startedAt === null ? 0 : job.finishedAt - job.startedAt };
  save(job);
  log({ event: 'job-end', id: job.id, owner: job.owner, agent: job.agent, project: job.project, state, code, durationMs: job.result.durationMs });
  job.done.resolve(view(job));
}
function kill(job) {
  const child = job.child;
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  try { child.kill('SIGKILL'); } catch {}
}
function cancel(job) {
  if (terminal.has(job.state)) return;
  finish(job, 'canceled', 130);
  kill(job);
}
function streamCleaner(emit) {
  let pending = '';
  return (value, final = false) => {
    let text = pending + value;
    pending = '';
    if (!final) {
      const escape = text.lastIndexOf('\x1b');
      if (escape >= 0 && /^\x1b(?:\[[0-?]*[ -/]*)?$/.test(text.slice(escape))) {
        pending = text.slice(escape);
        text = text.slice(0, escape);
      }
    }
    emit(strip(text));
  };
}
function execute(job) {
  if (job.state !== 'queued') return;
  active.add(job.id);
  job.state = 'running';
  job.startedAt = Date.now();
  save(job);
  // Self-development shares the checkout with local maintainers. Never infer
  // the job's transcript from unrelated sessions opened in that directory.
  if (job.agent === 'omp' && job.project !== selfProject) {
    // Ignore sessions that predate this job; only transcripts created after start count.
    job.knownTranscripts = new Set();
    const dir = join(ompSessions, projects[job.project].replace(/[^A-Za-z0-9]+/g, '-'));
    try { for (const name of readdirSync(dir)) if (name.endsWith('.jsonl')) job.knownTranscripts.add(name); } catch {}
    job.transcriptOffset = 0;
  }
  log({ event: 'job-start', id: job.id, owner: job.owner, agent: job.agent, project: job.project });
  const omp = job.agent === 'omp';
  const bin = omp ? (process.env.OMP_BIN || 'omp') : (process.env.AGY_BIN || 'agy');
  const args = omp
    ? ['-p', '--auto-approve', '--cwd', projects[job.project], `--max-time=${Math.ceil(job.timeoutMs / 1000)}`, job.prompt]
    : ['--dangerously-skip-permissions', `--print-timeout=${Math.ceil(job.timeoutMs / 1000)}s`, `-p=${job.prompt}`];
  let child;
  try {
    child = spawn(bin, args, {
      cwd: projects[job.project], detached: true, env: { ...process.env, TERM: 'dumb', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    appendOutput(job, `无法启动 ${job.agent}。\n`);
    finish(job, 'failed', 127);
    active.delete(job.id);
    pump();
    return;
  }
  job.child = child;
  let settled = false;
  if (job.state !== 'running') {
    kill(job);
    return;
  }
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const cleanOut = streamCleaner((value) => appendOutput(job, value));
  const cleanErr = streamCleaner((value) => appendOutput(job, value));
  child.stdout.on('data', (value) => cleanOut(value));
  child.stderr.on('data', (value) => cleanErr(value));
  job.timer = setTimeout(() => {
    finish(job, 'timed_out', 124);
    kill(job);
  }, job.timeoutMs);
  child.once('error', () => {
    if (settled) return;
    settled = true;
    clearTimeout(job.timer);
    appendOutput(job, `无法启动 ${job.agent}。\n`);
    finish(job, 'failed', 127);
    active.delete(job.id);
    job.child = null;
    pump();
  });
  child.once('close', (code) => {
    pollProgress(job, true);
    cleanOut('', true);
    cleanErr('', true);
    if (settled) return;
    settled = true;
    if (job.state === 'running') finish(job, code === 0 ? 'succeeded' : 'failed', code ?? 1);
    active.delete(job.id);
    job.child = null;
    pump();
  });
}
function pump() {
  for (const job of sortedJobs()) {
    if (active.size >= maxConcurrent) break;
    if (job.state !== 'queued') continue;
    // All self-development jobs share the same checkout, even across different owners.
    if (job.project === selfProject && [...active].some(id => jobs.get(id)?.project === selfProject)) continue;
    const ownerActive = [...active].filter((id) => jobs.get(id)?.owner === job.owner).length;
    if (ownerActive >= maxConcurrentPerUser) continue;
    execute(job);
  }
}
function jobFromPath(path, url) {
  const match = /^\/jobs\/([A-Za-z0-9-]{1,100})$/.exec(path);
  const job = match ? jobs.get(match[1]) : undefined;
  return job && (!url?.searchParams.get('owner') || job.owner === url.searchParams.get('owner')) ? job : undefined;
}
function owns(job, url) {
  const owner = url.searchParams.get('owner');
  return !owner || job.owner === owner;
}
function outputResponse(req, res, job, url) {
  const offsetValue = url.searchParams.get('offset');
  const limitValue = url.searchParams.get('limit');
  if ([...url.searchParams.keys()].some((key) => key !== 'offset' && key !== 'limit') ||
      url.searchParams.getAll('offset').length > 1 || url.searchParams.getAll('limit').length > 1) {
    return json(res, 400, { error: 'invalid query' });
  }
  const offset = offsetValue === null ? 0 : Number(offsetValue);
  const limit = limitValue === null ? maxOutput : Number(limitValue);
  if (!/^\d+$/.test(offsetValue ?? '0') || !Number.isSafeInteger(offset) || offset < 0 ||
      !/^\d+$/.test(limitValue ?? '1') || !Number.isSafeInteger(limit) || limit < 1 || limit > 1_000_000) {
    return json(res, 400, { error: 'invalid output range' });
  }
  if (offset > job.outputEnd) return json(res, 416, { error: 'offset out of range' });
  const start = Math.max(offset, job.outputStart);
  const output = job.output.slice(start - job.outputStart, start - job.outputStart + limit);
  const nextOffset = start + output.length;
  return json(res, 200, {
    id: job.id,
    offset: start,
    next: nextOffset,
    nextOffset,
    total: job.outputEnd,
    retained: job.output.length,
    truncated: job.outputStart > 0,
    done: nextOffset >= job.outputEnd && terminal.has(job.state),
    output,
  });
}
async function handle(req, res) {
  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
  const url = requestUrl(req);
  if (!url) return json(res, 400, { error: 'invalid URL' });
  const path = url.pathname;
  if (req.method === 'GET' && path === '/health') {
    return json(res, 200, {
      ok: true,
      busy: active.size > 0,
      active: active.size,
      queued: [...jobs.values()].filter((job) => job.state === 'queued').length,
      limits: { global: maxConcurrent, perUser: maxConcurrentPerUser },
      projects: Object.keys(projects),
    });
  }
  if (req.method === 'POST' && path === '/jobs') {
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: 'invalid body' }); }
    const input = validJobInput(body);
    if (input.error) return json(res, 400, { error: input.error });
    const job = createJob(input);
    const response = view(job);
    json(res, 202, response);
    pump();
    return;
  }
  if (req.method === 'GET' && path === '/jobs') {
    if ([...url.searchParams.keys()].some(key => key !== 'owner') || url.searchParams.getAll('owner').length > 1) return json(res, 400, { error: 'invalid query' });
    const owner = url.searchParams.get('owner');
    return json(res, 200, { jobs: sortedJobs().filter(job => !owner || job.owner === owner).map(view) });
  }
  if (req.method === 'GET' && path.endsWith('/output')) {
    const match = /^\/jobs\/([A-Za-z0-9-]{1,100})\/output$/.exec(path);
    const job = match ? jobs.get(match[1]) : undefined;
    if (!job || !owns(job, url)) return json(res, 404, { error: 'not found' });
    return outputResponse(req, res, job, url);
  }
  if (req.method === 'POST' && path.endsWith('/cancel')) {
    const match = /^\/jobs\/([A-Za-z0-9-]{1,100})\/cancel$/.exec(path);
    const job = match ? jobs.get(match[1]) : undefined;
    if (!job || !owns(job, url)) return json(res, 404, { error: 'not found' });
    req.resume();
    cancel(job);
    return json(res, 200, view(job));
  }
  if (req.method === 'GET' && path.startsWith('/jobs/')) {
    const job = jobFromPath(path, url);
    if (!job) return json(res, 404, { error: 'not found' });
    if ([...url.searchParams.keys()].some(key => key !== 'owner') || url.searchParams.getAll('owner').length > 1) return json(res, 400, { error: 'invalid query' });
    return json(res, 200, view(job));
  }
  // Compatibility for the original synchronous client. It uses the same
  // durable executor; only this legacy request retains disconnect-cancel.
  if (req.method === 'POST' && path === '/work') {
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: 'invalid body' }); }
    const input = validJobInput(body, true);
    if (input.error) return json(res, 400, { error: input.error });
    if (active.size >= maxConcurrent || [...jobs.values()].some((job) => job.owner === 'legacy' && !terminal.has(job.state))) {
      return json(res, 429, { error: 'busy' });
    }
    const job = createJob(input);
    const disconnected = () => { if (!res.writableEnded) cancel(job); };
    res.once('close', disconnected);
    pump();
    await job.done.promise;
    res.removeListener('close', disconnected);
    if (res.destroyed) return;
    return json(res, 200, {
      ok: job.result.code === 0,
      code: job.result.code,
      output: job.output,
      durationMs: job.result.durationMs,
    });
  }
  return json(res, 404, { error: 'not found' });
}

loadJobs();
const server = createServer((req, res) => {
  handle(req, res).catch(() => {
    log({ event: 'request-error', method: req.method });
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
    else if (!res.writableEnded) res.end();
  });
});
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  log({ event: 'listening', port: typeof address === 'object' && address ? address.port : port, projects: Object.keys(projects), state: stateDir });
});
