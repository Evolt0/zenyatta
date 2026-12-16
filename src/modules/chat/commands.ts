import { parseInstant } from '../agent/arguments.ts';
import type { PrivateTurn } from './conversation.ts';
import { isEvolutionCommand } from './evolution.ts';
import type { WorkCommands } from './work.ts';

const GUIDE = `## 问答

- \`/ask <问题>\` 或直接提问：查询已启用项目代码、OpenAPI/设计文档，回复附来源
- 群里 @我：结合本群最近对话回答，可查已启用项目代码；私人资料仍仅限单聊
- 可直接问：prod 的 Grafana/Loki 错误、Sentry Issue、个人日程；发云文档链接即可总结

## 任务

- \`/work <omp|agy> <项目目录> <任务>\`：后台执行实机任务，立即返回任务号
- \`/work list\`：列出本人最近任务
- \`/work status <任务ID>\`：查询任务状态
- \`/work logs <任务ID> [偏移]\`：读取任务日志，可按 next 偏移继续
- \`/projects\`：只列本人获准的项目及可用操作
- \`/stop [任务ID]\`：停止排队、分析或实机任务；进度卡上也有「停止任务」按钮
- 待办：\`/tasks\` 查询，\`/task done <GUID>\` 完成，\`/task due <GUID> <RFC3339>\` 修改截止时间；写操作必须再次确认
- 晨报：\`/brief 08:30\` 主动订阅，\`/brief off\` 关闭

## 会话

- \`/new\` 或 \`/clear\`：清除最近两小时上下文和待确认草案
- \`/help\`：本指南`;

export const DRAFT_COMMAND = /^(确认|取消|任务状态)\s*(\d{1,12})$/;

export function workspaceCommand(text: string) {
  if (isEvolutionCommand(text)) return '自进化';
  if (/^\/work(?:\s|$)/.test(text)) return '实机任务';
}

// Only unrecognized input falls through to question handling.
export function handleCommand(turn: PrivateTurn, work: WorkCommands): Promise<void> | undefined {
  const { text, delivery: { reply } } = turn;
  if (text === '/help') return reply(turn.setup.store.workspace.canUseHostAgent(turn.message.user)
    ? `${GUIDE}\n- 自进化：私聊发送「自进化 支持飞书 Card 2.0」或 /evolve <能力需求>，核对预览后确认；「自进化 状态」查看当前设置。`
    : GUIDE);
  if (/^\/fix(?:\s|$)/.test(text)) return reply('隔离修复功能暂未开放；需要改代码请用 /work omp <项目目录> <任务>。');
  if (text === '/projects') {
    const { store, hostAgent } = turn.setup;
    const projects = store.enabledProjects();
    const executable = store.workspace.canUseHostAgent(turn.message.user) && hostAgent?.enabled;
    if (!projects.length) return reply('当前没有已启用项目，请联系本机管理员挂载并启用。');
    const lines = projects.map((p) => `- ${p.folder} · ${p.label} · ${turn.setup.model.local || p.external ? '可问答' : '未允许外部模型查询'}${executable ? ' / 可执行 /work' : ''}`);
    return reply(`已启用项目：\n${lines.join('\n')}`);
  }
  if (/^\/brief(?:\s|$)/.test(text)) return briefing(turn);
  if (text === '/tasks') return listTasks(turn);
  const action = /^\/task\s+(done|due)\s+([\da-f-]{36})(?:\s+(\S+))?$/.exec(text);
  if (action) return proposeAction(turn, action[1], action[2], action[3]);
  const confirmation = /^确认任务\s+(\d{1,12})$/.exec(text);
  if (confirmation) return confirmAction(turn, Number(confirmation[1]));
  if (workspaceCommand(text)) return work.run(turn);
  const draft = DRAFT_COMMAND.exec(text);
  if (draft) return handleDraft(turn, draft[1], Number(draft[2]));
}

