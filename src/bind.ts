import { makeFeishuSettings, operatorBot, operatorUser } from './feishu-settings.ts';
import type { FeishuConfig } from './feishu.ts';
import { SettingsError } from './settings-contracts.ts';

const usage = '用法：node src/bind.ts bot <app_id> | user <open_id> calendar,doc,task | verify <open_id> | scopes <open_id> | revoke <open_id>。bot/user 从非终端标准输入读取应用密钥；只选择所需授权。';

async function bind() {
  process.umask(0o077);
  const cfg: FeishuConfig = {credentials:process.env.ZEN_CREDENTIALS || '/credentials',tenant:process.env.ZEN_TENANT || '',
    bin:process.env.ZEN_LARK_BIN || '/usr/local/bin/lark-cli',zone:process.env.ZEN_ZONE || 'Asia/Shanghai'};
  const [command, id, selected, ...extra] = process.argv.slice(2);
  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, AbortSignal.timeout(12*60_000)]);
  const interrupt = () => stop.abort();
  process.once('SIGINT',interrupt); process.once('SIGTERM',interrupt);
  try {
    if (!id || extra.length) throw new Error(usage);
    if (command === 'verify' && !selected) {
      await makeFeishuSettings(cfg).verifyUser(id,signal);
      process.stdout.write('绑定已核验（实际用户和租户一致）。\n'); return;
    }
    if (command === 'scopes' && !selected) {
      const status = await makeFeishuSettings(cfg).scopes(id,signal);
      process.stdout.write(JSON.stringify(status) + '\n'); return;
    }
    if (command === 'revoke' && !selected) {
      const receipt = await makeFeishuSettings(cfg).revoke(id,signal);
      process.stdout.write(receipt.loggedOut
        ? '本地用户授权已删除。lark-cli 1.0.100 无法报告上游撤权结果；请在飞书授权管理中核对服务端授权。\n'
        : '本地用户授权已删除。lark-cli 1.0.100 无法报告上游撤权结果；请在飞书授权管理中核对服务端授权。\n'); return;
    }
    if (command !== 'user' && command !== 'bot') throw new Error(usage);
    if (process.stdin.isTTY) throw new SettingsError(400,'拒绝在回显的终端读取应用密钥，请通过管道或受保护文件传入。');
    if (command === 'bot' && selected === undefined) {
      await operatorBot(cfg,id,signal);
      process.stdout.write('机器人身份和租户已核验。\n');
    } else if (command === 'user' && selected) {
      await operatorUser(cfg,id,selected.split(','),signal,url => {
        process.stderr.write(`请仅将此一次性授权链接交给预期绑定的用户；不要发送到公共聊天或保存到日志：\n${url}\n`);
      });
      process.stdout.write('用户绑定已核验并启用。\n');
    } else throw new Error(usage);
  } finally {
    process.removeListener('SIGINT',interrupt); process.removeListener('SIGTERM',interrupt);
  }
}

if (import.meta.main) await bind().catch((e:unknown) => {
  // No filesystem, subprocess, argument, or CLI diagnostic strings on failure.
  const safe = e instanceof SettingsError || (e instanceof Error && e.message === usage);
  process.stderr.write((safe ? e.message : '绑定操作失败；请检查凭据卷权限、应用配置，以及机器人是否已初始化。') + '\n');
  process.exitCode = 1;
});
