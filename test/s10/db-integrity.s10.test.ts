/**
 * Slice 10, item 9: BUG-18 (transactions refuse async callbacks) and BUG-24 (the integrity check reads invoice
 * numbers from the right, so any prefix works) fixed.
 */
import { describe, expect, it } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { Db } from "../../src/storage/db.js";
import { useBilling } from "../helpers/index.js";

function table(): Db {
  const db = new Db();
  db.exec("CREATE TABLE t (x INTEGER)");
  return db;
}
const xs = (db: Db) => db.all("SELECT x FROM t ORDER BY x").map((r) => r["x"]);

describe("BUG-18: a transaction callback must be synchronous", () => {
  it("refuses an async function before running it: nothing is written, even by its first statement", async () => {
    const db = table();
    let ran = false;
    expect(() => db.tx((async () => {
      ran = true;
      db.run("INSERT INTO t VALUES (1)");
    }) as never)).toThrow(TypeError);
    await new Promise((r) => setImmediate(r)); // a full turn of the event loop: anything queued has run
    expect(ran).toBe(false);
    expect(xs(db)).toEqual([]);
    db.tx(() => db.run("INSERT INTO t VALUES (2)")); // the connection is usable afterwards: no transaction left open
    expect(xs(db)).toEqual([2]);
  });

  it("rolls back a plain function that returns a promise, and its later rejection is not reported as unhandled", async () => {
    const db = table();
    expect(() => db.tx(() => {
      db.run("INSERT INTO t VALUES (1)");
      return Promise.reject(new Error("late"));
    })).toThrow("a transaction callback must be synchronous");
    await new Promise((r) => setImmediate(r)); // an unhandled rejection is reported by then, and would fail this file
    expect(xs(db)).toEqual([]);
  });

  it("refuses a thenable inside a nested transaction too, rolling back only the inner work", () => {
    const db = table();
    db.tx(() => {
      db.run("INSERT INTO t VALUES (1)");
      expect(() => db.tx(() => {
        db.run("INSERT INTO t VALUES (2)");
        return { then: () => undefined } as never;
      })).toThrow(TypeError);
      db.run("INSERT INTO t VALUES (3)");
    });
    expect(xs(db)).toEqual([1, 3]);
  });

  it("keeps returning what a synchronous callback returns, objects and functions included", () => {
    const db = table();
    const obj = { then: 1 }; // a `then` that is not a function is not a promise
    expect(db.tx(() => obj)).toBe(obj);
    const fn = () => 5;
    expect(db.tx(() => fn)).toBe(fn);
    expect(db.tx(() => null)).toBeNull();
  });
});

describe("BUG-24: any invoice prefix, dashes and digits included", () => {
  it.each(["ACME-INV", "acme", "BK-2025", "X"])("with prefix %s: a clean book has no findings, and a gap is found", async (prefix) => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z", options: { invoicePrefix: prefix } });
    const a = await t.subscribe();
    const b = await t.subscribe();
    expect(a.invoice?.number).toBe(`${prefix}-2026-000001`);
    expect(verifyIntegrity(t.ctx).findings).toEqual([]);
    t.store.putInvoice({ ...b.invoice!, number: `${prefix}-2026-000003` });
    expect(verifyIntegrity(t.ctx).findings.map((f) => [f.check, f.subject, f.message])).toEqual([["invoice-number-gap", "2026", "expected number 2, found 3"]]);
  });

  it("numbers each year from 1, and checks each year on its own", async () => {
    const t = useBilling({ start: "2026-12-15T00:00:00Z", options: { invoicePrefix: "ACME-INV" } });
    const { subscription } = await t.subscribe();
    t.at("2027-01-15T00:00:00Z");
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).map((i) => i.number)).toEqual(["ACME-INV-2026-000001", "ACME-INV-2027-000001"]);
    expect(verifyIntegrity(t.ctx).findings).toEqual([]);
  });

  it("still warns about a number that has no year and sequence at its end", async () => {
    const t = useBilling({ options: { invoicePrefix: "ACME-INV" } });
    const { invoice } = await t.subscribe();
    t.store.putInvoice({ ...invoice!, number: "ACME-INV-last" });
    expect(verifyIntegrity(t.ctx).findings.map((f) => [f.check, f.severity])).toEqual([["invoice-number-format", "warning"]]);
  });
});
