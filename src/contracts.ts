import type { GroupPolicy } from './access-contracts.ts';

export type Args = Record<string, unknown>;
export type ToolName =
  | 'list_projects'
  | 'list_files'
  | 'read_file'
  | 'search_files'
  | 'find_docs'
  | 'agenda'
  | 'read_doc'
  | 'propose_task'
  | 'observability'
  | 'submit_patch';
export type Role = 'user' | 'assistant';
export interface ChatLine {
  role: Role;
  text: string;
}
export interface Incoming {
  id: string;
  tenant: string;
  user: string;
  chat: string;
  text: string;
  time: number;
  direct: boolean;
  human: boolean;
  mentioned?: boolean;
  parent?: string;
  imageKey?: string;
  fixAction?: { id: string; confirm: boolean };
}
export interface TaskSpec {
  title: string;
  due: string;
  source: string;
}
export interface FeishuPort {
  listen(signal: AbortSignal, receive: (m: Incoming) => void, state: (s: string) => void): Promise<void>;
  reply(m: Incoming, text: string, signal: AbortSignal): Promise<void>;
  agenda(user: string, start: string, end: string, signal: AbortSignal): Promise<string>;
  document(user: string, url: string, signal: AbortSignal): Promise<string>;
  createTask(user: string, spec: TaskSpec, key: string, signal: AbortSignal): Promise<string>;
  react?(messageId: string, emoji: 'Get' | 'DONE', signal: AbortSignal): Promise<string>;
  unreact?(messageId: string, reactionId: string, signal: AbortSignal): Promise<void>;
}
export interface ModelConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
  local: boolean;
}
export interface Turn {
  history: ChatLine[];
  message: string;
  zone: string;
  context: string;
  purpose?: 'ask' | 'triage' | 'patch' | 'group';
  images?: { mimeType: string; data: string }[];
}
export type ToolCall = (name: ToolName, args: Args, signal: AbortSignal) => Promise<string>;
export type RunPi = (config: ModelConfig, turn: Turn, signal: AbortSignal, call: ToolCall) => Promise<string>;
export interface UserRule {
  id: string;
  label: string;
  enabled: boolean;
}
export interface ProjectRule {
  folder: string;
  label: string;
  enabled: boolean;
  external: boolean;
  users: string[];
}
export interface AuditTaskView {
  enabled: boolean;
  time: string;
  chat: string;
  runSeq: number;
  stopSeq: number;
  lastRun: number;
  lastStatus: string;
  lastReport: string;
  heartbeat: number;
}
export interface SessionView {
  user: string;
  chat: string;
  time: number;
}
export interface LiveEvent {
  seq: number;
  time: number;
  user: string;
  chat: string;
  kind: 'user' | 'generating' | 'sent' | 'failed' | 'gap';
  text: string;
}
export interface Snapshot {
  mode: 'stopped' | 'stopping' | 'running';
  active: number;
  connector: string;
  model: string;
  users: UserRule[];
  projects: ProjectRule[];
  candidates: string[];
  blockedMounts: string[];
  groupPolicy: GroupPolicy;
  sessions: SessionView[];
}
export interface AdminPort {
  snapshot(): Promise<Snapshot>;
  setUser(rule: UserRule): void;
  removeUser(id: string): void;
  setProject(rule: ProjectRule): Promise<void>;
  removeProject(folder: string): void;
  setGroupPolicy(policy: unknown): void;  hostAgentUsers(): string[];
  setHostAgentUsers(users: string[]): string[];
  hostAgentEnabled(): boolean;

  auditTask(): AuditTaskView;
  setAuditTask(input: { enabled: boolean; time: string; chat: string }): AuditTaskView;
  requestAuditRun(): AuditTaskView;
  stopAuditTask(): AuditTaskView;
  stop(): void;
  resume(): void;
  watch(user: string, chat: string, after: number, emit: (e: LiveEvent) => void): () => void;
  history(user: string, chat: string, before: number, limit: number): LiveEvent[];
  audit(action: string, target: string): void;
}
