import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditTaskView } from '../../contracts.ts';
import type { ScheduleStore } from '../../core/database/schedules.ts';
import { DailyScheduler, localDay } from '../../core/scheduler/daily.ts';
import { sendReport } from '../../core/scheduler/send.ts';
import { DEFAULT_LOKI_MINUTES, type ObservabilityPort } from '../../integrations/observability.ts';

export interface AuditConfig {
  zone: string;
  reportDir: string;
  observability: ObservabilityPort;
}
type AuditSchedules = Pick<ScheduleStore, 'auditTask' | 'heartbeatAuditTask' | 'recordAudit'>;
type Status = 'ok' | 'attention' | 'failed' | 'stopped';

export class AuditRunner extends DailyScheduler<AuditTaskView> {
  constructor(schedules: AuditSchedules, config: AuditConfig) {
    mkdirSync(config.reportDir, { recursive: true, mode: 0o700 });
    super({
      zone: config.zone,
      task: () => schedules.auditTask(),
      heartbeat: () => schedules.heartbeatAuditTask(),
      run: (task, signal) => runAudit(schedules, config, task, signal),
    });
  }
}

async function runAudit(schedules: AuditSchedules, config: AuditConfig, task: AuditTaskView, signal: AbortSignal) {
  let status: Status = 'failed', reportPath = '';
  const started = Date.now();
  try {
    const date = localDay(config.zone, started);
    const result = await inspect(config, date, started, signal);
    reportPath = join(config.reportDir, `${date}.md`);
    writeFileSync(reportPath, result.report, { mode: 0o600 });
    if (signal.aborted) status = 'stopped';
    else if (task.chat && !(await sendReport('audit', task, reportPath, signal))) status = 'failed';
    else status = result.status;
  } catch {
    status = signal.aborted ? 'stopped' : 'failed';
  } finally {
    schedules.recordAudit(status, reportPath);
    console.info(JSON.stringify({ event: 'audit.run', status, report: reportPath, durationMs: Date.now() - started }));
  }
}

// An unavailable source is a finding, not an empty result or a failed audit.
async function collect<T>(query: () => Promise<T[]>) {
  try {
    return { rows: await query(), error: '' };
  } catch (error) {
    return { rows: [], error: error instanceof Error && error.message ? error.message : '查询失败。' };
  }
}

async function inspect({ zone, observability }: AuditConfig, date: string, at: number, signal: AbortSignal) {
  const started = `${new Intl.DateTimeFormat('zh-CN', { timeZone: zone, dateStyle: 'full', timeStyle: 'short' }).format(at)}（${zone}）`;
  const [sentry, errors] = await Promise.all([
    collect(() => observability.querySentry(signal)),
    Promise.all(observability.services.map(async (service) => ({
      service, ...await collect(() => observability.queryErrors(service, DEFAULT_LOKI_MINUTES, signal)),
    }))),
  ]);
  const unavailable = sentry.error || errors.some((entry) => entry.error);
  const found = sentry.rows.length || errors.some((entry) => entry.rows.length);
  const status: Status = unavailable || found ? 'attention' : 'ok';
  const lines = [
    `# Zenyatta 生产环境巡检 · ${date}`,
    '',
    `生成时间：${started}  `,
    '数据窗口：Loki 近 24 小时错误级样本；Sentry 24 小时未解决  ',
    `结论：**${unavailable ? '部分不可用' : found ? '需关注' : '正常'}**`,
    '',
    '## Sentry（24 小时未解决）',
    '',
  ];
  if (sentry.error) lines.push(`未查询：${sentry.error}`);
  else if (!sentry.rows.length) lines.push('没有未解决 Issue。');
  else lines.push(...sentry.rows.map((issue) => `- ${issue.shortId} · ${issue.title} · ${issue.count} 次 · ${issue.lastSeen}`));
  lines.push('', '## prod 错误级样本（近 24 小时）', '');
  for (const entry of errors) {
    lines.push(`### ${entry.service}`, '');
    if (entry.error) lines.push(`查询失败：${entry.error}`);
    else if (!entry.rows.length) lines.push('没有 `error/fatal/panic/critical` 级日志样本。');
    else lines.push(...entry.rows.map((sample) => `- ${sample.level} · ${sample.text}`));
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
  return { report: lines.join('\n'), status };
}
