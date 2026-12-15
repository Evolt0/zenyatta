import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export function diagnostic(error: unknown, max = 200) {
  return String(error instanceof Error ? error.message : error ?? '')
    .replace(/((?:token|secret|pass(?:word)?|authorization)\s*[:=]\s*)\S+/gi, '$1***')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, max);
}

export async function sendReport(
  job: string, task: { chat: string; runSeq: number }, path: string, signal: AbortSignal, summary?: string
) {
  if (signal.aborted) return false;
  const args = [join(ROOT, 'src/report-send.ts'), task.chat, path, task.runSeq ? String(task.runSeq) : ''];
  if (summary !== undefined) args.push('--summary', summary);
  const child = spawn(process.execPath, args, { cwd: ROOT, env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '', failed = false;
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1000); });
  const abort = () => child.kill('SIGTERM');
  signal.addEventListener('abort', abort, { once: true });
  child.once('error', () => { failed = true; });
  const closed = Promise.withResolvers<number | null>();
  child.once('close', closed.resolve);
  const code = await closed.promise;
  signal.removeEventListener('abort', abort);
  if (code !== 0 && !signal.aborted) {
    console.info(JSON.stringify({ event: `${job}.send.failed`, code, stderr: diagnostic(stderr, 300) }));
  }
  return code === 0 && !failed && !signal.aborted;
}
