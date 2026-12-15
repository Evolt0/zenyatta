import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAdminServer } from '../src/web.ts';
import type { AdminPort, LiveEvent, Snapshot, WorkJob } from '../src/contracts.ts';
import { scheduleAdmin } from '../src/modules/schedules/admin.ts';
import { workspaceAdmin } from '../src/modules/workspace/admin.ts';
import { HostAgent } from '../src/integrations/host-agent.ts';
import { settingsFixture } from './settings-fixture.ts';
import { inRequest } from '../src/requests.ts';

const output = 'start\n' + 'a'.repeat(12000) + '\nend';

async function fixture(t: TestContext) {
  const runtime = settingsFixture(t);
  const state: Snapshot = { active: 0, mode: 'stopped', connector: 'disconnected', model: 'local', candidates: ['repo'], projects: [],
    blockedMounts: ['writable'], groupPolicy: {mode:'off',chats:[]},
    users: [{ id: 'alice', label: '甲', enabled: true }, { id: 'bob', label: '乙', enabled: true }],
    sessions: [{ user: 'alice', chat: 'a', time: 100 }, { user: 'bob', chat: 'b', time: 100 }],
    groupSessions: [{ chat: 'oc_team', name: '团队群', time: 100 }], feedSeq: 7 };
  const watchers = new Set<(event: LiveEvent) => void>();
  const audit: string[][] = [];
  const stops: string[][] = [];
  const control = workspaceAdmin(runtime.store, new HostAgent({ url: '', tokenFile: '' }));
  const taskActions: string[] = [];
  const jobControl = (name: string) => ({
    wake() { taskActions.push(`${name}:wake`); },
    runNow() { taskActions.push(`${name}:run`); },
    stop() { taskActions.push(`${name}:stop`); },
  });
  const schedules = scheduleAdmin(runtime.store.schedules, runtime.dir, jobControl('audit'), jobControl('report'));
  const job: WorkJob = { id: 'job-1', owner: 'alice', project: 'orders', agent: 'omp', state: 'running', createdAt: 100, summary: '' };
  let hostUsers: string[] = [];
  const chat: AdminPort['chat'] = {
    async snapshot() { return state; },
    setUser(r) { state.users = [...state.users.filter(u => u.id !== r.id), r]; },
    removeUser(id) { state.users = state.users.filter(u => u.id !== id); },
    async setProject(r) { state.projects = [...state.projects.filter(p => p.folder !== r.folder), r]; },
    removeProject(folder) { state.projects = state.projects.filter(p => p.folder !== folder); },
    setGroupPolicy(input) { state.groupPolicy = runtime.store.setGroupPolicy(input); },
    history() { return []; },
    stopSession(user, chat) { stops.push([user, chat]); return 1; },
    stop() { state.mode = 'stopping'; }, resume() { state.mode = 'running'; },
    watch(user, chat, after, emit) {
      if (after && after < 8) emit({ user, chat, seq: 7, time: 100, kind: 'gap', text: '记录已过期' });
      watchers.add(emit); return () => { watchers.delete(emit); };
    },
  };
  const workspace: AdminPort['workspace'] = {
    hostAgentUsers() { return hostUsers; },
    setHostAgentUsers(users) { hostUsers = users; return hostUsers; },
    hostAgentEnabled() { return true; },
    async workJobs() { return [job]; },
    async workLogs(id, offset, limit) {
      if (id !== job.id) return control.workLogs(id, offset, limit);
      const chunk = output.slice(offset, offset + limit);
      return { id, offset, next: offset + chunk.length, total: output.length, output: chunk, truncated: false };
    },
    async cancelWork(id) {
      if (id !== job.id) return control.cancelWork(id);
      job.state = 'canceled';
      return job;
    },
  };
  const password = 'fixture secret only';
  const server = createAdminServer({
    chat, schedules, workspace,
    audit(action, target) { audit.push([action, target]); },
  }, password, runtime.settings);
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject).listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  t.after(() => {
    const closed = Promise.withResolvers<void>();
    server.close(e => e ? closed.reject(e) : closed.resolve()); server.closeAllConnections();
    return closed.promise;
  });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  function api(path: string, method = 'GET', body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
    return fetch(`${origin}${path}`, { method, signal: AbortSignal.timeout(3000), headers: {
      ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function login() {
    const res = await api('/api/login', 'POST', { password }); assert.equal(res.status, 200);
    const header = res.headers.get('set-cookie'); assert.ok(header); assert.match(header, /HttpOnly/); assert.match(header, /SameSite=Strict/);
    assert.doesNotMatch(header, /fixture/); return header.split(';')[0]!;
  }
  return { origin, state, api, login, watchers, audit, stops, taskActions, settings: runtime.settings, reportDir: runtime.dir };
}

test('dashboard, state and SSE require a local authenticated origin; forged admin actions do not execute', async t => {
  const { api, state, origin, login } = await fixture(t);
  const landing = await api('/'); assert.match(await landing.text(), /管理密码/); assert.doesNotMatch(landing.headers.get('content-security-policy')!, /unsafe-/);
  const events = '/api/events?user=alice&chat=a';
  for (const path of ['/api/snapshot', '/api/settings', '/api/settings/authorization', '/api/directory?kind=chats', events]) assert.equal((await api(path)).status, 401);
  assert.equal((await api('/api/stop', 'POST', {})).status, 401);
  assert.equal((await api('/api/login', 'POST', { password: 'wrong' })).status, 401);
  const cookie = await login(); assert.match(await (await api('/', 'GET', undefined, cookie)).text(), /全局急停/);
  const other = 'http://localhost:8123';
  for (const path of ['/api/snapshot', '/api/directory?kind=chats', events]) {
    assert.equal((await api(path, 'GET', undefined, cookie, { Origin: other })).status, 403);
    assert.equal((await api(path, 'GET', undefined, cookie, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  }
  for (const wrong of [other, 'null', `${origin}0`]) assert.equal((await api('/api/resume', 'POST', { confirm: true }, cookie, { Origin: wrong })).status, 403);
  const noOrigin = await fetch(`${origin}/api/resume`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{"confirm":true}' });
  assert.equal(noOrigin.status, 403); assert.equal(state.mode, 'stopped');
  const forged = Promise.withResolvers<number | undefined>();
  get(`${origin}/`, { headers: { Host: 'localhost.example:80' } }, res => { res.resume(); forged.resolve(res.statusCode); }).on('error', forged.reject);
  assert.equal(await forged.promise, 403);
});

test('dashboard scripts require a local session, are served as scripts and cannot be reused after logout', async t => {
  const { api, login } = await fixture(t);
  const cookie = await login();
  const scripts = ['/access.js', '/schedule.js', '/host-agent.js', '/console.js', '/settings.js'];
  for (const path of scripts) {
    assert.equal((await api(path)).status, 401);
    const res = await api(path, 'GET', undefined, cookie);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type')!, /^application\/javascript/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((await res.text()).trim());
  }
  await api('/api/logout', 'POST', {}, cookie);
  for (const path of scripts) assert.equal((await api(path, 'GET', undefined, cookie)).status, 401);
  assert.equal((await api('/login.js')).status, 200);
});

test('authenticated CRUD, restricted folders, external opt-in and deliberate resume', async t => {
  const { api, login, state } = await fixture(t); const cookie = await login();
  const command = (method: string, path: string, body: unknown) => api(`/api/${path}`, method, body, cookie);
  assert.equal((await command('POST', 'resume', {})).status, 400); assert.equal(state.mode, 'stopped');
  assert.equal((await command('POST', 'resume', { confirm: true })).status, 200); assert.equal(state.mode, 'running');
  assert.equal((await command('POST', 'stop', {})).status, 200); assert.equal(state.mode, 'stopping');
  const user = { id: 'carol', label: '丙', enabled: false };
  assert.equal((await command('PUT', 'users', user)).status, 200);
  assert.equal((await command('PUT', 'users', { ...user, enabled: true })).status, 200);
  const project = { folder: 'repo', label: '示例', enabled: true };
  assert.equal((await command('PUT', 'projects', { ...project, folder: '/home' })).status, 400);
  assert.equal((await command('PUT', 'projects', project)).status, 200); assert.deepEqual(state.projects, [{ ...project, external: false }]);
  assert.equal((await command('PUT', 'projects', { ...project, external: true })).status, 200);
  const snapshot = await (await api('/api/snapshot', 'GET', undefined, cookie)).json() as Snapshot;
  assert.deepEqual(snapshot.projects, [{ ...project, external: true }]);
  assert.deepEqual(snapshot.users.find(u => u.id === user.id), { ...user, enabled: true });
  assert.equal((await command('DELETE', 'projects', { folder: 'repo' })).status, 200);
  assert.equal((await command('DELETE', 'users', { id: user.id })).status, 200);
  assert.equal(state.users.some(u => u.id === user.id), false); assert.deepEqual(state.projects, []);
});

test('host agent user list is authenticated and bounded', async t => {
  const { api, login, audit } = await fixture(t); const cookie = await login();
  assert.equal((await api('/api/host-agent', 'PUT', { users: [] })).status, 401);
  const current = await api('/api/host-agent', 'GET', undefined, cookie);
  assert.equal(current.status, 200); assert.deepEqual(await current.json(), { users: [], enabled: true });
  for (const users of ['alice', ['alice', 1], Array(513).fill('alice')])
    assert.equal((await api('/api/host-agent', 'PUT', { users }, cookie)).status, 400);
  const saved = await api('/api/host-agent', 'PUT', { users: ['alice', 'alice', 'bob'] }, cookie);
  assert.deepEqual(await saved.json(), { users: ['alice', 'bob'], enabled: true });
  assert.deepEqual(audit.filter(([action]) => action === 'hostAgent.users'), [['hostAgent.users', 'alice,bob']]);
});

test('host job output is bounded and paged; cancellation returns the updated job', async t => {
  const { api, login } = await fixture(t); const cookie = await login();
  const jobs = '/api/host-agent/jobs', logs = `${jobs}/output`, cancel = `${jobs}/cancel`;
  const get = (path: string) => api(path, 'GET', undefined, cookie);
  assert.equal((await api(jobs)).status, 401);
  assert.equal((await api(`${logs}?id=job-1`)).status, 401);
  assert.equal((await api(cancel, 'POST', { id: 'job-1' })).status, 401);
  assert.equal((await api(cancel, 'POST', { id: 'job-1' }, cookie, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await api(cancel, 'POST', {}, cookie)).status, 400);
  assert.equal((await get(logs)).status, 400);
  for (const range of ['offset=-1', 'offset=1.5', 'offset=9007199254740992', 'limit=0', 'limit=16001', 'limit=abc']) {
    const rejected = await get(`${logs}?id=job-1&${range}`);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, '日志范围无效。');
  }
  const unavailable = await get(`${logs}?id=unavailable`);
  assert.equal(unavailable.status, 409);
  assert.deepEqual(await unavailable.json(), { requestId: unavailable.headers.get('x-request-id'), error: '宿主代理尚未配置。' });
  const { jobs: [job] } = await (await get(jobs)).json();
  assert.equal(job.state, 'running');
  const first = await (await get(`${logs}?id=${job.id}`)).json();
  assert.equal(first.next, 12000);
  const last = await (await get(`${logs}?id=${job.id}&offset=${first.next}&limit=16000`)).json();
  assert.equal(first.output + last.output, output);
  assert.equal(last.next, first.total);
  const cancelled = await api(cancel, 'POST', { id: job.id }, cookie);
  assert.deepEqual(await cancelled.json(), { ...job, state: 'canceled' });
  assert.equal((await (await get(jobs)).json()).jobs[0].state, 'canceled');
});

test('scheduled audit accepts only a valid local time and chat target, and can be stopped', async t => {
  const { api, login, audit, taskActions } = await fixture(t); const cookie = await login();
  assert.equal((await api('/api/audit')).status, 401);
  assert.equal((await api('/api/audit/run', 'POST', {})).status, 401);
  const command = (method: string, path: string, body: unknown) => api(`/api/${path}`, method, body, cookie);
  assert.equal((await command('GET', 'audit', undefined)).status, 200);
  assert.equal((await command('PUT', 'audit', { enabled: true, time: '25:00', chat: '' })).status, 400);
  assert.equal((await command('PUT', 'audit', { enabled: true, time: '09:50', chat: 'not-a-chat' })).status, 400);
  const saved = await command('PUT', 'audit', { enabled: true, time: '09:50', chat: 'oc_test_chat' });
  assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { enabled: true, time: '09:50', chat: 'oc_test_chat', runSeq: 0, stopSeq: 0, lastRun: 0, lastStatus: '', lastReport: '', heartbeat: 0 });
  const run = await command('POST', 'audit/run', {}); assert.equal(run.status, 200); assert.equal((await run.json()).runSeq, 1);
  const stop = await command('POST', 'audit/stop', {}); assert.equal(stop.status, 200);
  const stopped = await stop.json(); assert.equal(stopped.enabled, false); assert.equal(stopped.stopSeq, 1);
  assert.deepEqual(taskActions, ['audit:wake', 'audit:run', 'audit:stop']);
  assert.deepEqual(audit.filter(([action]) => action.startsWith('audit.')), [['audit.schedule', JSON.stringify({ enabled: true, time: '09:50', chat: 'oc_test_chat' })], ['audit.run', 'requested'], ['audit.stop', 'requested']]);
});

test('LiveChat report schedules default to 24 hours, reject invalid inputs and run independently of audit', async t => {
  const { api, login, audit, taskActions } = await fixture(t); const cookie = await login();
  const path = '/api/report';
  const draft = { enabled: true, time: '23:59', chat: 'oc_team', org: 'co_team' };
  const save = (changes: object) => api(path, 'PUT', { ...draft, ...changes }, cookie);
  assert.equal((await api(path)).status, 401);
  assert.equal((await api(path, 'PUT', draft)).status, 401);
  assert.equal((await api(`${path}/run`, 'POST', {}, cookie, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await api(`${path}/stop`, 'GET', undefined, cookie)).status, 404);
  for (const invalid of [{ time: '24:00' }, { chat: 'ou_user' }, { enabled: 1 }, { org: 'bad org' }, { days: 0 }, { days: 8 }, { days: 1.5 }])
    assert.equal((await save(invalid)).status, 400);
  assert.equal((await (await save({ days: 7 })).json()).days, 7);
  const saved = await (await save({ org: ' co_team ' })).json();
  assert.equal(saved.days, 1);
  assert.equal(saved.org, draft.org);
  assert.deepEqual(await (await api(path, 'GET', undefined, cookie)).json(), saved);
  const run = await api(`${path}/run`, 'POST', {}, cookie);
  assert.deepEqual(await run.json(), { ...saved, runSeq: 1 });
  const stop = await api(`${path}/stop`, 'POST', {}, cookie);
  assert.deepEqual(await stop.json(), { ...saved, enabled: false, runSeq: 1, stopSeq: 1 });
  assert.equal((await (await api('/api/audit', 'GET', undefined, cookie)).json()).runSeq, 0);
  assert.deepEqual(taskActions, ['report:wake', 'report:wake', 'report:run', 'report:stop']);
  assert.deepEqual(audit.filter(([action]) => action.startsWith('report.')), [
    ['report.schedule', JSON.stringify({ ...draft, days: 7 })], ['report.schedule', JSON.stringify({ ...draft, days: 1 })],
    ['report.run', 'requested'], ['report.stop', 'requested'],
  ]);
});

test('report download serves only an existing attachment and traces the route without its query', async t => {
  const { api, login, audit, reportDir } = await fixture(t); const cookie = await login();
  const org = 'co-team_1', date = '2026-12-11', filename = `${org}-${date}.html`;
  const html = '<!doctype html><title>会话报告</title>';
  const path = `/api/report/file?org=${org}&date=${date}`;
  const logs: string[] = [];
  t.mock.method(console, 'info', (line: string) => logs.push(line));
  assert.equal((await api(path)).status, 401);
  assert.equal((await api('/api/report/file', 'GET', undefined, cookie)).status, 400);
  const missing = await api(path, 'GET', undefined, cookie);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, '报表文件不存在。');
  writeFileSync(join(reportDir, filename), html);
  const file = await api(path, 'GET', undefined, cookie);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-disposition'), `attachment; filename="${filename}"`);
  assert.match(file.headers.get('content-type')!, /^text\/html/);
  assert.equal(await file.text(), html);
  assert.deepEqual(audit.filter(([action]) => action === 'report.download'), [['report.download', JSON.stringify({ org, date })]]);
  assert.ok(logs.map(line => JSON.parse(line)).some(log => log.route === '/api/report/file' && log.status === 200));
  assert.ok(logs.every(line => !line.includes(org) && !line.includes(date)));
});

test('streams isolate users and chats, replay gaps and delivery status, and close on logout', async t => {
  const { api, login, watchers, audit } = await fixture(t); const first = await login(), second = await login();
  const logs: string[] = [];
  t.mock.method(console, 'info', (s: string) => logs.push(s));
  assert.equal((await api('/api/events?user=alice&chat=b', 'GET', undefined, first)).status, 404);
  const alice = await api('/api/events?user=alice&chat=a&after=100', 'GET', undefined, first, { 'Last-Event-ID': '2' });
  const bob = await api('/api/events?user=bob&chat=b', 'GET', undefined, second);
  assert.match(alice.headers.get('content-type')!, /^text\/event-stream/);
  const publish = (user: string, chat: string, kind: LiveEvent['kind'], text: string, seq: number) => {
    for (const emit of watchers) emit({ seq, user, chat, kind, text, time: 200 });
  };
  publish('alice', 'a', 'failed', 'A-only', 8); publish('alice', 'another', 'user', 'wrong-chat', 9);
  publish('bob', 'b', 'sent', 'B-only', 10);
  assert.equal((await api('/api/logout', 'POST', {}, first)).status, 200);
  const a = await alice.text(); assert.match(a, /id: 7\ndata: .*"kind":"gap"/); assert.match(a, /"kind":"failed","text":"A-only"/);
  assert.doesNotMatch(a, /B-only|wrong-chat|"kind":"sent"/);
  assert.equal((await api('/api/snapshot', 'GET', undefined, first)).status, 401);
  publish('bob', 'b', 'user', 'still-open', 11);
  assert.equal((await api('/api/users', 'PUT', { id: 'bob', label: '乙', enabled: false }, second)).status, 200);
  const b = await bob.text(); assert.match(b, /"kind":"sent","text":"B-only"/); assert.match(b, /still-open/); assert.doesNotMatch(b, /A-only|wrong-chat/);
  assert.equal((await api('/api/events?user=bob&chat=b', 'GET', undefined, second)).status, 404);
  for (const stream of [alice, bob]) {
    const id = stream.headers.get('x-request-id');
    const records = logs.map(s => JSON.parse(s)).filter(v => v.requestId === id);
    assert.deepEqual(records.map(v => v.event), ['http_start', 'http_end']);
    assert.equal(records[1].route, '/api/events'); assert.equal(records[1].status, 200); assert.equal(records[1].outcome, 'ok');
  }
  assert.deepEqual(audit.filter(([action]) => action === 'watch'), [['watch', '["alice","a"]'], ['watch', '["bob","b"]']]);
  assert.doesNotMatch(JSON.stringify(audit), /A-only|B-only|fixture secret/);
});

test('group streams replay every member chat-wide; stop-session requires auth and targets one conversation', async t => {
  const { api, login, watchers, stops } = await fixture(t); const cookie = await login();
  assert.equal((await api('/api/events?chat=oc_unknown', 'GET', undefined, cookie)).status, 404);
  assert.equal((await api('/api/history?chat=oc_unknown', 'GET', undefined, cookie)).status, 404);
  const history = await api('/api/history?chat=oc_team', 'GET', undefined, cookie);
  assert.equal(history.status, 200);
  const stream = await api('/api/events?chat=oc_team', 'GET', undefined, cookie);
  assert.match(stream.headers.get('content-type')!, /^text\/event-stream/);
  for (const emit of watchers) {
    emit({ seq: 8, user: 'alice', chat: 'oc_team', kind: 'user', text: '甲的问题', time: 200 });
    emit({ seq: 9, user: 'bob', chat: 'oc_team', kind: 'sent', text: '群回答', time: 201 });
    emit({ seq: 10, user: 'alice', chat: 'a', kind: 'sent', text: '私聊回答', time: 202 });
  }
  // Disabling a DM user must not close group streams.
  assert.equal((await api('/api/users', 'PUT', { id: 'alice', label: '甲', enabled: false }, cookie)).status, 200);
  for (const emit of watchers) emit({ seq: 11, user: 'bob', chat: 'oc_team', kind: 'user', text: '后续问题', time: 203 });
  assert.equal((await api('/api/logout', 'POST', {}, cookie)).status, 200);
  const body = await stream.text();
  assert.match(body, /甲的问题/); assert.match(body, /群回答/); assert.match(body, /后续问题/);
  assert.doesNotMatch(body, /私聊回答/);
  assert.equal((await api('/api/stop-session', 'POST', { user: 'alice', chat: 'a' })).status, 401);
  const cookie2 = await login();
  const stopped = await api('/api/stop-session', 'POST', { user: 'alice', chat: 'a' }, cookie2);
  assert.equal(stopped.status, 200); assert.deepEqual(await stopped.json(), { stopped: 1 });
  const groupStop = await api('/api/stop-session', 'POST', { chat: 'oc_team' }, cookie2);
  assert.equal(groupStop.status, 200);
  assert.deepEqual(stops, [['alice', 'a'], ['', 'oc_team']]);
});

test('login input is bounded and repeated guesses are rate-limited', async t => {
  const { api } = await fixture(t);
  assert.equal((await api('/api/login', 'POST', { password: 'x'.repeat(65536) })).status, 413);
  for (let i = 0; i < 8; i++) assert.equal((await api('/api/login', 'POST', { password: 'mistake' })).status, 401);
  const response = await api('/api/login', 'POST', { password: 'mistake' });
  assert.equal(response.status, 429); assert.ok(response.headers.has('retry-after'));
});

test('only a same-origin administrator can change settings, and secret fields are write-only', async t => {
  const { api, login, audit } = await fixture(t);
  const secret = 'test-only-model-credential';
  const draft = { model:'team-model', baseUrl:'https://models.example/v1', local:false, apiKey:secret };
  assert.equal((await api('/api/settings/model','PUT',draft)).status,401);
  const cookie=await login();
  assert.equal((await api('/api/settings/model','PUT',draft,cookie,{Origin:'https://untrusted.example'})).status,403);
  assert.equal((await api('/api/settings/model','PUT',draft,cookie)).status,200);
  const response=await api('/api/settings','GET',undefined,cookie);
  assert.match(response.headers.get('cache-control')!,/no-store/);
  const saved=await response.json();
  assert.deepEqual(saved.model,{model:draft.model,baseUrl:draft.baseUrl,local:false,hasApiKey:true});
  assert.ok(!JSON.stringify([saved,audit]).includes(secret));
  assert.equal((await api('/api/settings/model','PUT',{...draft,apiKey:''},cookie)).status,200);
  assert.equal((await (await api('/api/settings','GET',undefined,cookie)).json()).model.hasApiKey,false);
  assert.equal((await api('/api/settings/authorization','POST',{user:'ou_unknown',scopes:['calendar']},cookie)).status,403);
  assert.equal((await api('/api/settings/authorization','POST',{user:'ou_unknown',scopes:['everything']},cookie)).status,400);
});

test('directory browsing is not private admission; group policy stays independent and same-origin only', async t => {
  const { api, login, state, settings } = await fixture(t);
  const cookie = await login(), originalUsers = structuredClone(state.users);
  assert.equal((await api('/api/directory?kind=chats','GET',undefined,cookie)).status,409);
  t.mock.method(settings,'directory', async () => ({items:[{kind:'user',id:'ou_visible',name:'可见成员'}],next:null}));
  const page = await api('/api/directory?kind=members&parent=oc_example','GET',undefined,cookie);
  assert.equal(page.status,200); assert.equal((await page.json()).items[0].id,'ou_visible');
  assert.deepEqual(state.users,originalUsers);
  const policy={mode:'selected',chats:[{id:'oc_example',name:'维护群'}]};
  assert.equal((await api('/api/group-policy','PUT',policy)).status,401);
  assert.equal((await api('/api/group-policy','PUT',policy,cookie,{Origin:'https://elsewhere.example'})).status,403);
  assert.equal((await api('/api/group-policy','PUT',policy,cookie)).status,200);
  assert.deepEqual(state.groupPolicy,policy); assert.deepEqual(state.users,originalUsers);
  assert.equal((await api('/api/group-policy','PUT',{mode:'selected',chats:[]},cookie)).status,400);
  assert.deepEqual(state.groupPolicy,policy);
});

test('blocked or removed mounts cannot be enabled but old projects can still be switched off', async t => {
  const {api,login,state}=await fixture(t); const cookie=await login();
  const rule={folder:'repo',label:'原项目',enabled:true,external:false};
  assert.equal((await api('/api/projects','PUT',rule,cookie)).status,200);
  state.candidates=[];state.blockedMounts=['repo'];
  assert.equal((await api('/api/projects','PUT',rule,cookie)).status,400);
  assert.equal((await api('/api/projects','PUT',{...rule,enabled:false},cookie)).status,200);
  assert.equal(state.projects[0].enabled,false);
});

test('request headers, safe errors and stdout agree across directory reads without logging identifiers', async t => {
  const { api, login, settings } = await fixture(t);
  const lines: string[] = [];
  t.mock.method(console, 'info', (s: string) => lines.push(s));
  const secret = 'http-trace-private-sentinel';
  const denied = await api('/api/login', 'POST', { password: secret }, secret, { 'X-Request-Id': secret });
  assert.equal(denied.status, 401);
  const deniedId = denied.headers.get('x-request-id');
  assert.match(deniedId!, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i);
  assert.deepEqual(await denied.json(), { requestId: deniedId, error: '管理密码不正确。' });
  const cookie = await login();
  await api('/' + secret, 'GET', undefined, cookie);
  const poll = await api('/api/snapshot', 'GET', undefined, cookie);
  await poll.json();
  // Healthy four-second polling is intentionally silent; failures still trace.
  const pollId = poll.headers.get('x-request-id');
  assert.deepEqual(lines.map(s => JSON.parse(s)).filter(v => v.requestId === pollId), []);
  assert.ok(!lines.some(s => s.includes(pollId!)));
  await api('/api/directory?kind=' + secret, 'GET', undefined, cookie);
  const entered = Promise.withResolvers<string>(), release = Promise.withResolvers<void>();
  t.mock.method(settings, 'directory', async () => {
    entered.resolve(inRequest(id => id));
    await release.promise;
    return { items: [{ kind: 'user', id: `ou_${secret}`, name: secret }], next: secret };
  });
  const pending = api(`/api/directory?kind=members&parent=oc_${secret}&cursor=${secret}`, 'GET', undefined, cookie, { 'X-Request-Id': deniedId! });
  const directoryId = await entered.promise;
  const lookup = (id: string) => lines.map(s => JSON.parse(s)).filter(v => v.requestId === id);
  assert.deepEqual(lookup(directoryId), [{ event: 'http_start', method: 'GET', route: '/api/directory', kind: 'members', requestId: directoryId }]);
  t.mock.method(settings, 'view', async () => { throw secret; });
  const failed = await api('/api/settings', 'GET', undefined, cookie);
  const failedId = failed.headers.get('x-request-id');
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { requestId: failedId, error: '管理操作失败。请刷新以核对当前状态。' });
  release.resolve();
  const res = await pending; assert.equal(res.headers.get('x-request-id'), directoryId);
  assert.equal(new Set([directoryId, failedId, deniedId]).size, 3);
  assert.equal((await res.json()).items[0].name, secret);
  const [begin, end] = lookup(directoryId);
  assert.deepEqual(end, { ...begin, event: 'http_end', durationMs: end.durationMs, status: 200, outcome: 'ok', count: 1, more: true });
  assert.ok(Number.isInteger(end.durationMs) && end.durationMs >= 0);
  const events = lines.map(s => JSON.parse(s));
  assert.ok(events.some(v => v.event === 'http_end' && v.route === 'unknown' && v.status === 404));
  assert.ok(events.some(v => v.event === 'http_end' && v.kind === 'unknown' && v.status === 400));
  assert.ok(lines.every(s => !s.includes(secret) && !s.includes(cookie)));
});

test('directory deadline responds even when upstream never settles; a disconnect cancels instead', { timeout: 5000 }, async t => {
  const { origin, api, login, settings } = await fixture(t);
  const cookie = await login(), deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 15_000 ? deadline.signal : timeout(ms));
  let started = Promise.withResolvers<AbortSignal>();
  const aborted = Promise.withResolvers<void>();
  t.mock.method(console, 'info', (line: string) => {
    const entry = JSON.parse(line);
    if (entry.event === 'http_end' && entry.route === '/api/directory' && entry.status === 499 && entry.outcome === 'aborted') aborted.resolve();
  });
  const blocked = Promise.withResolvers<never>();
  t.mock.method(settings, 'directory', (_: unknown, signal: AbortSignal) => { started.resolve(signal); return blocked.promise; });
  const client = new AbortController();
  const cancelled = fetch(`${origin}/api/directory?kind=chats`, { headers: { Cookie: cookie }, signal: client.signal });
  const first = await started.promise;
  client.abort(); await assert.rejects(cancelled); await aborted.promise;
  assert.ok(first.aborted); assert.ok(!deadline.signal.aborted);
  started = Promise.withResolvers<AbortSignal>();
  const pending = api('/api/directory?kind=roots', 'GET', undefined, cookie);
  const second = await started.promise;
  deadline.abort(new DOMException('deadline', 'TimeoutError'));
  const timed = await pending;
  assert.equal(timed.status, 504); assert.equal((await timed.json()).requestId, timed.headers.get('x-request-id'));
  assert.ok(second.aborted);
});
