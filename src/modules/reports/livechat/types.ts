export interface ReportWindow {
  start: number;
  end: number;
  zone: string;
  zoneLabel: string;
}
export interface LiveChatReport {
  html: string;
  summary: string;
  conversations: number;
  messages: number;
}

export interface Conversation {
  id: string | number;
  channel: string;
  state: string;
  started: Date;
  closed: Date | null;
  agent_at: Date | null;
}
export interface Message {
  conversation: string | number;
  sender: string;
  kind: string;
  content: string;
  sent_at: Date;
}

export interface Evidence {
  id: string;
  source: string;
  detail: string;
}
export interface Finding {
  area: 'flow' | 'ai';
  title: string;
  metric: string;
  action: string;
  evidence: Evidence[];
  sessions: number;
}

export interface Distribution {
  median: number;
  p90: number;
  samples: number;
}

export interface ReportAnalysis {
  conversations: number;
  messages: number;
  issues: Finding[];
  covered: number;
  affected: number;
  customers: number;
  bots: number;
  agents: number;
  valid: number;
  withVisitorText: number;
  replied: number;
  demandReplied: number;
  visitorSessions: number;
  recovered: number;
  thanked: number;
  assisted: number;
  demand: Map<string, number>;
  firstSeconds: Distribution | undefined;
  turnSeconds: Distribution | undefined;
  replyLengths: Distribution | undefined;
  channels: Map<string, number>;
  hours: Map<string, number>;
}
