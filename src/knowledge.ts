import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { KnowledgePort } from './developer-contracts.ts';

type Entry = {
  id: string;
  project: string;
  title: string;
  url: string;
  kind: 'openapi' | 'design';
  description: string;
  file?: string;
  password?: string;
};
const catalogLimit = 1024 * 1024,
  resultLimit = 6;
const invalid = () => new Error('知识目录配置无效：请检查挂载文件、大小和条目格式。');
const fields = {
  id: true,
  project: true,
  title: true,
  url: true,
  kind: true,
  description: true,
  file: true,
  password: true,
};
function plain(v: unknown, max: number): v is string {
  return (
    typeof v === 'string' &&
    !!v &&
    v.length <= max &&
    v === v.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v)
  );
}
function validate(v: unknown): Entry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid();
  const e = v as Record<string, unknown>;
  if (
    Object.keys(e).some((k) => !Object.hasOwn(fields, k)) ||
    !plain(e.id, 64) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(e.id) ||
    !plain(e.project, 160) ||
    e.project.startsWith('.') ||
    /[\\/:]/.test(e.project) ||
    !plain(e.title, 160) ||
    !plain(e.description, 800) ||
    !plain(e.url, 2048) ||
    (e.kind !== 'openapi' && e.kind !== 'design') ||
    ('password' in e && (!plain(e.password, 64) || !/^[A-Za-z0-9_-]{4,64}$/.test(e.password)))
  )
    throw invalid();
  if (
    'file' in e &&
    (!plain(e.file, 500) || /[\\:]/.test(e.file) || e.file.split('/').some((p) => !p || p.startsWith('.')))
  )
    throw invalid();
  const url = new URL(e.url);
  // Never accept signed URLs, embedded credentials, query tokens or fragments into model-visible metadata.
  if (
    url.protocol !== 'https:' ||
    !/^https:\/\//.test(e.url) ||
    /[\s\\?#]/u.test(e.url) ||
    url.username ||
    url.password
  )
    throw invalid();
  return {
    id: e.id,
    project: e.project,
    title: e.title,
    description: e.description,
    url: url.href,
    kind: e.kind,
    ...(typeof e.file === 'string' ? { file: e.file } : {}),
    ...(typeof e.password === 'string' ? { password: e.password } : {}),
  };
}
function entries(path: string): Entry[] {
  if (path === '') return [];
  // Read at most the limit + 1 even if the operator replaces or grows the file during startup.
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size <= 0 || stat.size > catalogLimit) throw invalid();
      const buf = Buffer.alloc(stat.size + 1);
      let pos = 0,
        n: number;
      while (pos < buf.length && (n = readSync(fd, buf, pos, buf.length - pos, null)) > 0) pos += n;
      if (pos !== stat.size) throw invalid();
      const parsed: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, pos))
      );
      if (!Array.isArray(parsed) || parsed.length > 512) throw invalid();
      return parsed.map(validate);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalid();
  } // Parser and filesystem errors can contain secret values or paths.
}
function terms(query: string): Set<string> {
  const result = new Set<string>();
  for (const match of query.matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}._/-])+/gu)) {
    const word = match[0];
    if (/^\p{Script=Han}{2,}$/u.test(word)) {
      const chars = [...word];
      for (let i = 1; i < chars.length; i++) result.add(chars[i - 1]! + chars[i]!);
    } else result.add(word);
  }
  return result;
}
export function loadKnowledge(path: string): KnowledgePort {
  const catalog = entries(path);
  const byId = new Map(catalog.map((e) => [e.id, e]));
  if (byId.size !== catalog.length) throw invalid();
  const index = catalog.map((e) => ({
    e,
    title: e.title.toLowerCase(),
    corpus: [e.id, e.project, e.kind, e.title, e.description].join('\n').toLowerCase(),
  }));
  // Misplacing an access code in public metadata would defeat separation; fail closed even across records.
  const publicMetadata = catalog
    .map((e) => [e.id, e.project, e.kind, e.title, e.description, e.url, e.file ?? ''].join('\n'))
    .join('\n');
  if (catalog.some((e) => e.password && publicMetadata.includes(e.password))) throw invalid();
  return {
    lookup(query, permitted) {
      const allowed = new Set(permitted);
      const needles = terms(query.slice(0, 256).trim().toLowerCase());
      const matches: { e: Entry; score: number }[] = [];
      for (const { e, title, corpus } of index) {
        if (!allowed.has(e.project)) continue;
        let score = 0;
        for (const word of needles) if (corpus.includes(word)) score += title.includes(word) ? 3 : 1;
        if (score) matches.push({ e, score });
      }
      matches.sort((a, b) => b.score - a.score || a.e.id.localeCompare(b.e.id));
      const excerpts: string[] = [],
        sources: string[] = [];
      const files: { project: string; path: string }[] = [];
      let remaining = 7800; // The model bridge clips tool results at 8000 characters. Never cite an unseen excerpt.
      for (const { e } of matches) {
        const excerpt = `[${e.id}] ${e.project} · ${e.kind} · ${e.title}\n${e.description}\n${e.url}`;
        if (excerpt.length > remaining) continue;
        sources.push(e.id);
        excerpts.push(excerpt);
        remaining -= excerpt.length + 2;
        if (e.file) files.push({ project: e.project, path: e.file });
        if (sources.length === resultLimit) break;
      }
      return { text: excerpts.join('\n\n'), sources, ...(files.length ? { files } : {}) };
    },
    footers(ids, permitted) {
      const allowed = new Set(permitted),
        refs: string[] = [],
        codes: string[] = [];
      for (const id of new Set(ids)) {
        const e = byId.get(id);
        if (!e || !allowed.has(e.project)) continue;
        refs.push(`[${e.id}] ${e.title}：${e.url}`);
        if (e.password) codes.push(`[${e.id}] 文档访问码：${e.password}`);
        if (refs.length === resultLimit) break;
      }
      return {
        publicText: refs.length ? `\n\n资料来源：\n${refs.join('\n')}` : '',
        privateText: codes.length ? `\n\n仅本人可见：\n${codes.join('\n')}` : '',
      };
    },
  };
}
