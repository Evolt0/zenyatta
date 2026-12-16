import type { ReplyMode, WorkJob } from '../../contracts.ts';
import type { EvolutionChange } from '../../core/database/workspace.ts';
import { redact } from '../../live.ts';
import type { PrivateTurn } from './conversation.ts';

const prefix = /^(?:自进化|\/evolve)(?:[\s：:]+|$)/i;
const decision = /^(确认|取消)\s*自进化/;
const modes: Record<ReplyMode, string> = {
  auto: '自动分流（复杂回复使用 Card 2.0）',
  card: '优先使用飞书 Card 2.0',
  markdown: 'Markdown（不发思考卡）',
};

export function isEvolutionCommand(text: string) {
  return prefix.test(text) || decision.test(text);
}

function replyMode(request: string): ReplyMode | undefined {
  const value = request.replace(/\s+/g, '').replace(/[。！!]$/, '').toLowerCase();
  if (/^(?:回复)?(?:自动|自动分流|auto)$/.test(value)) return 'auto';
  if (/^(?:(?:改用|使用|切换到|切换为)?markdown|(?:关闭|禁用)(?:飞书)?(?:卡片|card)(?:2\.0)?)(?:回复)?$/.test(value)) return 'markdown';
  if (/^(?:帮我)?(?:让)?(?:ai|agent|助手|机器人)?(?:支持|启用|开启|改用|切换到|切换为|使用|优先使用)?(?:飞书)?(?:card|卡片)(?:2\.0)?(?:回复)?$/.test(value)) return 'card';
}

function developmentPrompt(request: string) {
  return `这是 Zenyatta 自进化开发任务。在助手仓库内实现下方能力，保留已有改动。不要修改授权边界、读取凭据、提交、推送或部署。运行相关检查，报告改动、验证结果与发布步骤。\n\n能力需求：\n${request}`;
}

// WorkCommands admits only the original human DM, never model output or quoted text.
export async function evolve(turn: PrivateTurn, submit: (agent: WorkJob['agent'], prompt: string) => Promise<void>) {
  const { setup: { store, hostAgent }, message: { user, chat }, text, guard, delivery: { reply } } = turn;
  const { workspace } = store;
  const request = text.replace(prefix, '').trim();
  const action = decision.test(text) ? text.replace(decision, '$1') : request;
  const choice = /^(确认|取消|confirm|cancel)\s+([a-f0-9]{8})$/i.exec(action);
  if (choice) {
    const code = choice[2]!.toLowerCase();
    guard();
    if (/^(取消|cancel)$/i.test(choice[1]!)) {
      return reply(workspace.cancelEvolution(user, chat, code) ? '已取消自进化草案。' : '本单聊没有该自进化草案。');
    }
    const change = workspace.claimEvolution(user, chat, code);
    if (!change) return reply('本单聊没有这个有效草案，可能已过期、已执行或已撤销。');
    if (change === 'stale') return reply('回复设置已被其他操作更新，未覆盖。请重新发起自进化。');
    store.audit(`evolve:${change.kind}`, user);
    if (change.kind === 'reply') {
      return reply(`自进化已生效：${modes[change.value]}（全局 v${workspace.replyPolicy().version}）。可发送「自进化 回退」恢复上一版回复设置。`);
    }
    return submit(change.kind, developmentPrompt(change.value));
  }
  if (decision.test(text) || /^(?:确认|取消|confirm\b|cancel\b)/i.test(request))
    return reply('请复制预览中的完整指令，例如「确认自进化 确认码」或「取消自进化 确认码」。');

  const current = workspace.replyPolicy();
  if (!request || /^(?:状态|帮助|status|help)$/i.test(request)) {
    return reply(`自进化 · 全局回复 v${current.version}：${modes[current.mode]}\n` +
      '切换回复：自进化 支持飞书 Card 2.0 / 自进化 Markdown / 自进化 自动\n' +
      '恢复回复设置：自进化 回退 [版本号]，初始版本为 0。\n' +
      '开发新能力：自进化 <需求> 或 /evolve [omp|agy] <需求>。需本人确认，不自动发布。');
  }

  let mode = replyMode(request);
  const rollback = /^(?:回退|回滚|rollback)(?:\s+v?(\d{1,12}))?$/i.exec(request);
  if (rollback) {
    const version = rollback[1] ? Number(rollback[1]) : current.version - 1;
    mode = workspace.replyModeAt(version);
    if (!mode) return reply('找不到可恢复的回复设置版本。发送「自进化 状态」查看当前版本。');
  } else if (/^(?:回退|回滚|rollback\b)/i.test(request)) {
    return reply('用法：自进化 回退 [版本号]。只能恢复回复设置，不能撤销代码修改。');
  }

  let change: EvolutionChange, preview: string;
  if (mode) {
    if (mode === current.mode) return reply(`已是${modes[mode]}（全局 v${current.version}），无需修改。`);
    change = { kind: 'reply', value: mode };
    preview = `全局回复设置：${modes[current.mode]} → ${modes[mode]}。\n影响之后的单聊和群聊回复，不修改任务按钮或定时推送。`;
  } else {
    if (!hostAgent?.enabled) return reply('宿主代理尚未配置，未提交代码任务。');
    const agent = /^agy(?:\s|$)/i.test(request) ? 'agy' : 'omp';
    const description = request.replace(/^(?:omp|agy)(?:\s+|$)/i, '').trim();
    if (!description || description.length > 4000 || description.includes('\0') || redact(description) !== description)
      return reply('请提供 1–4000 字的能力需求，不要包含凭据。');
    change = { kind: agent, value: description };
    preview = `代码开发 · ${agent} · Zenyatta 自身仓库\n确认后会在宿主机修改源码并运行检查，不自动发布。\n需求：${description}`;
  }
  guard();
  const code = workspace.proposeEvolution(user, chat, change, current.version);
  try {
    await reply(`自进化待确认（尚未执行）\n${preview}\n\n10 分钟内在此单聊回复「确认自进化 ${code}」或「取消自进化 ${code}」。`);
    workspace.offeredEvolution(user, chat, code);
  } catch (error) {
    workspace.cancelEvolution(user, chat, code);
    throw error;
  }
}
