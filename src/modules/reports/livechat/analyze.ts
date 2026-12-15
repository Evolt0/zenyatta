import type { Conversation, Distribution, Evidence, Finding, Message, ReportAnalysis } from './types.ts';
import {
  ceiling, fallback, fallbackReply, handoff, longReply, mismatch, thanks, topics, uncertain, updateObstacles,
  type Obstacle,
} from './rules.ts';

function messageText(m: Message) {
  if (m.kind !== 'text' || !m.content) return '';
  try {
    const parsed = JSON.parse(m.content);
    if (typeof parsed === 'string') return parsed.trim();
    return typeof parsed?.text === 'string' ? parsed.text.trim() : '';
  } catch {
    return m.content.trim();
  }
}

function distribution(values: number[]): Distribution | undefined {
  if (!values.length) return;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  return { median, p90: values[Math.ceil(values.length * 0.9) - 1], samples: values.length };
}

export function analyze(convs: readonly Conversation[], messages: readonly Message[], zone: string, end: number): ReportAnalysis {
  const byConv = new Map<string, Message[]>();
  for (const m of messages) {
    const id = String(m.conversation);
    const list = byConv.get(id);
    if (list) list.push(m);
    else byConv.set(id, [m]);
  }
  const findings = new Map<string, Finding>();
  const affected = new Set<string>();
  const limits = new Map<string, Set<string>>();
  let customers = 0, bots = 0, agents = 0, covered = 0, long = 0, failures = 0;
  const demand = new Map<string, number>();
  const firstSeconds: number[] = [], turnSeconds: number[] = [], replyLengths: number[] = [];
  let valid = 0, withVisitorText = 0, replied = 0, visitorSessions = 0, demandReplied = 0;
  let recovered = 0, thanked = 0, assisted = 0;
  for (const c of convs) {
    const id = String(c.id);
    const ms = byConv.get(id);
    if (!ms) continue;
    const seen = new Set<string>();
    // Count each affected conversation once per issue, even after repeated retries.
    function flag(area: Finding['area'], title: string, action: string, source: string, detail: string) {
      if (seen.has(title)) return;
      seen.add(title);
      affected.add(id);
      const existing = findings.get(title);
      if (existing) existing.sessions++;
      else findings.set(title, { area, title, metric: '', action, evidence: [{ id, source, detail }], sessions: 1 });
    }
    const interests = new Set<string>();
    const pending = new Map<Obstacle, string>();
    const resolved = new Set<Obstacle>();
    let hasText = false, visitorText = false, gratitude = false;
    let requested = '', requestedAt = 0, agentAnswered = false;
    let hasVisitor = false, answered = false, answeredDemand = false;
    let waitingSince: number | undefined;
    for (const m of ms) {
      const text = messageText(m);
      const at = new Date(m.sent_at).getTime();
      const human = m.sender === 'agent' || m.sender === 'human';
      if (human) {
        agents++;
        if (requested) agentAnswered = true;
      }
      // A burst of visitor messages is a single waiting period. An initial
      // bot greeting before the first customer message is not a response.
      if ((human || m.sender === 'bot') && waitingSince !== undefined && at >= waitingSince) {
        const seconds = (at - waitingSince) / 1000;
        if (!answered) firstSeconds.push(seconds);
        turnSeconds.push(seconds);
        answered = true;
        if (interests.size) answeredDemand = true;
        waitingSince = undefined;
      }
      if (m.sender === 'visitor') {
        customers++;
        hasVisitor = true;
        waitingSince ??= at;
        if (!text) continue;
        hasText = visitorText = true;
        gratitude ||= thanks.test(text);
        for (const [topic, pattern] of topics) {
          if (!interests.has(topic) && pattern.test(text)) interests.add(topic);
        }
        const request = handoff.exec(text);
        if (request) {
          requested = request[0];
          requestedAt = at;
          agentAnswered = false;
        }
        updateObstacles(text, pending, resolved);
        continue;
      }
      if (m.sender === 'bot') {
        bots++;
        if (text) {
          hasText = true;
          replyLengths.push(text.length);
          const denied = mismatch.exec(text);
          if (denied) flag('flow', 'AI 提示额度或期限超出范围', '核对适用的额度和期限，在申请入口列明范围。', 'AI', denied[0]);
          const failure = fallback.exec(text);
          if (failure) {
            failures++;
            flag('ai', fallbackReply, '检查失败轮次的服务日志，为异常回复提供本地语言重试指引。', 'AI', failure[0]);
          }
          const doubt = uncertain.exec(text);
          if (doubt) flag('ai', 'AI 表示不确定或无法确认', '复核对应问答，区分缺少产品资料与无法确认个人信息。', 'AI', doubt[0]);
          if (text.length > 800) {
            long++;
            flag('ai', longReply, '抽查长回复，优先给出当前步骤，按需补充说明。', 'AI', `单条回复 ${text.length} 字符`);
          }
          const max = ceiling.exec(text.replaceAll('**', ''))?.[1];
          if (max) {
            const value = max.replace(/[.,]/g, '');
            if (!limits.has(value)) limits.set(value, new Set());
            limits.get(value)!.add(id);
          }
        }
      }
    }
    if (hasText) covered++;
    if (visitorText) withVisitorText++;
    if (hasVisitor) visitorSessions++;
    if (answered) replied++;
    if (answeredDemand) demandReplied++;
    if (gratitude) thanked++;
    if (interests.size) valid++;
    for (const topic of interests) demand.set(topic, (demand.get(topic) ?? 0) + 1);
    if (resolved.size) recovered++;
    for (const [rule, detail] of pending) flag('flow', rule.title, rule.action, '客户', detail);
    const agentAt = c.agent_at && new Date(c.agent_at).getTime();
    if (requested && (agentAnswered || (agentAt && agentAt >= requestedAt && agentAt < end))) assisted++;
    else if (requested && c.state === 'closed' && (!c.closed || new Date(c.closed).getTime() < end)) {
      flag('flow', '请求人工后未见人工回复', '核对已关闭会话的转接记录和人工接待时间。', '客户', requested);
    }
  }
  if (limits.size > 1) {
    const sessions = new Set<string>();
    const evidence: Evidence[] = [];
    for (const [amount, ids] of limits) {
      for (const id of ids) { sessions.add(id); affected.add(id); }
      if (evidence.length < 3) evidence.push({ id: ids.values().next().value!, source: 'AI', detail: `上限 ${amount} · ${ids.size} 个会话` });
    }
    const title = '额度上限表述有差异，待核对';
    findings.set(title, { area: 'ai', title, metric: `${limits.size} 种上限`, sessions: sessions.size, evidence,
      action: '先核对产品、币种和生效日期是否相同，再判断是否需要统一回复。' });
  }
  const issues = [...findings.values()].sort((a, b) => b.sessions - a.sessions);
  for (const item of issues) {
    if (item.title === fallbackReply) item.metric = `${failures} 条回复`;
    if (item.title === longReply) item.metric = `${long}/${replyLengths.length} 条文本回复`;
    item.metric ||= `${item.sessions} 个会话`;
  }
  const channels = new Map<string, number>(), hours = new Map<string, number>();
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone: zone, month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  for (const c of convs) {
    const channel = c.channel === 'web' ? 'Web' : c.channel === 'waba' ? 'WhatsApp' : c.channel;
    channels.set(channel, (channels.get(channel) ?? 0) + 1);
    const hour = clock.format(new Date(c.started));
    hours.set(hour, (hours.get(hour) ?? 0) + 1);
  }
  return {
    conversations: convs.length, messages: messages.length,
    issues, covered, affected: affected.size, customers, bots, agents, channels, hours,
    valid, withVisitorText, demand, visitorSessions, replied, demandReplied, recovered, thanked, assisted,
    firstSeconds: distribution(firstSeconds), turnSeconds: distribution(turnSeconds), replyLengths: distribution(replyLengths),
  };
}
