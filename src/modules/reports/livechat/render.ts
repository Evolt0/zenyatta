import { readFileSync } from 'node:fs';
import type { LiveChatReport, ReportAnalysis, ReportWindow } from './types.ts';

export function renderReport(orgName: string, window: ReportWindow, zone: string, analysis: ReportAnalysis): LiveChatReport {
  const label = zone === 'America/Bogota' ? 'COT' : zone === window.zone ? window.zoneLabel : zone;
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' });
  const period = `${clock.format(window.start)} — ${clock.format(window.end)} ${label}`;
  const { conversations, messages, covered, issues, affected, customers, bots, agents, valid, withVisitorText } = analysis;
  const counts = [];
  if (messages) counts.push(`消息 ${messages}`);
  if (customers) counts.push(`客户 ${customers}`);
  if (bots) counts.push(`AI ${bots}`);
  if (agents) counts.push(`人工 ${agents}`);
  const volume = `新增会话 ${conversations} 个`;
  const headline = !conversations ? '本期没有新增会话。'
    : !covered ? `${volume}，没有可分析的会话文本，无法判断。`
    : `${volume}，有效咨询 ${valid} 个`;
  const followUp = !covered ? '' : issues.length ? `待跟进：${affected} 个会话涉及 ${issues.length} 类问题` : '本期未发现符合规则的待跟进问题。';
  const missing = conversations - covered;
  const coverage = covered && missing ? `${missing} 个会话缺少可分析的文本，未参与判断。` : '';
  const other = withVisitorText - valid, missingVisitor = conversations - withVisitorText;
  const qualification = covered ? [
    `有效咨询占全部会话的 ${Math.round(100 * valid / conversations)}%`,
    other ? `未识别需求 ${other} 个` : '', missingVisitor ? `无客户文本 ${missingVisitor} 个` : '',
  ].filter(Boolean).join(' · ') : '';
  const ranked = [...analysis.demand].sort((a, b) => b[1] - a[1]);
  const topDemand = ranked.length ? `主要需求：${ranked.slice(0, 3).map(([name, n]) => `${name} ${n} 个`).join('；')}` : '';
  const service = serviceMetrics(analysis);
  const channels = [...analysis.channels].map(([channel, count]) => `${channel} ${count}`).join(' · ');
  const summary = [
    `# ${orgName} · LiveChat 运营日报`, `窗口：${period}`, headline, counts.join(' · '), channels,
    qualification, coverage, topDemand,
    ...service.map(group => group.join(' · ')), followUp,
    ...issues.map(item => `- ${item.title}：${item.metric}`),
  ].filter(Boolean).join('\n');
  const html = renderTemplate(orgName, period, analysis, {
    counts: counts.join(' · '), headline, qualification, coverage, topDemand, followUp, ranked, service,
  });
  return { html, summary, conversations, messages };
}

function serviceMetrics(data: ReportAnalysis) {
  const groups: string[][] = [];
  if (data.visitorSessions) {
    const replies = [`客户发消息后收到回复 ${data.replied}/${data.visitorSessions} 个会话`];
    if (data.valid) replies.push(`提出明确需求后收到回复 ${data.demandReplied}/${data.valid} 个会话`);
    groups.push(replies);
  }
  for (const [label, stats, unit] of [
    ['首次响应', data.firstSeconds, '秒'], ['逐轮响应', data.turnSeconds, '秒'], ['AI 文本长度', data.replyLengths, '字符'],
  ] as const) {
    if (!stats) continue;
    const { median, p90, samples } = stats;
    groups.push([`${label}中位数 ${Number(median.toFixed(1))} ${unit}`, `P90 ${Number(p90.toFixed(1))} ${unit}`, `样本 ${samples}`]);
  }
  const outcomes = [];
  if (data.recovered) outcomes.push(`客户确认恢复 ${data.recovered} 个会话`);
  if (data.assisted) outcomes.push(`请求人工后收到人工回复 ${data.assisted} 个会话`);
  if (data.thanked) outcomes.push(`客户表达感谢 ${data.thanked} 个会话`);
  if (outcomes.length) groups.push(outcomes);
  return groups;
}

