/**
 * src/storage/backup.ts: a consistent copy of the live database in one file (VACUUM INTO), refusing to overwrite and
 * to run inside a transaction. There is no restore function: restoring means copying the backup file to where the
 * database should live and opening it with Store.open, which is what these tests do.
 */
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { backupTo, snapshot } from "../../src/storage/backup.js";
import { Store } from "../../src/storage/store.js";
import { StateError } from "../../src/util/errors.js";
import { type TestBilling, makeBilling, runJsonWorker, useTempDir } from "../helpers/index.js";

/** Restore = copy the backup to a new path and open it. */
function restore(backupPath: string, dir: string, name = "restored.db"): string {
  const target = join(dir, name);
  copyFileSync(backupPath, target);
  return target;
}

function open(path: string): TestBilling {
  const t = makeBilling({ dbPath: path, start: "2026-06-01T00:00:00Z" });
  onTestFinished(() => t.close());
  return t;
}

/** A billing history with most kinds of rows: customers, plans, coupon, tax, invoices, payments, a failed charge, refunds, credit, usage, events and a webhook. */
async function history(t: TestBilling): Promise<void> {
  t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  t.store.tx(() => t.store.putWebhook({ id: "whk_backup", url: "https://example.com/h", secret: "whsec_x", events: ["*"], active: true, createdAt: t.now() }));
  const plan = t.plan({ currency: "EUR", pricing: { model: "per_unit", unitAmount: 1500 }, usage: { meter: "api_calls", includedUnits: 100, pricing: { model: "per_unit", unitAmount: 1 } } });
  t.billing.createCoupon({ code: "BACKUP10", kind: "percent", percentOff: "10", duration: "forever" });
  const anna = t.customer({ email: "anna@example.test", country: "DE" });
  const ben = t.customer({ email: "ben@example.test", country: "FR" });
  const a = await t.subscribe({ customer: anna, plan, body: { quantity: 3, couponCode: "BACKUP10" } });
  await t.subscribe({ customer: ben, plan });
  t.billing.recordUsage(a.subscription.id, { meter: "api_calls", quantity: 250, idempotencyKey: "u-1" });
  t.gateway.failNext(ben.id, "insufficient_funds");
  t.advanceDays(31);
  await t.run();
  t.advanceDays(1);
  await t.run(); // Ben's retry succeeds
  const payment = t.store.listPaymentsForInvoice(t.store.listInvoicesForCustomer(anna.id)[0]?.id as string).find((p) => p.status === "succeeded");
  await t.billing.refundPayment({ paymentId: payment?.id, amount: 500, reason: "goodwill" });
  await t.billing.refundPayment({ paymentId: payment?.id, amount: 300, toBalance: true });
}

/** Everything a restore must reproduce exactly. */
function fingerprint(s: Store) {
  return {
    version: s.db.schemaVersion(),
    counts: snapshot(s, 0).counts,
    invoiceNumbers: s.listInvoices(null, 1000, null).items.map((i) => [i.id, i.number, i.status, i.total, i.amountPaid]).sort(),
    balances: s.listCustomers(1000, null).items.map((c) => [c.id, c.balance, s.listBalanceEntries(c.id).length]).sort(),
    lastEvent: s.lastEventSeq(),
    sequences: s.db.all("SELECT name, value FROM sequences ORDER BY name"),
    settings: s.db.all("SELECT key, value FROM settings ORDER BY key"),
  };
}

