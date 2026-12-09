import type { Incoming, ModelConfig, RunPi, ToolCall } from './contracts.ts';
export interface Evidence {
  text: string;
  images: { mimeType: string; data: string }[];
}
export interface MediaPort {
  listen(signal: AbortSignal, receive: (m: Incoming) => void, state: (s: string) => void): Promise<void>;
  evidence(message: Incoming, signal: AbortSignal): Promise<Evidence>;
  card(message: Incoming, id: string, summary: string, signal: AbortSignal): Promise<void>;
  progress?(message: Incoming, jobId: number, summary: string, signal: AbortSignal): Promise<void>;
}
export interface RepoTarget {
  repo: string;
  ref: string;
}
export interface WorkflowPort {
  run(target: RepoTarget, id: string, patch: string, signal: AbortSignal): Promise<string>;
}
export interface ResearchContext {
  message: Incoming;
  original: Incoming;
  signal: AbortSignal;
  config: ModelConfig;
  zone: string;
  projects: { folder: string; label: string; external: number }[];
  runPi: RunPi;
  tool: ToolCall;
  media: MediaPort;
  reply(text: string, privateSuffix?: string): Promise<void>;
  card(id: string, text: string): Promise<void>;
  guard(): void;
}
export interface ResearchPort {
  fix(ctx: ResearchContext): Promise<void>;
  invalidate(user?: string): void;
  close(): void;
}
export interface KnowledgePort {
  lookup(
    query: string,
    permitted: string[]
  ): { text: string; sources: string[]; files?: { project: string; path: string }[] };
  footers(ids: string[], permitted: string[]): { publicText: string; privateText: string };
}
