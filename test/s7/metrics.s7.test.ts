/**
 * Slice 7, item 7: GET /metrics (src/billing/metrics.ts).
 *
 * The text is read back with a strict parser of the Prometheus text format (helpers.s7.ts: one HELP and one TYPE per
 * family before its samples, valid names, only the three allowed escapes in label values, numeric values, no repeated
 * series, a final newline). Every gauge and the counter are compared with the same number recomputed from the raw
 * rows (scratchMetrics), in a scenario that puts something in every gauge, and again after each change.
 */
import { describe, expect, it } from "vitest";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { collectMetrics } from "../../src/billing/metrics.js";
import { mrrReport } from "../../src/billing/reports.js";
import { API_KEY, DAY, MINUTE, type TestBilling, serveApi, useBilling, webhookFixture } from "../helpers/index.js";
import { byLabel, parsePrometheus, sampleOf, scratchMetrics } from "./helpers.s7.js";

const START = "2026-01-15T09:30:00Z";

const FAMILIES: Array<[string, string, "gauge" | "counter"]> = [
  ["billkeeper_subscriptions", "Subscriptions by status", "gauge"],
  ["billkeeper_mrr_minor_units", "Monthly recurring revenue by currency, in minor units", "gauge"],
  ["billkeeper_due_subscriptions", "Subscriptions waiting for a billing run", "gauge"],
  ["billkeeper_invoices_awaiting_charge", "Open invoices never charged", "gauge"],
  ["billkeeper_invoices_due_for_retry", "Open invoices whose retry time has come", "gauge"],
  ["billkeeper_webhook_deliveries_due", "Webhook deliveries ready to send", "gauge"],
  ["billkeeper_events_total", "Events recorded since the database was created", "counter"],
  ["billkeeper_schema_version", "Applied migration version", "gauge"],
];

/** Every gauge and the counter, read from the exposition text. */
function read(t: TestBilling) {
  const f = parsePrometheus(collectMetrics(t.ctx));
  return {
    subscriptions: byLabel(f, "billkeeper_subscriptions", "status"),
    mrr: byLabel(f, "billkeeper_mrr_minor_units", "currency"),
    dueSubscriptions: sampleOf(f, "billkeeper_due_subscriptions"),
    awaitingCharge: sampleOf(f, "billkeeper_invoices_awaiting_charge"),
    dueForRetry: sampleOf(f, "billkeeper_invoices_due_for_retry"),
    deliveriesDue: sampleOf(f, "billkeeper_webhook_deliveries_due"),
    events: sampleOf(f, "billkeeper_events_total"),
    schemaVersion: sampleOf(f, "billkeeper_schema_version"),
  };
}

const expectTruthful = (t: TestBilling, what: string) => expect(read(t), what).toEqual(scratchMetrics(t));

