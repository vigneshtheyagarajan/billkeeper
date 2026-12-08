/**
 * Slice 7, item 10: random engine sequences, with every read-side number recomputed from scratch after every step.
 *
 * The steps are the shared engine steps (test/helpers/engineOps.ts) in a world with EUR, USD and JPY plans, plus four
 * of this slice's own: a clock tick without a billing run (so due gauges and aging buckets fill up), a write-off, and
 * a webhook dispatch against an endpoint that sometimes fails. Every sequence starts with one paying customer per
 * currency. After every step:
 *   - MRR, revenue (all time, and month by month adding up to it), aging and the overview equal the numbers
 *     recomputed from the raw rows (helpers.s7.ts, own pricing and rounding);
 *   - every customer's statement is internally consistent (opening + lines = closing, running balances, time order;
 *     for one customer per step, in turn, a split range joins up) and agrees with the invoices: closing = still owed
 *     (since the BUG-37 fix; before it every refund was added), credit = the customer's balance;
 *   - the metrics text parses strictly and every gauge and the counter equal a recount;
 *   - invoice search by status returns exactly the recounted invoices, newest first;
 *   - verifyIntegrity finds nothing.
 * The runs are split over parts so that no single test takes more than about two seconds.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { collectMetrics } from "../../src/billing/metrics.js";
import { agingReport, mrrReport, overview, revenueReport } from "../../src/billing/reports.js";
import { searchInvoices } from "../../src/billing/search.js";
import { customerStatement } from "../../src/billing/statements.js";
import type { Invoice } from "../../src/core/invoice.js";
import type { Refund } from "../../src/core/payments.js";
import { isBillingError } from "../../src/util/errors.js";
import { type Op, opArb, step, world } from "../helpers/engineOps.js";
import { HOUR, type TestBilling, webhookFixture } from "../helpers/index.js";
import {
  type ByCurrency, byLabel, liveCustomers, parsePrometheus, rows, sampleOf, scratchAging, scratchMetrics, scratchMrr,
  scratchRevenue, utcMonth,
} from "./helpers.s7.js";

// Sequential ids, so that a fast-check seed replays exactly the same sequence (see test/helpers/sequentialIds.ts).
vi.mock("../../src/util/ids.js", async (importOriginal) => (await import("../helpers/sequentialIds.js")).sequentialIds(await importOriginal()));

type ReadOp = { op: "tick"; hours: number } | { op: "writeOff"; i: number } | { op: "dispatch"; fail: boolean };
type AnyOp = Op | ReadOp;

const readOpArb: fc.Arbitrary<ReadOp> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant("tick" as const), hours: fc.oneof(fc.integer({ min: 1, max: 72 }), fc.integer({ min: 24, max: 24 * 100 })) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("writeOff" as const), i: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("dispatch" as const), fail: fc.boolean() }) },
);
const sequenceArb = fc.array(fc.oneof({ weight: 4, arbitrary: opArb as fc.Arbitrary<AnyOp> }, { weight: 1, arbitrary: readOpArb as fc.Arbitrary<AnyOp> }), { minLength: 8, maxLength: 40 });

const stats = { sequences: 0, steps: 0, invoices: 0, refunds: 0, writeOffs: 0, currencies: new Set<string>(), agingBuckets: new Set<string>(), dueGauges: 0 };

async function readStep(t: TestBilling, o: ReadOp): Promise<void> {
  switch (o.op) {
    case "tick":
      t.advance(o.hours * HOUR);
      return;
    case "writeOff": {
      const open = rows<Invoice>(t, "invoices").filter((i) => i.status === "open").sort((a, b) => a.id.localeCompare(b.id));
      const inv = open[o.i % Math.max(1, open.length)];
      if (inv) {
        t.billing.markUncollectible(inv.id);
        stats.writeOffs += 1;
      }
      return;
    }
    case "dispatch":
      await dispatchDue(t.ctx, { fetcher: async () => ({ status: o.fail ? 500 : 200 }), limit: 10_000 });
      return;
  }
}

const sumCurrencies = (parts: ByCurrency[]): ByCurrency => {
  const out: ByCurrency = {};
  for (const p of parts) for (const [c, n] of Object.entries(p)) out[c] = (out[c] ?? 0) + n;
  return out;
};

function expectReadSideTruthful(t: TestBilling): void {
  const now = t.now();
  // MRR
  const mrr = mrrReport(t.ctx);
  const sm = scratchMrr(t);
  expect(mrr.mrr, "MRR").toEqual(sm.mrr);
  expect(mrr.subscriptions).toBe(sm.subscriptions);
  expect(new Map(mrr.byPlan.map((p) => [p.planId, { subscriptions: p.subscriptions, mrr: p.mrr }]))).toEqual(sm.byPlan);
  expect(mrr.byPlan.map((p) => p.mrr)).toEqual([...mrr.byPlan.map((p) => p.mrr)].sort((a, b) => b - a));

  // Revenue, all time and by UTC month
  const all = revenueReport(t.ctx, 0, now + 1);
  const { from: _from, to: _to, ...totals } = all;
  expect(totals, "revenue").toEqual(scratchRevenue(t, 0, now + 1));
  const months: ReturnType<typeof revenueReport>[] = [];
  for (let y = 2026, m = 1; Date.UTC(y, m - 1, 1) <= now; m === 12 ? ((y += 1), (m = 1)) : (m += 1)) {
    const [from, to] = utcMonth(y, m);
    months.push(revenueReport(t.ctx, from, Math.min(to, now + 1)));
  }
  for (const key of ["invoiced", "collected", "refunded", "tax", "discounts"] as const) {
    expect(sumCurrencies(months.map((r) => r[key])), `months add up: ${key}`).toEqual(all[key]);
  }
  expect(months.reduce((s, r) => s + r.invoices, 0)).toBe(all.invoices);
  for (const c of Object.keys(all.invoiced)) stats.currencies.add(c);

  // Aging and overview
  const aging = agingReport(t.ctx, now);
  expect(aging, "aging").toEqual(scratchAging(t, now));
  for (const b of aging) if (b.invoices > 0) stats.agingBuckets.add(b.label);
  const o = overview(t.ctx);
  const invoices = rows<Invoice>(t, "invoices");
  expect(o.openInvoices).toBe(invoices.filter((i) => i.status === "open").length);
  expect(o.subscriptionsByStatus).toEqual(scratchMetrics(t).subscriptions);
  expect(o.mrr).toEqual(mrr.mrr);

  // Statements. What each customer still owes and was refunded, in one pass over the rows (outstanding() and
  // refundsOf() in helpers.s7.ts do the same per customer).
  const owed = new Map<string, number>();
  const refunded = new Map<string, number>();
  const live = new Set<string>();
  for (const i of invoices) {
    if (i.status === "open" || i.status === "uncollectible") owed.set(i.customerId, (owed.get(i.customerId) ?? 0) + i.amountDue - i.amountPaid);
    if (i.status !== "void") live.add(i.id);
  }
  for (const r of rows<Refund>(t, "refunds")) if (live.has(r.invoiceId)) refunded.set(r.customerId, (refunded.get(r.customerId) ?? 0) + r.amount);
  const customers = liveCustomers(t);
  customers.forEach((c, index) => {
    const s = customerStatement(t.ctx, c.id, 0, now + 1);
    expect(s.openingOwed).toBe(0);
    let running = 0;
    let last = -Infinity;
    for (const l of s.lines) {
      running += l.amount;
      expect(l.balanceOwed).toBe(running);
      expect(l.at).toBeGreaterThanOrEqual(last);
      last = l.at;
    }
    expect(s.closingOwed).toBe(running);
    expect(s.closingOwed, `statement of ${c.id}`).toBe(owed.get(c.id) ?? 0); // BUG-37 fixed: refunds no longer add to it
    expect(s.creditBalance).toBe(c.balance);
    // A split range joins up. One customer per step, in turn, to keep the steps cheap.
    if (index === stats.steps % customers.length) {
      const mid = Math.floor((Date.parse("2026-01-15T09:30:00Z") + now) / 2);
      const first = customerStatement(t.ctx, c.id, 0, mid);
      const second = customerStatement(t.ctx, c.id, mid, now + 1);
      expect(second.openingOwed).toBe(first.closingOwed);
      expect(first.lines.length + second.lines.length).toBe(s.lines.length);
    }
  });

  // Metrics
  const f = parsePrometheus(collectMetrics(t.ctx));
  const sx = scratchMetrics(t);
  expect({
    subscriptions: byLabel(f, "billkeeper_subscriptions", "status"),
    mrr: byLabel(f, "billkeeper_mrr_minor_units", "currency"),
    dueSubscriptions: sampleOf(f, "billkeeper_due_subscriptions"),
    awaitingCharge: sampleOf(f, "billkeeper_invoices_awaiting_charge"),
    dueForRetry: sampleOf(f, "billkeeper_invoices_due_for_retry"),
    deliveriesDue: sampleOf(f, "billkeeper_webhook_deliveries_due"),
    events: sampleOf(f, "billkeeper_events_total"),
    schemaVersion: sampleOf(f, "billkeeper_schema_version"),
  }, "metrics").toEqual(sx);
  stats.dueGauges += sx.dueSubscriptions + sx.dueForRetry + sx.awaitingCharge;

  // Search by status, newest first
  for (const status of ["open", "paid", "void", "uncollectible"]) {
    const expected = invoices.filter((i) => i.status === status).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)).map((i) => i.id);
    expect(searchInvoices(t.ctx, { status }, 1000).map((i) => i.id), `search ${status}`).toEqual(expected);
  }

  expect(verifyIntegrity(t.ctx).findings).toEqual([]);
}

const PARTS = [1, 2, 3, 4, 5, 6];
const RUNS_PER_PART = Number(process.env.FC_RUNS ?? 300) >= 1000 ? 30 : 6;

// The last test checks what the parts above reached, so the order stays fixed even in a shuffled run.
describe("random sequences: reports, statements, metrics and search against a recount after every step", { shuffle: false }, () => {
  for (const part of PARTS) {
    it(`agree after every step (part ${part})`, async () => {
      const base = fc.readConfigureGlobal().seed;
      await fc.assert(
        fc.asyncProperty(sequenceArb, async (ops) => {
          const { t, plans } = await world();
          try {
            plans.push(t.plan({ name: "Dollar seats", currency: "USD", pricing: { model: "per_unit", unitAmount: 1250 } }).id);
            plans.push(t.plan({ name: "Yen weekly", currency: "JPY", interval: { unit: "week" }, pricing: { model: "flat", amount: 990 } }).id);
            t.store.putWebhook(webhookFixture({ id: "whk_random00000000", url: "https://random.example.test/hook", events: ["invoice.*", "refund.created"] }));
            // A fixed start, so every sequence has paying customers in all three currencies to work on.
            for (const [country, plan] of [["DE", 0], ["US", 5], ["FR", 6]] as const) {
              const c = t.customer({ country });
              await t.billing.createSubscription({ customerId: c.id, planId: plans[plan], quantity: 2 });
            }
            stats.sequences += 1;
            for (const o of ops) {
              try {
                if (o.op === "tick" || o.op === "writeOff" || o.op === "dispatch") await readStep(t, o);
                else await step(t, plans, o);
              } catch (e) {
                if (!isBillingError(e)) throw e;
              }
              stats.steps += 1;
              expectReadSideTruthful(t);
            }
            stats.invoices += t.store.db.all("SELECT id FROM invoices").length;
            stats.refunds += t.store.db.all("SELECT id FROM refunds").length;
          } finally {
            t.close();
          }
        }),
        { numRuns: RUNS_PER_PART, ...(base === undefined ? {} : { seed: base + 700 + part }) },
      );
    });
  }

  it("reached invoices in three currencies, refunds, write-offs, three aging buckets, and due gauges", () => {
    if (process.env.ENGINE_STATS) console.log(JSON.stringify({ ...stats, currencies: [...stats.currencies], agingBuckets: [...stats.agingBuckets] }));
    expect(stats.sequences).toBe(PARTS.length * RUNS_PER_PART);
    expect([...stats.currencies].sort()).toEqual(["EUR", "JPY", "USD"]);
    expect(stats.refunds).toBeGreaterThan(0);
    expect(stats.writeOffs).toBeGreaterThan(0);
    expect(stats.agingBuckets.size).toBeGreaterThanOrEqual(3);
    expect(stats.dueGauges).toBeGreaterThan(0);
  });
});
