import type { AuditTaskView, ReportTaskView } from '../../contracts.ts';
import { SettingsError } from '../../settings-contracts.ts';
import { Repository } from './repository.ts';

export class ScheduleStore extends Repository {
  auditTask(): AuditTaskView {
    const row = this.one<Omit<AuditTaskView, 'enabled'> & { enabled: number }>(
      'SELECT enabled,at_time AS time,chat,run_seq AS runSeq,stop_seq AS stopSeq,last_run AS lastRun,last_status AS lastStatus,last_report AS lastReport,heartbeat FROM audit_task WHERE id=1'
    )!;
    return { ...row, enabled: !!row.enabled };
  }
  setAuditTask(input: { enabled: boolean; time: string; chat: string }) {
    this.run('UPDATE audit_task SET enabled=?,at_time=?,chat=? WHERE id=1', +input.enabled, input.time, input.chat);
    return this.auditTask();
  }
  requestAuditRun() {
    this.run('UPDATE audit_task SET run_seq=run_seq+1 WHERE id=1');
    return this.auditTask();
  }
  stopAuditTask() {
    this.run('UPDATE audit_task SET enabled=0,stop_seq=stop_seq+1 WHERE id=1');
    return this.auditTask();
  }
  heartbeatAuditTask() {
    this.run('UPDATE audit_task SET heartbeat=? WHERE id=1', Date.now());
  }
  recordAudit(status: string, report: string) {
    this.run('UPDATE audit_task SET last_run=?,last_status=?,last_report=? WHERE id=1', Date.now(), status, report);
  }
  reportTask(): ReportTaskView {
    const row = this.one<Omit<ReportTaskView, 'enabled'> & { enabled: number }>(
      'SELECT enabled,at_time AS time,chat,org,days,run_seq AS runSeq,stop_seq AS stopSeq,last_run AS lastRun,last_status AS lastStatus,last_report AS lastReport,heartbeat FROM report_task WHERE id=1'
    )!;
    return { ...row, enabled: !!row.enabled };
  }
  setReportTask(input: { enabled: boolean; time: string; chat: string; org: string; days: number }) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new SettingsError(400, '报表执行时间无效。');
    if (input.org && !/^[A-Za-z0-9_-]{1,64}$/.test(input.org)) throw new SettingsError(400, '机构代码无效。');
    if (!Number.isInteger(input.days) || input.days < 1 || input.days > 7) throw new SettingsError(400, '报表窗口必须是 1 到 7 天。');
    this.run('UPDATE report_task SET enabled=?,at_time=?,chat=?,org=?,days=? WHERE id=1', +input.enabled, input.time, input.chat, input.org, input.days);
    return this.reportTask();
  }
  requestReportRun() {
    this.run('UPDATE report_task SET run_seq=run_seq+1 WHERE id=1');
    return this.reportTask();
  }
  stopReportTask() {
    this.run('UPDATE report_task SET enabled=0,stop_seq=stop_seq+1 WHERE id=1');
    return this.reportTask();
  }
  heartbeatReportTask() {
    this.run('UPDATE report_task SET heartbeat=? WHERE id=1', Date.now());
  }
  recordReport(status: string, report: string) {
    this.run('UPDATE report_task SET last_run=?,last_status=?,last_report=? WHERE id=1', Date.now(), status, report);
  }
}
