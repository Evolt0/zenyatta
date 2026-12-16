import type { GroupPolicy } from './access-contracts.ts';
import type { FeishuDocumentSearch, FeishuTaskList, FeishuTaskUpdate, FeishuTaskWriteReceipt } from './feishu.ts';

export type Args = Record<string, unknown>;
export type ToolName =
  | 'list_projects'
  | 'list_files'
  | 'read_file'
  | 'search_files'
  | 'find_docs'
  | 'search_docs'
  | 'agenda'
  | 'read_doc'
  | 'list_tasks'
  | 'propose_task'
  | 'observability'
  | 'holo'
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
  thread?: boolean;
  imageKey?: string;
  fixAction?: { id: string; confirm: boolean };
}
export interface TaskSpec {
  title: string;
  due: string;
  source: string;
}
export type WorkState = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'timed_out' | 'unknown';
export interface WorkJob {
  id: string;
  owner: string;
  project: string;
  agent: 'omp' | 'agy';
  state: WorkState;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  code?: number;
  durationMs?: number;
  summary: string;
}
export interface WorkLog {
  id: string;
  offset: number;
  next: number;
  total: number;
  output: string;
  truncated: boolean;
}
export interface HostAgentClient {
  readonly enabled: boolean;
  create(input: { owner: string; agent: 'omp' | 'agy'; project: string; prompt: string }, signal: AbortSignal): Promise<WorkJob>;
  list(owner?: string, signal?: AbortSignal): Promise<WorkJob[]>;
  get(id: string, owner?: string, signal?: AbortSignal): Promise<WorkJob>;
  logs(id: string, offset: number, limit: number, owner?: string, signal?: AbortSignal): Promise<WorkLog>;
  cancel(id: string, owner?: string, signal?: AbortSignal): Promise<WorkJob>;
}
export type ReplyMode = 'auto' | 'card' | 'markdown';
export interface FeishuPort {
  listen(signal: AbortSignal, receive: (m: Incoming) => void, state: (s: string) => void): Promise<void>;
  reply(m: Incoming, text: string, signal: AbortSignal, mode?: ReplyMode): Promise<void>;
  pending?(m: Incoming, signal: AbortSignal): Promise<string>;
  patch?(messageId: string, text: string, signal: AbortSignal, mode?: ReplyMode): Promise<string | void>;
  agenda(user: string, start: string, end: string, signal: AbortSignal): Promise<string>;
  document(user: string, url: string, signal: AbortSignal): Promise<string>;
  searchDocuments?(user: string, query: string, signal: AbortSignal): Promise<FeishuDocumentSearch>;
  listTasks?(user: string, options: { query?: string; dueEnd?: string; pageToken?: string }, signal: AbortSignal): Promise<FeishuTaskList>;
  updateTask?(user: string, guid: string, fields: FeishuTaskUpdate, signal: AbortSignal): Promise<FeishuTaskWriteReceipt>;
  completeTask?(user: string, guid: string, signal: AbortSignal): Promise<FeishuTaskWriteReceipt>;
  sendPrivateMessage?(user: string, chat: string, text: string, key: string, signal: AbortSignal): Promise<string>;
  createTask(user: string, spec: TaskSpec, key: string, signal: AbortSignal): Promise<string>;
  chatName?(chat: string, signal: AbortSignal): Promise<string | undefined>;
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
  // Group turns only: enabled projects, readable by every member of an allowed group.
  projects?: { folder: string; label: string }[];
  // Observability service allowlist from configuration; never hardcode deployment names.
  services?: string[];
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
export interface ReportTaskView {
  enabled: boolean;
  time: string;
  chat: string;
  org: string;
  days: number;
  runSeq: number;
  stopSeq: number;
  lastRun: number;
  lastStatus: string;
  lastReport: string;
  heartbeat: number;
}
export interface BriefingSubscription {
  user: string;
  chat: string;
  time: string;
  enabled: boolean;
  lastSent: string;
  lastStatus: string;
}
export interface SessionView {
  user: string;
  chat: string;
  time: number;
}
export interface GroupSessionView {
  chat: string;
  name: string;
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
  groupSessions: GroupSessionView[];
  // Current live-feed tail; history already covers everything at or below it.
  feedSeq: number;
}
export interface AdminPort {
  chat: ChatAdminPort;
  schedules: ScheduleAdminPort;
  workspace: WorkspaceAdminPort;
  audit(action: string, target: string): void;
}
export interface ChatAdminPort {
  snapshot(): Promise<Snapshot>;
  setUser(rule: UserRule): void;
  removeUser(id: string): void;
  setProject(rule: ProjectRule): Promise<void>;
  removeProject(folder: string): void;
  setGroupPolicy(policy: unknown): void;
  stop(): void;
  resume(): void;
  // Empty user watches or reads the whole chat (group conversations).
  watch(user: string, chat: string, after: number, emit: (e: LiveEvent) => void): () => void;
  history(user: string, chat: string, before: number, limit: number): LiveEvent[];
  stopSession(user: string, chat: string): number;
}
export interface WorkspaceAdminPort {
  hostAgentUsers(): string[];
  setHostAgentUsers(users: string[]): string[];
  hostAgentEnabled(): boolean;
  workJobs(): Promise<WorkJob[]>;
  workLogs(id: string, offset: number, limit: number): Promise<WorkLog>;
  cancelWork(id: string): Promise<WorkJob>;
}
export interface ScheduleAdminPort {
  auditTask(): AuditTaskView;
  setAuditTask(input: { enabled: boolean; time: string; chat: string }): AuditTaskView;
  requestAuditRun(): AuditTaskView;
  stopAuditTask(): AuditTaskView;
  reportTask(): ReportTaskView;
  setReportTask(input: { enabled: boolean; time: string; chat: string; org: string; days: number }): ReportTaskView;
  requestReportRun(): ReportTaskView;
  stopReportTask(): ReportTaskView;
  reportFile(org: string, date: string): string | undefined;
}
