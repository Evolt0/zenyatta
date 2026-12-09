import { readFileSync } from 'node:fs';

export interface HostAgentResult {
  ok: boolean;
  code: number;
  output: string;
  durationMs: number;
}
export interface HostAgentConfig {
  url: string;
  tokenFile: string;
}
export class HostAgent {
  private readonly config: HostAgentConfig;
  constructor(config: HostAgentConfig) {
    this.config = config;
  }
  get enabled() {
    return !!this.config.url && !!this.config.tokenFile;
  }
  async run(project: string, agent: 'omp' | 'agy', prompt: string, signal: AbortSignal): Promise<HostAgentResult> {
    if (!this.enabled) throw new Error('宿主代理尚未配置。');
    const token = readFileSync(this.config.tokenFile, 'utf8').trim();
    if (!token) throw new Error('宿主代理令牌为空。');
    let response: Response;
    try {
      response = await fetch(`${this.config.url.replace(/\/+$/, '')}/work`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ agent, project, prompt, timeoutMs: 30 * 60_000 }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(35 * 60_000)]),
      });
    } catch {
      if (signal.aborted) throw new Error('任务已中止。');
      throw new Error('无法连接宿主桥；请确认 ops/host-agent/start.sh 正在运行。');
    }
    if (!response.ok) {
      if (response.status === 429) throw new Error('宿主代理正忙，已有任务在执行，请等结束后再试。');
      if (response.status === 400) throw new Error('宿主桥拒绝了任务：项目未配置或参数无效。');
      throw new Error(`宿主桥返回 ${response.status}。`);
    }
    const value = await response.json() as Partial<HostAgentResult>;
    if (typeof value.ok !== 'boolean' || typeof value.code !== 'number' || typeof value.output !== 'string') {
      throw new Error('宿主代理返回格式异常。');
    }
    return {
      ok: value.ok,
      code: value.code,
      output: value.output.slice(0, 30_000),
      durationMs: Number(value.durationMs) || 0,
    };
  }
}
