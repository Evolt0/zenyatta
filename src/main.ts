import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Control, type ControlSetup } from './control.ts';
import { Store } from './store.ts';
import { LiveFeed } from './live.ts';
import { makeFeishu } from './feishu.ts';
import { makeMedia } from './feishu-media.ts';
import { runPi } from './pi.ts';
import { createAdminServer } from './web.ts';
import { makeWorkflow } from './github.ts';
import { makeResearch } from './research.ts';
import { loadKnowledge } from './knowledge.ts';
import type { RepoTarget } from './developer-contracts.ts';
import { Settings } from './settings.ts';
import { makeModelSettings } from './model-settings.ts';
import { makeFeishuSettings } from './feishu-settings.ts';
import { AuditRunner } from './audit-runner.ts';
import { BriefingRunner } from './briefing.ts';
import { HostAgent } from './host-agent.ts';

process.umask(0o077);
const env = process.env,
  data = resolve(env.ZEN_DATA || '.runtime/data'),
  credentials = resolve(env.ZEN_CREDENTIALS || '.runtime/credentials');
mkdirSync(data, { recursive: true, mode: 0o700 });
mkdirSync(credentials, { recursive: true, mode: 0o700 });
const port = Number(env.ZEN_PORT || 8787),
  bind = env.ZEN_BIND || '127.0.0.1',
  zone = env.ZEN_ZONE || 'Asia/Shanghai';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ZEN_PORT 无效。');
new Intl.DateTimeFormat('zh-CN', { timeZone: zone }).format(0);
const passwordPath = env.ZEN_ADMIN_PASSWORD_FILE || join(data, 'admin-password');
if (!env.ZEN_ADMIN_PASSWORD_FILE) {
  try {
    writeFileSync(passwordPath, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}
const password = readFileSync(passwordPath, 'utf8').trim();
if (password.length < 16) throw new Error('管理员密码至少 16 个字符。');
const secret = (path: string | undefined) => (path ? readFileSync(path, 'utf8').trim() : '');
const models = makeModelSettings(credentials, {
  model: env.ZEN_MODEL || '',
  baseUrl: env.ZEN_MODEL_URL || '',
  apiKey: secret(env.ZEN_MODEL_KEY_FILE),
  local: env.ZEN_MODEL_LOCAL === 'true',
});
const bots = makeFeishuSettings({
  tenant: (env.ZEN_TENANT || '').trim(),
  credentials,
  bin: env.ZEN_LARK_BIN || '/usr/local/bin/lark-cli',
  zone,
});
const opts = bots.current,
  tenant = opts.tenant;
const targets: Record<string, RepoTarget> = Object.create(null);
if (env.ZEN_FIX_TARGETS_FILE) {
  const raw: unknown = JSON.parse(readFileSync(env.ZEN_FIX_TARGETS_FILE, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('修复项目配置必须是以项目目录为键的对象。');
  for (const [folder, t] of Object.entries(raw)) {
    if (
      !folder ||
      folder.startsWith('.') ||
      /[\\/\x00-\x1f]/.test(folder) ||
      !t ||
      typeof t !== 'object' ||
      typeof t.repo !== 'string' ||
      !/^[-\w.]+\/[-\w.]+$/.test(t.repo) ||
      typeof t.ref !== 'string' ||
      !/^[-\w.][-/\w.]*$/.test(t.ref) ||
      t.ref.includes('..')
    )
      throw new Error('修复项目映射无效。');
    targets[folder] = { repo: t.repo, ref: t.ref };
  }
}
const githubToken = secret(env.ZEN_GITHUB_TOKEN_FILE);
if (Object.keys(targets).length && !githubToken)
  throw new Error('启用修复仓库前须配置专用 GitHub 凭据文件。');
const feishu = makeFeishu(opts);
const store = new Store(join(data, 'control.sqlite'), tenant);
const installed = await bots.view([]);
if (installed.bound && tenant) store.pinBot(tenant, installed.appId);
const audit = new AuditRunner(store, {
  url: (env.ZEN_GRAFANA_URL || '').replace(/\/+$/, ''),
  tokenFile: env.ZEN_GRAFANA_TOKEN_FILE || '/run/secrets/grafana_token',
  lokiUid: env.ZEN_LOKI_PROD_UID || '',
  services: (env.ZEN_AUDIT_SERVICES || '')
    .split(',').map((value) => value.trim()).filter(Boolean),
  zone,
  reportDir: join(data, 'audit'),
  sentry: {
    url: (env.ZEN_SENTRY_URL || '').replace(/\/+$/, ''),
    org: env.ZEN_SENTRY_ORG || '',
    projects: (env.ZEN_SENTRY_PROJECTS || '').split(',').map((value) => value.trim()).filter(Boolean),
    tokenFile: env.ZEN_SENTRY_TOKEN_FILE || '/run/secrets/sentry_token',
  },
});
const hostAgent = new HostAgent({
  url: env.ZEN_HOST_AGENT_URL || '',
  tokenFile: env.ZEN_HOST_AGENT_TOKEN_FILE || '/run/secrets/host_agent_token',
});
const setup: ControlSetup = {
  tenant,
  zone,
  model: models.current,
  feishu,
  runPi,
  media: makeMedia(opts, feishu.botCall),
  knowledge: loadKnowledge(env.ZEN_KNOWLEDGE_FILE || ''),
  research: makeResearch(join(data, 'research.sqlite'), targets, makeWorkflow(githubToken)),
  store,
  feed: new LiveFeed((e) => store.appendHistory(e.user, e.chat, e.kind, e.text)),
  projectRoot: resolve(env.ZEN_PROJECTS || '.runtime/projects'),
  audit,
  hostAgent,
  mentionChats: new Set(
    (env.ZEN_MENTION_CHATS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  ),
};
const control = new Control(setup);
const briefing = new BriefingRunner({ store, feishu, zone, allowed: () => control.acceptsWork() });
setup.briefing = briefing;
briefing.start();
audit.start();
const http = createAdminServer(control, password, new Settings(control, setup, models, bots));
http.listen(port, bind, () => console.info(`Zenyatta 管理台已启动，助手默认停用。管理端口 ${port}。`));
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  http.close();
  http.closeAllConnections();
  await control.close();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
