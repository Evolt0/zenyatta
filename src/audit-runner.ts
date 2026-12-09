import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditTaskView } from './contracts.ts';
import type { Store } from './store.ts';

export interface SentryConfig {
  url: string;
  org: string;
  projects: string[];
  tokenFile: string;
}
export interface AuditConfig {
  url: string;
  tokenFile: string;
  lokiUid: string;
  services: string[];
  zone: string;
  reportDir: string;
  sentry?: SentryConfig;
}
interface Sample {
  level: string;
  text: string;
}
type Status = 'ok' | 'attention' | 'failed' | 'stopped';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clean = (value: unknown, max = 240) =>
  String(value ?? '')
    .replace(/((?:token|secret|pass(?:word)?|authorization)\s*[:=]\s*)\S+/gi, '$1***')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, max);
function parts(zone: string) {
  const values = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (type: string) => values.find((part) => part.type === type)?.value || '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}
function dayOf(time: number, zone: string) {
  if (!time) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(time));
}

export class AuditRunner {
  private timer: NodeJS.Timeout;
  private current?: { abort: AbortController; done: Promise<void> };
  private readonly config: AuditConfig;
  private readonly store: Store;
  constructor(store: Store, config: AuditConfig) {
    this.store = store;
    this.config = { ...config, services: [...new Set(config.services.filter(Boolean))] };
    mkdirSync(config.reportDir, { recursive: true, mode: 0o700 });
    this.timer = setInterval(() => void this.tick(), 20_000);
  }
  start() {
    void this.tick();
  }
  wake() {
    void this.tick();
  }
  running() {
    return !!this.current;
  }
  get services() {
    return [...this.config.services];
  }
  private async tick() {
    this.store.heartbeatAuditTask();
    if (this.current) return;
    const task = this.store.auditTask();
    if (!task.enabled) return;
    const now = parts(this.config.zone);
    if (dayOf(task.lastRun, this.config.zone) === now.date || now.time < task.time) return;
    this.launch(task);
  }
  runNow() {
    if (this.current) return;
    this.launch(this.store.auditTask());
  }
  stop() {
    this.current?.abort.abort();
  }
  async close() {
    clearInterval(this.timer);
    this.current?.abort.abort();
    await this.current?.done;
  }
  private launch(task: AuditTaskView) {
    if (this.current) return;
    const abort = new AbortController();
    const done = this.run(task, abort.signal).finally(() => {
      if (this.current?.abort === abort) this.current = undefined;
    });
    this.current = { abort, done };
    this.store.heartbeatAuditTask();
  }
  private async run(task: AuditTaskView, signal: AbortSignal) {
    let status: Status = 'failed',
      reportPath = '';
    const started = Date.now();
    try {
      const result = await this.inspect(task, signal);
      reportPath = result.path;
      status = result.status;
      writeFileSync(result.path, result.report, { mode: 0o600 });
      if (signal.aborted) status = 'stopped';
      else if (task.chat) {
        const sent = await this.send(task.chat, result.path, task.runSeq, signal);
        if (!sent) status = 'failed';
      }
    } catch {
      if (signal.aborted) status = 'stopped';
      else status = 'failed';
    } finally {
      this.store.recordAudit(status, reportPath);
      console.info(JSON.stringify({ event: 'audit.run', status, report: reportPath, durationMs: Date.now() - started }));
    }
  }
  private async inspect(task: AuditTaskView, signal: AbortSignal) {
    const now = new Date(),
      date = parts(this.config.zone).date,
      started = `${new Intl.DateTimeFormat('zh-CN', { timeZone: this.config.zone, dateStyle: 'full', timeStyle: 'short' }).format(now)}（${this.config.zone}）`;
    const [sentry, errors] = await Promise.all([
      this.sentry(signal),
      Promise.all(this.config.services.map((service) => this.errors(service, signal))),
    ]);
    const unavailable = [sentry, ...errors].filter((entry) => entry.error).length;
    const found = errors.reduce((sum, entry) => sum + entry.samples.length, 0);
    const status: Status = unavailable || found || sentry.issues.length ? 'attention' : 'ok';
    const lines = [
      `# Zenyatta 生产环境巡检 · ${date}`,
      '',
      `生成时间：${started}  `,
      '数据窗口：Loki 近 1 小时错误级样本；Sentry 24 小时未解决  ',
      `结论：**${unavailable ? '部分不可用' : found || sentry.issues.length ? '需关注' : '正常'}**`,
      '',
      '## Sentry（24 小时未解决）',
      '',
    ];
    if (sentry.error) lines.push(`未查询：${sentry.error}`);
    else if (!sentry.issues.length) lines.push('没有未解决 Issue。');
    else lines.push(...sentry.issues.map((issue) => `- ${issue.shortId} · ${issue.title} · ${issue.count} 次 · ${issue.lastSeen}`));
    lines.push('', '## prod 错误级样本（近 1 小时）', '');
    for (const entry of errors) {
      lines.push(`### ${entry.service}`, '');
      if (entry.error) lines.push(`查询失败：${entry.error}`);
      else if (!entry.samples.length) lines.push('没有 `error/fatal/panic/critical` 级日志样本。');
      else lines.push(...entry.samples.map((sample) => `- ${sample.level} · ${sample.text}`));
      lines.push('');
    }
    lines.push(
      '## 数据边界',
      '',
      '- 只读：仅调用 Grafana 和 Sentry 的查询接口；未修改代码、配置或数据。',
      '- 错误样本最多 5 条/服务，不能据此推断错误总量；没有样本不等于没有错误。',
      '- 报告保存在容器 `/data/audit`，不包含聊天正文或凭据；日志片段已遮蔽敏感字段。',
      ''
    );
    return { report: lines.join('\n'), status, path: join(this.config.reportDir, `${date}.md`) };
  }
  async queryErrors(service: string, minutes: number, signal: AbortSignal) {
    if (!this.config.services.includes(service)) throw new Error('该服务不在巡检范围。');
    const result = await this.errors(service, signal, minutes);
    if (result.error) throw new Error(result.error);
    return result.samples;
  }
  async querySentry(signal: AbortSignal) {
    const result = await this.sentry(signal);
    if (result.error) throw new Error(result.error);
    return result.issues;
  }
  private async errors(service: string, signal: AbortSignal, minutes = 60) {
    try {
      const end = Math.floor(Date.now() / 1000),
        start = end - minutes * 60;
      const result = await this.grafana(
        `/api/datasources/proxy/uid/${encodeURIComponent(this.config.lokiUid)}/loki/api/v1/query_range`,
        {
          query: `{service_name="${service}"} | json | level=~"(?i)error|fatal|panic|critical"`,
          start: String(start),
          end: String(end),
          limit: '5',
          direction: 'backward',
        },
        signal
      );
      const streams = Array.isArray(result?.data?.result) ? result.data.result : [];
      const samples: Sample[] = [];
      for (const stream of streams) {
        for (const value of Array.isArray(stream.values) ? stream.values : []) {
          const line = String(value?.[1] ?? '');
          let text = line;
          let level = 'error';
          try {
            const parsed = JSON.parse(line);
            level = clean(parsed.level || parsed.detected_level || 'error', 20);
            text = clean(
              [parsed.msg, parsed.message, parsed.error, parsed.error_msg, parsed.outcome].filter(Boolean).join(' · ') || line,
              260
            );
          } catch {
            text = clean(text, 260);
          }
          samples.push({ level, text });
          if (samples.length >= 5) break;
        }
        if (samples.length >= 5) break;
      }
      return { service, samples, error: '' };
    } catch (error) {
      return { service, samples: [] as Sample[], error: clean(error instanceof Error ? error.message : error, 200) };
    }
  }
  private async sentry(signal: AbortSignal) {
    const config = this.config.sentry;
    if (!config) return { issues: [] as { shortId: string; title: string; count: number; lastSeen: string }[], error: '未配置 Sentry 令牌文件。' };
    try {
      const token = readFileSync(config.tokenFile, 'utf8').trim();
      if (!token) throw new Error('Sentry 令牌文件为空。');
      const url = new URL(`/api/0/organizations/${encodeURIComponent(config.org)}/issues/`, config.url);
      url.searchParams.set('query', 'is:unresolved');
      url.searchParams.set('statsPeriod', '24h');
      url.searchParams.set('limit', '10');
      for (const project of config.projects) url.searchParams.append('project', project);
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      });
      if (!response.ok) throw new Error(`Sentry HTTP ${response.status}`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('Sentry 返回格式异常。');
      return {
        issues: rows.slice(0, 10).map((row: Record<string, unknown>) => ({
          shortId: clean(row.shortId || 'issue', 40),
          title: clean(row.title || row.culprit || '未命名 Issue', 180),
          count: Number(row.count ?? 0) || 0,
          lastSeen: clean(row.lastSeen || '', 40),
        })),
        error: '',
      };
    } catch (error) {
      return { issues: [], error: clean(error instanceof Error ? error.message : error, 200) };
    }
  }
  private async grafana(path: string, params: Record<string, string>, signal: AbortSignal) {
    const token = readFileSync(this.config.tokenFile, 'utf8').trim();
    if (!token) throw new Error('Grafana 令牌为空。');
    const url = new URL(path, this.config.url);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    });
    if (!response.ok) throw new Error(`Grafana HTTP ${response.status}`);
    return response.json();
  }
  private send(chat: string, report: string, runSeq: number, signal: AbortSignal) {
    return new Promise<boolean>((done) => {
      const child = spawn(process.execPath, [join(ROOT, 'src/report-send.ts'), chat, report, runSeq ? String(runSeq) : ''], {
        cwd: ROOT,
        env: process.env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1000); });
      const abort = () => child.kill('SIGTERM');
      signal.addEventListener('abort', abort, { once: true });
      child.once('error', () => { signal.removeEventListener('abort', abort); done(false); });
      child.once('close', (code) => {
        signal.removeEventListener('abort', abort);
        if (code !== 0 && !signal.aborted) console.info(JSON.stringify({ event: 'audit.send.failed', code, stderr: clean(stderr, 300) }));
        done(code === 0 && !signal.aborted);
      });
    });
  }
}
