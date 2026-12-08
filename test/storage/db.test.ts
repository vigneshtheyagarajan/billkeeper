/**
 * src/storage/db.ts: the node:sqlite wrapper (docs/architecture.md "Transactions": the outermost transaction takes the
 * write lock up front with BEGIN IMMEDIATE; nested calls become savepoints, so a failure inside rolls back only the
 * inner work).
 */
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { Db } from "../../src/storage/db.js";
import { useTempDir } from "../helpers/index.js";

/** A Db with a scratch table t(x), closed when the test ends. */
function openDb(path = ":memory:"): Db {
  const db = new Db(path);
  onTestFinished(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  db.exec("CREATE TABLE IF NOT EXISTS t (x INTEGER)");
  return db;
}
const xs = (db: Db) => db.all("SELECT x FROM t ORDER BY rowid").map((r) => Number(r["x"]));

describe("opening", () => {
  it("applies every migration and turns on foreign keys, in memory and on disk", () => {
    const dir = useTempDir();
    for (const db of [openDb(), openDb(join(dir, "a.db"))]) {
      expect(db.schemaVersion()).toBe(3);
      expect(db.get("PRAGMA foreign_keys")?.["foreign_keys"]).toBe(1);
      expect(db.inTransaction).toBe(false);
    }
  });

  it("uses WAL on disk (readers do not block the writer); memory databases have no journal file", () => {
    const dir = useTempDir();
    expect(openDb(join(dir, "a.db")).get("PRAGMA journal_mode")?.["journal_mode"]).toBe("wal");
    expect(openDb().get("PRAGMA journal_mode")?.["journal_mode"]).toBe("memory");
  });

  it("keeps file data across handles, while every memory database is private", () => {
    const dir = useTempDir();
    const path = join(dir, "a.db");
    openDb(path).run("INSERT INTO t VALUES (1)");
    expect(xs(openDb(path))).toEqual([1]);
    openDb().run("INSERT INTO t VALUES (1)");
    expect(xs(openDb())).toEqual([]);
  });

  it("enforces foreign keys", () => {
    const db = openDb();
    expect(() => db.run("INSERT INTO subscriptions (id, customer_id, plan_id, status, created_at, data) VALUES ('s', 'nobody', 'p', 'active', 0, '{}')")).toThrow(/FOREIGN KEY/);
  });
});

describe("statements", () => {
  it("runs, reads one row and reads all rows, with parameters", () => {
    const db = openDb();
    expect(db.run("INSERT INTO t VALUES (?)", 7)).toEqual({ changes: 1, lastId: 1 });
    db.run("INSERT INTO t VALUES (?)", 8);
    expect(db.get("SELECT x FROM t WHERE x = ?", 8)).toEqual({ x: 8 });
    expect(db.get("SELECT x FROM t WHERE x = ?", 99)).toBeUndefined();
    expect(db.all("SELECT x FROM t WHERE x > ? ORDER BY x", 0).map((r) => r["x"])).toEqual([7, 8]);
    expect(db.run("UPDATE t SET x = x + 1").changes).toBe(2);
  });

  it("reuses a prepared statement for the same SQL with different parameters", () => {
    const db = openDb();
    for (let i = 0; i < 100; i++) db.run("INSERT INTO t VALUES (?)", i);
    expect(db.get("SELECT COUNT(*) AS n FROM t")?.["n"]).toBe(100);
  });

  it("keeps integers exact up to the largest safe integer", () => {
    const db = openDb();
    db.run("INSERT INTO t VALUES (?)", Number.MAX_SAFE_INTEGER);
    db.run("INSERT INTO t VALUES (?)", Number.MIN_SAFE_INTEGER);
    expect(xs(db)).toEqual([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]);
  });
});

describe("transactions", () => {
  it("commits the work and returns the callback's value", () => {
    const db = openDb();
    const out = db.tx(() => {
      db.run("INSERT INTO t VALUES (1)");
      expect(db.inTransaction).toBe(true);
      return "done";
    });
    expect(out).toBe("done");
    expect(db.inTransaction).toBe(false);
    expect(xs(db)).toEqual([1]);
  });

  it("takes the write lock up front (BEGIN IMMEDIATE), before the first write", () => {
    const dir = useTempDir();
    const path = join(dir, "a.db");
    const a = openDb(path);
    const b = openDb(path);
    b.exec("PRAGMA busy_timeout = 50"); // this test is about the lock, not the wait; the next test pins the 5 s wait
    a.tx(() => {
      // No write has happened yet, but another handle already cannot take the write lock.
      expect(() => b.exec("BEGIN IMMEDIATE; ROLLBACK;")).toThrow(/locked|busy/i);
    });
  }, 20_000);

  it("rolls everything back and rethrows when the callback throws", () => {
    const db = openDb();
    const boom = new Error("boom");
    expect(() => db.tx(() => {
      db.run("INSERT INTO t VALUES (1)");
      throw boom;
    })).toThrow(boom);
    expect(xs(db)).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it("rolls back only an inner step that fails, while the outer transaction commits", () => {
    const db = openDb();
    db.tx(() => {
      db.run("INSERT INTO t VALUES (1)");
      expect(() => db.tx(() => {
        db.run("INSERT INTO t VALUES (2)");
        throw new Error("inner");
      })).toThrow("inner");
      expect(db.inTransaction).toBe(true);
      db.run("INSERT INTO t VALUES (3)");
    });
    expect(xs(db)).toEqual([1, 3]);
  });

  it("rolls back a finished inner step when the outer transaction fails", () => {
    const db = openDb();
    expect(() => db.tx(() => {
      db.run("INSERT INTO t VALUES (1)");
      db.tx(() => db.run("INSERT INTO t VALUES (2)"));
      throw new Error("outer");
    })).toThrow("outer");
    expect(xs(db)).toEqual([]);
  });

  it("nests savepoints deeply and unwinds only the failing levels", () => {
    const db = openDb();
    const nest = (depth: number): void => {
      db.run("INSERT INTO t VALUES (?)", depth);
      if (depth === 6) throw new Error("deepest");
      try {
        db.tx(() => nest(depth + 1));
      } catch (e) {
        if (depth >= 4) throw e; // levels 4-6 give up too; level 3 catches and carries on
      }
    };
    db.tx(() => nest(1));
    expect(xs(db)).toEqual([1, 2, 3]);
  });

  it("can be used again after a failed transaction, and savepoint names never clash", () => {
    const db = openDb();
    for (let i = 0; i < 50; i++) {
      try {
        db.tx(() => {
          db.tx(() => db.run("INSERT INTO t VALUES (?)", i));
          if (i % 2 === 0) throw new Error("even");
        });
      } catch {
        /* expected for even i */
      }
    }
    expect(xs(db)).toEqual(Array.from({ length: 25 }, (_, k) => 2 * k + 1));
  });

  it("refuses a second writer on the same file while the first holds the lock, waits for the busy timeout, then recovers", () => {
    const dir = useTempDir();
    const path = join(dir, "a.db");
    const a = openDb(path);
    const b = openDb(path);
    a.exec("BEGIN IMMEDIATE");
    a.run("INSERT INTO t VALUES (1)");
    const started = Date.now();
    expect(() => b.tx(() => b.run("INSERT INTO t VALUES (2)"))).toThrow(/database is locked/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4500); // busy_timeout is 5000 ms
    expect(b.inTransaction).toBe(false);
    expect(xs(b)).toEqual([]); // the other handle reads only committed data
    a.exec("COMMIT");
    b.tx(() => b.run("INSERT INTO t VALUES (2)"));
    expect(xs(a)).toEqual([1, 2]);
  }, 20_000);

  it("lets a reader see the last committed state while a writer is in the middle of a transaction", () => {
    const dir = useTempDir();
    const path = join(dir, "a.db");
    const a = openDb(path);
    const b = openDb(path);
    a.run("INSERT INTO t VALUES (1)");
    a.tx(() => {
      a.run("INSERT INTO t VALUES (2)");
      expect(xs(b)).toEqual([1]);
    });
    expect(xs(b)).toEqual([1, 2]);
  });

  // BUG-18 (docs/testing.md): tx() does not notice an async callback. It commits as soon as the callback returns its
  // promise, so everything after the first await runs outside the transaction, and a later failure rolls nothing back.
  // Nothing in src passes an async callback today.
  it("BUG-18: refuses an async callback instead of committing before it has finished", async () => {
    const db = openDb();
    let thrown: unknown = null;
    try {
      await db.tx(async () => {
        db.run("INSERT INTO t VALUES (1)");
        await Promise.resolve();
        db.run("INSERT INTO t VALUES (2)");
        throw new Error("late failure");
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).not.toBeNull();
    expect(xs(db)).toEqual([]); // atomic: either refused up front, or both rows rolled back
  });
});

describe("closing", () => {
  it("closes the connection", () => {
    const db = new Db();
    db.close();
    expect(() => db.get("SELECT 1")).toThrow();
  });
});
