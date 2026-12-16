import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compile, int, lit, obj, opt, str, union, type Schema } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import type { Args, ModelConfig, RunPi, ToolCall, ToolName, Turn } from './contracts.ts';
import { HoloQueryError } from './integrations/hologres.ts';
import { elapsed, inRequest } from './requests.ts';

const project = str({ minLength: 1, maxLength: 160 });
const path = str({ minLength: 1, maxLength: 512, description: '项目内相对路径' });
const instant = str({ format: 'date-time', maxLength: 40, description: 'RFC 3339 日期时间，含秒和 Z 或 ±HH:MM 时区偏移' });
const tool = (description: string, parameters: Schema<Args>) => ({ description, parameters, check: compile(parameters, { formats }).check });
export const tools = {
  list_projects: tool('列出已启用的项目；单聊和群聊都可只读查询。', obj({})),
  observability: tool('只读查询 prod 可观测性。source=grafana 时按 service 查 Loki 错误样本：默认近 24 小时（1440 分钟），也可用 start/end 指定自定义时间段（RFC 3339，含时区，跨度不超过 31 天）；source=sentry 时查 24 小时未解决 Issue。仅巡检接收会话可用，service 限系统说明中列出的服务。', obj({ source: str({ minLength: 1, maxLength: 16, description: 'grafana 或 sentry' }), service: opt(str({ minLength: 1, maxLength: 80 })), minutes: opt(int({ minimum: 1, maximum: 44640 })), start: opt(instant), end: opt(instant) })),
  holo: tool('只读查询 Hologres 数仓（PostgreSQL 语法）。仅单条 SELECT 或 WITH…SELECT；写操作、DDL、多语句一律拒绝。最多返回 50 行，单元格截断 200 字符；请自带 WHERE/LIMIT。表名用 schema.table 全名。', obj({ sql: str({ minLength: 1, maxLength: 4000, description: '单条只读 SELECT/WITH 查询' }) })),
  list_files: tool('列出已启用项目内指定目录的条目。', obj({ project, path: opt(path) })),
  search_files: tool('在项目或其子目录中搜索文字。', obj({ project, query: str({ minLength: 1, maxLength: 256 }), path: opt(path) })),
  read_file: tool('读取项目文件的带行号片段，起始行从 1 计。', obj({ project, path, start: opt(int({ minimum: 1, maximum: 1_000_000 })), count: opt(int({ minimum: 1, maximum: 200 })) })),
  agenda: tool('查本人主日历，从 start（含）到 end（不含）。', obj({ start: instant, end: instant })),
  read_doc: tool('只读用户亲自提供的飞书文档链接。', obj({ url: str({ pattern: '^https://', format: 'uri', maxLength: 2048 }) })),
  propose_task: tool('仅在用户要求时拟定本人的待办草案，绝不创建。未定截止时间可省略或留空。', obj({ title: str({ minLength: 1, maxLength: 240 }), due: opt(union([instant, lit('')])), source: opt(str({ maxLength: 2048 })) })),
  find_docs: tool('在已获准的 OpenAPI / 设计资料中查找依据，仅返回可见摘录。', obj({ query: str({ minLength: 1, maxLength: 256 }) })),
  search_docs: tool('使用本人飞书授权搜索云文档；只返回文档标题和链接。', obj({ query: str({ minLength: 1, maxLength: 256 }) })),
  list_tasks: tool('使用本人飞书授权查询未完成任务。', obj({})),
  submit_patch: tool('提交单个、最小的统一 diff 补丁。仅处理已由用户确认的修复。', obj({ patch: str({ minLength: 1, maxLength: 49152 }) })),
} satisfies Record<ToolName, unknown>;

export function toolAllowed(name: ToolName, purpose: Turn['purpose']) {
  if (purpose === 'group')
    return name === 'list_projects' || name === 'list_files' || name === 'read_file' || name === 'search_files' || name === 'holo';
  if (name === 'submit_patch') return purpose === 'patch';
  if (name === 'observability') return purpose === 'ask';
  if (name === 'list_files') return purpose === 'triage' || purpose === 'patch';
  return !purpose || purpose === 'ask' || name === 'read_file' || name === 'search_files';
}

export type ParentMessage = { kind: 'start'; config: ModelConfig; turn: Turn } | { kind: 'result'; id: number; ok: boolean; text: string };
export type WorkerMessage = { kind: 'tool'; id: number; name: ToolName; args: Args } | { kind: 'answer'; text: string } | { kind: 'failure' }
  | { kind: 'usage'; input: number; output: number; cacheRead: number; cacheWrite: number; durationMs: number };
export const maxAnswer = 100_000;
const maxToolResult = 8000;
const workerFile = new URL('./pi-worker.ts', import.meta.url);
const appDir = new URL('../', import.meta.url);
const cutoff = (s: string, max: number) => s.length <= max ? s : s.slice(0, max - 5) + '（已截断）';

class ModelTimeout extends Error {}
export const runPi: RunPi = (config, turn, signal, call) => inRequest(async requestId => {
  const purpose = turn.purpose === 'triage' || turn.purpose === 'patch' || turn.purpose === 'group' ? turn.purpose : 'ask';
  const fields = { requestId, purpose, api: 'openai-completions' };
  const start = performance.now();
  console.info(JSON.stringify({ event: 'pi_start', ...fields }));
  let outcome: 'ok' | 'error' | 'cancelled' | 'timeout' = 'ok';
  try { return await runModel(requestId, config, turn, signal, call); }
  catch (e) { outcome = signal.aborted ? 'cancelled' : e instanceof ModelTimeout ? 'timeout' : 'error'; throw e; }
  finally { console.info(JSON.stringify({ event: 'pi_end', ...fields, durationMs: elapsed(start), outcome })); }
});

