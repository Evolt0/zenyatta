import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelConfig } from './contracts.ts';
import { SettingsError, type Models } from './settings-contracts.ts';

const localHosts = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'];
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function metadata(model: unknown, baseUrl: unknown, local: unknown, allowEmpty = false) {
  if (typeof model !== 'string' || (!allowEmpty && !model) || model.length > 256 || /[\s\x00-\x1f\x7f]/u.test(model))
    throw new SettingsError(400, '请填写有效的模型 ID（不超过 256 个字符）。');
  if (typeof local !== 'boolean') throw new SettingsError(400, '请指定是否信任本地模型。');
  const invalidUrl = () => new SettingsError(400, '请填写 HTTPS 模型基础地址，或使用受信的本机地址。');
  if (typeof baseUrl !== 'string' || (!baseUrl && !allowEmpty) || baseUrl.length > 2048) throw invalidUrl();
  if (baseUrl) {
    const authority = /^https?:\/\/([^/?#]+)/i.exec(baseUrl)?.[1];
    if (!authority || authority.includes('@') || /[\\?#\s\x00-\x1f\x7f]/u.test(baseUrl)) throw invalidUrl();
    let url: URL;
    try { url = new URL(baseUrl); } catch { throw invalidUrl(); }
    const localHost = localHosts.includes(url.hostname);
    if ((!localHost && url.protocol !== 'https:') || (local && !localHost)) throw invalidUrl();
  }
  return { model, baseUrl, local };
}

function key(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 || /[^\x21-\x7e]/.test(value))
    throw new SettingsError(400, 'API 密钥无效或过长。');
  return value;
}

// The absence of apiKey on disk means “use the mounted key for its original destination”.
// An explicit empty string is meaningful: it must mask even a subsequently rotated mount.
function load(path: string, bootstrap: ModelConfig): { config: ModelConfig; inherit: boolean } {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new SettingsError(500, '无法读取已保存的模型设置。');
    return { config: { ...metadata(bootstrap.model, bootstrap.baseUrl, bootstrap.local, true), apiKey: key(bootstrap.apiKey) }, inherit: true };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32 * 1024) throw new Error();
    const saved: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (!record(saved) || saved.version !== 1 || Object.keys(saved).some(k => !['version', 'model', 'baseUrl', 'local', 'apiKey'].includes(k))) throw new Error();
    const fields = metadata(saved.model, saved.baseUrl, saved.local);
    const inherit = !Object.hasOwn(saved, 'apiKey');
    const apiKey = inherit ? (bootstrap.baseUrl === fields.baseUrl ? key(bootstrap.apiKey) : '') : key(saved.apiKey);
    return { config: { ...fields, apiKey }, inherit };
  } catch { throw new SettingsError(500, '已保存的模型设置无效，无法加载。'); }
  finally { closeSync(fd); }
}

function persist(path: string, json: string) {
  const staged = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(staged, 'wx', 0o600);
    try {
      try { writeFileSync(fd, json, 'utf8'); } finally { closeSync(fd); }
      renameSync(staged, path);
    } catch (e) { rmSync(staged, { force: true }); throw e; }
  } catch { throw new SettingsError(500, '未能保存模型设置。'); }
}

async function probe(config: ModelConfig, signal: AbortSignal): Promise<number> {
  const { baseUrl, model } = metadata(config.model, config.baseUrl, config.local);
  const apiKey = key(config.apiKey);
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(15_000);
  const start = performance.now();
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, deadline, controller.signal]),
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 16 }),
    });
    if (!response.ok || !response.body) throw new Error();
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '', size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) throw new Error();
      text += decoder.decode(value, { stream: true });
    }
    const reply: unknown = JSON.parse(text + decoder.decode());
    const choice: unknown = record(reply) && !reply.error && Array.isArray(reply.choices) ? reply.choices[0] : null;
    if (!record(choice) || (choice.finish_reason != null && choice.finish_reason !== 'stop' && choice.finish_reason !== 'length')) throw new Error();
    const message = choice.message;
    if (!record(message) || message.role !== 'assistant' || typeof message.content !== 'string' || !message.content.trim()
      || (message.tool_calls != null && !(Array.isArray(message.tool_calls) && !message.tool_calls.length)) || message.function_call) throw new Error();
    return Math.round(performance.now() - start);
  } catch {
    if (signal.aborted || deadline.aborted) throw new SettingsError(408, '模型连接测试已取消或超时。');
    throw new SettingsError(502, '未收到有效的模型回复，请检查地址、模型 ID 和密钥。');
  } finally { controller.abort(); }
}

export function makeModelSettings(credentialsRoot: string, bootstrap: ModelConfig): Models {
  const path = join(credentialsRoot, 'console-model.json');
  const loaded = load(path, bootstrap);
  let current = Object.freeze(loaded.config);
  // A draft explicitly replacing the key (even with the same bytes) is an override.
  const inherited = new WeakSet<ModelConfig>();
  if (loaded.inherit) inherited.add(current);
  return {
    get current() { return current; },
    view() {
      const { model, baseUrl, local, apiKey } = current;
      return { model, baseUrl, local, hasApiKey: Boolean(apiKey) };
    },
    resolve(draft) {
      if (!record(draft)) throw new SettingsError(400, '模型设置无效。');
      const fields = metadata(draft.model, draft.baseUrl, draft.local);
      const keep = draft.apiKey === undefined;
      const sameUrl = fields.baseUrl === current.baseUrl;
      if (keep && current.apiKey && !sameUrl) throw new SettingsError(400, '更改模型基础地址时，请重新输入或明确清除 API 密钥。');
      const config = Object.freeze({ ...fields, apiKey: keep ? current.apiKey : key(draft.apiKey) });
      if (keep && sameUrl && inherited.has(current)) inherited.add(config);
      return config;
    },
    save(config) {
      const fields = metadata(config.model, config.baseUrl, config.local);
      const apiKey = key(config.apiKey);
      const inherit = inherited.has(config);
      persist(path, JSON.stringify({ version: 1, ...fields, ...(inherit ? {} : { apiKey }) }) + '\n');
      current = Object.freeze({ ...fields, apiKey });
      if (inherit) inherited.add(current);
    },
    test: probe,
  };
}
