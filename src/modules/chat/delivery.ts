import type { Incoming } from '../../contracts.ts';
import type { ConversationSetup } from './conversation.ts';

class DeliveryError extends Error {}

export interface PrivateDelivery {
  showThinking(): Promise<void>;
  reply(body: string, privateSuffix?: string, cardId?: string): Promise<void>;
  failed(error: unknown): Promise<void>;
}

export function privateDelivery(
  { feishu, media, feed }: ConversationSetup,
  message: Incoming,
  direct: boolean,
  signal: AbortSignal,
  guard: () => void
): PrivateDelivery {
  const { user, chat, fixAction } = message;
  if (direct) {
    const display = fixAction
      ? fixAction.confirm ? '已点击确认修复' : '已点击取消修复'
      : message.text.trim() || '［图片］';
    feed.publish(user, chat, 'user', display);
  }

  let placeholder: string | undefined;
  let placeholderUsed = false;
  async function showThinking() {
    if (placeholder || placeholderUsed || !direct || !feishu.pending) return;
    placeholder = await feishu.pending(message, signal).catch(() => undefined);
  }

  // Private document access codes go only to Feishu, never to the feed or turn history.
  async function reply(body: string, privateSuffix = '', cardId?: string) {
    guard();
    try {
      if (cardId !== undefined) await media.card(message, cardId, body, signal);
      else if (placeholder && !placeholderUsed && feishu.patch) {
        placeholderUsed = true;
        await feishu.patch(placeholder, body + privateSuffix, signal);
      } else await feishu.reply(message, body + privateSuffix, signal);
    } catch {
      if (!signal.aborted)
        feed.publish(user, chat, 'failed', cardId !== undefined ? '确认卡未送达。' : '飞书未确认送达。');
      throw new DeliveryError();
    }
    guard();
    if (direct) feed.publish(user, chat, 'sent', body);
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
    await reply('此次操作未能完成。请检查模型配置、个人授权、资料范围或服务连接；未确认成功的写入不会自动重试。');
  }

  return { showThinking, reply, failed };
}

export async function replyGroup(
  { feishu, feed }: ConversationSetup,
  message: Incoming,
  body: string,
  signal: AbortSignal,
  guard: () => void
) {
  guard();
  try {
    await feishu.reply(message, body, signal);
  } catch {
    if (!signal.aborted) feed.publish(message.user, message.chat, 'failed', '飞书未确认送达。');
    throw new Error('群回复未送达。');
  }
  guard();
  feed.publish(message.user, message.chat, 'sent', body);
}
