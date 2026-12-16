import { readFileSync } from 'node:fs';
import pg from 'pg';

export interface HoloConfig {
  host: string;
  port: number;
  database: string;
  userFile: string;
  passwordFile: string;
}
export interface HoloResult {
  columns: string[];
  rows: (string | null)[][];
  truncated: boolean;
}
export class HoloQueryError extends Error {}

// Database messages may quote row values, server addresses or connection identities.
// Only locally constructed validation errors and known SQLSTATE hints can reach Pi.
const sqlHints = new Map([
  ['42P01', '表不存在，请核对表名和所属 schema。'],
  ['42703', '列不存在，请核对字段名和别名。'],
  ['42601', 'SQL 语法错误。'],
  ['42883', '函数或操作符不匹配，请核对参数类型。'],
  ['22P02', '输入值与目标类型不匹配。'],
  ['57014', '查询已取消或超时，请缩小范围。'],
]);

export function toHoloQueryError(error: unknown): HoloQueryError {
  if (error instanceof HoloQueryError) return error;
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const hint = typeof code === 'string' && sqlHints.get(code);
  return new HoloQueryError(hint ? `Hologres SQL 错误（${code}）：${hint}` : 'Hologres 查询失败，请检查连接、权限或稍后重试。');
}

const MAX_ROWS = 50;
const MAX_CELL = 200;
const MAX_SQL = 4000;
const STATEMENT_MS = 20_000;

// Only a single read-only SELECT (or WITH … SELECT). Everything else — writes, DDL,
// SET, CALL, COPY, multiple statements, comments hiding a second statement — is refused
// before anything reaches the server.
export function checkHoloSQL(sql: unknown): string {
  if (typeof sql !== 'string' || !sql.trim() || sql.length > MAX_SQL)
    throw new HoloQueryError('SQL 为空或过长（最多 4000 字符）。');
  let text = sql.trim();
  // Strip line/block comments so they cannot smuggle statements or confuse the prefix check.
  text = text.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  if (!text) throw new HoloQueryError('SQL 只有注释，没有查询。');
  // Split on semicolons outside quotes/dollar-quotes; only one statement (optional trailing ;) allowed.
  const statements: string[] = [];
  let current = '', quote = '', dollar = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (dollar) {
      current += ch;
      if (text.startsWith(dollar, i)) { current += text.slice(i + 1, i + dollar.length); i += dollar.length - 1; dollar = ''; }
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (text[i + 1] === quote) { current += quote; i++; }
        else quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue; }
    const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i));
    if (tag) { dollar = tag[0]; current += tag[0]; i += tag[0].length - 1; continue; }
    if (ch === ';') { statements.push(current); current = ''; continue; }
    current += ch;
  }
  statements.push(current);
  const nonEmpty = statements.map((s) => s.trim()).filter(Boolean);
  if (nonEmpty.length !== 1) throw new HoloQueryError('只允许单条查询，不能用分号拼接多条语句。');
  text = nonEmpty[0]!;
  if (!/^(?:select|with)\b/i.test(text))
    throw new HoloQueryError('只允许 SELECT 或 WITH … SELECT 只读查询。');
  if (/\b(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|do|set|reset|vacuum|analyze|cluster|reindex|refresh|import|export|begin|commit|rollback|listen|notify|prepare|execute|deallocate|discard|lock|merge)\b/i.test(text))
    throw new HoloQueryError('查询包含写操作或会话控制关键字，已拒绝。');
  // WITH must end in a plain SELECT, not data-modifying CTEs (already keyword-checked) or SELECT INTO.
  if (/\binto\b/i.test(text)) throw new HoloQueryError('不允许 SELECT INTO。');
  if (/\bfor\s+(?:update|share|no\s+key\s+update|key\s+share)\b/i.test(text))
    throw new HoloQueryError('不允许锁定行（FOR UPDATE/SHARE）。');
  if (/\bpg_(?:read_file|ls_dir|stat_file|sleep|terminate_backend|cancel_backend)\b/i.test(text))
    throw new HoloQueryError('不允许文件系统或进程控制函数。');
  if (/\bdblink|postgres_fdw|\blo_import|\blo_export/i.test(text))
    throw new HoloQueryError('不允许外部数据或大对象导入导出。');
  return text;
}

