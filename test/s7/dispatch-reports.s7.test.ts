/**
 * Slice 7, item 8: webhook dispatch connected to the reports.
 *
 * A receiver that only sees delivered webhooks rebuilds the numbers the reports show: invoiced, collected and
 * refunded per currency and UTC month (from invoice.created, invoice.voided, payment.succeeded, refund.created), the
 * invoices still open (invoice.finalized minus paid, voided and written off), and MRR (subscription events plus the
 * exported catalog's prices). Three things must agree at every checkpoint:
 *   - the event in the database, and the body the endpoint received for it (same id, type, subject, data, time);
 *   - the receiver's numbers and the report lines;
 *   - the metrics: events_total, and the deliveries still due.
 * Tax and discounts are not in any event payload, so a receiver cannot rebuild those two report lines (noted in
 * docs/testing.md as a limitation, not a bug).
 */
import { describe, expect, it } from "vitest";
import { exportCatalog } from "../../src/billing/catalog.js";
import { type Fetcher, dispatchDue } from "../../src/billing/dispatcher.js";
import { collectMetrics } from "../../src/billing/metrics.js";
import { agingReport, mrrReport, revenueReport } from "../../src/billing/reports.js";
import type { Plan } from "../../src/core/plans.js";
import { verifySignature } from "../../src/core/webhooks.js";
import { DAY, HOUR, type TestBilling, useBilling, utc, webhookFixture } from "../helpers/index.js";
import { type ByCurrency, monthlyOf, parsePrometheus, priceOf, sampleOf, utcMonth } from "./helpers.s7.js";

interface Body {
  id: string;
  type: string;
  created: string;
  subject: string;
  customerId: string | null;
  data: Record<string, any>;
}

/** An endpoint that keeps every body it acknowledged, and can be told to fail. */
class Receiver {
  readonly bodies: Body[] = [];
  failing = false;
  constructor(readonly secret: string, private readonly now: () => number) {}
  readonly fetcher: Fetcher = async (_url, init) => {
    if (this.failing) return { status: 503 };
    expect(verifySignature(this.secret, init.body, init.headers["billkeeper-signature"] as string, this.now())).toBe(true);
    this.bodies.push(JSON.parse(init.body) as Body);
    return { status: 200 };
  };
}

/** The receiver's own books, built from nothing but webhook bodies and the exported catalog. */
function rebuild(bodies: Body[], plans: Plan[]) {
  const months: Record<string, { invoiced: ByCurrency; collected: ByCurrency; refunded: ByCurrency; invoices: number }> = {};
  const invoice = new Map<string, { currency: string; month: string; total: number; due: number; state: string }>();
  const payment = new Map<string, string>(); // payment id -> invoice id
  const subs = new Map<string, { status: string; planId: string; quantity: number }>();
  const add = (into: ByCurrency, c: string, n: number) => (into[c] = (into[c] ?? 0) + n);
  const month = (m: string) => (months[m] ??= { invoiced: {}, collected: {}, refunded: {}, invoices: 0 });
  for (const b of bodies) {
    const d = b.data;
    switch (b.type) {
      case "invoice.created":
        invoice.set(b.subject, { currency: d.currency, month: b.created.slice(0, 7), total: d.total, due: 0, state: "open" });
        break;
      case "invoice.finalized":
        invoice.get(b.subject)!.due = d.amountDue;
        break;
      case "invoice.paid":
        invoice.get(b.subject)!.state = "paid";
        break;
      case "invoice.voided":
        invoice.get(b.subject)!.state = "void";
        break;
      case "invoice.uncollectible":
        invoice.get(b.subject)!.state = "uncollectible";
        break;
      case "payment.succeeded":
        payment.set(b.subject, d.invoiceId);
        if (!d.creditedToBalance) {
          const inv = invoice.get(d.invoiceId)!;
          add(month(inv.month).collected, inv.currency, d.amount);
        }
        break;
      case "refund.created": {
        // Only money paid back counts; a refund to the balance does not (BUG-39, fixed in slice 9).
        const inv = invoice.get(payment.get(d.paymentId)!)!;
        if (!d.toBalance) add(month(inv.month).refunded, inv.currency, d.amount);
        break;
      }
      case "subscription.created":
        subs.set(b.subject, { status: d.status, planId: d.planId, quantity: d.quantity });
        break;
      case "subscription.plan_changed":
        subs.get(b.subject)!.planId = d.to;
        break;
      case "subscription.quantity_changed":
        subs.get(b.subject)!.quantity = d.to;
        break;
      case "subscription.trial_ended":
      case "subscription.reactivated":
      case "subscription.resumed":
        subs.get(b.subject)!.status = "active";
        break;
      case "subscription.past_due":
      case "subscription.unpaid":
      case "subscription.paused":
      case "subscription.canceled":
        subs.get(b.subject)!.status = b.type.slice("subscription.".length);
        break;
    }
  }
  for (const inv of invoice.values()) {
    if (inv.state === "void") continue;
    month(inv.month).invoices += 1;
    add(month(inv.month).invoiced, inv.currency, inv.total);
  }
  const open: ByCurrency = {};
  for (const inv of invoice.values()) if (inv.state === "open") add(open, inv.currency, inv.due);
  const mrr: ByCurrency = {};
  const byId = new Map(plans.map((p) => [p.id, p]));
  for (const s of subs.values()) {
    if (s.status !== "active" && s.status !== "past_due") continue;
    const p = byId.get(s.planId)!;
    add(mrr, p.currency, monthlyOf(priceOf(p.pricing, s.quantity), p.interval));
  }
  return { months, open, mrr };
}

