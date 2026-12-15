import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';

// Each repository owns its prepared statements. Transactions span repositories
// because the application opens one control database and shares the connection.
export abstract class Repository {
  protected readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private stmt(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  protected run(sql: string, ...args: SQLInputValue[]) {
    return this.stmt(sql).run(...args);
  }

  protected one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.stmt(sql).get(...args) as T | undefined;
  }

  protected many<T>(sql: string, ...args: SQLInputValue[]) {
    return this.stmt(sql).all(...args) as T[];
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