describe("the exposition format", () => {
  it("has the eight families in order, each with its HELP and TYPE, on an empty database", () => {
    const t = useBilling({ start: START });
    const text = collectMetrics(t.ctx);
    const f = parsePrometheus(text);
    expect([...f.entries()].map(([name, fam]) => [name, fam.help, fam.type])).toEqual(FAMILIES);
    // D45: a labelled family with nothing to report prints one unlabelled 0 sample.
    expect(text).toContain("\nbillkeeper_subscriptions 0\n");
    expect(text).toContain("\nbillkeeper_mrr_minor_units 0\n");
    expect(read(t)).toEqual({ subscriptions: {}, mrr: {}, dueSubscriptions: 0, awaitingCharge: 0, dueForRetry: 0, deliveriesDue: 0, events: 0, schemaVersion: 3 });
    expect(text.endsWith("billkeeper_schema_version 3\n")).toBe(true);
  });

  it("escapes backslash, double quote and newline in label values, and nothing else", () => {
    const t = useBilling({ start: START });
    const odd = 'we"ird\\sta\ntus {x="1"} ü';
    // No engine path writes such a status; the rows are written by hand to exercise the escaping.
    t.store.db.run("INSERT INTO customers (id, email_key, deleted, created_at, data) VALUES ('cus_x', 'x', 0, 0, '{}')");
    t.store.db.run("INSERT INTO subscriptions (id, customer_id, plan_id, status, due_at, created_at, data) VALUES ('sub_weird', 'cus_x', 'plan_x', ?, NULL, 0, ?)", odd, JSON.stringify({ status: odd }));
    const text = collectMetrics(t.ctx);
    expect(text).toContain('billkeeper_subscriptions{status="we\\"ird\\\\sta\\ntus {x=\\"1\\"} ü"} 1\n');
    expect(byLabel(parsePrometheus(text), "billkeeper_subscriptions", "status")).toEqual({ [odd]: 1 });
  });

  it("is served at /metrics with the Prometheus content type, only with the API key", async () => {
    const t = useBilling({ start: START });
    await t.subscribe();
    const api = await serveApi(t);
    const r = await api("GET", "/metrics");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; version=0.0.4");
    expect(r.text).toBe(collectMetrics(t.ctx));
    parsePrometheus(r.text);
    expect((await api("GET", "/metrics", undefined, { authorization: "" })).status).toBe(401);
    expect((await api("GET", "/metrics", undefined, { authorization: `Bearer ${API_KEY}x` })).status).toBe(401);
  });
});

describe("every number against the rows", () => {
  it("fills every gauge in one scenario, and each one matches a recount after each step", async () => {
    const t = useBilling({ start: START });
    const hook = webhookFixture({ id: "whk_metrics00000000", url: "https://hooks.example.test/in" });
    t.store.putWebhook(hook);
    expectTruthful(t, "empty, with an endpoint");

    // Paying subscriptions in two currencies, a trial, a paused and a canceled one.
    await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 1000 } } });
    await t.subscribe({ plan: { currency: "USD", interval: { unit: "year" }, pricing: { model: "flat", amount: 12000 } } });
    await t.subscribe({ body: { trialDays: 3 } });
    const paused = await t.subscribe();
    t.billing.pauseSubscription(paused.subscription.id, {});
    const canceled = await t.subscribe();
    t.billing.cancelSubscription(canceled.subscription.id, { atPeriodEnd: false });
    expectTruthful(t, "subscriptions in five states");
    expect(read(t).subscriptions).toEqual({ active: 2, trialing: 1, paused: 1, canceled: 1 });
    expect(read(t).mrr).toEqual({ EUR: 1000, USD: 12000 / 12 }); // the trial, paused and canceled ones do not count

    // A declined card: past due, an invoice due for retry one day later.
    const declined = t.customer();
    t.gateway.decline(declined.id, "insufficient_funds");
    await t.subscribe({ customer: declined });
    expect(read(t)).toMatchObject({ dueForRetry: 0, awaitingCharge: 0 });
    t.advanceDays(1);
    expectTruthful(t, "a retry is due");
    expect(read(t).dueForRetry).toBe(1);

    // A gateway that does not answer: the invoice stays never charged.
    const silent = t.customer();
    t.gateway.throwNext(silent.id, 1);
    await t.subscribe({ customer: silent });
    expectTruthful(t, "an invoice awaiting its first charge");
    expect(read(t).awaitingCharge).toBe(1);

    // The trial has ended: a subscription is due for a billing run.
    t.advanceDays(3);
    expectTruthful(t, "a trial end is due");
    expect(read(t).dueSubscriptions).toBe(1);

    // Every event so far has a delivery waiting.
    const due = read(t).deliveriesDue as number;
    expect(due).toBe(read(t).events);
    const report = await dispatchDue(t.ctx, { fetcher: async () => ({ status: 500 }), limit: 1000 });
    expect(report.retrying).toBe(due);
    expectTruthful(t, "after a failed dispatch, nothing is due");
    expect(read(t).deliveriesDue).toBe(0);
    t.advance(MINUTE);
    expectTruthful(t, "one minute later every delivery is due again");
    expect(read(t).deliveriesDue).toBe(due);

    // A run clears what is due; only past-due work stays.
    await t.run();
    expectTruthful(t, "after a run");
    expect(read(t)).toMatchObject({ dueSubscriptions: 0, awaitingCharge: 0, dueForRetry: 0 });
  });

  it("counts events like the database does, never going down, also across refused operations", async () => {
    const t = useBilling({ start: START });
    let last = 0;
    const step = () => {
      const n = read(t).events as number;
      expect(n).toBeGreaterThanOrEqual(last);
      expect(n).toBe(t.events().length);
      last = n;
    };
    const { subscription } = await t.subscribe();
    step();
    expect(() => t.billing.pauseSubscription(subscription.id, { resumesAt: "2020-01-01T00:00:00Z" })).toThrow();
    step();
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: true });
    step();
    expect(last).toBe(t.events().at(-1)?.seq);
  });

  it("reports the same MRR as the MRR report, per currency", async () => {
    const t = useBilling({ start: START });
    await t.subscribe({ plan: { currency: "JPY", interval: { unit: "week" }, pricing: { model: "flat", amount: 1000 } } });
    await t.subscribe({ plan: { currency: "KWD", pricing: { model: "per_unit", unitAmount: 1250 } }, body: { quantity: 3 } });
    expect(read(t).mrr).toEqual(mrrReport(t.ctx).mrr);
    expect(read(t).mrr).toEqual({ JPY: 4333, KWD: 3750 });
  });
});

