import type { Incoming, HostAgentClient, RunPi } from '../../contracts.ts';
import type { MediaPort, ResearchPort } from '../../developer-contracts.ts';
import type { LiveFeed } from '../../live.ts';
import type { ToolSetup } from '../agent/tools.ts';
import { handleCommand } from './commands.ts';
import { privateDelivery, type PrivateDelivery } from './delivery.ts';
import { Questions } from './questions.ts';
import { WorkCommands } from './work.ts';

export function isFixRequest(_message: Incoming) {
  // The isolated GitHub fix pipeline is disabled until targets are configured.
  return false;
}

export interface ConversationSetup extends ToolSetup {
  media: MediaPort;
  research: ResearchPort;
  runPi: RunPi;
  zone: string;
  feed: LiveFeed;
  hostAgent?: HostAgentClient;
  briefing?: { wake(): void };
}

export interface PrivateTurn {
  setup: ConversationSetup;
  original: Incoming;
  message: Incoming;
  text: string;
  signal: AbortSignal;
  guard(): void;
  jobId?: number;
  delivery: PrivateDelivery;
}

export class Conversations {
  private readonly setup: ConversationSetup;
  private readonly questions = new Questions();
  private readonly work = new WorkCommands();

  constructor(setup: ConversationSetup) {
    // Settings replaces ports and the model on this object between turns.
    this.setup = setup;
  }

  forget(user: string, chat?: string) {
    this.questions.forget(user, chat);
    this.setup.feed.forget(user, chat);
    this.setup.research.invalidate(user);
  }

  forgetGroups() {
    this.questions.forgetGroups();
  }

  close() {
    this.questions.close();
    this.stopMonitors();
  }

  stopMonitors(user?: string) {
    this.work.stopMonitors(user);
  }

  group(m: Incoming, fix: boolean, signal: AbortSignal, guard: () => void) {
    return this.questions.group(this.setup, m, fix, signal, guard);
  }

  async process(original: Incoming, m: Incoming, signal: AbortSignal, guard: () => void, isNew: boolean, jobId?: number) {
    const { store } = this.setup;
    const { user, chat } = m;
    const session = store.beginPrivateTurn(
      user,
      chat,
      isNew && original.direct && !original.fixAction ? original.id : undefined
    );
    if (!session) return;

    const text = m.text.trim();
    const delivery = privateDelivery(this.setup, m, original.direct, signal, guard);
    try {
      if (/^\/(?:new|clear)$/.test(text) || text === '清除会话') {
        this.forget(user, chat);
        store.clearSession(user, chat);
        store.clearHistory(user, chat);
        await delivery.reply('本会话上下文及待确认草案已清除。已提交的飞书任务或 PR 不受影响。');
        return;
      }
      const turn = { setup: this.setup, original, message: m, text, signal, guard, jobId, delivery };
      const command = handleCommand(turn, this.work);
      if (command) await command;
      else await this.questions.ask(turn, session.context, !!m.fixAction || isFixRequest(original));
    } catch (error) {
      await delivery.failed(error);
    }
  }
}
