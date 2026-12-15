import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { ScheduleAdminPort } from '../../contracts.ts';
import type { ScheduleStore } from '../../core/database/schedules.ts';

interface TaskControl {
  wake(): void;
  runNow(): void;
  stop(): void;
}

// The same settings back the dashboard and the daily timers. Manual triggers
// must not switch automatic execution on or silently change the recipient.
export function scheduleAdmin(
  store: ScheduleStore, reportDir: string, audit: TaskControl, report: TaskControl
): ScheduleAdminPort {
  return {
    auditTask: () => store.auditTask(),
    setAuditTask(input) {
      const task = store.setAuditTask(input);
      if (!task.enabled) audit.stop();
      audit.wake();
      return task;
    },
    requestAuditRun() {
      const task = store.requestAuditRun();
      audit.runNow();
      return task;
    },
    stopAuditTask() {
      audit.stop();
      return store.stopAuditTask();
    },
    reportTask: () => store.reportTask(),
    setReportTask(input) {
      const task = store.setReportTask(input);
      if (!task.enabled) report.stop();
      report.wake();
      return task;
    },
    requestReportRun() {
      const task = store.requestReportRun();
      report.runNow();
      return task;
    },
    stopReportTask() {
      report.stop();
      return store.stopReportTask();
    },
    reportFile(org, date) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(org) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
      const path = join(reportDir, `${org}-${date}.html`);
      try {
        return statSync(path).isFile() ? path : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
