import { readFileSync } from 'node:fs';

export interface SentryConfig {
  url: string;
  org: string;
  projects: string[];
  tokenFile: string;
}
export interface ObservabilityConfig {
  url: string;
  tokenFile: string;
  lokiUid: string;
  services: string[];
  sentry?: SentryConfig;
}

interface Sample {
  level: string;
  text: string;
}
interface SentryIssue {
  shortId: string;
  title: string;
  count: number;
  lastSeen: string;
}
type Range = { start: number; end: number };

export const DEFAULT_LOKI_MINUTES = 24 * 60;

export interface ObservabilityPort {
  readonly services: string[];
  queryErrors(service: string, minutes: number, signal: AbortSignal, range?: Range): Promise<Sample[]>;
  querySentry(signal: AbortSignal): Promise<SentryIssue[]>;
}

const clean = (value: unknown, max: number) =>
  String(value instanceof Error ? value.message : value ?? '')
    .replace(/((?:token|secret|pass(?:word)?|authorization)\s*[:=]\s*)\S+/gi, '$1***')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, max);

async function getJSON(source: string, url: URL, token: string, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
  });
  if (!response.ok) throw new Error(`${source} HTTP ${response.status}`);
  return response.json();
}

export class ObservabilityClient implements ObservabilityPort {
  private readonly config: ObservabilityConfig;

  constructor(config: ObservabilityConfig) {
    this.config = { ...config, services: [...new Set(config.services.filter(Boolean))] };
  }

  get services() {
    return [...this.config.services];
  }

  async queryErrors(service: string, minutes: number, signal: AbortSignal, range?: Range): Promise<Sample[]> {
    if (!this.config.services.includes(service)) throw new Error('该服务不在巡检范围。');
    try {
      const end = range ? Math.floor(range.end / 1000) : Math.floor(Date.now() / 1000),
        start = range ? Math.floor(range.start / 1000) : end - minutes * 60;
      const token = readFileSync(this.config.tokenFile, 'utf8').trim();
      if (!token) throw new Error('Grafana 令牌为空。');
      const path = `/api/datasources/proxy/uid/${encodeURIComponent(this.config.lokiUid)}/loki/api/v1/query_range`;
      const url = new URL(path, this.config.url);
      url.searchParams.set('query', `{service_name="${service}"} | json | level=~"(?i)error|fatal|panic|critical"`);
      url.searchParams.set('start', String(start));
      url.searchParams.set('end', String(end));
      url.searchParams.set('limit', '5');
      url.searchParams.set('direction', 'backward');
      const result = await getJSON('Grafana', url, token, signal);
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
            text = clean(line, 260);
          }
          samples.push({ level, text });
          if (samples.length >= 5) return samples;
        }
      }
      return samples;
    } catch (error) {
      throw new Error(clean(error, 200));
    }
  }

  async querySentry(signal: AbortSignal): Promise<SentryIssue[]> {
    const config = this.config.sentry;
    if (!config) throw new Error('未配置 Sentry 令牌文件。');
    try {
      const token = readFileSync(config.tokenFile, 'utf8').trim();
      if (!token) throw new Error('Sentry 令牌文件为空。');
      const url = new URL(`/api/0/organizations/${encodeURIComponent(config.org)}/issues/`, config.url);
      url.searchParams.set('query', 'is:unresolved');
      url.searchParams.set('statsPeriod', '24h');
      url.searchParams.set('limit', '10');
      for (const project of config.projects) url.searchParams.append('project', project);
      const rows = await getJSON('Sentry', url, token, signal);
      if (!Array.isArray(rows)) throw new Error('Sentry 返回格式异常。');
      return rows.slice(0, 10).map((row: Record<string, unknown>) => ({
        shortId: clean(row.shortId || 'issue', 40),
        title: clean(row.title || row.culprit || '未命名 Issue', 180),
        count: Number(row.count ?? 0) || 0,
        lastSeen: clean(row.lastSeen || '', 40),
      }));
    } catch (error) {
      throw new Error(clean(error, 200));
    }
  }
}
