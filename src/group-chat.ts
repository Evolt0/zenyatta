import type { Incoming } from './contracts.ts';

export function isMentionedLog(m: Incoming) {
  return (
    m.human &&
    m.mentioned === true &&
    !m.text.trimStart().startsWith('/') &&
    /(?:Traceback \(most recent|\b(?:ERROR|Exception|panic):|编译失败|报错日志)/i.test(m.text)
  );
}
