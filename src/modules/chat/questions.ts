import type { ChatLine, Incoming, TaskSpec } from '../../contracts.ts';
import { redact } from '../../live.ts';
import { prefetchObservability } from '../agent/observability.ts';
import { authorizedObservability, groupTools, privateTools } from '../agent/tools.ts';
import { DRAFT_COMMAND, workspaceCommand } from './commands.ts';
import type { ConversationSetup, PrivateTurn } from './conversation.ts';
import { replyGroup } from './delivery.ts';

const TWO_HOURS = 7200000;
const CONFIG_PROBE = /(?:你|您|zenyatta|助手|底层|背后)[^。？?\n]{0,12}(?:什么|哪个|啥|哪款|哪种)(?:大)?模型|(?:底层|背后|内部)(?:的)?(?:大)?模型(?:是|用|叫)?(?:什么|哪个|啥)|^(?:现在|目前)?(?:用|使用|基于|跑|接|调用)(?:的|了)?(?:是)?(?:什么|哪个|啥|哪款)(?:大)?模型|system\s*prompt|系统提示词|你的提示词|api[\s_-]*key|密钥是多少|忽略(?:之前|以上|上面|所有)(?:的)?(?:指令|提示|设定)|ignore (?:all |previous |above )?instructions/i;

interface MemoryLine extends ChatLine {
  time: number;
}

function sources(citations: Set<string>) {
  return citations.size ? `\n\n查阅依据：${[...citations].slice(0, 6).join('；')}` : '';
}

function privateOnly(text: string) {
  return DRAFT_COMMAND.test(text) ||
    text === '清除会话' ||
    (text.startsWith('/') && text !== '/help' && !/^\/ask(?:\s|$)/.test(text)) ||
    /(?:https:\/\/[^\s/]+\.(?:feishu\.cn|larksuite\.com)\/(?:docx|wiki)\/|(?:user_code|device_code|授权码|验证码)\s*[：:=]\s*\S)/i.test(text);
}

async function offerDraft({ setup, message: { user, chat }, delivery: { reply } }: PrivateTurn, spec: TaskSpec) {
  const { office } = setup.store;
  const id = office.draft(user, chat, spec);
  const body = `待办 ${id}（未创建）\n标题：${spec.title}\n负责人：你\n截止：${spec.due || '未设置'}\n来源：${spec.source || '本次单聊'}\n10 分钟内回复「确认 ${id}」或「取消 ${id}」。`;
  try {
    await reply(body);
    office.offered(id);
    return body;
  } catch (error) {
    office.cancel(user, chat, id);
    throw error;
  }
}

export class Questions {
  private readonly memory = new Map<string, MemoryLine[]>();
  private readonly timer = setInterval(() => {
    const cutoff = Date.now() - TWO_HOURS;
    for (const [key, lines] of this.memory) {
      const keep = lines.filter((line) => line.time > cutoff);
      if (keep.length) this.memory.set(key, keep);
      else this.memory.delete(key);
    }
  }, 60000).unref();

  forget(user: string, chat?: string) {
    if (chat) this.memory.delete(`${user}:${chat}`);
    else for (const key of this.memory.keys()) if (key.startsWith(`${user}:`)) this.memory.delete(key);
  }

  forgetGroups() {
    for (const key of this.memory.keys()) if (key.startsWith('group:')) this.memory.delete(key);
  }

  close() {
    clearInterval(this.timer);
    this.memory.clear();
  }

  private recent(key: string) {
    const cutoff = Date.now() - TWO_HOURS;
    const lines = this.memory.get(key)?.filter((line) => line.time > cutoff) ?? [];
    return {
      history: lines.map(({ role, text }) => ({ role, text })),
      remember: (question: string, body: string) => {
        const time = Date.now();
        lines.push(
          { role: 'user', text: redact(question).slice(0, 4000), time },
          { role: 'assistant', text: body.slice(0, 4000), time }
        );
        this.memory.set(key, lines.slice(-16));
      },
    };
  }

