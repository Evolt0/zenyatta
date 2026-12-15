const RFC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function textArg(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

export function parseInstant(value: string) {
  return RFC.test(value) ? Date.parse(value) : NaN;
}

export function parseRange(from: string, to: string) {
  const start = parseInstant(from), end = parseInstant(to);
  const span = end - start;
  if (span > 0 && span <= 31 * 86400000) return { start, end };
}
