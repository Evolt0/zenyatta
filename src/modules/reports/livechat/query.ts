import type { HoloClient } from '../../../integrations/hologres.ts';
import type { Conversation, Message, ReportWindow } from './types.ts';
import { renderReportQuery, type ReportQueries } from './queries.ts';

export type ReportReader = Pick<HoloClient, 'queryRaw'>;

export async function queryReport(
  holo: ReportReader,
  queries: ReportQueries,
  orgCode: string,
  window: ReportWindow,
  signal: AbortSignal
) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgCode)) throw new Error('机构代码无效。');
  const orgs = await holo.queryRaw(renderReportQuery(queries.org, { orgCode }), signal);
  if (!orgs.length) throw new Error(`未找到机构 ${orgCode}。`);
  const org = String(orgs[0].code);
  if (orgs.length !== 1 || !/^[A-Za-z0-9_-]{1,64}$/.test(org)) throw new Error('无法唯一确定机构代码。');
  const orgName = String(orgs[0].name || orgCode);
  const zone = String(orgs[0].zone || window.zone || 'UTC');
  const start = new Date(window.start).toISOString(), end = new Date(window.end).toISOString();
  const convs = await holo.queryRaw(
    renderReportQuery(queries.conversations, { org, start, end }), signal
  ) as unknown as Conversation[];
  let messages: Message[] = [];
  if (convs.length) {
    const ids = convs.map(c => String(c.id));
    if (ids.some(id => !/^\d+$/.test(id))) throw new Error('报表会话标识无效。');
    // An active chat can still be in the live table. Include both sources without
    // counting an identical message twice during archival. Bound both by the trigger.
    messages = await holo.queryRaw(
      renderReportQuery(queries.messages, { org, start, end, ids: ids.join(',') }), signal, 60_000
    ) as unknown as Message[];
  }
  return { orgName, zone, convs, messages };
}
