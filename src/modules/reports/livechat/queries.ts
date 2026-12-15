import { readFileSync } from 'node:fs';

export interface ReportQueries {
  org: string;
  conversations: string;
  messages: string;
}

const REQUIRED: Record<keyof ReportQueries, readonly string[]> = {
  org: ['orgCode'],
  conversations: ['org', 'start', 'end'],
  messages: ['org', 'start', 'end', 'ids'],
};

function validate(template: unknown, name: keyof ReportQueries): string {
  if (typeof template !== 'string' || !template.trim())
    throw new Error(`日报查询模板 ${name} 必须是非空字符串。`);
  const keys = new Set([...template.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]!));
  for (const key of REQUIRED[name]) {
    if (!keys.has(key)) throw new Error(`日报查询模板 ${name} 缺少占位符 {{${key}}}。`);
  }
  for (const key of keys) {
    if (!REQUIRED[name].includes(key)) throw new Error(`日报查询模板 ${name} 含未知占位符 {{${key}}}。`);
  }
  return template.trim();
}

export function loadReportQueries(path: string): ReportQueries | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('日报查询模板文件不可读。');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('日报查询模板必须是合法 JSON。');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('日报查询模板必须是以 org、conversations、messages 为键的对象。');
  const row = raw as Record<string, unknown>;
  return {
    org: validate(row.org, 'org'),
    conversations: validate(row.conversations, 'conversations'),
    messages: validate(row.messages, 'messages'),
  };
}

export function renderReportQuery(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`日报查询模板缺少参数 ${key}。`);
    return value;
  });
}
