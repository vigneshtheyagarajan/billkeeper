import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { BOOK_TABLES, ORIGINAL, ORIGINAL_PLAIN, ORIGINAL_VERSION, copyOf, rawRows, schemaOf, tempDir, versionsOf } from "./kit.js";

/**
 * Item 1: a database written by the original code (0.1.0: test/slice9/fixtures/original-0.1.0.db, made by running
 * fixtures/book.ts on that code; see fixtures/generate.ts) is upgraded by opening it with the current code. Every row
 * of every table, and so every money column, must be exactly as it was; the only additions are the new table and
 * its schema_migrations row.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());

/** Every money value in the book, by where it lives, so a change in one shows by name. */
function moneyOf(path: string): Record<string, number | string> {
  const db = new DatabaseSync(path, { readOnly: true });
  const out: Record<string, number | string> = {};
  const put = (k: string, v: unknown) => {
    if (v === undefined || v === null) return;
    out[k] = typeof v === "number" ? v : String(v);
  };
  try {
    for (const r of db.prepare("SELECT data FROM customers ORDER BY rowid").all()) {
      const c = JSON.parse(String(r["data"]));
      put(`customer ${c.email} balance`, c.balance);
    }
    for (const r of db.prepare("SELECT data FROM plans ORDER BY rowid").all()) {
      const p = JSON.parse(String(r["data"]));
      put(`plan ${p.name} pricing`, JSON.stringify(p.pricing));
      if (p.usage) put(`plan ${p.name} usage pricing`, JSON.stringify(p.usage.pricing));
    }
    for (const r of db.prepare("SELECT data FROM coupons ORDER BY rowid").all()) {
      const c = JSON.parse(String(r["data"]));
      put(`coupon ${c.code} amountOff`, c.amountOff);
      put(`coupon ${c.code} percentPpm`, c.percentPpm);
      put(`coupon ${c.code} minSubtotal`, c.minSubtotal);
    }
    for (const r of db.prepare("SELECT data FROM invoices ORDER BY rowid").all()) {
      const i = JSON.parse(String(r["data"]));
      for (const k of ["subtotal", "discountTotal", "taxExclusive", "taxInclusive", "total", "creditApplied", "balanceCredited", "amountDue", "amountPaid"]) put(`invoice ${i.number ?? i.id} ${k}`, i[k]);
      i.lines.forEach((l: any, n: number) => {
        for (const k of ["unitAmount", "amount", "discountAmount", "taxAmount"]) put(`invoice ${i.number ?? i.id} line ${n} ${k}`, l[k]);
      });
    }
    for (const r of db.prepare("SELECT data FROM payments ORDER BY rowid").all()) {
      const p = JSON.parse(String(r["data"]));
      put(`payment ${p.gatewayRef}#${p.attempt} amount`, p.amount);
      put(`payment ${p.gatewayRef}#${p.attempt} refunded`, p.refunded);
    }
    for (const r of db.prepare("SELECT data FROM refunds ORDER BY rowid").all()) put(`refund ${JSON.parse(String(r["data"])).gatewayRef} amount`, JSON.parse(String(r["data"])).amount);
    for (const r of db.prepare("SELECT data FROM credit_notes ORDER BY rowid").all()) put(`credit note ${JSON.parse(String(r["data"])).number} amount`, JSON.parse(String(r["data"])).amount);
    for (const r of db.prepare("SELECT id, amount, balance_after FROM balance_entries ORDER BY id").all()) {
      put(`balance entry ${r["id"]} amount`, r["amount"]);
      put(`balance entry ${r["id"]} balance_after`, r["balance_after"]);
    }
    for (const r of db.prepare("SELECT rowid, quantity FROM usage_records ORDER BY rowid").all()) put(`usage ${r["rowid"]} quantity`, r["quantity"]);
    return out;
  } finally {
    db.close();
  }
}

describe("upgrading a database written by the original code", () => {
  for (const [name, fixture] of [["the book with the 0.1.0 replay damage", ORIGINAL], ["the plain book", ORIGINAL_PLAIN]] as const) {
    it(`${name}: every row and every money value is unchanged; only the new table and its version row are added`, () => {
      const path = copyOf(fixture, tmp.path(`${fixture.split("/").pop()}`));
      expect(versionsOf(path).map((v) => v.version)).toEqual([1, 2, 3]);
      const rowsBefore = rawRows(path);
      const moneyBefore = moneyOf(path);
      const schemaBefore = schemaOf(path);
      const versionsBefore = new DatabaseSync(path, { readOnly: true }).prepare("SELECT * FROM schema_migrations ORDER BY version").all();

      const store = Store.open(path);
      expect(store.db.migration).toMatchObject({ from: ORIGINAL_VERSION, to: 4, applied: [{ version: 4, name: "scheduled subscription changes" }] });
      store.close();

      expect(rawRows(path)).toEqual(rowsBefore);
      expect(moneyOf(path)).toEqual(moneyBefore);
      expect(Object.keys(moneyBefore).length).toBeGreaterThan(150);
      // The old schema objects are untouched; the new ones are the scheduled_changes table and its two indexes.
      const schemaAfter = schemaOf(path);
      expect(schemaAfter.filter((s) => !schemaBefore.includes(s)).map((s) => s.split(":")[0])).toEqual([
        "index scheduled_changes_pending", "index scheduled_changes_subscription", "table scheduled_changes",
      ]);
      expect(schemaBefore.filter((s) => !schemaAfter.includes(s))).toEqual([]);
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const versions = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
        expect(versions.slice(0, 3)).toEqual(versionsBefore);
        expect(versions[3]).toMatchObject({ version: 4, name: "scheduled subscription changes" });
        expect(db.prepare("SELECT COUNT(*) AS n FROM scheduled_changes").get()).toEqual({ n: 0 });
        expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        db.close();
      }
    });
  }

  it("the fixture really holds a bit of everything 0.1.0 could store", () => {
    const rows = rawRows(copyOf(ORIGINAL, tmp.path("look.db")));
    const statuses = (t: string) => [...new Set((rows[t] as Array<{ status: string }>).map((r) => r.status))].sort();
    expect(statuses("subscriptions")).toEqual(["active", "canceled", "past_due", "paused", "trialing", "unpaid"]);
    expect(statuses("invoices")).toEqual(["open", "paid", "uncollectible", "void"]);
    expect(statuses("payments")).toEqual(["failed", "succeeded"]);
    expect(statuses("deliveries")).toEqual(["delivered", "pending"]);
    for (const t of BOOK_TABLES) expect(rows[t]!.length, t).toBeGreaterThan(0);
    const cancelAtEnd = (rows["subscriptions"] as Array<{ data: string }>).map((r) => JSON.parse(r.data)).filter((s) => s.cancelAtPeriodEnd);
    expect(cancelAtEnd).toHaveLength(1);
    const kinds = (rows["credit_notes"] as Array<{ data: string }>).map((r) => JSON.parse(r.data).kind).sort();
    expect(kinds).toEqual(["balance", "refund"]);
    // The 0.1.0 replay damage: one charge recorded twice.
    const refs = (rows["payments"] as Array<{ data: string }>).map((r) => JSON.parse(r.data)).filter((p) => p.status === "succeeded").map((p) => `${p.gatewayRef}#${p.attempt}`);
    expect(refs.length - new Set(refs).size).toBe(1);
  });
});