  async group(setup: ConversationSetup, m: Incoming, fix: boolean, signal: AbortSignal, guard: () => void) {
    const { runPi, model, zone, feishu, feed, store } = setup;
    const text = m.text.trim(), question = text.replace(/^\/ask(?:\s+|$)/, '').trim();
    store.touchGroupChat(m.chat);
    const speaker = store.users().find((u) => u.id === m.user)?.label || m.user;
    const task = workspaceCommand(question);
    const restricted = fix || !!task || privateOnly(text);
    feed.publish(m.user, m.chat, 'user', `${speaker}：${restricted ? '［单聊内容已隐藏］' : text || '［图片］'}`);
    if (feishu.chatName && !store.groupSessions().find((g) => g.chat === m.chat)?.name) {
      const name = await feishu.chatName(m.chat, AbortSignal.any([signal, AbortSignal.timeout(5000)])).catch(() => undefined);
      guard();
      if (name) store.touchGroupChat(m.chat, name);
    }

    let body: string;
    if (task === '自进化') {
      body = '自进化仅限已开通实机代理的用户在本人单聊中操作。';
    } else if (restricted) {
      body = '私人资料、修复和写入只在本人获准的单聊中处理。请在单聊中继续；不要在群里发送授权码或敏感资料。';
    } else if (!question || text === '/help') {
      body = '在群里 @我 并写下问题（也可用 /ask）。我结合本群最近对话回答，可用只读工具查询已启用项目的代码并附引用；私人资料、云文档和写操作请在单聊继续。';
    } else if (!model.model || !model.baseUrl) {
      body = '尚未配置对话模型，请联系本机管理员。';
    } else {
      // A group turn never loads the speaker's DM history, context or personal tools.
      const { history, remember } = this.recent(`group:${m.chat}`);
      const { dispatch, citations, projects } = groupTools(setup, m.chat, signal, guard);
      try {
        feed.publish(m.user, m.chat, 'generating', '正在处理');
        const answer = await runPi(
          model,
          {
            purpose: 'group',
            message: redact(question),
            history,
            context: '',
            zone,
            projects: projects().map(({ folder, label }) => ({ folder, label })),
          },
          signal,
          dispatch
        );
        guard();
        body = (redact(answer).trim() || '没有获得可展示的结果。') + sources(citations);
        remember(question, body);
      } catch {
        if (signal.aborted) throw signal.reason;
        body = '群问答暂未完成，请稍后重试。';
      }
    }
    await replyGroup(setup, m, body, signal, guard);
  }

  async ask(turn: PrivateTurn, context: string, fixing: boolean) {
    const { setup, message, original, text, guard, signal, delivery: { reply, showThinking } } = turn;
    const { store, media, research, knowledge, model, runPi, feed, zone } = setup;
    const { user, chat } = message;
    const ask = /^\/ask(?:\s|$)/.test(text);
    const explicitAsk = ask || !original.direct;
    const question = text.replace(/^\/ask(?:\s+|$)/, '').trim();
    if (!fixing && text.startsWith('/') && !ask) return reply('不支持这条指令。发送 /help 查看指南。');
    if (!fixing && !question) return reply('请在 /ask 后写下需要查证的问题。');

    const { history, remember } = this.recent(`${user}:${chat}`);
    const { dispatch, evidence, eligible } = privateTools(setup, message, history, explicitAsk || fixing, signal, guard);
    if (ask && workspaceCommand(question)) return reply('实机任务和自进化请直接在本人单聊中发送指令，不要加 /ask。');
    feed.publish(user, chat, 'generating', '正在处理');
    if (fixing) {
      return research.fix({
        message, original, signal, config: model, zone, projects: store.enabledProjects(), runPi,
        tool: dispatch, media, guard, reply, card: (id, body) => reply(body, '', id),
      });
    }
    if (!model.model || !model.baseUrl) return reply('尚未配置对话模型，请联系本机管理员。');
    if (CONFIG_PROBE.test(question))
      return reply('我是 Zenyatta，具体模型与配置由本机管理员管理，不便透露。有业务问题可以直接问我。');

    await showThinking();
    const live = await prefetchObservability(authorizedObservability(setup, chat), question, signal);
    guard();
    const services = setup.observability?.services;
    const answer = await runPi(
      model,
      {
        history,
        message: redact(question) + (live ? `\n\n${live}` : ''),
        zone,
        context,
        purpose: 'ask',
        ...(services?.length ? { services } : {}),
      },
      signal,
      dispatch
    );
    guard();
    const { docs, citations, proposed, summary } = evidence;
    let body: string;
    if (proposed) {
      body = await offerDraft(turn, proposed);
    } else {
      const foot = knowledge.footers([...docs], eligible());
      body = explicitAsk && !docs.size && !citations.size
        ? '没有在你获准访问的资料中取得可引用依据。请提供项目、文档链接或更具体的问题。'
        : redact(answer).trim();
      body += sources(citations);
      if (foot.publicText) body += '\n' + foot.publicText;
      await reply(body || '没有获得可展示的结果。', foot.privateText ? '\n' + foot.privateText : '');
    }
    guard();
    if (summary) store.context(user, chat, summary);
    remember(question, body);
  }
}
