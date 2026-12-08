import { describe, expect, it } from "vitest";
import { HOUR } from "../../src/util/clock.js";
import { at } from "../fixtures.js";
import { mrrForecast } from "../../src/billing/forecast.js";
import { checkWindow, engine, rows, runAt } from "./kit.js";

/**
 * Hand-built situations, each with the forecast's exact rows written out, then checked against the real billing run
 * (kit.ts checkWindow). Columns: month, opening, new, expansion, contraction, churn, closing, atRisk, subscriptions.
 */

function setup(start = at(2025, 1, 31)) {
  const e = engine(start);
  const { billing } = e;
  const monthly = (name: string, amount: number, currency = "USD") => billing.createPlan({ name, currency, interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount } }).id;
  const basic = monthly("Basic", 3000);
  const pro = monthly("Pro", 6000);
  const seats = billing.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } }).id;
  const proSeats = billing.createPlan({ name: "Pro seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } }).id;
  const yearly = billing.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 60000 } }).id;
  let n = 0;
  const customer = () => billing.createCustomer({ email: `s${++n}@example.com`, name: `S ${n}` }).id;
  const subscribe = async (planId: string, extra: Record<string, unknown> = {}) => {
    const c = customer();
    return { customerId: c, id: (await billing.createSubscription({ customerId: c, planId, quantity: 1, ...extra })).subscription.id };
  };
  return { ...e, basic, pro, seats, proSeats, yearly, subscribe, monthly };
}

