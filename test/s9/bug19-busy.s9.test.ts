/**
 * Slice 9, item 3: BUG-19 fixed. Db used to set `PRAGMA busy_timeout` after `PRAGMA journal_mode = WAL`, so when
 * another process held a lock on the file, opening failed at once with "database is locked". The busy timeout now
 * comes first, and opening waits for the lock (up to 5 s) instead.
 *
 * Another process (test/s9/workers/hold-lock.ts) holds an exclusive lock on a fresh file for 800 ms while this process
 * opens the same file through the real Store. (The churn test in test/storage/concurrency.test.ts, an `it.fails`
 * before, now passes too.)
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { useTempDir } from "../helpers/index.js";
import { spawnWorker } from "./processes.s9.js";

describe("two connections on one file (BUG-19 fixed)", () => {
  it("opening waits while another process holds the lock, then opens the database with every migration", async () => {
    const path = join(useTempDir(), "locked.db");
    const holder = spawnWorker("hold-lock.ts", [path, "800"]);
    await holder.waitFor("locked");
    const started = performance.now();
    const store = Store.open(path); // before the fix: throws "database is locked" at once
    const waited = performance.now() - started;
    try {
      expect(store.db.schemaVersion()).toBe(3);
      expect(waited).toBeGreaterThan(300); // it really waited for the other process
      expect(waited).toBeLessThan(5000); // and did not use up the whole busy timeout
      store.putCustomer({ id: "cus_after_lock", email: "after@example.test", name: "After", currency: null, country: null, region: null, taxId: null, business: false, balance: 0, metadata: {}, createdAt: 0, deletedAt: null });
      expect(store.getCustomer("cus_after_lock")?.name).toBe("After");
    } finally {
      store.close();
    }
    const done = await holder.done;
    expect(done.code).toBe(0);
    expect(done.stdout).toBe("locked\nreleased\n");
  }, 30_000);

  it("still gives up, with \"database is locked\", when the lock outlasts the 5 s busy timeout", async () => {
    const path = join(useTempDir(), "held-long.db");
    const holder = spawnWorker("hold-lock.ts", [path, "5400"]);
    await holder.waitFor("locked");
    const started = performance.now();
    expect(() => Store.open(path)).toThrow(/database is locked/);
    expect(performance.now() - started).toBeGreaterThan(4500);
    await holder.done;
  }, 30_000);
});
