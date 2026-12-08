/**
 * Slice 8, item 8 (second half): every number the demo prints, checked against the database it just wrote.
 *
 * The demo is imported in this process, unchanged. Two spies (nothing is replaced):
 *   - `Store.open` hands us the demo's own in-memory store;
 *   - `console.log` records each printed line together with a snapshot of that store at that very moment,
 * so a number printed before later steps changed the data is compared with the data as it was when printed. Every
 * number is then read back from the text and compared with the stored rows, recomputed independently where it is a
 * sum (VAT, discounts, usage, MRR).
 */
import { format } from "node:util";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Invoice } from "../../src/core/invoice.js";
import type { CreditNote } from "../../src/core/payments.js";
import type { Plan } from "../../src/core/plans.js";
import type { Subscription } from "../../src/core/subscription.js";
import { Store } from "../../src/storage/store.js";

interface Snap {
  readonly text: string;
  readonly invoices: Invoice[];
  readonly subscriptions: Subscription[];
  readonly creditNotes: CreditNote[];
  readonly deliveries: Array<{ webhookId: string; eventSeq: number; status: string }>;
  readonly events: Array<{ seq: number; type: string }>;
  readonly usage: Array<{ quantity: number; ts: number }>;
  readonly plans: Plan[];
}

const printed: Snap[] = [];
let store: Store;

beforeAll(async () => {
  const open = vi.spyOn(Store, "open");
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    const s = open.mock.results[0]?.value as Store;
    const rows = <T>(sql: string): T[] => s.db.all(sql).map((r) => JSON.parse(String(r["data"])) as T);
    printed.push({
      text: format(...args),
      invoices: rows<Invoice>("SELECT data FROM invoices ORDER BY created_at, id"),
      subscriptions: rows<Subscription>("SELECT data FROM subscriptions"),
      creditNotes: rows<CreditNote>("SELECT data FROM credit_notes"),
      deliveries: s.db.all("SELECT webhook_id, event_seq, status FROM deliveries ORDER BY event_seq").map((r) => ({ webhookId: String(r["webhook_id"]), eventSeq: Number(r["event_seq"]), status: String(r["status"]) })),
      events: s.db.all("SELECT seq, type FROM events ORDER BY seq").map((r) => ({ seq: Number(r["seq"]), type: String(r["type"]) })),
      usage: s.db.all("SELECT quantity, ts FROM usage_records").map((r) => ({ quantity: Number(r["quantity"]), ts: Number(r["ts"]) })),
      plans: rows<Plan>("SELECT data FROM plans"),
    });
  });
  await import("../../examples/demo.js");
  store = open.mock.results[0]?.value as Store;
  log.mockRestore();
  open.mockRestore();
}, 30_000);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "29 Jan 2026", written out from UTC parts, independently of the renderer. */
const day = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
/** "-15.00" -> -1500. */
const cents = (s: string) => Math.round(Number(s) * 100);

/** The snapshot whose text starts with `prefix`. */
const find = (prefix: string): Snap => {
  const s = printed.find((p) => p.text.startsWith(prefix));
  if (!s) throw new Error(`nothing printed starts with ${prefix}`);
  return s;
};

/** Every number of a printed invoice against the stored invoice as it was when it was printed. */
function checkInvoice(snap: Snap, number: string): Invoice {
  const inv = snap.invoices.find((i) => i.number === number) as Invoice;
  expect(inv, number).toBeDefined();
  const lines = snap.text.split("\n");
  expect(lines[1]).toBe(`Invoice ${number}    status: ${inv.status}`);
  expect(lines[2]).toBe(`Date: ${day(inv.createdAt)}    Due: ${day(inv.dueAt as number)}`);
  expect(inv.dueAt! - inv.createdAt).toBe(14 * 86_400_000);
  expect(lines[4]).toBe(`Period: ${day(inv.periodStart as number)} to ${day(inv.periodEnd as number)}`);
  // Line rows: "<description>  <qty>  <amount>", each followed by its discount row.
  const body = lines.slice(lines.findIndex((l) => /^-+$/.test(l)) + 1);
  const end = body.findIndex((l) => /^-+$/.test(l));
  const rows = body.slice(0, end).map((l) => /^(.*?)\s+(\d+)?\s+(-?\d+\.\d{2})$/.exec(l) as RegExpExecArray);
  let r = 0;
  for (const line of inv.lines) {
    const row = rows[r++] as RegExpExecArray;
    expect([row[1]?.trim(), Number(row[2]), cents(row[3] as string)]).toEqual([line.description, line.quantity, line.amount]);
    if (line.discountAmount !== 0) expect(cents((rows[r++] as RegExpExecArray)[3] as string)).toBe(-line.discountAmount);
  }
  expect(r).toBe(rows.length);
  // Totals, and their arithmetic recomputed.
  const totals = Object.fromEntries(body.slice(end + 1).map((l) => /^(.*?)\s{2,}(-?\d+\.\d{2})$/.exec(l) as RegExpExecArray).map((m) => [m[1], cents(m[2] as string)]));
  const subtotal = inv.lines.reduce((s, l) => s + l.amount, 0);
  const discount = inv.lines.reduce((s, l) => s + l.discountAmount, 0);
  const vat = Math.round(((subtotal - discount) * 19) / 100);
  expect(totals).toEqual({ Subtotal: subtotal, Discount: -discount, "VAT 19%": vat, Total: subtotal - discount + vat, "Amount due": inv.amountDue - inv.amountPaid });
  expect([inv.subtotal, inv.discountTotal, inv.taxExclusive, inv.total]).toEqual([subtotal, discount, vat, subtotal - discount + vat]);
  return inv;
}

