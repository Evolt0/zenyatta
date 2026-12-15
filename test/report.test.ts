import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.ts';
import { buildLiveChatReport as buildReport } from '../src/modules/reports/livechat/index.ts';
import { loadReportQueries, renderReportQuery, type ReportQueries } from '../src/modules/reports/livechat/queries.ts';
import type { ReportWindow } from '../src/modules/reports/livechat/types.ts';

const testQueries: ReportQueries = {
  org: "select code, name, zone from demo.orgs where code = '{{orgCode}}' or name = '{{orgCode}}' limit 2",
  conversations: "select id, channel, state, started, closed, agent_at from demo.conversations where org = '{{org}}' and started >= '{{start}}' and started < '{{end}}'",
  messages: "select id, conversation, sender, kind, content, sent_at from demo.messages where org = '{{org}}' and conversation in ({{ids}}) and sent_at >= '{{start}}' and sent_at < '{{end}}'",
};

function buildLiveChatReport(
  holo: Parameters<typeof buildReport>[0],
  orgCode: string,
  window: ReportWindow,
  signal: AbortSignal
) {
  return buildReport(holo, testQueries, orgCode, window, signal);
}

test('report task settings persist, validate and sequence like the audit task', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-report-task-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'state.sqlite'), 'tenant');
  try {
    assert.deepEqual(store.schedules.reportTask(), {
      enabled: false, time: '10:10', chat: '', org: '', days: 1, runSeq: 0, stopSeq: 0, lastRun: 0, lastStatus: '', lastReport: '', heartbeat: 0,
    });
    store.schedules.setReportTask({ enabled: true, time: '08:30', chat: 'oc_team', org: 'org_demo', days: 3 });
    const saved = store.schedules.reportTask();
    assert.equal(saved.enabled, true);
    assert.equal(saved.org, 'org_demo');
    assert.equal(saved.days, 3);
    assert.equal(store.schedules.requestReportRun().runSeq, 1);
    store.schedules.recordReport('ok', '/data/reports/org_demo-2026-12-11.html');
    assert.equal(store.schedules.reportTask().lastStatus, 'ok');
    const stopped = store.schedules.stopReportTask();
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.stopSeq, 1);
    assert.throws(() => store.schedules.setReportTask({ enabled: true, time: '25:00', chat: '', org: '', days: 2 }));
    assert.throws(() => store.schedules.setReportTask({ enabled: true, time: '08:30', chat: '', org: 'bad org!', days: 2 }));
    assert.throws(() => store.schedules.setReportTask({ enabled: true, time: '08:30', chat: '', org: '', days: 9 }));
  } finally {
    store.close();
  }
});

// Fake holo returning fixture rows shaped like the report query outputs.
function fakeHolo(convs: Record<string, unknown>[], msgs: Record<string, unknown>[]) {
  return {
    queryRaw: async (sql: string) => {
      if (sql.includes('demo.orgs')) return [{ code: 'org1', name: 'org_test', zone: 'America/Bogota' }];
      if (sql.includes('demo.conversations')) return convs;
      if (sql.includes('demo.messages')) return msgs;
      throw new Error('unexpected query');
    },
  };
}