async function runModel(requestId: string, config: ModelConfig, turn: Turn, signal: AbortSignal, call: ToolCall) {
  signal.throwIfAborted();
  const endpoint = new URL(config.baseUrl);
  if ((!config.local && (!config.apiKey.trim() || endpoint.protocol !== 'https:')) ||
      !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !config.model.trim()) {
    throw new Error('模型配置无效。');
  }
  if (!turn.message.trim() || turn.message.length > 12000) throw new Error('消息为空或过长，请缩短后再试。');
  if (turn.purpose === 'group' && turn.context) throw new Error('群问答不接受单聊上下文。');
  let bytes = 0;
  if (turn.images?.length && ((turn.purpose !== 'triage' && turn.purpose !== 'patch') || turn.images.length > 4 || turn.images.some(({ data, mimeType }) => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) || !data.length || data.length % 4 !== 0) return true;
    bytes += Buffer.byteLength(data, 'base64');
    return bytes > 8 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data);
  }))) throw new Error('图片格式、数量或大小不符合修复请求限制。');
  const input: Turn = { message: turn.message, purpose: turn.purpose, images: turn.images?.map(({ data, mimeType }) => ({ data, mimeType })), zone: turn.zone, context: cutoff(turn.context, 2400),
    history: turn.history.slice(-8).map(({ role, text }) => ({ role, text: cutoff(text, 1600) })),
    ...(turn.purpose === 'group' && turn.projects?.length
      ? { projects: turn.projects.slice(0, 64).map(({ folder, label }) => ({ folder: cutoff(folder, 160), label: cutoff(label, 100) })) }
      : {}) };
  if (turn.services?.length) input.services = turn.services.slice(0, 16).map((s) => cutoff(s, 80));
  const child = fork(workerFile, [], {
    cwd: appDir, env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--permission', '--max-old-space-size=192', ...(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
      ...['node_modules', 'package.json', 'src/pi.ts', 'src/pi-worker.ts', 'src/dsml.ts', 'src/contracts.ts', 'src/requests.ts', 'src/integrations/hologres.ts'].map(p => '--allow-fs-read=' + fileURLToPath(new URL(p, appDir)))],
  });
  return await new Promise<string>((resolve, reject) => {
    const lifetime = new AbortController();
    // Multi-step warehouse analytics may need several schema and aggregation
    // queries; keep a generous bound while still terminating hung workers.
    const timer = setTimeout(() => fail(new ModelTimeout('模型处理超时。')), 5 * 60_000);
    let answer: string | undefined, nextId = 1, pending = false, toolsClosed = false;
    const lost = () => new Error('模型工作进程已停止，未取得完整结果。');
    function fail(reason: unknown) {
      if (!lifetime.signal.aborted) { lifetime.abort(reason); child.kill('SIGKILL'); }
    }
    const cancel = () => fail(signal.reason);
    function send(message: ParentMessage) {
      child.send(message, err => { if (err) fail(lost()); });
    }
    async function dispatch(name: ToolName, args: Args, id: number) {
      let text: string, ok = false;
      try {
        text = cutoff(await call(name, args, lifetime.signal), maxToolResult);
        ok = true;
      } catch (error) {
        // HoloQueryError is already sanitized to SQL validation/SQLSTATE details;
        // all other backend exceptions stay hidden from the model.
        text = error instanceof HoloQueryError
          ? `${error.message} 请根据错误修正 SQL，不要重复同一失败查询。`
          : '未取得结果。请说明无法完成查询或拟稿，建议用户检查授权、参数和服务状态。';
      }
      pending = false;
      if (!lifetime.signal.aborted) send({ kind: 'result', id, text, ok });
    }
    child.on('message', (msg: WorkerMessage) => {
      if (lifetime.signal.aborted) return;
      if (answer !== undefined || pending || !msg || typeof msg !== 'object') return fail(lost());
      if (msg.kind === 'answer' && typeof msg.text === 'string' && msg.text.trim()) {
        answer = msg.text.length <= maxAnswer ? msg.text : msg.text.slice(0, maxAnswer - 20) + '\n\n[回答过长，已截断]';
      } else if (msg.kind === 'usage') {
        const { input, output, cacheRead, cacheWrite, durationMs } = msg;
        if ([input, output, cacheRead, cacheWrite, durationMs].every(n => Number.isSafeInteger(n) && n >= 0)) {
          console.info(JSON.stringify({ event: 'pi_usage', requestId, input, output, cacheRead, cacheWrite, durationMs }));
        }
      } else if (msg.kind === 'tool' && msg.id === nextId && !toolsClosed &&
        Object.hasOwn(tools, msg.name) && toolAllowed(msg.name, turn.purpose) && tools[msg.name].check(msg.args) &&
        (msg.name !== 'submit_patch' || Buffer.byteLength(msg.args.patch as string) <= 49152)) {
        pending = true;
        toolsClosed = msg.name === 'read_doc' || msg.name === 'submit_patch';
        void dispatch(msg.name, msg.args, nextId++).catch(() => fail(lost()));
      } else fail(lost());
    });
    child.on('error', () => fail(lost()));
    child.once('disconnect', () => { if (answer === undefined) fail(lost()); });
    child.once('exit', code => { if (answer === undefined || code !== 0) fail(lost()); });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (code !== 0 || answer === undefined || lifetime.signal.aborted) {
        if (!lifetime.signal.aborted) lifetime.abort(lost());
        reject(lifetime.signal.reason);
      } else resolve(answer);
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else send({ kind: 'start', config: { model: config.model, apiKey: config.apiKey, baseUrl: endpoint.href, local: config.local }, turn: input });
  });
}
