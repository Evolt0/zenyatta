import { readFileSync } from 'node:fs';
import { flag, json, reject, text, type AdminRoute } from './http.ts';

function schedule(body: Record<string, unknown>) {
  const enabled = flag(body.enabled);
  const { time, chat } = body;
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) reject(400, '请选择有效的执行时间。');
  if (typeof chat !== 'string' || (chat !== '' && !/^oc_[A-Za-z0-9_-]{1,100}$/.test(chat))) reject(400, '接收会话 ID 无效。');
  return { enabled, time, chat };
}

export const scheduleRoutes: Record<string, AdminRoute> = {
  '/api/audit': {
    GET({ schedules }, res) { json(res, 200, schedules.auditTask()); },
    PUT(admin, res, body) {
      const task = admin.schedules.setAuditTask(schedule(body));
      const { enabled, time, chat } = task;
      admin.audit('audit.schedule', JSON.stringify({ enabled, time, chat }));
      json(res, 200, task);
    },
  },
  '/api/audit/run': {
    POST(admin, res) {
      const task = admin.schedules.requestAuditRun();
      admin.audit('audit.run', 'requested');
      json(res, 200, task);
    },
  },
  '/api/audit/stop': {
    POST(admin, res) {
      const task = admin.schedules.stopAuditTask();
      admin.audit('audit.stop', 'requested');
      json(res, 200, task);
    },
  },
  '/api/report': {
    GET({ schedules }, res) { json(res, 200, schedules.reportTask()); },
    PUT(admin, res, body) {
      const task = admin.schedules.setReportTask({
        ...schedule(body), org: typeof body.org === 'string' ? body.org.trim() : '', days: Number(body.days ?? 1),
      });
      const { enabled, time, chat, org, days } = task;
      admin.audit('report.schedule', JSON.stringify({ enabled, time, chat, org, days }));
      json(res, 200, task);
    },
  },
  '/api/report/run': {
    POST(admin, res) {
      const task = admin.schedules.requestReportRun();
      admin.audit('report.run', 'requested');
      json(res, 200, task);
    },
  },
  '/api/report/stop': {
    POST(admin, res) {
      const task = admin.schedules.stopReportTask();
      admin.audit('report.stop', 'requested');
      json(res, 200, task);
    },
  },
  '/api/report/file': {
    GET(admin, res, query) {
      const org = text(query.get('org')), date = text(query.get('date'));
      const file = admin.schedules.reportFile(org, date);
      if (!file) reject(404, '报表文件不存在。');
      const content = readFileSync(file);
      admin.audit('report.download', JSON.stringify({ org, date }));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${org}-${date}.html"`,
      });
      res.end(content);
    },
  },
};