test('buildLiveChatReport renders the template with real counts and passes module parse', async () => {
  const day = '2026-12-10T15:00:00.000Z'; // 10:00 COT
  const convs = [
    { id: 1, channel: 'web', state: 'closed', started: new Date(day), closed: new Date(day), agent_at: null },
    { id: 2, channel: 'waba', state: 'closed', started: new Date('2026-12-10T16:00:00.000Z'), closed: null, agent_at: null },
    { id: 3, channel: 'web', state: 'assigned', started: new Date('2026-12-10T17:00:00.000Z'), closed: null, agent_at: null },
  ];
  const msg = (conversation: number, sender: string, text: string, at: string) => ({
    conversation, sender, kind: 'text', content: JSON.stringify({ text }), sent_at: new Date(at),
  });
  const msgs = [
    msg(1, 'visitor', 'No puedo tomar la foto de registro', '2026-12-10T15:00:10.000Z'),
    msg(1, 'bot', 'Verifica permisos de cámara y luz. '.repeat(40), '2026-12-10T15:00:13.000Z'),
    msg(2, 'visitor', 'Como solicito un prestamo de 1 millon', '2026-12-10T16:00:10.000Z'),
    msg(2, 'bot', 'El rango es de $100.000 a $500.000 COP.', '2026-12-10T16:00:12.000Z'),
    msg(3, 'visitor', 'Hola', '2026-12-10T17:00:10.000Z'),
    msg(3, 'bot', '¡Hola! Soy el asistente virtual.', '2026-12-10T17:00:12.000Z'),
  ];
  const report = await buildLiveChatReport(
    fakeHolo(convs, msgs),
    'org_test',
    { start: Date.parse('2026-12-10T05:00:00Z'), end: Date.parse('2026-12-11T05:00:00Z'), zone: 'America/Bogota', zoneLabel: 'COT' },
    AbortSignal.timeout(10_000)
  );
  assert.equal(report.conversations, 3);
  assert.equal(report.messages, 6);
  assert.match(report.summary, /org_test/);
  assert.match(report.summary, /会话 3/);
  for (const text of [report.html, report.summary]) {
    assert.match(text, /有效咨询 2 个/);
    assert.match(text, /未识别需求 1 个/);
    assert.match(text, /首次响应中位数 2 秒/);
    assert.match(text, /P90 3 秒/);
    assert.match(text, /WhatsApp/);
  }
  assert.match(report.html, /申请流程 \/ 条件/);
  assert.match(report.html, /额度 \/ 费用 \/ 期限/);
  assert.match(report.summary, /Web 2 · WhatsApp 1/);
  for (const text of [report.html, report.summary]) {
    assert.match(text, /1 个会话涉及 2 类问题/);
    assert.match(text, /拍照或人脸验证失败/);
    assert.match(text, /AI 回复超过 800 字符/);
    assert.match(text, /1\/3 条文本回复/);
    assert.doesNotMatch(text, /英文异常降级|额度上限表述|请求人工|登录失败|0 转接|0 截断|三个先行结论/);
  }
  assert.match(report.html, /<title>org_test · LiveChat 运营诊断<\/title>/);
  assert.match(report.html, /no puedo tomar la foto/i);
  assert.match(report.html, /核对相机权限/);
  assert.doesNotMatch(report.html, /会话 #2|会话 #3|修复异常降级|人工入口|3 项 P0/);
  // The rendered bundle must still be a valid ES module (node --check parses .mjs as a module).
  const scriptStart = report.html.indexOf('<script type="module" crossorigin>') + '<script type="module" crossorigin>'.length;
  const bundle = report.html.slice(scriptStart, report.html.indexOf('</script>', scriptStart));
  const dir = mkdtempSync(join(tmpdir(), 'zen-report-parse-'));
  try {
    const file = join(dir, 'bundle.mjs');
    writeFileSync(file, bundle);
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const window24h = { start: Date.parse('2026-12-10T05:00:00Z'), end: Date.parse('2026-12-11T05:00:00Z'), zone: 'UTC', zoneLabel: 'UTC' };
const closed = { id: '11', channel: 'web', state: 'closed', started: new Date(window24h.start), closed: null, agent_at: null };
function messages(...lines: [string, string][]) {
  return lines.map(([sender, text], i) => ({
    conversation: closed.id, sender, kind: 'text', content: JSON.stringify({ text }),
    sent_at: new Date(window24h.start + i * 1000),
  }));
}

test('ordinary inquiries, resolved login and actual human replies do not generate problem cards or recommendations', async () => {
  const chat = messages(
    ['visitor', '¿Cómo hago la verificación facial? Tengo cuenta bancaria y Nequi.'],
    ['bot', 'El monto máximo es de $500.000 COP.'],
    ['visitor', 'No puedo entrar en mi cuenta'], ['visitor', 'Ya ingresé'],
    ['visitor', 'Quiero hablar con un asesor'], ['agent', 'Buenos días.']
  );
  const report = await buildLiveChatReport(fakeHolo([closed], chat), 'demo', window24h, AbortSignal.timeout(5000));
  for (const text of [report.html, report.summary]) {
    assert.match(text, /有效咨询 1 个/);
    assert.match(text, /客户确认恢复 1 个会话/);
    assert.match(text, /请求人工后收到人工回复 1 个会话/);
    assert.match(text, /未发现符合规则的待跟进问题/);
    assert.match(text, /人工 1/);
    assert.doesNotMatch(text, /拍照或人脸验证失败|登录失败|未见人工回复|800 字符|英文异常|处理建议|会话证据|客户卡点|下一步/);
  }
  assert.match(report.html, /客户在问什么/);
  assert.match(report.html, /服务表现/);
  assert.match(report.html, /进线分布/);
  assert.match(report.html, /登录 \/ 账户/);
});

test('no conversations and no readable messages are not reported as a clean bill of health', async () => {
  for (const convs of [[], [closed]]) {
    const report = await buildLiveChatReport(fakeHolo(convs, []), 'demo', window24h, AbortSignal.timeout(5000));
    for (const text of [report.html, report.summary]) {
      assert.match(text, convs.length ? /无法判断/ : /没有新增会话/);
      assert.doesNotMatch(text, /未发现符合规则|处理建议|额度|人工诉求|条回复|NaN|Infinity|中位数/);
    }
  }
});

test('recovery clears only the matching issue, and a recurrence reopens it', async () => {
  const chat = messages(['visitor', 'No puedo tomar la foto'], ['visitor', 'No puedo entrar en mi cuenta'],
    ['visitor', 'Ya pude tomar la foto'], ['visitor', 'Muchas gracias']);
  const report = await buildLiveChatReport(fakeHolo([closed], chat), 'demo', window24h, AbortSignal.timeout(5000));
  for (const text of [report.html, report.summary]) {
    assert.match(text, /客户确认恢复 1 个会话/);
    assert.match(text, /客户表达感谢 1 个会话/);
    assert.match(text, /登录失败/);
    assert.doesNotMatch(text, /拍照或人脸验证失败|相机权限|No puedo tomar la foto/);
  }
  const again = messages(['visitor', 'No puedo pagar'], ['visitor', 'Ya pagué'], ['visitor', 'No puedo pagar'], ['visitor', 'Gracias']);
  const second = await buildLiveChatReport(fakeHolo([closed], again), 'demo', window24h, AbortSignal.timeout(5000));
  assert.match(second.summary, /支付或还款遇阻：1 个会话/);
  assert.doesNotMatch(second.html, /客户确认恢复/);
});

test('a specific recovery or a question cannot clear a different issue', async () => {
  const chat = messages(['visitor', 'No puedo abrir el enlace'], ['visitor', 'No puedo acceder'],
    ['visitor', 'El enlace ya funciona'], ['visitor', '¿Ya funciona?']);
  const report = await buildLiveChatReport(fakeHolo([closed], chat), 'demo', window24h, AbortSignal.timeout(5000));
  for (const text of [report.html, report.summary]) {
    assert.match(text, /登录失败/);
    assert.doesNotMatch(text, /注册或入口异常|检查链接/);
  }
  const done = messages(['visitor', 'No puedo acceder'], ['visitor', 'Ya funciona, gracias.']);
  const resolved = await buildLiveChatReport(fakeHolo([closed], done), 'demo', window24h, AbortSignal.timeout(5000));
  for (const text of [resolved.html, resolved.summary]) {
    assert.match(text, /登录 \/ 账户/);
    assert.match(text, /客户确认恢复 1 个会话/);
    assert.doesNotMatch(text, /登录失败|会话证据|处理建议/);
  }
});

test('bot introductions do not create demand or start the reply clock, and unanswered visitors stay in the denominator', async () => {
  const chat = messages(['bot', 'Hola, te ayudo con préstamos y pagos.'], ['visitor', 'Hola'], ['visitor', 'Hola'], ['bot', 'Buenos días']);
  chat.push({ ...messages(['visitor', '¿Qué interés cobran?'])[0], sent_at: new Date(window24h.start + 4000) });
  chat.push({ ...messages(['visitor', '¿Qué requisitos hay para solicitar un crédito?'])[0], conversation: '12' });
  const report = await buildLiveChatReport(fakeHolo([closed, { ...closed, id: '12' }], chat), 'demo', window24h, AbortSignal.timeout(5000));
  for (const text of [report.html, report.summary]) {
    assert.match(text, /有效咨询 2 个/);
    assert.match(text, /提出明确需求后收到回复 0\/2 个会话/);
    assert.match(text, /收到回复 1\/2 个会话/);
    assert.match(text, /首次响应中位数 2 秒/);
    assert.doesNotMatch(text, /还款 \/ 支付|待跟进：|处理建议/);
  }
});

test('an isolated fallback lists only its actual evidence and action, even with missing chat history', async () => {
  const chat = messages(['visitor', 'Hola'], ['bot', "Sorry, I'm unable to reply right now."], ['bot', 'Gracias por esperar.']);
  const report = await buildLiveChatReport(fakeHolo([closed, { ...closed, id: '12' }], chat), 'demo', window24h, AbortSignal.timeout(5000));
  for (const text of [report.html, report.summary]) {
    assert.match(text, /1 个会话缺少可分析的文本/);
    assert.match(text, /英文异常降级/);
    assert.doesNotMatch(text, /人工诉求|客户卡点|人脸|额度|800 字符|全部拉取成功|Gracias por esperar|会话 #12/);
  }
  assert.match(report.html, /Sorry, I'm unable to reply/);
  assert.match(report.html, /本地语言重试指引/);
});

test('visitor evidence escapes markup and masks contact details', async () => {
  const chat = messages(['visitor', 'No puedo <b> ana@local 573018495267 tomar la foto']);
  const report = await buildLiveChatReport(fakeHolo([closed], chat), 'demo', window24h, AbortSignal.timeout(5000));
  assert.match(report.html, /No puedo &lt;b&gt; \*\*\* \*\*\* tomar la foto/);
  assert.doesNotMatch(report.html, /ana@local|573018495267/);
});

test('only distinct explicit limits trigger a review, and a single issue counts retries once', async () => {
  const chat = messages(['visitor', 'Quiero hablar con un asesor'], ['visitor', 'Necesito un asesor'],
    ['bot', 'El monto máximo es $400.000 COP.'], ['bot', 'El máximo es de $500.000 COP.']);
  const report = await buildLiveChatReport(fakeHolo([closed], chat), 'demo', window24h, AbortSignal.timeout(5000));
  for (const text of [report.html, report.summary]) {
    assert.match(text, /1 个会话涉及 2 类问题/);
    assert.match(text, /额度上限表述有差异/);
    assert.match(text, /请求人工后未见人工回复/);
  }
  assert.match(report.summary, /未见人工回复：1 个会话/);
  assert.doesNotMatch(report.summary, /0 转接/);
});

test('report query templates load from JSON and substitute declared placeholders', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-report-queries-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'queries.json');
  assert.equal(loadReportQueries(join(dir, 'missing.json')), undefined);
  writeFileSync(file, JSON.stringify(testQueries));
  assert.deepEqual(loadReportQueries(file), testQueries);
  assert.equal(
    renderReportQuery(testQueries.org, { orgCode: 'org1' }),
    "select code, name, zone from demo.orgs where code = 'org1' or name = 'org1' limit 2"
  );
  writeFileSync(file, JSON.stringify({ ...testQueries, org: 'select 1' }));
  assert.throws(() => loadReportQueries(file), /缺少占位符/);
  writeFileSync(file, JSON.stringify({ ...testQueries, org: "select '{{orgCode}}', '{{other}}' from demo.orgs" }));
  assert.throws(() => loadReportQueries(file), /未知占位符/);
  writeFileSync(file, '{');
  assert.throws(() => loadReportQueries(file), /合法 JSON/);
});

test('buildLiveChatReport refuses unknown org and invalid codes', async () => {
  const empty = { queryRaw: async () => [] };
  await assert.rejects(buildLiveChatReport(empty, 'org_missing', { start: 0, end: 1, zone: 'UTC', zoneLabel: 'UTC' }, AbortSignal.timeout(5000)), /未找到机构/);
  await assert.rejects(buildLiveChatReport(empty, "bad'org", { start: 0, end: 1, zone: 'UTC', zoneLabel: 'UTC' }, AbortSignal.timeout(5000)), /机构代码无效/);
});