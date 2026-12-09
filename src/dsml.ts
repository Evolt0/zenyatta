import type { Args } from './contracts.ts';

export interface DsmlCall {
  name: string;
  args: Args;
}

const tagPattern = /<\s*\/?[^<>]{0,160}?DSML[^<>]*>/gi;
const attrs = (tag: string) => {
  const found: Record<string, string> = {};
  for (const match of tag.matchAll(/([a-z_]+)="([^"]*)"/gi)) found[match[1]!] = match[2]!;
  return found;
};

// DeepSeek-V4 may put its native DSML envelope in visible content. Normalize the
// fullwidth/ASCII pipe and loose spacing variants, then remove every DSML tag
// from the visible text before anything is sent back to Feishu.
export function normalizeDsmlTags(input: string): string {
  return input.replace(tagPattern, (tag) => {
    const closing = /^<\s*\//.test(tag);
    const name = /DSML\s*(?:[|｜]\s*)*([a-z_]+)/i.exec(tag)?.[1]?.toLowerCase();
    if (!name) return '';
    const canonical = name === 'calls' ? 'tool_calls' : name;
    const values = attrs(tag);
    const attributes = Object.entries(values)
      .filter(([key]) => key === 'name' || key === 'string')
      .map(([key, value]) => ` ${key}="${value}"`)
      .join('');
    return `<${closing ? '/' : ''}|DSML|${canonical}${attributes}>`;
  });
}

export function extractDsml(input: string): { calls: DsmlCall[]; text: string } {
  let normalized = normalizeDsmlTags(input);
  const calls: DsmlCall[] = [];
  const invoke = /<\|DSML\|invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/\|DSML\|invoke>/gi;
  for (const match of normalized.matchAll(invoke)) {
    const args: Args = {};
    const parameter = /<\|DSML\|parameter([^>]*)>([\s\S]*?)<\/\|DSML\|parameter>/gi;
    for (const arg of match[2]!.matchAll(parameter)) {
      const values = attrs(arg[1]!);
      const name = values.name;
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) continue;
      let value: unknown = arg[2]!;
      if (values.string === 'false') {
        try { value = JSON.parse(arg[2]!); } catch { continue; }
      }
      args[name] = value;
    }
    if (match[1]) calls.push({ name: match[1], args });
  }
  normalized = normalized
    .replace(/<\|DSML\|tool_calls\s*>[\s\S]*?<\/\|DSML\|tool_calls>/gi, '')
    .replace(/<\|DSML\|invoke\s+name="[^"]+"\s*>[\s\S]*?<\/\|DSML\|invoke>/gi, '')
    .replace(/<\/?\|DSML\|[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { calls, text: normalized };
}

export function sanitizeVisible(input: string): string {
  return extractDsml(input.replace(/<(think|thinking|analysis)>[\s\S]*?<\/\1>/gi, '')).text;
}
