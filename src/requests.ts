import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const context = new AsyncLocalStorage<string>();

// Only boundaries mint IDs. Never adopt an HTTP header, Feishu ID or worker ID.
export function newRequest<T>(action: (id: string) => T): T {
  const id = randomUUID();
  return context.run(id, action, id);
}
export function inRequest<T>(action: (id: string) => T): T {
  const id = context.getStore();
  return id === undefined ? newRequest(action) : action(id);
}
export const elapsed = (start: number) => Math.round(performance.now() - start);

export function withMessageRequest<T>(kind: 'dm' | 'group' | 'card', action: () => Promise<T>): Promise<T> {
  return newRequest(async requestId => {
    const start = performance.now();
    console.info(JSON.stringify({ event: 'message_start', requestId, kind }));
    let outcome: 'ok' | 'error' = 'error';
    try {
      const result = await action();
      outcome = 'ok';
      return result;
    } finally {
      console.info(JSON.stringify({ event: 'message_end', requestId, kind, durationMs: elapsed(start), outcome }));
    }
  });
}
