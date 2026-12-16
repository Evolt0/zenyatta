export interface CardTextTag {
  tag: 'text_tag';
  text: { tag: 'plain_text'; content: string };
  color: string;
}
export interface ReplyCard {
  schema: '2.0';
  config: { width_mode: 'default' | 'compact' | 'fill' };
  header: {
    title: { tag: 'plain_text'; content: string };
    subtitle?: { tag: 'plain_text'; content: string };
    template: string;
    icon?: { tag: 'standard_icon'; token: string };
    text_tag_list?: CardTextTag[];
  };
  body: {
    direction?: 'vertical';
    padding?: string;
    vertical_spacing?: string;
    elements: CardElement[];
  };
}
export type CardElement = Record<string, unknown>;
export interface ReplyCardStyle {
  title?: string;
  subtitle?: string;
  template?: string;
  widthMode?: 'default' | 'compact' | 'fill';
  tags?: { text: string; color: string }[];
}

const MAX_CHARS = 18_000;
const MAX_BYTES = 18_000;
const MAX_CARD_BYTES = 28_000;
const MAX_TABLES = 5;
const MAX_TABLE_COLUMNS = 50;
const MAX_TABLE_ROWS = 100;

interface Fence {
  char: string;
  length: number;
}
interface ParsedTable {
  headers: string[];
  rows: string[][];
  end: number;
}

function fenceStart(line: string): Fence | undefined {
  const match = /^\s*(`{3,}|~{3,})/.exec(line);
  return match ? { char: match[1]![0]!, length: match[1]!.length } : undefined;
}
function fenceEnd(line: string, fence: Fence) {
  const match = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return !!match && match[1]![0] === fence.char && match[1]!.length >= fence.length;
}

function splitRow(line: string): string[] | undefined {
  if (!line.includes('|')) return undefined;
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1);
  const cells: string[] = [];
  let cell = '', escaped = false;
  for (const char of value) {
    if (escaped) {
      cell += char === '|' ? '|' : `\\${char}`;
      escaped = false;
    } else if (char === '\\') escaped = true;
    else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else cell += char;
  }
  if (escaped) cell += '\\';
  cells.push(cell.trim());
  return cells;
}

function separator(line: string): string[] | undefined {
  const cells = splitRow(line);
  return cells && cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell)) ? cells : undefined;
}

function tableAt(lines: readonly string[], start: number): ParsedTable | undefined {
  const headerLine = lines[start];
  if (!headerLine || !headerLine.includes('|')) return undefined;
  const headers = splitRow(headerLine);
  const sep = separator(lines[start + 1] ?? '');
  if (!headers || !sep || headers.length !== sep.length) return undefined;
  const rows: string[][] = [];
  let index = start + 2;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim() || !line.includes('|') || /^\s*#{1,6}\s/.test(line) || fenceStart(line)) break;
    if (separator(line)) break;
    const cells = splitRow(line);
    if (!cells) break;
    rows.push(headers.map((_, column) => cells[column] ?? ''));
    index++;
  }
  return { headers, rows, end: index };
}

function tableElement(table: ParsedTable): CardElement {
  const columns = table.headers.map((header, index) => ({
    name: `col_${index}`,
    display_name: header,
    data_type: 'lark_md',
    horizontal_align: 'left',
    vertical_align: 'top',
    width: 'auto',
  }));
  return {
    tag: 'table',
    page_size: 5,
    row_height: 'auto',
    freeze_first_column: true,
    header_style: { background_style: 'grey', text_align: 'left', bold: true, lines: 1 },
    columns,
    rows: table.rows.map(row =>
      Object.fromEntries(table.headers.map((_, index) => [`col_${index}`, row[index] ?? '']))
    ),
  };
}

function cardElements(content: string): CardElement[] {
  const lines = content.split(/\r?\n/);
  const elements: CardElement[] = [];
  let markdown: string[] = [];
  let fence: Fence | undefined;
  let tables = 0;
  const flush = () => {
    const value = markdown.join('\n').trim();
    if (value) elements.push({ tag: 'markdown', content: value });
    markdown = [];
  };
  for (let index = 0; index < lines.length; ) {
    const line = lines[index]!;
    if (fence) {
      markdown.push(line);
      if (fenceEnd(line, fence)) fence = undefined;
      index++;
      continue;
    }
    const opening = fenceStart(line);
    if (opening) {
      fence = opening;
      markdown.push(line);
      index++;
      continue;
    }
    if (tables < MAX_TABLES) {
      const table = tableAt(lines, index);
      if (table && table.headers.length <= MAX_TABLE_COLUMNS && table.rows.length > 0 && table.rows.length <= MAX_TABLE_ROWS) {
        flush();
        elements.push(tableElement(table));
        tables++;
        index = table.end;
        continue;
      }
    }
    markdown.push(line);
    index++;
  }
  flush();
  if (!elements.length) elements.push({ tag: 'markdown', content: content.trim() });
  return elements;
}

interface MarkdownScan {
  headings: number;
  boldSections: number;
  bullets: number;
  comparisonHeading: boolean;
  table: boolean;
}

function scanMarkdown(content: string): MarkdownScan {
  const lines = content.split(/\r?\n/);
  let fence: Fence | undefined;
  let headings = 0, boldSections = 0, bullets = 0, comparisonHeading = false, table = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (fence) {
      if (fenceEnd(line, fence)) fence = undefined;
      continue;
    }
    const opening = fenceStart(line);
    if (opening) {
      fence = opening;
      continue;
    }
    if (/^\s*#{1,6}\s+\S/.test(line)) {
      headings++;
      if (/(?:对比|比较|选型|方案)/.test(line)) comparisonHeading = true;
    }
    if (/^\s*(?:\*\*|__)[^*\n_]+(?:\*\*|__)\s*$/.test(line)) boldSections++;
    if (/^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line)) bullets++;
    if (tableAt(lines, index)) table = true;
  }
  return { headings, boldSections, bullets, comparisonHeading, table };
}

function isPendingConfirmation(content: string): boolean {
  return /(?:待确认|请确认|确认方案|待办\s*\d+\s*[（(]未创建[）)])/.test(content) ||
    /(?:回复|发送)\s*[「“"'`]?确认\s*\d+/.test(content);
}

