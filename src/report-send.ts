import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cliJSON } from './feishu.ts';
import { makeFeishuSettings } from './feishu-settings.ts';

// Sends an already-produced inspection report through the configured Feishu bot.
// It never reads chat, project, or credential content beyond the report file.
const [chat = process.env.ZEN_AUDIT_CHAT_ID || '', file = '', key = ''] = process.argv.slice(2);
if (!/^oc_[A-Za-z0-9_-]{1,100}$/.test(chat)) {
  process.stderr.write('用法：node src/report-send.ts <oc_chat_id> <report.md>\n');
  process.exitCode = 2;
} else if (!file) {
  process.stderr.write('缺少巡检报告文件。\n');
  process.exitCode = 2;
} else if (key && !/^[A-Za-z0-9_-]{1,32}$/.test(key)) {
  process.stderr.write('报告幂等键无效。\n');
  process.exitCode = 2;
} else {
  try {
    const path = resolve(file);
    const text = readFileSync(path, 'utf8');
    if (!text.trim()) throw new Error('报告为空。');
    const limit = 18_000;
    const body = text.length <= limit ? text : text.slice(0, limit) + '\n\n[报告过长，已截断]';
    const zone = process.env.ZEN_ZONE || 'Asia/Shanghai';
    const cfg = makeFeishuSettings({
      credentials: process.env.ZEN_CREDENTIALS || '/credentials',
      tenant: (process.env.ZEN_TENANT || '').trim(),
      bin: process.env.ZEN_LARK_BIN || '/usr/local/bin/lark-cli',
      zone,
    }).current;
    if (!cfg.tenant) throw new Error('飞书应用尚未配置。');
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date()).replaceAll('/', '-');
    const args = [
      'im', '+messages-send', '--chat-id', chat, '--markdown', '-', '--as', 'bot',
      '--idempotency-key', `audit-${day}${key ? `-${key}` : ''}`,
    ];
    if (process.env.ZEN_REPORT_DRY_RUN === '1') args.push('--dry-run');
    const response = await cliJSON(cfg, join(cfg.credentials, 'bot'), args, AbortSignal.timeout(30_000), { stdin: body });
    const row = response && typeof response === 'object' ? (response as Record<string, unknown>) : {};
    const data = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {};
    if (row.ok !== true || row.identity !== 'bot' || (process.env.ZEN_REPORT_DRY_RUN !== '1' && typeof data.message_id !== 'string')) {
      throw new Error('飞书未确认送达。');
    }
    process.stdout.write(process.env.ZEN_REPORT_DRY_RUN === '1' ? '巡检报告 dry-run 校验通过；未实际发送。\n' : `巡检报告已发送：${String(data.message_id)}\n`);
  } catch (error) {
    process.stderr.write(`巡检报告发送失败：${error instanceof Error && /^[\u3400-\u9fff]/.test(error.message) ? error.message : '请检查飞书绑定、群成员身份和报告文件。'}\n`);
    process.exitCode = 1;
  }
}
