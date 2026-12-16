import type { Incoming } from '../../contracts.ts';
import { workspaceCommand } from './commands.ts';
import type { ConversationSetup } from './conversation.ts';

class DeliveryError extends Error {}

export interface PrivateDelivery {
  showThinking(): Promise<void>;
  reply(body: string, privateSuffix?: string, cardId?: string): Promise<void>;
  failed(error: unknown): Promise<void>;
}

export function privateDelivery(
  { feishu, media, feed, store }: ConversationSetup,
  message: Incoming,
  direct: boolean,
  signal: AbortSignal,
  guard: () => void
): PrivateDelivery {
  const { user, chat, fixAction } = message;
  // Freeze routing for this turn: an in-flight thinking card must still be patched.
  const { mode } = store.workspace.replyPolicy();
  // Task descriptions, confirmation codes and logs belong to the original DM, not the monitor.
  const task = workspaceCommand(message.text.trim().replace(/^\/ask\s+/, ''));
  if (direct) {
    const display = fixAction
      ? fixAction.confirm ? '已点击确认修复' : '已点击取消修复'
      : message.text.trim() || '［图片］';
    feed.publish(user, chat, 'user', task ? `［${task}请求已隐藏］` : display);
  }

  let placeholder: string | undefined;
  let placeholderUsed = false;
  async function showThinking() {
    if (mode === 'markdown' || placeholder || placeholderUsed || !direct || !feishu.pending) return;
    placeholder = await feishu.pending(message, signal).catch(() => undefined);
  }

  // Private document access codes go only to Feishu, never to the feed or turn history.
  async function reply(body: string, privateSuffix = '', cardId?: string) {
    guard();
    try {
      if (cardId !== undefined) await media.card(message, cardId, body, signal);
      else if (placeholder && !placeholderUsed && feishu.patch) {
        placeholderUsed = true;
        await feishu.patch(placeholder, body + privateSuffix, signal, mode);
      } else await feishu.reply(message, body + privateSuffix, signal, mode);
    } catch {
      if (!signal.aborted)
        feed.publish(user, chat, 'failed', cardId !== undefined ? '确认卡未送达。' : '飞书未确认送达。');
      throw new DeliveryError();
    }
    guard();
    if (direct) feed.publish(user, chat, 'sent', task ? `［${task}回复已隐藏］` : body);
  }

  async function failed(error: unknown) {
    if (error instanceof DeliveryError) return;
    if (signal.aborted) {
      if (placeholder && !placeholderUsed && feishu.patch) {
        placeholderUsed = true;
        await feishu.patch(placeholder, '任务已停止。', AbortSignal.timeout(10_000)).catch(() => {});
      }
      return;
    }
    guard();
    const timedOut = error instanceof Error && error.message === '模型处理超时。';
    await reply(timedOut
      ? '本次查询步骤较多，处理超时，未能生成最终结果。可以指定数据表、渠道或缩小统计范围后重试。'
      : '此次操作未能完成。请检查模型配置、个人授权、资料范围或服务连接；未确认成功的写入不会自动重试。');
  }

  return { showThinking, reply, failed };
}

export async function replyGroup(
  { feishu, feed, store }: ConversationSetup,
  message: Incoming,
  body: string,
  signal: AbortSignal,
  guard: () => void
) {
  guard();
  try {
    await feishu.reply(message, body, signal, store.workspace.replyPolicy().mode);
  } catch {
    if (!signal.aborted) feed.publish(message.user, message.chat, 'failed', '飞书未确认送达。');
    throw new Error('群回复未送达。');
  }
  guard();
  feed.publish(message.user, message.chat, 'sent', body);
}