describe("large backlogs", () => {
  /** 100,001 deliveries due: one endpoint, 100,001 events, written with two INSERT ... SELECT statements. */
  function backlog(t: TestBilling): void {
    const db = t.store.db;
    t.store.putWebhook(webhookFixture({ id: "whk_backlog0000000" }));
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100001)
       INSERT INTO events (id, type, subject, customer_id, created_at, data) SELECT 'evt_' || i, 'customer.created', 'cus_x', NULL, 0, '{}' FROM n`,
    );
    db.run(`INSERT INTO deliveries (id, webhook_id, event_seq, status, next_attempt_at, created_at, data)
            SELECT 'dlv_' || seq, 'whk_backlog0000000', seq, 'pending', 0, 0, '{"status":"pending","nextAttemptAt":0}' FROM events`);
  }

  it.fails("BUG-47: the deliveries-due gauge counts all 100,001 deliveries", () => {
    const t = useBilling({ start: START });
    backlog(t);
    expect(read(t).deliveriesDue).toBe(100_001);
  });

  it("BUG-47, current behaviour: the gauges stop at 100,000, while the event counter does not", () => {
    const t = useBilling({ start: START });
    backlog(t);
    expect(read(t)).toMatchObject({ deliveriesDue: 100_000, events: 100_001 });
    expect(scratchMetrics(t).deliveriesDue).toBe(100_001);
  });
});

describe("time", () => {
  it("uses the engine's clock, not the system clock: a retry becomes due exactly at its time", async () => {
    const t = useBilling({ start: START });
    const c = t.customer();
    t.gateway.decline(c.id, "insufficient_funds");
    const { invoice } = await t.subscribe({ customer: c });
    const retryAt = t.store.requireInvoice(invoice!.id).nextAttemptAt as number;
    expect(retryAt).toBe(t.now() + DAY);
    t.at(retryAt - 1);
    expect(read(t).dueForRetry).toBe(0);
    t.at(retryAt);
    expect(read(t).dueForRetry).toBe(1);
  });

  it("counts a subscription as due from the very millisecond its period ends", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    t.at(subscription.currentPeriodEnd - 1);
    expect(read(t).dueSubscriptions).toBe(0);
    t.at(subscription.currentPeriodEnd);
    expect(read(t).dueSubscriptions).toBe(1);
    expectTruthful(t, "at the period end");
  });
});
