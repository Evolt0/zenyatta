import { json, reject, text, type AdminRoute } from './http.ts';

export const hostAgentRoutes: Record<string, AdminRoute> = {
  '/api/host-agent': {
    GET({ workspace }, res) {
      json(res, 200, { users: workspace.hostAgentUsers(), enabled: workspace.hostAgentEnabled() });
    },
    PUT({ workspace, audit }, res, body) {
      if (!Array.isArray(body.users) || body.users.length > 512 || !body.users.every(user => typeof user === 'string'))
        reject(400, '实机代理用户列表无效。');
      const users = workspace.setHostAgentUsers([...new Set(body.users)]);
      audit('hostAgent.users', users.join(','));
      json(res, 200, { users, enabled: workspace.hostAgentEnabled() });
    },
  },
  '/api/host-agent/jobs': {
    async GET({ workspace }, res) {
      json(res, 200, { jobs: await workspace.workJobs() });
    },
  },
  '/api/host-agent/jobs/output': {
    async GET({ workspace }, res, query) {
      const id = text(query.get('id'));
      const offset = Number(query.get('offset') ?? 0), limit = Number(query.get('limit') ?? 12000);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000)
        reject(400, '日志范围无效。');
      json(res, 200, await workspace.workLogs(id, offset, limit));
    },
  },
  '/api/host-agent/jobs/cancel': {
    async POST({ workspace }, res, body) {
      json(res, 200, await workspace.cancelWork(text(body.id)));
    },
  },
};