function escape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function renderTemplate(org: string, period: string, data: ReportAnalysis, view: {
  counts: string; headline: string; qualification: string; coverage: string; topDemand: string; followUp: string;
  ranked: [string, number][]; service: string[][];
}) {
  const { issues, affected, channels, hours } = data;
  const { counts, headline, qualification, coverage, topDemand, followUp, ranked, service } = view;
  const chapters: { id: string; name: string; en: string; content: string }[] = [];
  const links = issues.map((item, i) => `<a class="signal" href="#case-${i}"><span>${item.title}</span><b>${item.metric}</b></a>`).join('');
  chapters.push({ id: 'overview', name: '总览', en: 'Overview', content:
    `<h1>${headline}</h1>` + [counts, qualification, topDemand].filter(Boolean).map(line => `<p>${line}</p>`).join('') +
    (coverage ? `<p class="warning">${coverage}</p>` : '') +
    (followUp ? `<div class="follow-up">${followUp}</div>${links}` : '') });
  if (hours.size) {
    const peak = Math.max(...hours.values());
    const bars = [...hours].reverse().map(([time, count]) => `<li title="${escape(time)} · ${count} 个会话" style="--share:${count / peak}"><b>${count}</b><small>${escape(time)}</small></li>`).join('');
    const split = [...channels].map(([channel, count]) => `<span>${escape(channel)} <b>${count}</b></span>`).join('');
    chapters.push({ id: 'distribution', name: '进线分布', en: 'Distribution', content:
      `<h2>客户从哪里来？</h2><div class="split">${split}</div><p>按全部新增会话的创建时间统计，仅列有进线的时段。</p><ul class="bars">${bars}</ul>` });
  }
  if (ranked.length) {
    const rows = ranked.map(([name, n]) => `<div class="row"><span>${name}</span><i style="--share:${n / data.valid}"></i><b>${n} 个 · ${Math.round(100 * n / data.valid)}%</b></div>`).join('');
    chapters.push({ id: 'demand', name: '客户需求', en: 'Demand', content:
      `<h2>客户在问什么？</h2><p>以客户文本识别出明确主题的会话为有效咨询，含已解决的咨询。占比按 ${data.valid} 个有效咨询计算，同一会话可涉及多个主题。</p>${rows}` });
  }
  if (service.length) {
    const metrics = service.map(([main, ...notes]) => `<article><h3>${main}</h3>${notes.map(note => `<p>${note}</p>`).join('')}</article>`).join('');
    chapters.push({ id: 'service', name: '服务表现', en: 'Service', content:
      `<h2>客户得到了怎样的回应？</h2><div class="cards">${metrics}</div>` +
      '<p>连续发言按一轮计算，从首条客户消息到下一条 AI 或人工回复计时。响应时间只统计已回复的轮次。客户致谢、收到回复和会话关闭都不代表问题已解决。</p>' });
  }
  if (issues.length) {
    for (const area of ['flow', 'ai'] as const) {
      const matches = issues.filter(item => item.area === area);
      if (!matches.length) continue;
      const list = matches.map(item => `<div class="row"><span>${item.title}</span><i style="--share:${item.sessions / affected}"></i><b>${item.sessions} 个会话</b></div>`).join('');
      chapters.push({ id: area, name: area === 'flow' ? '客户卡点' : 'AI 回复', en: area === 'flow' ? 'Friction' : 'Quality', content:
        `<h2>${area === 'flow' ? '客户遇到的困难' : '需要复核的 AI 回复'}</h2><p>每项按会话去重，一个会话可能命中多项。</p>${list}` });
    }
    const cases = issues.map((item, i) => `<article id="case-${i}"><h3>${item.title}</h3>` + item.evidence.map(e =>
      `<p>会话 #${e.id} · ${e.source}</p><blockquote>${escape(e.detail.replace(/\s+/g, ' ').replace(/\S+@\S+|\d{7,}/g, '***'))}</blockquote>`).join('') + '</article>').join('');
    chapters.push({ id: 'cases', name: '会话证据', en: 'Evidence', content: `<h2>命中依据</h2><div class="cards">${cases}</div>` });
    const actions = issues.map((item, i) => `<article><a href="#case-${i}">${item.title} ↗</a><p>${item.action}</p></article>`).join('');
    chapters.push({ id: 'actions', name: '下一步', en: 'Action', content: `<h2>处理建议</h2><div class="cards">${actions}</div>` });
  }
  const nav = chapters.map((c, i) => `<a href="#${c.id}"><small>0${i + 1}</small><span>${c.name}<small>${c.en}</small></span></a>`).join('');
  const body = chapters.map((c, i) => `<section id="${c.id}"><div class="kicker">0${i + 1} / ${c.en}</div>${c.content}</section>`).join('');
  const fields: Record<string, string> = { org: escape(org), period: escape(period), nav: chapters.length > 1 ? `<nav>${nav}</nav>` : '', body };
  const template = readFileSync(new URL('../../../../web/reports/livechat-template.html', import.meta.url), 'utf8');
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => fields[key]);
}
