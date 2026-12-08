/**
 * Several connections on one database file: two handles in this process taking turns, and several processes at once
 * (test/helpers/workers). The promises under test: optimistic updates never lose a write, and opening a database that
 * others are using does not fail.
 */
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { Store } from "../../src/storage/store.js";
import { ConflictError, StateError } from "../../src/util/errors.js";
import { customerFixture, runJsonWorker, subscriptionIn, useTempDir } from "../helpers/index.js";

function openStore(path: string): Store {
  const s = Store.open(path);
  onTestFinished(() => {
    try {
      s.close();
    } catch {
      /* closed by the test */
    }
  });
  return s;
}

/** A file database with one customer and one active subscription (version 1, quantity 1). */
function prepared(): { path: string; subId: string } {
  const path = join(useTempDir(), "race.db");
  const s = Store.open(path);
  s.insertCustomer(customerFixture({ id: "cus_fixture" }));
  s.putSubscription(subscriptionIn("active", { id: "sub_race", customerId: "cus_fixture", quantity: 1, version: 1 }));
  s.close();
  return { path, subId: "sub_race" };
}

describe("two writers racing on one subscription", () => {
  it("refuses the slower of two handles that read the same version", () => {
    const { path, subId } = prepared();
    const a = openStore(path);
    const b = openStore(path);
    const readByA = a.requireSubscription(subId);
    const readByB = b.requireSubscription(subId);
    a.tx(() => a.updateSubscription(readByA, { ...readByA, quantity: 2, version: 2 }));
    expect(() => b.tx(() => b.updateSubscription(readByB, { ...readByB, quantity: 3, version: 2 }))).toThrow(ConflictError);
    expect(b.requireSubscription(subId)).toMatchObject({ quantity: 2, version: 2 });
    const fresh = b.requireSubscription(subId);
    b.tx(() => b.updateSubscription(fresh, { ...fresh, quantity: 3, version: 3 })); // a fresh read succeeds
    expect(a.requireSubscription(subId)).toMatchObject({ quantity: 3, version: 3 });
  });

  it("never loses an update when four processes race: every success is counted exactly once", async () => {
    const { path, subId } = prepared();
    const results = await Promise.all([1, 2, 3, 4].map(() => runJsonWorker<{ ok: number; conflicts: number }>("subscription-writer.ts", [path, subId, "120"])));
    const ok = results.reduce((s, r) => s + r.ok, 0);
    const conflicts = results.reduce((s, r) => s + r.conflicts, 0);
    expect(ok + conflicts).toBe(4 * 120);
    expect(ok).toBeGreaterThan(0);
    const final = openStore(path).requireSubscription(subId);
    expect(final.version).toBe(1 + ok);
    expect(final.quantity).toBe(1 + ok); // each success added exactly one; nothing was overwritten
  }, 60_000);
});

describe("balance changes from two handles", () => {
  it("applies both, in order, each seeing the other's result", () => {
    const path = join(useTempDir(), "bal.db");
    const a = openStore(path);
    const b = openStore(path);
    a.insertCustomer(customerFixture({ id: "cus_1", balance: 0 }));
    a.adjustBalance("cus_1", 500, "a", null, 1);
    b.adjustBalance("cus_1", -200, "b", null, 2);
    expect(() => a.adjustBalance("cus_1", -301, "a again", null, 3)).toThrow(StateError);
    expect(a.requireCustomer("cus_1").balance).toBe(300);
    expect(b.listBalanceEntries("cus_1").map((e) => e.balanceAfter)).toEqual([500, 300]);
  });
});

describe("opening a database that other processes are using", () => {
  // BUG-19 (docs/testing.md): Db sets `PRAGMA busy_timeout` only after `PRAGMA journal_mode = WAL`. When another
  // process is opening or closing the same file at that moment, the journal-mode pragma gets SQLITE_BUSY and, with no
  // busy handler yet, fails at once with "database is locked" instead of waiting. A cron `billkeeper run` or `verify`
  // started next to a running server can crash on start. Measured: 12 of 60 concurrent opens failed; with the busy
  // timeout set first, 0 of 60.
  it("BUG-19: never fails to open while other processes open and close the same file", async () => {
    const path = join(useTempDir(), "churn.db");
    Store.open(path).close();
    const results = await Promise.all([1, 2, 3, 4].map(() => runJsonWorker<{ failures: number; messages: string[] }>("open-churn.ts", [path, "100"])));
    expect(results.flatMap((r) => r.messages)).toEqual([]);
    expect(results.reduce((s, r) => s + r.failures, 0)).toBe(0);
  }, 60_000);
});
