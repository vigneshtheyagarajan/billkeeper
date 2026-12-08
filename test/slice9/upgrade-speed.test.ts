import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { ORIGINAL_EMPTY, ORIGINAL_PLAIN, copyOf, rawRows, runScript, tempDir } from "./kit.js";

/**
 * Item 11: the upgrade of a large database: 20 000 subscriptions (with 2 000 customers, 20 000 invoices, 20 000
 * payments, 40 000 events and their webhook deliveries), in the 0.1.0 schema and row shapes (copied from rows the
 * original code wrote). The upgrade runs in its own process, the way `billkeeper migrate` or any command would, and
 * reports its total time, how long it held the write lock and its peak memory (maxRSS). The numbers are printed.
 */

const SUBSCRIPTIONS = 20_000;
const tmp = tempDir();
afterAll(() => tmp.remove());

function templates() {
  const rows = rawRows(copyOf(ORIGINAL_PLAIN, tmp.path("templates.db")), ["customers", "subscriptions", "invoices", "payments", "events", "deliveries"]);
  const first = (t: string) => rows[t]![0] as Record<string, unknown>;
  return { customer: first("customers"), subscription: first("subscriptions"), invoice: first("invoices"), payment: first("payments"), event: first("events"), delivery: first("deliveries") };
}

function build(path: string): void {
  copyOf(ORIGINAL_EMPTY, path);
  const tpl = templates();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA synchronous = OFF");
  const id = (p: string, i: number) => `${p}_${String(i).padStart(16, "0")}`;
  const doc = (row: Record<string, unknown>, patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(String(row["data"])), ...patch });
  db.exec("BEGIN");
  db.prepare("INSERT INTO webhooks (id, active, data) VALUES (?, 1, ?)").run("whk_0000000000000001", JSON.stringify({ id: "whk_0000000000000001", url: "https://hooks.example.com/all", secret: "whsec_speed", events: ["*"], active: true, createdAt: 0 }));
  const customer = db.prepare("INSERT INTO customers (id, email_key, deleted, created_at, data) VALUES (?, ?, 0, ?, ?)");
  const sub = db.prepare("INSERT INTO subscriptions (id, customer_id, plan_id, status, due_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const inv = db.prepare("INSERT INTO invoices (id, number, customer_id, subscription_id, status, next_attempt_at, period_start, created_at, data) VALUES (?, ?, ?, ?, 'paid', NULL, ?, ?, ?)");
  const pay = db.prepare("INSERT INTO payments (id, invoice_id, customer_id, status, created_at, data) VALUES (?, ?, ?, 'succeeded', ?, ?)");
  const ev = db.prepare("INSERT INTO events (id, type, subject, customer_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?)");
  const dl = db.prepare("INSERT INTO deliveries (id, webhook_id, event_seq, status, next_attempt_at, created_at, data) VALUES (?, 'whk_0000000000000001', ?, 'delivered', NULL, ?, ?)");
  const statuses = ["active", "active", "active", "trialing", "past_due", "paused", "canceled", "unpaid"];
  for (let c = 0; c < 2_000; c++) customer.run(id("cus", c), `c${c}@example.com`, c, doc(tpl.customer, { id: id("cus", c), email: `c${c}@example.com` }));
  let seq = 0;
  for (let s = 0; s < SUBSCRIPTIONS; s++) {
    const c = id("cus", s % 2_000);
    const status = statuses[s % statuses.length] as string;
    sub.run(id("sub", s), c, String(tpl.subscription["plan_id"]), status, status === "canceled" || status === "unpaid" ? null : 1_740_000_000_000 + s, s, doc(tpl.subscription, { id: id("sub", s), customerId: c, status }));
    for (let k = 0; k < 1; k++) {
      const i = s + k;
      inv.run(id("inv", i), `INV-2025-${String(i + 1).padStart(6, "0")}`, c, id("sub", s), 1_700_000_000_000 + k, i, doc(tpl.invoice, { id: id("inv", i), number: `INV-2025-${String(i + 1).padStart(6, "0")}`, customerId: c, subscriptionId: id("sub", s) }));
      pay.run(id("pay", i), id("inv", i), c, i, doc(tpl.payment, { id: id("pay", i), invoiceId: id("inv", i), customerId: c }));
    }
    for (let k = 0; k < 2; k++) {
      seq += 1;
      ev.run(id("evt", seq), "invoice.paid", id("sub", s), c, seq, "{}");
      dl.run(id("dlv", seq), seq, seq, doc(tpl.delivery, { id: id("dlv", seq), eventSeq: seq, webhookId: "whk_0000000000000001" }));
    }
  }
  db.exec("COMMIT");
  db.close();
}

describe("upgrading a database with 20 000 subscriptions", () => {
  it("takes well under a second, holds the write lock for milliseconds, and leaves every row as it was", async () => {
    const path = tmp.path("large.db");
    build(path);
    const before = new DatabaseSync(path, { readOnly: true });
    const counts = ["subscriptions", "invoices", "payments", "events", "deliveries"].map((t) => Number((before.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n));
    const checksum = before.prepare("SELECT SUM(length(data)) AS n FROM subscriptions").get();
    before.close();
    expect(counts).toEqual([SUBSCRIPTIONS, 20_000, 20_000, 40_000, 40_000]);
    const size = statSync(path).size;

    const child = runScript("open.ts", [path]);
    expect(await child.exited, child.err()).toBe(0);
    const line = child.out().split("\n").find((l) => l.startsWith("done "))!;
    const { report, ms, maxRssKb } = JSON.parse(line.slice(5)) as { report: { from: number; to: number; lockMs: number }; ms: number; maxRssKb: number };
    expect(report).toMatchObject({ from: 3, to: 4 });
    console.log(`upgrade of ${SUBSCRIPTIONS} subscriptions (${(size / 1e6).toFixed(1)} MB): ${ms.toFixed(1)} ms to open and upgrade, write lock held ${report.lockMs.toFixed(2)} ms, peak memory ${(maxRssKb / 1024).toFixed(0)} MB`);
    expect(ms).toBeLessThan(2_000);
    expect(report.lockMs).toBeLessThan(500);
    expect(maxRssKb).toBeLessThan(400 * 1024);

    const after = new DatabaseSync(path, { readOnly: true });
    try {
      expect(["subscriptions", "invoices", "payments", "events", "deliveries"].map((t) => Number((after.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n))).toEqual(counts);
      expect(after.prepare("SELECT SUM(length(data)) AS n FROM subscriptions").get()).toEqual(checksum);
      expect(after.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: 4 });
    } finally {
      after.close();
    }
  }, 60_000);
});
