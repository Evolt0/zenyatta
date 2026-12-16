import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReplyCard, shouldUseCard, splitReply } from '../src/feishu-reply.ts';

test('routes ordinary markdown to messages and rich content to Card 2.0', () => {
  assert.equal(shouldUseCard('直接回答，带 **粗体** 和 `code`。'), false);
  assert.equal(shouldUseCard('```md\n## code example\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```'), false);
  assert.equal(shouldUseCard('| 指标 | 数值 |\n| --- | --- |\n| 会话 | 48 |'), true);
  assert.equal(shouldUseCard('## 概览\n内容\n## 详情\n内容'), true);
  assert.equal(shouldUseCard('## 方案对比\n- 方案 A：快\n- 方案 B：稳'), true);
  assert.equal(shouldUseCard('待办 3（未创建）\n标题：核对日报\n10 分钟内回复「确认 3」或「取消 3」。'), true);
});

test('converts markdown tables into root-level Card 2.0 table elements and keeps inline code fences', () => {
  const content = [
    '## 概览',
    '',
    '| 指标 | 数值 |',
    '| --- | ---: |',
    '| 会话 | 48 |',
    '| 有效咨询 | 26 |',
    '',
    '```md',
    '| fake | table |',
    '| --- | --- |',
    '| no | parse |',
    '```',
    '',
    '## 详情',
    '- 第一条',
  ].join('\n');
  const card = buildReplyCard(content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.width_mode, 'fill');
  assert.equal(card.header.title.content, 'Zenyatta');
  assert.equal(card.body.elements[0]!.tag, 'markdown');
  const table = card.body.elements.find((element) => element.tag === 'table') as
    | { columns?: { display_name: string; data_type: string }[]; rows?: Record<string, string>[] }
    | undefined;
  assert.ok(table);
  assert.ok(card.body.elements.includes(table));
  assert.deepEqual(table.columns?.map((column) => column.display_name), ['指标', '数值']);
  assert.equal(table.columns?.[0]?.data_type, 'lark_md');
  assert.deepEqual(table.rows, [{ col_0: '会话', col_1: '48' }, { col_0: '有效咨询', col_1: '26' }]);
  const first = card.body.elements[0];
  assert.ok(first && typeof first.content === 'string');
  assert.equal(first.content, '## 概览');
  const markdown = card.body.elements.at(-1);
  assert.ok(markdown && typeof markdown.content === 'string');
  assert.match(markdown.content, /```md\n\| fake \| table \|/);
  assert.ok(card.body.elements.slice(1).every((element) => element.tag === 'table' || element.tag === 'markdown'));
});

test('renders rich Card 2.0 header, highlighted body block, and styled tables', () => {
  const plain = buildReplyCard('直接答案');
  assert.equal(plain.header.title.content, 'Zenyatta');
  assert.equal(plain.header.subtitle?.content, 'AI 助手');
  assert.equal(plain.header.icon?.token, 'myai_colorful');
  assert.equal(plain.header.template, 'blue');
  assert.equal(plain.body.direction, 'vertical');
  assert.equal(plain.body.padding, '12px 12px 20px 12px');
  assert.equal(plain.body.elements[0]!.tag, 'markdown');

  const long = '巡检结果：\n' + Array.from({ length: 6 }, (_, index) => `${index + 1}. 第 ${index + 1} 项发现需要处理的具体说明内容`).join('\n');
  const report = buildReplyCard(long);
  assert.equal(report.header.text_tag_list?.[0]?.text.content, '结构化回复');
  interface ColumnView {
    tag?: string;
    columns?: { background_style?: string; elements?: { content?: string }[] }[];
  }
  const block = report.body.elements[0] as ColumnView;
  assert.equal(block.tag, 'column_set');
  assert.equal(block.columns?.[0]?.background_style, 'blue-50');
  assert.equal(block.columns?.[0]?.elements?.[0]?.content, long);

  const tableCard = buildReplyCard('| 指标 | 数值 |\n| --- | --- |\n| 会话 | 48 |');
  assert.equal(tableCard.header.text_tag_list?.[0]?.text.content, '数据表格');
  interface TableView {
    tag?: string;
    header_style?: { background_style?: string; bold?: boolean };
  }
  const table = tableCard.body.elements[0] as TableView;
  assert.equal(table.tag, 'table');
  assert.equal(table.header_style?.background_style, 'grey');
  assert.equal(table.header_style?.bold, true);
});

test('uses markdown-card fallback for an oversized table and splits multibyte replies safely', () => {
  const wideTable = [
    '| ' + Array.from({ length: 60 }, (_, index) => `列${index}`).join(' | ') + ' |',
    '| ' + Array.from({ length: 60 }, () => '---').join(' | ') + ' |',
    ...Array.from({ length: 2 }, (_, row) => '| ' + Array.from({ length: 60 }, (_, column) => `值${row}-${column}`).join(' | ') + ' |'),
  ].join('\n');
  const card = buildReplyCard(wideTable);
  assert.equal(card.schema, '2.0');
  assert.equal(card.body.elements.length, 1);
  assert.equal(card.body.elements[0]!.tag, 'markdown');
  const chunks = splitReply('汉'.repeat(9000));
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk, 'utf8') < 20_000));
  const joined = chunks.map((chunk, index) => index ? chunk.replace(/^（续 \d+）\n/, '') : chunk).join('');
  assert.equal(joined, '汉'.repeat(9000));
});
