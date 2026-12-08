import { performance } from "node:perf_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { BusyError, MigrationError, SchemaTooNewError } from "../util/errors.js";
import { MIGRATIONS, type Migration } from "./migrations.js";

export type Row = Record<string, unknown>;

const ASYNC_TX = "a transaction callback must be synchronous (it returned a promise); nothing was written";

export interface DbOptions {
  /** How long a write waits for another connection's lock before giving up with BusyError. Default 5000 ms. */
  readonly busyTimeoutMs?: number;
  /**
   * Apply pending migrations when the database is opened (the default). `false` opens it as it is, at whatever schema
   * version: for a backup taken before an upgrade, or to ask what an upgrade would do (migrationStatus).
   */
  readonly migrate?: boolean;
  /** The migrations to apply. For tests and tools only; the default is the list this build ships. */
  readonly migrations?: readonly Migration[];
}

/** What opening the database did to its schema. */
export interface MigrationReport {
  /** The schema version found. */
  readonly from: number;
  /** The schema version now. */
  readonly to: number;
  /** Migrations applied by this connection (none when another process had already done them). */
  readonly applied: ReadonlyArray<{ readonly version: number; readonly name: string }>;
  /** How long this connection held the write lock for the upgrade, in milliseconds (0 when it did not take it). */
  readonly lockMs: number;
}

export interface MigrationStatus {
  readonly current: number;
  readonly latest: number;
  readonly pending: ReadonlyArray<{ readonly version: number; readonly name: string }>;
  /** The database was written by a newer build (current > latest). */
  readonly newer: boolean;
}

/** SQLITE_BUSY and SQLITE_LOCKED (and their extended codes): another connection holds the lock. */
function isBusy(e: unknown): boolean {
  const code = (e as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

/** Run a statement; a lock that could not be had within the busy timeout becomes a BusyError (HTTP 503, retryable). */
function guard<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isBusy(e)) throw new BusyError();
    throw e;
  }
}

/** A thin wrapper over node:sqlite: prepared-statement caching, nested transactions and the migration runner. */
export class Db {
  private readonly raw: DatabaseSync;
  private depth = 0;
  private savepoint = 0;
  private readonly cache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  private readonly migrations: readonly Migration[];
  /** What opening did to the schema (see MigrationReport). Null when opened with `migrate: false`. */
  readonly migration: MigrationReport | null;

  constructor(path = ":memory:", options: DbOptions = {}) {
    const busy = options.busyTimeoutMs ?? 5000;
    if (!Number.isInteger(busy) || busy < 0 || busy > 600_000) throw new RangeError("busyTimeoutMs must be a whole number from 0 to 600000");
    this.migrations = options.migrations ?? MIGRATIONS;
    this.raw = new DatabaseSync(path);
    try {
      this.raw.exec(`PRAGMA busy_timeout = ${busy}`);
      // Switching a file to WAL (a restored backup is in rollback-journal mode) needs every other connection out of it.
      guard(() => this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;"));
      this.migration = options.migrate === false ? null : this.upgrade();
    } catch (e) {
      this.raw.close();
      throw e;
    }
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
    const r = guard(() => this.stmt(sql).run(...params));
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return guard(() => this.stmt(sql).get(...params)) as Row | undefined;
  }

  all(sql: string, ...params: SQLInputValue[]): Row[] {
    return guard(() => this.stmt(sql).all(...params)) as Row[];
  }

  exec(sql: string): void {
    guard(() => this.raw.exec(sql));
  }

  /**
   * Run `fn` on one consistent snapshot of the database without taking the write lock: a read transaction. In WAL
   * mode other connections keep writing meanwhile and `fn` does not see their commits. Inside a transaction that is
   * already open, `fn` just runs in it.
   */
  read<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    guard(() => this.raw.exec("BEGIN DEFERRED"));
    this.depth = 1;
    try {
      return fn();
    } finally {
      this.depth = 0;
      try {
        this.raw.exec("COMMIT");
      } catch {
        // A read transaction has nothing to commit; if it cannot end cleanly, roll it back.
        try {
          this.raw.exec("ROLLBACK");
        } catch {
          /* already closed */
        }
      }
    }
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
      guard(() => this.raw.exec("BEGIN IMMEDIATE"));
      this.depth = 1;
      try {
        const out = run();
        guard(() => this.raw.exec("COMMIT"));
        return out;
      } catch (e) {
        // SQLite may have rolled back by itself (a failed COMMIT, a full disk); then there is nothing left to undo.
        if (this.raw.isTransaction) this.raw.exec("ROLLBACK");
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
    if (!this.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")) return 0;
    const row = this.get("SELECT MAX(version) AS v FROM schema_migrations");
    return Number(row?.["v"] ?? 0);
  }

  /** The latest schema version this build knows. */
  get latestVersion(): number {
    return Math.max(0, ...this.migrations.map((m) => m.version));
  }

  /** Where the schema stands and what an upgrade would apply, without applying anything. */
  migrationStatus(): MigrationStatus {
    const current = this.schemaVersion();
    const latest = this.latestVersion;
    return { current, latest, pending: this.migrations.filter((m) => m.version > current).map(({ version, name }) => ({ version, name })), newer: current > latest };
  }

  /**
   * Bring the schema up to date. All pending migrations run in ONE transaction, each in its own savepoint: either the
   * database ends fully upgraded or it stays exactly as it was (a crash, a kill or a failing step rolls everything
   * back), and a failure names the step. The version is read again once the write lock is held, so when two
   * processes open an old database at once, one upgrades and the other finds nothing left to do. A database written by
   * a newer build is refused before anything is written.
   */
  upgrade(): MigrationReport {
    const seen = this.schemaVersion();
    const latest = this.latestVersion;
    if (seen > latest) throw new SchemaTooNewError(seen, latest);
    if (seen === latest) return { from: seen, to: seen, applied: [], lockMs: 0 };
    let from = seen;
    let locked = 0;
    const applied: Array<{ version: number; name: string }> = [];
    this.tx(() => {
      locked = performance.now();
      this.raw.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
      from = this.schemaVersion();
      if (from > latest) throw new SchemaTooNewError(from, latest);
      const now = Date.now();
      for (const m of this.migrations) {
        if (m.version <= from) continue;
        try {
          this.tx(() => {
            this.raw.exec(m.sql);
            this.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", m.version, m.name, now);
          });
        } catch (e) {
          if (e instanceof BusyError) throw e;
          throw new MigrationError(m.version, m.name, from, e);
        }
        applied.push({ version: m.version, name: m.name });
      }
    });
    return { from, to: Math.max(from, ...applied.map((a) => a.version)), applied, lockMs: performance.now() - locked };
  }

  close(): void {
    this.cache.clear();
    this.raw.close();
  }
}