function cell(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let text: string;
  if (value instanceof Date) text = value.toISOString();
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);
  return text.length > MAX_CELL ? text.slice(0, MAX_CELL) + '…' : text;
}

export class HoloClient {
  private pool?: pg.Pool;
  private readonly config: HoloConfig;
  constructor(config: HoloConfig) {
    this.config = config;
  }
  get enabled() {
    return !!(this.config.host && this.config.database && this.config.userFile && this.config.passwordFile);
  }
  private client(): pg.Pool {
    if (!this.enabled) throw new Error('未配置 Hologres 连接。');
    if (!this.pool) {
      const user = readFileSync(this.config.userFile, 'utf8').trim();
      const password = readFileSync(this.config.passwordFile, 'utf8').trim();
      if (!user || !password) throw new Error('Hologres 凭据文件为空。');
      this.pool = new pg.Pool({
        host: this.config.host,
        port: this.config.port,
        database: this.config.database,
        user,
        password,
        ssl: false,
        max: 2,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 8_000,
        statement_timeout: STATEMENT_MS,
        query_timeout: STATEMENT_MS + 2_000,
        application_name: 'zenyatta-readonly',
      });
      this.pool.on('error', () => {});
    }
    return this.pool;
  }
  async query(sql: unknown, signal: AbortSignal): Promise<HoloResult> {
    const text = checkHoloSQL(sql);
    const pool = this.client();
    const connection = await pool.connect();
    const cancel = () => {
      // pg has no AbortSignal plumbing; release on abort and let statement_timeout bound the server side.
      connection.release(true);
    };
    if (signal.aborted) {
      connection.release();
      throw signal.reason ?? new Error('查询已取消。');
    }
    signal.addEventListener('abort', cancel, { once: true });
    try {
      // READ ONLY transaction is the server-side guarantee; the keyword guard is only the first gate.
      await connection.query('BEGIN READ ONLY');
      const result = await connection.query({ text, rowMode: 'array' });
      await connection.query('COMMIT');
      const columns = result.fields.map((f) => f.name);
      const rows = (result.rows as unknown[][]).slice(0, MAX_ROWS).map((row) => row.map(cell));
      return { columns, rows, truncated: result.rows.length > MAX_ROWS };
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      connection.release();
    }
  }
  // Trusted internal SELECT for report generation: same read-only transaction and abort handling,
  // but no 50-row/200-char display caps. Never expose this to model tool dispatch.
  async queryRaw(sql: string, signal: AbortSignal, maxRows = 20_000): Promise<Record<string, unknown>[]> {
    if (!/^\s*(?:select|with)\b/i.test(sql) || sql.includes(';')) throw new Error('内部报表查询必须是单条 SELECT。');
    const pool = this.client();
    const connection = await pool.connect();
    const cancel = () => connection.release(true);
    if (signal.aborted) {
      connection.release();
      throw signal.reason ?? new Error('查询已取消。');
    }
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await connection.query('BEGIN READ ONLY');
      const result = await connection.query(sql);
      await connection.query('COMMIT');
      if (result.rows.length > maxRows) throw new Error(`报表数据超过 ${maxRows} 行上限，请缩小窗口。`);
      return result.rows as Record<string, unknown>[];
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      connection.release();
    }
  }
  async close() {
    await this.pool?.end().catch(() => {});
    this.pool = undefined;
  }
}

export function formatHoloResult(result: HoloResult): string {
  if (!result.rows.length) return '查询成功，0 行。';
  const lines = [
    result.columns.join(' | '),
    ...result.rows.map((row) => row.map((c) => (c === null ? '∅' : c.length > MAX_CELL ? c.slice(0, MAX_CELL) + '…' : c)).join(' | ')),
  ];
  if (result.truncated) lines.push(`（仅显示前 ${MAX_ROWS} 行，结果被截断；请加 WHERE/LIMIT 收窄）`);
  return lines.join('\n');
}