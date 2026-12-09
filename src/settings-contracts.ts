import type { ModelConfig } from './contracts.ts';
import type { FeishuConfig } from './feishu.ts';
import type { DirectoryQuery, DirectoryPage } from './access-contracts.ts';

export class SettingsError extends Error {
  readonly status: number;
  constructor(status: number, safeMessage: string) {
    super(safeMessage);
    this.status = status;
  }
}
export interface ModelDraft {
  model: string;
  baseUrl: string;
  local: boolean;
  apiKey?: string;
}
export interface ModelView {
  model: string;
  baseUrl: string;
  local: boolean;
  hasApiKey: boolean;
}
export type Capability = 'calendar' | 'doc' | 'task';
export interface BotDraft {
  appId: string;
  appSecret?: string;
}
export type UserAuthorizationStatus = 'unbound' | 'valid' | 'expired' | 'identity_mismatch' | 'token_invalid' | 'unavailable';
export interface UserAuthorizationView {
  id: string;
  label: string;
  bound: boolean;
  status: UserAuthorizationStatus;
  scopes: string[];
  tokenStatus?: string;
  verified: boolean;
}
export interface BotView {
  appId: string;
  hasAppSecret: boolean;
  bound: boolean;
  users: UserAuthorizationView[];
}
export interface Authorization {
  id: string;
  user: string;
  state: 'starting' | 'waiting' | 'bound' | 'failed' | 'cancelled';
  expiresAt: number;
  url?: string;
  message?: string;
}
export interface SettingsView {
  model: ModelView;
  feishu: BotView;
}
export interface Models {
  readonly current: ModelConfig;
  view(): ModelView;
  resolve(draft: ModelDraft): ModelConfig;
  save(config: ModelConfig): void;
  test(config: ModelConfig, signal: AbortSignal): Promise<number>;
}
export interface BotSettings {
  readonly current: FeishuConfig;
  view(users: { id: string; label: string }[]): Promise<BotView>;
  install(draft: BotDraft, signal: AbortSignal, beforeCommit: (tenant: string) => void): Promise<void>;
  verify(signal: AbortSignal): Promise<void>;
  authorize(
    user: string,
    scopes: Capability[],
    signal: AbortSignal,
    show: (url: string) => void,
    beforeCommit: () => void
  ): Promise<void>;
  verifyUser(user: string, signal: AbortSignal): Promise<void>;
  scopes(user: string, signal: AbortSignal): Promise<UserAuthorizationView>;
  revoke(user: string, signal: AbortSignal): Promise<{ loggedOut: boolean; upstreamConfirmed: false }>;
}
export interface ConsoleSettings {
  view(): Promise<SettingsView>;
  directory(query: DirectoryQuery, signal: AbortSignal): Promise<DirectoryPage>;
  saveModel(input: ModelDraft, signal: AbortSignal): Promise<void>;
  testModel(input: ModelDraft, signal: AbortSignal): Promise<number>;
  saveBot(input: BotDraft, signal: AbortSignal): Promise<void>;
  testBot(signal: AbortSignal): Promise<void>;
  startAuthorization(owner: string, user: string, scopes: Capability[], signal: AbortSignal): Authorization;
  authorization(owner: string): Authorization | null;
  cancelAuthorization(owner: string, id: string): void;
  verifyUser(user: string, signal: AbortSignal): Promise<void>;
  revokeUser(user: string, signal: AbortSignal): Promise<{ loggedOut: boolean; upstreamConfirmed: false }>;
  endSession(owner: string): void;
}