async function scenario() {
  const t = useBilling({ start: "2026-01-15T09:30:00Z" });
  const hook = webhookFixture({ id: "whk_books000000000", url: "https://books.example.test/hook", events: ["*"], secret: "whsec_books_secret_0123456789" });
  const flaky = webhookFixture({ id: "whk_flaky000000000", url: "https://flaky.example.test/hook", events: ["*"], secret: "whsec_flaky_secret_0123456789" });
  t.store.putWebhook(hook);
  t.store.putWebhook(flaky);
  const books = new Receiver(hook.secret, () => t.now());
  const other = new Receiver(flaky.secret, () => t.now());
  other.failing = true;
  const dispatch = async () => {
    // The dispatcher walks due deliveries in event order; each receiver gets the ones for its endpoint.
    await dispatchDue(t.ctx, { fetcher: (url, init) => (url.startsWith("https://books.") ? books : other).fetcher(url, init), limit: 10_000 });
  };
  return { t, books, other, dispatch };
}

function expectAgreement(t: TestBilling, books: Receiver, label: string): void {
  // 1. Each delivered body is its stored event, once.
  const stored = new Map(t.events().map((e) => [e.id, e]));
  const seen = new Set<string>();
  for (const b of books.bodies) {
    expect(seen.has(b.id), `${label}: ${b.id} delivered twice`).toBe(false);
    seen.add(b.id);
    const e = stored.get(b.id)!;
    expect({ type: b.type, subject: b.subject, customerId: b.customerId, data: b.data, at: utc(b.created) }, label).toEqual({
      type: e.type, subject: e.subject, customerId: e.customerId, data: e.data, at: e.createdAt,
    });
  }
  // 2. The receiver's books and the reports.
  const mine = rebuild(books.bodies, exportCatalog(t.ctx).plans);
  for (const [m, got] of Object.entries(mine.months)) {
    const [from, to] = utcMonth(Number(m.slice(0, 4)), Number(m.slice(5, 7)));
    const r = revenueReport(t.ctx, from, to);
    expect({ invoiced: r.invoiced, collected: r.collected, refunded: r.refunded, invoices: r.invoices }, `${label}: revenue ${m}`).toEqual({
      invoiced: got.invoiced, collected: withZeros(got.collected, r.invoiced), refunded: got.refunded, invoices: got.invoices,
    });
  }
  const aging: ByCurrency = {};
  for (const b of agingReport(t.ctx, t.now())) for (const [c, n] of Object.entries(b.amount)) aging[c] = (aging[c] ?? 0) + n;
  expect(mine.open, `${label}: open invoices`).toEqual(aging);
  expect(mine.mrr, `${label}: MRR`).toEqual(mrrReport(t.ctx).mrr);
  // 3. The metrics: every event counted; nothing left due for this endpoint.
  const f = parsePrometheus(collectMetrics(t.ctx));
  expect(sampleOf(f, "billkeeper_events_total"), `${label}: events_total`).toBe(t.events().length);
  expect(books.bodies.length, `${label}: everything delivered`).toBe(t.events().length);
}

/** The report lists a currency with 0 collected when an invoice in it was issued but not paid; events have nothing to add. */
function withZeros(got: ByCurrency, like: ByCurrency): ByCurrency {
  const out: ByCurrency = {};
  for (const c of Object.keys(like)) out[c] = got[c] ?? 0;
  return out;
}

