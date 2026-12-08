import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { mrrForecast } from "../../src/billing/forecast.js";
import { mrrReport } from "../../src/billing/reports.js";
import type { Invoice } from "../../src/core/invoice.js";
import { type ScheduledChange, dueAtFor } from "../../src/core/schedule.js";
import { type Subscription, startSubscription } from "../../src/core/subscription.js";
import { DAY } from "../../src/util/clock.js";
import { at } from "../fixtures.js";
import { engine, generator } from "./kit.js";

/**
 * 5000 subscriptions written straight to the store (creating them through the engine would take most of the time
 * budget): a mix of monthly, quarterly, yearly, weekly and two-monthly plans in two currencies; trials; paused ones
 * with and without a resume date; past-due ones with an invoice in the retry schedule; cancellations at period end;
 * and 1 to 3 pending scheduled changes on 40% of them. The forecast for 24 months must take well under a second or
 * two; the measured times are printed.
 */

const N = 5000;

describe("forecast speed", () => {
  it(`forecasts ${N} subscriptions 24 months ahead quickly`, async () => {
    const now = at(2025, 1, 31);
    const e = engine(now);
    const { billing, store } = e;
    const r = generator(7);
    const mk = (name: string, currency: string, unit: string, count: number, amount: number) =>
      billing.createPlan({ name, currency, interval: { unit, count }, pricing: { model: "per_unit", unitAmount: amount } });
    const plans = [mk("M", "USD", "month", 1, 1234), mk("Q", "USD", "month", 3, 7999), mk("Y", "USD", "year", 1, 29999), mk("W", "EUR", "week", 1, 999), mk("B", "EUR", "month", 2, 4501), mk("M2", "EUR", "month", 1, 2000)];
    billing.createCoupon({ code: "CAP", kind: "percent", percentOff: "10", duration: "forever", maxRedemptions: 100 });
    const coupon = store.findCouponByCode("CAP")!;
    const customers = Array.from({ length: 100 }, (_, i) => billing.createCustomer({ email: `p${i}@example.com`, name: `P${i}` }).id);
    // One real invoice, as a template for the failing ones.
    const first = await billing.createSubscription({ customerId: customers[0]!, planId: plans[0]!.id });
    const template = first.invoice as Invoice;

    const built = performance.now();
    // Written with plain INSERTs (the store's own methods re-read each row to keep due_at right; here due_at is
    // computed up front with the same dueAtFor), so building the data does not eat the test's time budget.
    const insertSub = (sub: Subscription, changes: readonly ScheduledChange[]) =>
      store.db.run("INSERT INTO subscriptions (id, customer_id, plan_id, status, due_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)", sub.id, sub.customerId, sub.planId, sub.status, dueAtFor(sub, changes), sub.createdAt, JSON.stringify(sub));
    const insertChange = (c: ScheduledChange) =>
      store.db.run("INSERT INTO scheduled_changes (id, subscription_id, status, effective_at, created_at, settled_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)", c.id, c.subscriptionId, c.status, c.effectiveAt, c.createdAt, null, JSON.stringify(c));
    store.tx(() => {
      for (let i = 0; i < N; i++) {
        const plan = r.pick(plans.filter((p) => p.currency === (i % 3 === 0 ? "EUR" : "USD")));
        const id = `sub_speed${String(i).padStart(11, "0")}`;
        const started = now - r.int(0, 400) * DAY;
        let s: Subscription = startSubscription({ id, customerId: customers[i % customers.length]!, plan, quantity: r.int(1, 20), now: started, trialDays: r.chance(0.1) ? r.int(1, 30) : 0 }).subscription;
        // Bring the period up to date (the store holds subscriptions whose current period contains now).
        while (s.status === "active" && s.currentPeriodEnd <= now) s = { ...s, currentPeriodStart: s.currentPeriodEnd, currentPeriodEnd: s.currentPeriodEnd + (s.currentPeriodEnd - s.currentPeriodStart) };
        if (s.status === "trialing" && s.trialEnd! <= now) s = { ...s, trialEnd: now + DAY, currentPeriodEnd: now + DAY, anchor: now + DAY };
        const kind = r.int(0, 19);
        if (kind === 0) s = { ...s, status: "paused", pausedAt: now - DAY, resumesAt: r.chance(0.6) ? now + r.int(1, 300) * DAY : null };
        if (kind === 1) s = { ...s, cancelAtPeriodEnd: true, canceledAt: now - DAY };
        if (kind === 2 && s.status === "active") s = { ...s, status: "past_due" };
        const changes: ScheduledChange[] = [];
        if (r.chance(0.4)) {
          let when = now;
          for (let k = r.int(1, 3); k > 0; k--) {
            when += r.int(1, 200) * DAY;
            const cancel = r.chance(0.15);
            const target = r.pick(plans.filter((p) => p.currency === plan.currency));
            changes.push({
              id: `sch_${String(i * 3 + k).padStart(16, "0")}`, subscriptionId: id, effectiveAt: when, alignedToRenewal: false, status: "pending", note: null, createdAt: now, settledAt: null,
              action: cancel ? { type: "cancel", reason: null, creditUnused: false } : { type: "update", planId: target.id, quantity: r.int(1, 20), coupon: r.chance(0.1) ? { type: "set", couponId: coupon.id } : null, prorationBehavior: "create_prorations" },
            });
          }
        }
        insertSub(s, changes);
        for (const c of changes) insertChange(c);
        if (s.status === "past_due") {
          store.putInvoice({ ...template, id: `inv_speed${String(i).padStart(11, "0")}`, number: null, subscriptionId: id, customerId: s.customerId, status: "open", attemptCount: 1, nextAttemptAt: now + r.int(1, 3) * DAY, periodStart: s.currentPeriodStart, amountPaid: 0 });
        }
      }
    });
    const buildMs = performance.now() - built;

    const t0 = performance.now();
    const f = mrrForecast(billing.ctx, { months: 24, currency: null });
    const forecastMs = performance.now() - t0;
    const t1 = performance.now();
    const report = mrrReport(billing.ctx);
    const reportMs = performance.now() - t1;

    expect(f.currencies.map((c) => c.currency)).toEqual(["EUR", "USD"]);
    for (const c of f.currencies) {
      expect(c.opening).toBe(report.mrr[c.currency]);
      expect(c.months).toHaveLength(24);
      const moved = c.months.reduce((a, m) => a + Math.abs(m.new) + Math.abs(m.expansion) + Math.abs(m.contraction) + Math.abs(m.churn), 0);
      expect(moved).toBeGreaterThan(0);
    }
    console.log(`forecast of ${N + 1} subscriptions, 24 months: ${forecastMs.toFixed(0)} ms (the MRR report: ${reportMs.toFixed(0)} ms; building the data: ${buildMs.toFixed(0)} ms)`);
    expect(forecastMs).toBeLessThan(2000);
  });
});
