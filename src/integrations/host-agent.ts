import { readFileSync } from 'node:fs';
import type { HostAgentClient, WorkJob, WorkLog } from '../contracts.ts';

export interface HostAgentConfig {
  url: string;
  tokenFile: string;
}

export class HostAgentError extends Error {}

const idPattern = /^[A-Za-z0-9_-]{1,100}$/;
const states: Record<string, true> = { queued: true, running: true, succeeded: true, failed: true, canceled: true, timed_out: true, unknown: true };

export class HostAgent implements HostAgentClient {
  private readonly config: HostAgentConfig;
  constructor(config: HostAgentConfig) {
    this.config = config;
  }
  get enabled() {
    return !!this.config.url && !!this.config.tokenFile;
  }
  private requireEnabled() {
    if (!this.enabled) throw new HostAgentError('宿主代理尚未配置。');
    let token: string;
    try { token = readFileSync(this.config.tokenFile, 'utf8').trim(); }
    catch { throw new HostAgentError('宿主代理令牌文件不可读；请检查 Compose secret 挂载。'); }
    if (!token) throw new HostAgentError('宿主代理令牌为空。');
    return token;
  }
  private async request(path: string, method: string, signal: AbortSignal | undefined, body?: unknown): Promise<unknown> {
    const token = this.requireEnabled();
    let response: Response;
    try {
      response = await fetch(`${this.config.url.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
    } catch {
      if (signal?.aborted) throw new HostAgentError('任务请求已中止；任务状态需要重新核对。');
      throw new HostAgentError('无法连接宿主桥；任务可能已提交，请稍后查询状态。');
    }
    let value: unknown;
    try { value = await response.json(); } catch { throw new HostAgentError('宿主桥返回格式异常，请核对任务状态。'); }
    if (!response.ok) {
      const error = value && typeof value === 'object' && 'error' in value ? String(value.error) : '';
      if (response.status === 401) throw new HostAgentError('宿主桥拒绝了令牌；请重新生成并同步 host-agent-token。');
      if (response.status === 404) throw new HostAgentError(path === '/jobs' ? '宿主桥不支持任务接口；请重启宿主桥以加载当前版本。' : '没有找到该实机任务。');
      if (response.status === 429) throw new HostAgentError('已达到实机任务并发上限，请等待正在执行的任务结束。');
      if (response.status === 400 && error === 'unknown project' && body && typeof body === 'object' && 'project' in body && body.project === '@self')
        throw new HostAgentError('宿主桥尚未加载自进化目标。请在宿主机重启新版实机代理服务。');
      if (response.status === 400) throw new HostAgentError(error === 'unknown project' ? '项目未在宿主桥配置。' : '宿主桥拒绝了无效任务参数。');
      throw new HostAgentError(`宿主桥返回 ${response.status}；任务状态需要重新核对。`);
    }
    return value;
  }
  private job(value: unknown): WorkJob {
    const raw = value && typeof value === 'object' && 'job' in value ? value.job : value;
    const row = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    if (typeof row.id !== 'string' || !idPattern.test(row.id) || typeof row.state !== 'string' || !states[row.state])
      throw new HostAgentError('宿主代理返回格式异常。');
    return {
      id: row.id,
      owner: typeof row.owner === 'string' ? row.owner : '',
      project: typeof row.project === 'string' ? row.project : '',
      agent: row.agent === 'agy' ? 'agy' : 'omp',
      state: row.state as WorkJob['state'],
      createdAt: Number(row.createdAt) || 0,
      ...(typeof row.startedAt === 'number' ? { startedAt: row.startedAt } : {}),
      ...(typeof row.endedAt === 'number' ? { endedAt: row.endedAt } : {}),
      ...(typeof row.code === 'number' ? { code: row.code } : {}),
      ...(typeof row.durationMs === 'number' ? { durationMs: row.durationMs } : {}),
      summary: typeof row.summary === 'string' ? row.summary : '',
    };
  }
  private ownerQuery(owner: string | undefined) {
    return owner ? `?owner=${encodeURIComponent(owner)}` : '';
  }
  async create(input: { owner: string; agent: 'omp' | 'agy'; project: string; prompt: string }, signal: AbortSignal) {
    const value = await this.request('/jobs', 'POST', signal, { ...input, timeoutMs: 30 * 60_000 });
    return this.job(value);
  }
  async list(owner?: string, signal?: AbortSignal) {
    const value = await this.request(`/jobs${this.ownerQuery(owner)}`, 'GET', signal);
    if (!value || typeof value !== 'object' || !('jobs' in value) || !Array.isArray(value.jobs)) throw new HostAgentError('宿主代理任务列表格式异常。');
    return value.jobs.map(job => this.job(job));
  }
  async get(id: string, owner?: string, signal?: AbortSignal) {
    if (!idPattern.test(id)) throw new HostAgentError('任务 ID 无效。');
    return this.job(await this.request(`/jobs/${encodeURIComponent(id)}${this.ownerQuery(owner)}`, 'GET', signal));
  }
  async logs(id: string, offset: number, limit: number, owner?: string, signal?: AbortSignal): Promise<WorkLog> {
    if (!idPattern.test(id) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16_000)
      throw new HostAgentError('日志查询参数无效。');
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (owner) params.set('owner', owner);
    const value = await this.request(`/jobs/${encodeURIComponent(id)}/output?${params}`, 'GET', signal);
    const row = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    if (typeof row.output !== 'string' || !Number.isSafeInteger(row.offset) || !Number.isSafeInteger(row.next) ||
        !Number.isSafeInteger(row.total) || typeof row.truncated !== 'boolean') throw new HostAgentError('宿主代理日志格式异常。');
    return { id, offset: row.offset as number, next: row.next as number, total: row.total as number, output: row.output, truncated: row.truncated };
  }
  async cancel(id: string, owner?: string, signal?: AbortSignal) {
    if (!idPattern.test(id)) throw new HostAgentError('任务 ID 无效。');
    return this.job(await this.request(`/jobs/${encodeURIComponent(id)}/cancel${this.ownerQuery(owner)}`, 'POST', signal, {}));
  }
}