export function shouldUseCard(content: string): boolean {
  const scan = scanMarkdown(content);
  if (scan.table) return true;
  if (scan.headings >= 2 || scan.boldSections >= 2 || (scan.comparisonHeading && scan.bullets >= 2)) return true;
  if (scan.bullets >= 2 && /(?:对比|比较|优缺点|差异|\bvs\.?\b|方案\s*[A-Za-z0-9一二三])/i.test(content)) return true;
  return isPendingConfirmation(content);
}

function defaultTags(scan: MarkdownScan, content: string): CardTextTag[] {
  if (scan.table) return [{ tag: 'text_tag', text: { tag: 'plain_text', content: '数据表格' }, color: 'blue' }];
  if (isPendingConfirmation(content)) return [{ tag: 'text_tag', text: { tag: 'plain_text', content: '待确认' }, color: 'blue' }];
  if (scan.headings >= 2 || scan.boldSections >= 2) {
    return [{ tag: 'text_tag', text: { tag: 'plain_text', content: '结构化报告' }, color: 'blue' }];
  }
  if (scan.bullets >= 2) return [{ tag: 'text_tag', text: { tag: 'plain_text', content: '结构化回复' }, color: 'blue' }];
  return [];
}

function highlightMarkdown(markdown: CardElement): CardElement {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      background_style: 'blue-50',
      padding: '12px',
      vertical_spacing: '4px',
      elements: [markdown],
    }],
  };
}

export function buildReplyCard(content: string, style: ReplyCardStyle = {}): ReplyCard {
  const scan = scanMarkdown(content);
  let elements = cardElements(content);
  const only = elements.length === 1 ? elements[0] : undefined;
  if (only?.tag === 'markdown' && typeof only.content === 'string' &&
      only.content.length > 120 && only.content.includes('\n') && !scan.table) {
    elements = [highlightMarkdown(only)];
  }
  const tags: CardTextTag[] = style.tags
    ? style.tags.map(({ text, color }) => ({ tag: 'text_tag', text: { tag: 'plain_text', content: text }, color }))
    : defaultTags(scan, content);
  const card: ReplyCard = {
    schema: '2.0',
    config: { width_mode: style.widthMode ?? 'fill' },
    header: {
      title: { tag: 'plain_text', content: style.title ?? 'Zenyatta' },
      subtitle: { tag: 'plain_text', content: style.subtitle ?? 'AI 助手' },
      template: style.template ?? 'blue',
      icon: { tag: 'standard_icon', token: 'myai_colorful' },
      ...(tags.length ? { text_tag_list: tags } : {}),
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '8px',
      elements,
    },
  };
  // A parsed table can expand beyond the API's 30 KB card limit. Keep the
  // Card 2.0 fallback in a single markdown component instead of rejecting it.
  if (Buffer.byteLength(JSON.stringify(card), 'utf8') > MAX_CARD_BYTES) {
    card.body.elements = [{ tag: 'markdown', content }];
  }
  return card;
}

function bytePrefix(value: string, maxBytes: number) {
  let low = 0, high = Math.min(value.length, maxBytes), best = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= maxBytes) {
      best = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  if (best > 0 && /[\uD800-\uDBFF]/.test(value[best - 1] ?? '')) best--;
  return best;
}

export function splitReply(content: string): string[] {
  if (content.length <= MAX_CHARS && Buffer.byteLength(content, 'utf8') <= MAX_BYTES) return [content];
  const chunks: string[] = [];
  let rest = content;
  while (rest.length > MAX_CHARS || Buffer.byteLength(rest, 'utf8') > MAX_BYTES) {
    const limit = Math.min(MAX_CHARS, bytePrefix(rest, MAX_BYTES));
    const newline = rest.lastIndexOf('\n', limit);
    const cut = newline >= Math.floor(limit / 2) ? newline : limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks.map((chunk, index) => (index ? `（续 ${index + 1}）\n${chunk}` : chunk));
}