describe("webhooks, reports and metrics tell the same story", () => {
  it("through two months of billing in two currencies, checked after every dispatch", async () => {
    const { t, books, other, dispatch } = await scenario();
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    t.billing.createCoupon({ code: "HALF", kind: "percent", percentOff: "50", duration: "once" });
    const eur = t.plan({ name: "Seats", currency: "EUR", pricing: { model: "per_unit", unitAmount: 1000 } });
    const usd = t.plan({ name: "Yearly", currency: "USD", interval: { unit: "year" }, pricing: { model: "flat", amount: 12000 } });

    const de = await t.subscribe({ customer: { country: "DE" }, plan: eur, body: { quantity: 2 } });
    const us = await t.subscribe({ customer: { country: "US" }, plan: usd, body: { couponCode: "HALF" } });
    const late = t.customer({ country: "DE" });
    t.gateway.decline(late.id, "insufficient_funds");
    const lateSub = await t.subscribe({ customer: late, plan: eur });
    const trial = await t.subscribe({ plan: eur, body: { trialDays: 7 } });
    await dispatch();
    expectAgreement(t, books, "day 0");

    // A refund to the card and one to the balance; a quantity change with a prorated invoice; a pause.
    t.advanceDays(3);
    const pay = t.store.listPaymentsForInvoice(de.invoice!.id)[0]!;
    await t.billing.refundPayment({ paymentId: pay.id, amount: 300 });
    await t.billing.refundPayment({ paymentId: pay.id, amount: 200, toBalance: true });
    await t.billing.changeSubscription(de.subscription.id, { quantity: 3, prorationBehavior: "always_invoice" });
    t.billing.pauseSubscription(us.subscription.id, { resumesAt: t.now() + 10 * DAY });
    await dispatch();
    expectAgreement(t, books, "day 3");

    // The trial ends, the late card is retried and recovers, an invoice is issued on the last millisecond of January
    // (1 February in Chatham) and another one is written off.
    t.gateway.accept(late.id);
    t.at("2026-01-31T23:59:59.999Z");
    await t.run();
    expect(t.store.requireSubscription(lateSub.subscription.id).status).toBe("active");
    expect(t.store.requireSubscription(trial.subscription.id).status).toBe("active");
    const edge = await t.subscribe({ plan: t.plan({ name: "Edge", currency: "EUR", pricing: { model: "flat", amount: 777 } }) });
    expect(new Date(t.now()).getUTCDate()).toBe(31); // still January in UTC; in Chatham (the default zone) it is 1 February
    const writeOff = t.customer();
    t.gateway.decline(writeOff.id, "insufficient_funds");
    const wo = await t.subscribe({ customer: writeOff, plan: t.plan({ name: "Write-off", currency: "USD", pricing: { model: "flat", amount: 4000 } }) });
    t.billing.markUncollectible(wo.invoice!.id);
    await dispatch();
    expectAgreement(t, books, "end of January");
    expect(books.bodies.find((b) => b.subject === edge.invoice!.id && b.type === "invoice.created")?.created).toBe("2026-01-31T23:59:59.999Z");

    // February: renewals, the US subscription resumes, a void, a manual payment.
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    const openOne = t.customer();
    t.gateway.decline(openOne.id, "insufficient_funds");
    const v = await t.subscribe({ customer: openOne, plan: eur });
    t.billing.voidInvoice(v.invoice!.id);
    const m = await t.subscribe({ customer: openOne, plan: t.plan({ name: "Manual", currency: "EUR", pricing: { model: "flat", amount: 2500 } }) });
    t.billing.payManually(m.invoice!.id, "wire");
    await dispatch();
    expectAgreement(t, books, "February");

    // The other endpoint was down all along: its deliveries are pending, counted by the metrics when due, and once it
    // recovers it receives the same bodies.
    const pendingFor = () => t.store.db.all("SELECT data FROM deliveries WHERE webhook_id = ? AND status = 'pending'", "whk_flaky000000000").length;
    const due = () => sampleOf(parsePrometheus(collectMetrics(t.ctx)), "billkeeper_webhook_deliveries_due");
    expect(pendingFor()).toBeGreaterThan(0);
    t.advance(7 * HOUR);
    expect(due()).toBe(pendingFor());
    other.failing = false;
    t.advance(DAY);
    await dispatch();
    const deadOnes = t.store.db.all("SELECT data FROM deliveries WHERE webhook_id = ? AND status = 'dead'", "whk_flaky000000000").length;
    expect(due()).toBe(0);
    expect(other.bodies.length + deadOnes).toBe(t.events().length);
    expect(other.bodies.map((b) => b.id).sort()).toEqual(books.bodies.filter((b) => other.bodies.some((o) => o.id === b.id)).map((b) => b.id).sort());
    for (const b of other.bodies) expect(b).toEqual(books.bodies.find((x) => x.id === b.id));
  });
});
