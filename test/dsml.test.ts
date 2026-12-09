import assert from 'node:assert/strict';
import test from 'node:test';
import { extractDsml, sanitizeVisible } from '../src/dsml.ts';

const sample = `< | | DSML | | calls>
< | | DSML | | invoke name="read_file">
< | | DSML | | parameter name="count" string="false">60</ | | DSML | | parameter>
< | | DSML | | parameter name="project" string="true">hermes-arke</ | | DSML | | parameter>
< | | DSML | | parameter name="path" string="true">internal/api/http_sms.go</ | | DSML | | parameter>
</ | | DSML | | invoke>
< | | DSML | | invoke name="search_files">
< | | DSML | | parameter name="query" string="true">DecryptWithLegacy</ | | DSML | | parameter>
</ | | DSML | | invoke>
</ | | DSML | | calls>

查阅依据：hermes-arke/AGENTS.md:86`;

test('extracts DeepSeek DSML calls and leaves the visible answer', () => {
  const parsed = extractDsml(sample);
  assert.deepEqual(parsed.calls, [
    { name: 'read_file', args: { count: 60, project: 'hermes-arke', path: 'internal/api/http_sms.go' } },
    { name: 'search_files', args: { query: 'DecryptWithLegacy' } },
  ]);
  assert.equal(parsed.text, '查阅依据：hermes-arke/AGENTS.md:86');
});

test('normalizes fullwidth and zero-width tag spelling', () => {
  const parsed = extractDsml(`<｜\u200bDSML｜tool_calls><｜\u200bDSML｜invoke name="list_files"><｜\u200bDSML｜parameter name="project" string="true">hermes-arke</｜\u200bDSML｜parameter></｜\u200bDSML｜invoke></｜\u200bDSML｜tool_calls>`);
  assert.deepEqual(parsed.calls, [{ name: 'list_files', args: { project: 'hermes-arke' } }]);
  assert.equal(parsed.text, '');
});

test('does not expose DSML tags left by a failed parse', () => {
  const text = '先说明结果。\n<|DSML|invoke name="read_file">\n<|DSML|parameter name="x" string="true">y</|DSML|parameter>\n</|DSML|invoke>';
  assert.equal(sanitizeVisible(text), '先说明结果。');
});
