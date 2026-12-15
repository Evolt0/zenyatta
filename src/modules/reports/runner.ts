import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReportTaskView } from '../../contracts.ts';
import type { ScheduleStore } from '../../core/database/schedules.ts';
import { DailyScheduler, localDay } from '../../core/scheduler/daily.ts';
import { diagnostic, sendReport } from '../../core/scheduler/send.ts';
import type { HoloClient } from '../../integrations/hologres.ts';
import type { ReportQueries } from './livechat/queries.ts';
import { buildLiveChatReport } from './livechat/index.ts';

export interface ReportConfig {
  zone: string;
  reportDir: string;
  holo: HoloClient;
  queries?: ReportQueries;
}
type ReportSchedules = Pick<ScheduleStore, 'reportTask' | 'heartbeatReportTask' | 'recordReport'>;
type Status = 'ok' | 'failed' | 'stopped';

export class ReportRunner extends DailyScheduler<ReportTaskView> {
  constructor(schedules: ReportSchedules, config: ReportConfig) {
    mkdirSync(config.reportDir, { recursive: true, mode: 0o700 });
    super({
      zone: config.zone,
      task: () => schedules.reportTask(),
      heartbeat: () => schedules.heartbeatReportTask(),
      canSchedule: (task) => !!task.org,
      run: (task, signal) => runReport(schedules, config, task, signal),
    });
  }
}

async function runReport(schedules: ReportSchedules, config: ReportConfig, task: ReportTaskView, signal: AbortSignal) {
  let status: Status = 'failed', reportPath = '';
  const started = Date.now();
  try {
    if (!task.org) throw new Error('未配置机构代码。');
    if (!config.holo.enabled) throw new Error('未配置 Hologres 连接。');
    if (!config.queries) throw new Error('未配置日报查询模板。');
    const hours = Math.min(Math.max(task.days || 1, 1), 7) * 24;
    const end = Date.now();
    const start = end - hours * 3600000;
    const zoneLabel = config.zone === 'America/Bogota' ? 'COT' : config.zone;
    const report = await buildLiveChatReport(config.holo, config.queries, task.org, { start, end, zone: config.zone, zoneLabel }, signal);
    reportPath = join(config.reportDir, `${task.org}-${localDay(config.zone)}.html`);
    writeFileSync(reportPath, report.html, { mode: 0o600 });
    writeFileSync(reportPath.replace(/\.html$/, '.md'), report.summary, { mode: 0o600 });
    if (signal.aborted) status = 'stopped';
    else if (task.chat && !(await sendReport('report', task, reportPath, signal, report.summary))) status = 'failed';
    else status = 'ok';
  } catch (error) {
    if (signal.aborted) status = 'stopped';
    else console.info(JSON.stringify({ event: 'report.failed', error: diagnostic(error) }));
  } finally {
    schedules.recordReport(status, reportPath);
    console.info(JSON.stringify({ event: 'report.run', status, report: reportPath, durationMs: Date.now() - started }));
  }
}