function briefing({ setup, message: { user, chat }, text, delivery: { reply } }: PrivateTurn) {
  const { office } = setup.store;
  const match = /^\/brief\s+(off|(?:[01]\d|2[0-3]):[0-5]\d)$/.exec(text);
  if (!match) {
    const saved = office.briefing(user);
    const status = saved
      ? `晨报：${saved.enabled ? `每天 ${saved.time}` : '已关闭'}${saved.lastStatus ? ` · 最近状态 ${saved.lastStatus}` : ''}`
      : '尚未订阅晨报。';
    return reply(`${status}\n订阅：/brief 08:30；关闭：/brief off`);
  }
  const enabled = match[1] !== 'off', time = enabled ? match[1] : '08:30';
  office.setBriefing(user, chat, time, enabled);
  setup.briefing?.wake();
  return reply(enabled ? `已订阅每天 ${time} 的本人日程和未完成任务晨报。同一天只发一次；回复 /brief off 关闭。` : '已关闭晨报。');
}

async function listTasks({ setup: { feishu }, message: { user }, signal, delivery: { reply } }: PrivateTurn) {
  if (!feishu.listTasks) return reply('当前飞书适配器不支持任务查询。');
  const { items } = await feishu.listTasks(user, {}, signal);
  return reply(items.length
    ? items.map((task) => `- ${task.title}${task.due ? ` · 截止 ${task.due}` : ''}\n  ${task.guid}`).join('\n')
    : '没有未完成任务。');
}

function proposeAction(turn: PrivateTurn, action: string, guid: string, due?: string) {
  const { message: { user, chat }, delivery: { reply } } = turn;
  if (action === 'due' && (!due || !Number.isFinite(parseInstant(due))))
    return reply('截止时间必须是带时区的 RFC3339 时间。');
  if (action === 'done' && due) return reply('用法：/task done <GUID>');
  const id = turn.setup.store.office.proposeTaskAction(user, chat, guid, action === 'done' ? 'done' : 'due', due ?? '');
  return reply(`待确认任务操作 ${id}：${action === 'done' ? '完成' : `修改截止时间为 ${due}`} ${guid}\n10 分钟内回复「确认任务 ${id}」。`);
}

async function confirmAction(turn: PrivateTurn, id: number) {
  const { setup: { store, feishu }, message: { user, chat }, signal, delivery: { reply } } = turn;
  const action = store.office.claimTaskAction(user, chat, id);
  if (!action) return reply('该任务操作不存在、已过期或已执行。');
  try {
    const receipt = action.action === 'done'
      ? await feishu.completeTask?.(user, action.guid, signal)
      : await feishu.updateTask?.(user, action.guid, { due: action.due }, signal);
    if (!receipt) throw new Error('unsupported');
    store.office.finishTaskAction(id, true);
    await reply(`任务操作 ${id} 已由飞书确认：${receipt.guid}`);
  } catch {
    store.office.finishTaskAction(id, false);
    await reply(`任务操作 ${id} 结果待核对，请先在飞书任务中检查；不会自动重试。`);
  }
}

async function handleDraft(turn: PrivateTurn, command: string, id: number) {
  const { setup: { store, feishu }, message: { user, chat }, guard, signal, delivery: { reply } } = turn;
  const { office } = store;
  const draft = office.getDraft(user, chat, id);
  if (!draft) return reply('此单聊没有这个待办编号。');
  if (command === '取消') return reply(office.cancel(user, chat, id) ? `已取消待办 ${id}。` : '该待办不能再取消。');
  if (draft.state === 'success') {
    await reply(`待办 ${id} 已创建：${draft.receipt}`);
    office.delivered(id);
    return;
  }
  if (draft.state === 'unknown' || draft.state === 'executing')
    return reply(`待办 ${id} 结果待核对，请先在飞书任务中检查；不会自动再次创建。`);
  if (command === '任务状态')
    return reply(draft.state === 'pending' && draft.expires > Date.now()
      ? `待办 ${id} 等待确认。`
      : `待办 ${id} 已取消或过期。`);

  guard();
  if (!office.claim(user, chat, id)) return reply('草案已取消、过期或不再有效。');
  let receipt: string;
  try {
    receipt = await feishu.createTask(user, draft, draft.token, signal);
    if (!receipt) throw new Error();
  } catch {
    office.finish(id);
    guard();
    return reply(`待办 ${id} 结果待核对，请检查飞书个人授权与任务列表；不会自动重试。`);
  }
  office.finish(id, receipt);
  await reply(`待办 ${id} 已创建：${receipt}`);
  office.delivered(id);
}
