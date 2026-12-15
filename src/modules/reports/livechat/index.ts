import { analyze } from './analyze.ts';
import { queryReport, type ReportReader } from './query.ts';
import { renderReport } from './render.ts';
import type { ReportQueries } from './queries.ts';
import type { LiveChatReport, ReportWindow } from './types.ts';

export type { LiveChatReport, ReportWindow } from './types.ts';

export async function buildLiveChatReport(
  holo: ReportReader,
  queries: ReportQueries,
  orgCode: string,
  window: ReportWindow,
  signal: AbortSignal
): Promise<LiveChatReport> {
  const { orgName, zone, convs, messages } = await queryReport(holo, queries, orgCode, window, signal);
  return renderReport(orgName, window, zone, analyze(convs, messages, zone, window.end));
}