describe("the forecast, situation by situation", () => {
  it("31 January anchor: a change on the renewal, one mid-period, a trial that converts, a cancellation on the 1st at 00:00", async () => {
    const s = setup();
    const a = await s.subscribe(s.basic);
    const b = await s.subscribe(s.seats, { quantity: 2 });
    const c = await s.subscribe(s.yearly);
    await s.subscribe(s.basic, { trialDays: 14 });
    // a renews on 28 Feb (the 31 January anchor clamps to the month's last day): Pro from that renewal.
    s.billing.scheduleChange(a.id, { atPeriodEnd: true, planId: s.pro });
    expect(s.store.pendingScheduledChanges(a.id)[0]?.effectiveAt).toBe(at(2025, 2, 28));
    // b: 5 seats from 15 March, in the middle of its period.
    s.billing.scheduleChange(b.id, { effectiveAt: "2025-03-15T12:00:00Z", quantity: 5 });
    // c: canceled exactly on a forecast point; it belongs to that row.
    s.billing.scheduleChange(c.id, { effectiveAt: "2025-06-01T00:00:00Z", cancel: true });

    const { forecast } = await checkWindow(s, 6);
    expect(forecast.asOf).toBe(at(2025, 1, 31));
    expect(rows(forecast, "USD")).toEqual([
      ["2025-02", 10000, 0, 0, 0, 0, 10000, 0, 3],
      ["2025-03", 10000, 3000, 3000, 0, 0, 16000, 0, 4],
      ["2025-04", 16000, 0, 3000, 0, 0, 19000, 0, 4],
      ["2025-05", 19000, 0, 0, 0, 0, 19000, 0, 4],
      ["2025-06", 19000, 0, 0, 0, -5000, 14000, 0, 3],
      ["2025-07", 14000, 0, 0, 0, 0, 14000, 0, 3],
    ]);
  });

  for (const finalAction of ["cancel", "mark_unpaid", "pause"] as const) {
    it(`a past-due subscription counts (at risk) until dunning gives up, then churns (final action ${finalAction})`, async () => {
      const s = setup();
      s.billing.setDunningPolicy({ retryDays: [10, 20], finalAction });
      const a = await s.subscribe(s.basic);
      await s.subscribe(s.pro);
      s.gateway.declined.add(a.customerId);
      await runAt(s, at(2025, 2, 28)); // the renewal fails: past due, retries on 10 March and 30 March
      expect(s.store.requireSubscription(a.id).status).toBe("past_due");
      const { forecast } = await checkWindow(s, 3);
      expect(rows(forecast, "USD")).toEqual([
        ["2025-03", 9000, 0, 0, 0, 0, 9000, 3000, 2],
        ["2025-04", 9000, 0, 0, 0, -3000, 6000, 0, 1],
        ["2025-05", 6000, 0, 0, 0, 0, 6000, 0, 1],
      ]);
      expect(s.store.requireSubscription(a.id).status).toBe(finalAction === "cancel" ? "canceled" : finalAction === "pause" ? "paused" : "unpaid");
    });
  }

  it("a paused subscription comes back at its resume date, on the terms changed while it was paused", async () => {
    const s = setup();
    const a = await s.subscribe(s.basic);
    s.billing.pauseSubscription(a.id, { resumesAt: "2025-03-10T09:00:00Z" });
    s.billing.scheduleChange(a.id, { effectiveAt: "2025-03-01T12:00:00Z", planId: s.pro }); // held until the resume
    const { forecast } = await checkWindow(s, 3);
    expect(rows(forecast, "USD")).toEqual([
      ["2025-02", 0, 0, 0, 0, 0, 0, 0, 0],
      ["2025-03", 0, 0, 0, 0, 0, 0, 0, 0],
      ["2025-04", 0, 6000, 0, 0, 0, 6000, 0, 1],
    ]);
  });

  it("a subscription resumed while an old invoice is still being retried goes past due at the next failed retry", async () => {
    const s = setup();
    s.billing.setDunningPolicy({ retryDays: [5, 40], finalAction: "mark_unpaid" });
    const a = await s.subscribe(s.basic);
    s.gateway.declined.add(a.customerId);
    await runAt(s, at(2025, 2, 28)); // fails; retry on 5 March
    s.billing.pauseSubscription(a.id, { resumesAt: "2025-03-02T09:00:00Z" });
    expect(s.store.requireSubscription(a.id).status).toBe("paused");
    const { forecast } = await checkWindow(s, 4);
    // Resumes on 2 March (its new invoice is paid), the old invoice fails again on 5 March: past due, at risk, until
    // the last retry on 14 April gives up and marks it unpaid.
    expect(rows(forecast, "USD")).toEqual([
      ["2025-03", 0, 0, 0, 0, 0, 0, 0, 0],
      ["2025-04", 0, 3000, 0, 0, 0, 3000, 3000, 1],
      ["2025-05", 3000, 0, 0, 0, -3000, 0, 0, 0],
      ["2025-06", 0, 0, 0, 0, 0, 0, 0, 0],
    ]);
  });

  it("dunning that gives up with 'pause' on a paused subscription leaves it paused; it comes back at its resume date", async () => {
    const s = setup();
    s.billing.setDunningPolicy({ retryDays: [1], finalAction: "pause" });
    const a = await s.subscribe(s.basic);
    s.gateway.declined.add(a.customerId);
    await runAt(s, at(2025, 2, 28)); // fails; the last retry is on 1 March
    s.billing.pauseSubscription(a.id, { resumesAt: "2025-03-05T09:00:00Z" });
    const { forecast } = await checkWindow(s, 2);
    expect(rows(forecast, "USD")).toEqual([
      ["2025-03", 0, 0, 0, 0, 0, 0, 0, 0],
      ["2025-04", 0, 3000, 0, 0, 0, 3000, 0, 1],
    ]);
  });

  it("two subscriptions renewing at the same instant both take a coupon with one redemption left: only the first changes plan", async () => {
    const s = setup();
    s.billing.createCoupon({ code: "LAST", kind: "percent", percentOff: "10", duration: "forever", maxRedemptions: 1 });
    const a = await s.subscribe(s.basic);
    const b = await s.subscribe(s.basic);
    expect(s.store.requireSubscription(a.id).currentPeriodEnd).toBe(s.store.requireSubscription(b.id).currentPeriodEnd);
    for (const x of [a, b]) s.billing.scheduleChange(x.id, { atPeriodEnd: true, planId: s.pro, couponCode: "LAST" });
    const { forecast } = await checkWindow(s, 2);
    // The run takes them in (due time, id) order: the first gets plan and coupon; the second is skipped in full.
    expect(rows(forecast, "USD")).toEqual([
      ["2025-02", 6000, 0, 0, 0, 0, 6000, 0, 2],
      ["2025-03", 6000, 0, 3000, 0, 0, 9000, 0, 2],
    ]);
    const first = [a.id, b.id].sort()[0] as string;
    expect(s.store.requireSubscription(first).planId).toBe(s.pro);
  });

  it("paying the only open invoice of a past-due subscription reactivates it; what was held then applies, in the same run", async () => {
    const s = setup();
    s.billing.setDunningPolicy({ retryDays: [30, 30], finalAction: "mark_unpaid" });
    const a = await s.subscribe(s.seats, { quantity: 2 });
    s.gateway.declined.add(a.customerId);
    await runAt(s, at(2025, 2, 28)); // renewal fails: past due
    s.billing.scheduleChange(a.id, { atPeriodEnd: true, planId: s.proSeats }); // 31 March, held while past due
    s.clock.set(at(2025, 3, 5));
    const failed = s.store.listInvoicesForSubscription(a.id).find((i) => i.status === "open");
    s.billing.voidInvoice(failed!.id);
    // A third seat, invoiced at once, but the gateway does not answer: the invoice stays open, never attempted.
    s.gateway.throwing.add(a.customerId);
    await s.billing.changeSubscription(a.id, { quantity: 3, prorationBehavior: "always_invoice" });
    await runAt(s, at(2025, 4, 5)); // the period ended on 31 March; past due, so nothing renews
    const open = s.store.listInvoicesForSubscription(a.id).filter((i) => i.status === "open");
    expect(open.map((i) => i.attemptCount)).toEqual([0]);
    expect(s.store.requireSubscription(a.id).status).toBe("past_due");
    const { forecast } = await checkWindow(s, 2);
    // At once: the invoice is paid (new charges succeed), the subscription is active again, and the change held for
    // 31 March applies on that renewal: 3 seats on Pro seats.
    expect(rows(forecast, "USD")).toEqual([
      ["2025-05", 3000, 0, 1500, 0, 0, 4500, 0, 1],
      ["2025-06", 4500, 0, 0, 0, 0, 4500, 0, 1],
    ]);
  });

  it("cancel at period end counts until the end; a scheduled downgrade is contraction; several currencies stay apart", async () => {
    const s = setup();
    const eur = s.monthly("Euro", 2000, "EUR");
    const eurSmall = s.monthly("Euro small", 500, "EUR");
    const a = await s.subscribe(s.basic);
    s.billing.cancelSubscription(a.id, { atPeriodEnd: true });
    const e1 = await s.subscribe(eur);
    s.billing.scheduleChange(e1.id, { effectiveAt: "2025-02-10T00:00:00Z", planId: eurSmall });
    const free = s.monthly("Free", 0, "EUR");
    const e2 = await s.subscribe(eur);
    s.billing.scheduleChange(e2.id, { atPeriodEnd: true, planId: free });
    const { forecast } = await checkWindow(s, 2);
    expect(forecast.currencies.map((c) => c.currency)).toEqual(["EUR", "USD"]);
    expect(rows(forecast, "USD")).toEqual([
      ["2025-02", 3000, 0, 0, 0, 0, 3000, 0, 1],
      ["2025-03", 3000, 0, 0, 0, -3000, 0, 0, 0],
    ]);
    // Going to a free plan is churn (the subscription still counts, for 0); going to a cheaper one is contraction.
    expect(rows(forecast, "EUR")).toEqual([
      ["2025-02", 4000, 0, 0, 0, 0, 4000, 0, 2],
      ["2025-03", 4000, 0, 0, -1500, -2000, 500, 0, 2],
    ]);
  });

  it("a subscription that starts and ends between two points moves nothing; the trial's own cancellation is not churn", async () => {
    const s = setup();
    const a = await s.subscribe(s.basic, { trialDays: 5 }); // converts on 5 February
    s.billing.scheduleChange(a.id, { effectiveAt: "2025-02-20T00:00:00Z", cancel: true });
    const t = await s.subscribe(s.pro, { trialDays: 10 });
    s.billing.cancelSubscription(t.id, { atPeriodEnd: true }); // ends with its trial: never counted
    s.clock.advance(HOUR);
    const { forecast } = await checkWindow(s, 2);
    // Nothing counts at any point, so no currency is listed (as in the MRR report); asking for USD gives zeros.
    expect(forecast.currencies).toEqual([]);
    expect(rows(mrrForecast(s.billing.ctx, { months: 1, currency: "USD" }), "USD")).toEqual([["2025-04", 0, 0, 0, 0, 0, 0, 0, 0]]);
    expect(s.store.requireSubscription(a.id).status).toBe("canceled");
    expect(s.store.requireSubscription(t.id).status).toBe("canceled");
  });

  it("a paused subscription without a resume date stays out, its changes held; an unpaid one stays out; a scheduled cancel still ends them", async () => {
    const s = setup();
    s.billing.setDunningPolicy({ retryDays: [], finalAction: "mark_unpaid" });
    const a = await s.subscribe(s.basic);
    s.billing.pauseSubscription(a.id, {});
    s.billing.scheduleChange(a.id, { effectiveAt: "2025-02-15T00:00:00Z", planId: s.pro });
    const b = await s.subscribe(s.basic);
    s.gateway.declined.add(b.customerId);
    await runAt(s, at(2025, 2, 28)); // b: no retries, unpaid at once
    expect(s.store.requireSubscription(b.id).status).toBe("unpaid");
    s.billing.scheduleChange(b.id, { effectiveAt: "2025-03-20T00:00:00Z", cancel: true });
    await s.subscribe(s.pro);
    const { forecast } = await checkWindow(s, 3);
    expect(rows(forecast, "USD")).toEqual([
      ["2025-03", 6000, 0, 0, 0, 0, 6000, 0, 1],
      ["2025-04", 6000, 0, 0, 0, 0, 6000, 0, 1],
      ["2025-05", 6000, 0, 0, 0, 0, 6000, 0, 1],
    ]);
    expect(s.store.requireSubscription(a.id).status).toBe("paused");
    expect(s.store.pendingScheduledChanges(a.id)).toHaveLength(1);
    expect(s.store.requireSubscription(b.id).status).toBe("canceled");
  });
});
