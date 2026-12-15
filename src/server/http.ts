import type { ServerResponse } from 'node:http';
import type { AdminPort } from '../contracts.ts';

type Handler<T> = (admin: AdminPort, res: ServerResponse, input: T) => void | Promise<void>;
export interface AdminRoute {
  GET?: Handler<URLSearchParams>;
  PUT?: Handler<Record<string, unknown>>;
  POST?: Handler<Record<string, unknown>>;
}

export class Problem extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function reject(status: number, message: string): never {
  throw new Problem(status, message);
}

export function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

export function text(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/u.test(value)) reject(400, '标识或名称无效。');
  return value;
}

export function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') reject(400, '缺少有效的开关值。');
  return value;
}
