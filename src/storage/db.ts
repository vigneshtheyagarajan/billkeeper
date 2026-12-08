import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { MIGRATIONS } from "./migrations.js";

export type Row = Record<string, unknown>;

const ASYNC_TX = "a transaction callback must be synchronous (it returned a promise); nothing was written";

/** A thin wrapper over node:sqlite: prepared-statement caching, nested transactions and the migration runner. */
export class Db {
  private readonly raw: DatabaseSync;
  private depth = 0;
  private savepoint = 0;
  private readonly cache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(path = ":memory:") {
    this.raw = new DatabaseSync(path);
    // The busy timeout goes first: switching to WAL can meet a lock held by another process opening or closing the
    // same file, and must wait for it rather than fail at once.
    this.raw.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  private stmt(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastId: number } {
    const r = this.stmt(sql).run(...params);
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.stmt(sql).get(...params) as Row | undefined;
  }

  all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.stmt(sql).all(...params) as Row[];
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /**
   * Run `fn` atomically. The outermost call takes the write lock up front (BEGIN IMMEDIATE) so two writers never
   * deadlock on lock upgrade; inner calls are savepoints, so a failure inside rolls back only the inner work.
   */
  tx<T>(fn: () => T): T {
    // The work must be synchronous: an async callback would commit at its first await and run the rest outside the
    // transaction (BUG-18). An async function is refused before it runs; any other callback that returns a promise
    // has its work rolled back and is refused.
    if (fn.constructor.name === "AsyncFunction") throw new TypeError(ASYNC_TX);
    const run = (): T => {
      const out = fn();
      if (out !== null && (typeof out === "object" || typeof out === "function") && typeof (out as { then?: unknown }).then === "function") {
        (out as unknown as PromiseLike<unknown>).then(undefined, () => {}); // its own later failure is not ours to report
        throw new TypeError(ASYNC_TX);
      }
      return out;
    };
    if (this.depth === 0) {
      this.raw.exec("BEGIN IMMEDIATE");
      this.depth = 1;
      try {
        const out = run();
        this.raw.exec("COMMIT");
        return out;
      } catch (e) {
        this.raw.exec("ROLLBACK");
        throw e;
      } finally {
        this.depth = 0;
      }
    }
    const name = `sp_${++this.savepoint}`;
    this.raw.exec(`SAVEPOINT ${name}`);
    this.depth += 1;
    try {
      const out = run();
      this.raw.exec(`RELEASE ${name}`);
      return out;
    } catch (e) {
      this.raw.exec(`ROLLBACK TO ${name}`);
      this.raw.exec(`RELEASE ${name}`);
      throw e;
    } finally {
      this.depth -= 1;
    }
  }

  get inTransaction(): boolean {
    return this.depth > 0;
  }

  schemaVersion(): number {
    const row = this.get("SELECT MAX(version) AS v FROM schema_migrations");
    return Number(row?.["v"] ?? 0);
  }

  private migrate(): void {
    this.raw.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    const have = this.schemaVersion();
    for (const m of MIGRATIONS) {
      if (m.version <= have) continue;
      this.tx(() => {
        this.raw.exec(m.sql);
        this.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", m.version, m.name, Date.now());
      });
    }
  }

  close(): void {
    this.cache.clear();
    this.raw.close();
  }
}