describe("backupTo", () => {
  it("writes a copy that restores into a new file with identical data, and passes the integrity check", async () => {
    const dir = useTempDir();
    const live = open(join(dir, "live.db"));
    await history(live);
    live.expectHealthy();
    const before = fingerprint(live.store);
    expect(before.counts["invoices"]).toBeGreaterThanOrEqual(4);
    expect(before.counts["refunds"]).toBe(2);

    backupTo(live.store, join(dir, "backup.db"));
    const restored = open(restore(join(dir, "backup.db"), dir));
    expect(fingerprint(restored.store)).toEqual(before);
    expect(verifyIntegrity(restored.ctx)).toMatchObject({ ok: true, findings: [] });
    expect(restored.store.db.get("PRAGMA journal_mode")?.["journal_mode"]).toBe("wal");
  });

  it("gives a restored database that carries on where the original stopped (numbering, balances)", async () => {
    const dir = useTempDir();
    const live = open(join(dir, "live.db"));
    await history(live);
    backupTo(live.store, join(dir, "backup.db"));
    const lastNumber = live.store.listInvoices(null, 1000, null).items.map((i) => i.number as string).sort().at(-1);
    const restored = open(restore(join(dir, "backup.db"), dir));
    restored.at(live.now());
    const { invoice } = await restored.subscribe({ customer: { email: "carol@example.test" } });
    expect(lastNumber).toBe("INV-2026-000004");
    expect(invoice?.number).toBe("INV-2026-000005");
    restored.expectHealthy();
  });

  it("copies only committed data while another handle is in the middle of writing", () => {
    const dir = useTempDir();
    const path = join(dir, "live.db");
    const a = Store.open(path);
    const b = Store.open(path);
    onTestFinished(() => {
      a.close();
      b.close();
    });
    a.setSetting("committed", true);
    b.db.exec("BEGIN IMMEDIATE");
    b.setSetting("uncommitted", true);
    backupTo(a, join(dir, "backup.db"));
    b.db.exec("COMMIT");
    const r = Store.open(restore(join(dir, "backup.db"), dir));
    onTestFinished(() => r.close());
    expect(r.getSetting("committed", false)).toBe(true);
    expect(r.getSetting("uncommitted", false)).toBe(false);
  });

  it("takes consistent backups while another process keeps writing billing data", async () => {
    const dir = useTempDir();
    const path = join(dir, "live.db");
    Store.open(path).close();
    const writer = runJsonWorker<{ customers: number }>("billing-writer.ts", [path, "2500", "w"]);
    const reader = Store.open(path);
    onTestFinished(() => reader.close());
    const customerCounts: number[] = [];
    let writing = true;
    void writer.then(() => (writing = false), () => (writing = false));
    // Back up again and again for as long as the writer is writing (until its process ends), at least twice.
    for (let i = 0; writing || i < 2; i++) {
      const file = join(dir, `backup-${i}.db`);
      backupTo(reader, file);
      const copy = makeBilling({ dbPath: restore(file, dir, `restored-${i}.db`) });
      try {
        const report = verifyIntegrity(copy.ctx);
        expect(report.findings).toEqual([]);
        customerCounts.push(report.checked.customers);
      } finally {
        copy.close();
      }
      await new Promise((r) => setImmediate(r)); // let the writer's exit be noticed
    }
    const { customers } = await writer;
    expect(customers).toBeGreaterThan(0);
    expect(customerCounts.length).toBeGreaterThan(1);
    expect(customerCounts).toEqual([...customerCounts].sort((x, y) => x - y)); // later backups never have less
    const final = Store.open(path);
    onTestFinished(() => final.close());
    expect(snapshot(final, 0).counts["customers"]).toBe(customers);
  }, 60_000);

  it("backs up an in-memory database to a file", () => {
    const dir = useTempDir();
    const s = Store.open();
    onTestFinished(() => s.close());
    s.setSetting("k", { v: 1 });
    backupTo(s, join(dir, "mem-backup.db"));
    const r = Store.open(join(dir, "mem-backup.db"));
    onTestFinished(() => r.close());
    expect(r.getSetting("k", null)).toEqual({ v: 1 });
  });

  it("refuses to overwrite an earlier backup, and leaves it alone", () => {
    const dir = useTempDir();
    const s = Store.open();
    onTestFinished(() => s.close());
    const target = join(dir, "existing.db");
    s.setSetting("generation", 1);
    backupTo(s, target);
    const before = readFileSync(target);
    s.setSetting("generation", 2);
    expect(() => backupTo(s, target)).toThrow(/already exists/);
    expect(readFileSync(target).equals(before)).toBe(true);
  });

  it("refuses to overwrite any other non-empty file, and leaves it alone", () => {
    const dir = useTempDir();
    const s = Store.open();
    onTestFinished(() => s.close());
    const target = join(dir, "notes.txt");
    writeFileSync(target, "precious");
    expect(() => backupTo(s, target)).toThrow(); // SQLite says "file is not a database"
    expect(readFileSync(target, "utf8")).toBe("precious");
  });

  it("fills an existing empty file (nothing is lost; SQLite treats it as a new database)", () => {
    const dir = useTempDir();
    const s = Store.open();
    onTestFinished(() => s.close());
    const target = join(dir, "placeholder.db");
    writeFileSync(target, "");
    backupTo(s, target);
    expect(statSync(target).size).toBeGreaterThan(0);
  });

  it("refuses to run inside a transaction", () => {
    const dir = useTempDir();
    const s = Store.open();
    onTestFinished(() => s.close());
    expect(() => s.tx(() => backupTo(s, join(dir, "x.db")))).toThrow(StateError);
    expect(existsSync(join(dir, "x.db"))).toBe(false);
  });

  it.each([
    ["a parent-directory step", "../escape.db"],
    ["two dots anywhere in the name", "backup..db"],
    ["a quote", "it's.db"],
    ["a URI", "file:backup.db"],
    ["a semicolon", "a.db; DROP TABLE customers"],
    ["an empty path", ""],
  ])("refuses %s in the path", (_what, name) => {
    const dir = useTempDir();
    const s = Store.open();
    onTestFinished(() => s.close());
    const path = name === "" ? "" : `${dir}/${name}`;
    expect(() => backupTo(s, path)).toThrow(StateError);
  });

  it("accepts ordinary absolute paths with spaces, dashes and underscores", () => {
    const dir = useTempDir();
    const s = Store.open();
    onTestFinished(() => s.close());
    const target = join(dir, "nightly backup_2026-06-01.db");
    backupTo(s, target);
    expect(statSync(target).size).toBeGreaterThan(0);
  });
});

describe("snapshot", () => {
  it("counts the rows of every business table and reports the schema version", async () => {
    const dir = useTempDir();
    const t = open(join(dir, "live.db"));
    await history(t);
    const snap = snapshot(t.store, 1234);
    expect(snap.version).toBe(4);
    expect(snap.takenAt).toBe(1234);
    expect(Object.keys(snap.counts).sort()).toEqual(["balance_entries", "coupons", "credit_notes", "customers", "deliveries", "events", "idempotency_keys", "invoices", "payments", "plans", "redemptions", "refunds", "scheduled_changes", "sequences", "settings", "subscriptions", "tax_rates", "usage_records", "webhooks"]);
    expect(snap.counts).toMatchObject({ customers: 2, plans: 1, coupons: 1, webhooks: 1, refunds: 2, credit_notes: 2, usage_records: 1 });
    expect(snap.counts["events"]).toBe(t.store.lastEventSeq());
    // The "*" webhook got one delivery per event, except tax_rate.created, which happened before it existed.
    expect(snap.counts["deliveries"]).toBe((snap.counts["events"] as number) - 1);
  });
});
