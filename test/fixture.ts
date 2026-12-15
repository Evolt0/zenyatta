import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { FeishuPort, Incoming, RunPi } from '../src/contracts.ts';
import { Control, type ControlSetup } from '../src/control.ts';
import type { RepoTarget } from '../src/developer-contracts.ts';
import { LiveFeed } from '../src/live.ts';
import { Store } from '../src/store.ts';
import { loadKnowledge } from '../src/knowledge.ts';
import { makeResearch } from '../src/research.ts';

export function fixture(
  t: TestContext,
  runPi: RunPi = async () => {
    throw new Error('unexpected model call');
  },
  options: { seedStore?: (path: string) => void; targets?: Record<string, RepoTarget> } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'zenyatta-test-')),
    root = join(dir, 'projects');
  mkdirSync(root);
  const sent: { message: Incoming; text: string }[] = [];
  const listen: FeishuPort['listen'] = async (signal, _receive, state) => {
    state('已连接');
    if (signal.aborted) return;
    const exit = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => exit.resolve(), { once: true });
    await exit.promise;
  };
  const feishu: FeishuPort = {
    listen,
    reply: async (m, text) => {
      sent.push({ message: m, text });
    },
    pending: async (m) => {
      sent.push({ message: m, text: '思考中…' });
      return 'om_pending_' + sent.length;
    },
    patch: async (messageId, text) => {
      const index = Number(messageId.replace('om_pending_', '')) - 1;
      const entry = sent[index];
      if (entry && entry.text === '思考中…') entry.text = text;
      else sent.push({ message: { id: messageId } as never, text });
    },
    agenda: async () => {
      throw new Error('unexpected agenda');
    },
    document: async () => {
      throw new Error('unexpected document');
    },
    createTask: async () => {
      throw new Error('unexpected creation');
    },
  };
  const path = join(dir, 'control.sqlite');
  options.seedStore?.(path);
  const store = new Store(path, 'tenant-test');
  const cfg: ControlSetup = {
    tenant: 'tenant-test',
    zone: 'Asia/Shanghai',
    model: { model: 'test', baseUrl: 'http://localhost', apiKey: '', local: true },
    store,
    feishu,
    media: {
      listen,
      evidence: async () => {
        throw new Error('unexpected evidence');
      },
      card: async () => {
        throw new Error('unexpected card');
      },
    },
    knowledge: loadKnowledge(''),
    research: makeResearch(
      join(dir, 'research.sqlite'),
      options.targets ?? {},
      {
        run: async () => {
          throw new Error('unexpected dispatch');
        },
      }
    ),
    runPi,
    projectRoot: root,
    feed: new LiveFeed((e) => store.appendHistory(e.user, e.chat, e.kind, e.text)),
    mentionChats: new Set(['oc_group']),
  };
  const control = new Control(cfg);
  t.after(async () => {
    await control.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function message(user: string, text: string, extra: Partial<Incoming> = {}): Incoming {
    return {
      id: randomUUID(),
      tenant: cfg.tenant,
      user,
      chat: 'oc_' + user,
      text,
      time: Date.now(),
      direct: true,
      human: true,
      ...extra,
    };
  }
  async function send(user: string, text: string, extra: Partial<Incoming> = {}) {
    await control.receive(message(user, text, extra));
    return sent.at(-1)?.text ?? '';
  }
  function allow(user: string) {
    control.setUser({ id: user, label: user, enabled: true });
  }
  return { dir, root, sent, feishu, store, cfg, control, message, send, allow };
}