describe("every number the demo printed matches what it stored", () => {
  it("printed 12 things and ended with OK", () => {
    expect(printed.map((p) => p.text).filter((t) => !t.startsWith("\n==")).map((t) => t.trimStart().split("\n")[0])).toEqual([
      "Billkeeper", "Billkeeper", "subscription: unpaid", "aging: []", "credit note CN-2026-000001",
      "23 delivered to https://example.com/hooks; first events: subscription.coupon_applied, subscription.created, subscription.trial_ended, invoice.created, invoice.finalized, invoice.paid",
      "MRR: {\"EUR\":7500}", "events recorded: 41",
      "scheduled update to 6 seats for 2026-06-06 (status pending)",
      "preview of that renewal: Team x 6 (6 Jun 2026 to 6 Jul 2026), total 107.10 EUR",
      "after the run: the change is applied; invoice INV-2026-000006: Team x 6 (6 Jun 2026 to 6 Jul 2026), total 107.10 EUR",
      "OK",
    ]);
  });

  it("the first invoice: 5 seats x 15.00 = 75.00, 20% off = 60.00, 19% VAT = 11.40, total 71.40, nothing due", () => {
    const snap = printed.filter((p) => p.text.startsWith("Billkeeper"))[0] as Snap;
    const inv = checkInvoice(snap, "INV-2026-000001");
    expect([inv.subtotal, inv.discountTotal, inv.taxExclusive, inv.total, inv.status]).toEqual([7500, 1500, 1140, 7140, "paid"]);
    expect(snap.plans[0]?.pricing).toEqual({ model: "per_unit", unitAmount: 1500 });
  });

  it("the renewal: the seats again plus 16,000 recorded calls, 10,000 of them included, all at 0.01 and 20% off", () => {
    const snap = printed.filter((p) => p.text.startsWith("Billkeeper"))[1] as Snap;
    const inv = checkInvoice(snap, "INV-2026-000002");
    const usageLine = inv.lines.find((l) => l.kind === "usage")!;
    const used = snap.usage.filter((u) => u.ts >= (usageLine.periodStart as number) && u.ts < (usageLine.periodEnd as number)).reduce((s, u) => s + u.quantity, 0);
    const included = snap.plans[0]?.usage?.includedUnits as number;
    expect(usageLine.description.startsWith(`api_calls: ${used} used, ${included} included`)).toBe(true);
    expect([used, included, usageLine.quantity, usageLine.amount]).toEqual([16_000, 10_000, used - included, (used - included) * 1]);
    expect(inv.total).toBe(12852);
  });

  it("subscription: unpaid — the stored status when it was printed", () => {
    const snap = find("subscription:");
    expect(snap.subscriptions.map((s) => s.status)).toEqual(["unpaid"]);
  });

  it("aging: [] — no invoice was open when it was printed (the failed one had been written off)", () => {
    const snap = find("aging:");
    expect(snap.invoices.filter((i) => i.status === "open")).toEqual([]);
    expect(snap.invoices.map((i) => i.status)).toEqual(["paid", "paid", "uncollectible"]);
  });

  it("credit note CN-2026-000001: the only credit note, 10.00 against the first invoice", () => {
    const snap = find("credit note");
    expect(snap.creditNotes).toHaveLength(1);
    expect(snap.creditNotes[0]).toMatchObject({ number: "CN-2026-000001", amount: 1000, kind: "refund", reason: "goodwill", invoiceId: snap.invoices[0]?.id });
  });

  it("23 delivered to the demo endpoint, and the first six event types in order", () => {
    const snap = find("23 delivered");
    const delivered = snap.deliveries.filter((d) => d.webhookId === "whk_demo" && d.status === "delivered");
    expect(delivered).toHaveLength(23);
    expect(snap.deliveries.every((d) => d.status === "delivered")).toBe(true);
    const typeOf = new Map(snap.events.map((e) => [e.seq, e.type]));
    const printedTypes = snap.text.split("first events: ")[1]?.split(", ");
    expect(delivered.slice(0, 6).map((d) => typeOf.get(d.eventSeq))).toEqual(printedTypes);
    // Exactly the invoice.* and subscription.* events, which the endpoint listens to.
    expect(delivered.length).toBe(snap.events.filter((e) => /^(invoice|subscription)\./.test(e.type)).length);
  });

  it("MRR {\"EUR\":7500}: the one active subscription, 5 seats x 15.00, per month", () => {
    const snap = find("MRR:");
    const paying = snap.subscriptions.filter((s) => s.status === "active" || s.status === "past_due");
    expect(paying).toHaveLength(1);
    const plan = snap.plans.find((p) => p.id === paying[0]?.planId) as Plan;
    expect(JSON.parse(snap.text.slice("MRR: ".length))).toEqual({ [plan.currency]: (paying[0]?.quantity as number) * (plan.pricing as { unitAmount: number }).unitAmount });
  });

  it("events recorded: 41 — the rows in the event table, and the last seq", () => {
    const snap = find("events recorded:");
    expect(snap.events).toHaveLength(41);
    expect(snap.events.at(-1)?.seq).toBe(41);
    expect(store.lastEventSeq()).toBe(65); // the demo's scheduled-change part adds 24 more after this line was printed
  });
});
