import { randomUUID } from 'node:crypto';
import { Control, type ControlSetup } from './control.ts';
import { makeFeishu } from './feishu.ts';
import { makeMedia } from './feishu-media.ts';
import { queryDirectory } from './directory.ts';
import type { DirectoryQuery } from './access-contracts.ts';
import {
  SettingsError,
  type Authorization,
  type BotDraft,
  type BotSettings,
  type Capability,
  type ConsoleSettings,
  type ModelDraft,
  type Models,
} from './settings-contracts.ts';

const authLifetime = 12 * 60_000;
interface Job {
  view: Authorization;
  abort: AbortController;
}

/** Model and CLI objects on this setup are shared by ingress and Conversations. */
export class Settings implements ConsoleSettings {
  private sessions = new Map<string, Job>();
  private control: Control;
  private setup: ControlSetup;
  private models: Models;
  private bots: BotSettings;
  constructor(control: Control, setup: ControlSetup, models: Models, bots: BotSettings) {
    this.control = control;
    this.setup = setup;
    this.models = models;
    this.bots = bots;
  }
  async view() {
    const users = this.setup.store.users().filter((u) => u.enabled);
    return { model: this.models.view(), feishu: await this.bots.view(users) };
  }
  async directory(query: DirectoryQuery, signal: AbortSignal) {
    const cfg = this.bots.current;
    if (!cfg.tenant || !(await this.bots.view([])).bound)
      throw new SettingsError(409, '请先在系统设置中验证并保存飞书机器人。');
    const page = await queryDirectory(cfg, query, signal);
    signal.throwIfAborted();
    const current = this.bots.current;
    if (cfg.credentials !== current.credentials || cfg.tenant !== current.tenant)
      throw new SettingsError(409, '飞书配置已变更，请重新选择。');
    return page;
  }
  saveModel(input: ModelDraft, signal: AbortSignal) {
    return this.control.configure(signal, async () => {
      const next = this.models.resolve(input),
        old = this.models.current;
      // Never replay context collected for a private endpoint to a different model.
      if (old.model !== next.model || old.baseUrl !== next.baseUrl || old.local !== next.local)
        this.control.resetConfigurationContext();
      this.models.save(next);
      this.setup.model = this.models.current;
    });
  }
  testModel(input: ModelDraft, signal: AbortSignal) {
    return this.control.configure(signal, (s) => this.models.test(this.models.resolve(input), s));
  }
  async saveBot(input: BotDraft, signal: AbortSignal) {
    await this.control.configure(signal, async (s) => {
      await this.bots.install(input, s, (tenant) => {
        s.throwIfAborted();
        this.setup.store.pinBot(tenant, input.appId);
        this.control.resetConfigurationContext();
      });
      // Promotion is already durable. Complete the in-process swap even if the browser left afterward.
      const config = this.bots.current,
        feishu = makeFeishu(config);
      this.setup.tenant = config.tenant;
      this.setup.feishu = feishu;
      this.setup.media = makeMedia(config, feishu.botCall);
    });
    // The maintenance lock must be released before starting the new listeners.
    this.control.startIfEnabled();
  }
  testBot(signal: AbortSignal) {
    return this.control.configure(signal, (s) => this.bots.verify(s));
  }
  private requireUser(user: string) {
    if (!this.setup.store.allowed(user))
      throw new SettingsError(403, '只能为已启用的单聊用户绑定或核对个人授权。');
  }
  verifyUser(user: string, signal: AbortSignal) {
    return this.control.configure(
      signal,
      async (s) => {
        this.requireUser(user);
        await this.bots.verifyUser(user, s);
        s.throwIfAborted();
        this.requireUser(user);
      },
      user
    );
  }
  revokeUser(user: string, signal: AbortSignal) {
    this.requireUser(user);
    return this.control.configure(signal, async s => {
      this.requireUser(user);
      const receipt = await this.bots.revoke(user, s);
      s.throwIfAborted();
      this.requireUser(user);
      if (receipt.loggedOut) this.control.revokeUserContext(user);
      return receipt;
    }, user);
  }
  startAuthorization(
    owner: string,
    user: string,
    scopes: Capability[],
    sessionSignal: AbortSignal
  ): Authorization {
    this.requireUser(user);
    const abort = new AbortController(),
      timeout = AbortSignal.timeout(authLifetime);
    const parent = AbortSignal.any([sessionSignal, abort.signal, timeout]);
    const view: Authorization = {
      id: randomUUID(),
      user,
      state: 'starting',
      expiresAt: Date.now() + authLifetime,
    };
    const done = this.control.configure(
      parent,
      async (signal) => {
        const guard = () => {
          signal.throwIfAborted();
          this.requireUser(user);
        };
        const cancelled = () => {
          delete view.url;
          view.state = 'cancelled';
          view.message = timeout.aborted ? '授权已过期，请重新发起。' : '授权已取消。';
        };
        signal.addEventListener('abort', cancelled, { once: true });
        try {
          guard();
          await this.bots.authorize(
            user,
            scopes,
            signal,
            (url) => {
              guard();
              view.url = url;
              view.state = 'waiting';
            },
            guard
          );
          guard();
          view.state = 'bound';
          view.message = '实际飞书用户与租户已核验，个人绑定已启用。';
        } finally {
          signal.removeEventListener('abort', cancelled);
          delete view.url;
        }
      },
      user
    );
    this.sessions.set(owner, { view, abort });
    // This promise deliberately outlives the HTTP request, never the administrator's session.
    void done.catch((error: unknown) => {
      delete view.url;
      if (
        parent.aborted ||
        view.state === 'cancelled' ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        view.state = 'cancelled';
        view.message ??= '授权已取消或过期。';
      } else {
        view.state = 'failed';
        view.message = error instanceof SettingsError ? error.message : '未能验证个人身份，原绑定未被替换。';
      }
    });
    return { ...view };
  }
  authorization(owner: string): Authorization | null {
    const record = this.sessions.get(owner);
    if (!record) return null;
    if (!this.setup.store.allowed(record.view.user)) {
      this.endSession(owner);
      return null;
    }
    return { ...record.view };
  }
  cancelAuthorization(owner: string, id: string) {
    const record = this.sessions.get(owner);
    if (!record || record.view.id !== id) throw new SettingsError(404, '此管理会话没有这个授权请求。');
    if (record.view.state === 'starting' || record.view.state === 'waiting') {
      record.abort.abort();
      delete record.view.url;
      record.view.state = 'cancelled';
      record.view.message = '授权已取消。';
    }
  }
  endSession(owner: string) {
    this.sessions.get(owner)?.abort.abort();
    this.sessions.delete(owner);
  }
}
