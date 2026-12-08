import { describe, expect, it } from "vitest";
import { mrrForecast } from "../../src/billing/forecast.js";
import { isBillingError } from "../../src/util/errors.js";
import { basics, expectClean, expectNoEventGaps, expectSettledOnce, fileEngine } from "./kit.js";

/**
 * Item 13: clock oddities. The engine takes the time from its clock and nothing else, so a clock that jumps back, the
 * same instant twice and a clock in 2100 must all leave consistent books: no invoice twice, no negative period, no
 * error, and `verify` clean.
 */

const DAY = 86_400_000;
const T0 = Date.UTC(2025, 0, 31, 9);

function invoicesOf(e: ReturnType<typeof fileEngine>, sub: string) {
  return e.store.listInvoicesForSubscription(sub).sort((a, b) => a.createdAt - b.createdAt || (a.number ?? "").localeCompare(b.number ?? ""));
}

describe("time moving backwards", () => {
  it("a run after the clock went back does nothing; a change scheduled in the past-of-the-period is prorated over the whole period, once", async () => {
    const e = fileEngine(":memory:", { start: T0 });
    const { subscription: sub, pro } = await basics(e.billing);
    e.clock.set(Date.UTC(2025, 1, 28, 9)); // the renewal
    await e.billing.runDue();
    const renewed = e.store.requireSubscription(sub.id);
    expect(renewed.currentPeriodStart).toBe(Date.UTC(2025, 1, 28, 9));
    const seq = e.store.lastEventSeq();

    e.clock.set(Date.UTC(2025, 1, 20, 9)); // eight days back
    const nothing = await e.billing.runDue();
    expect([nothing.processed, nothing.invoices, nothing.errors]).toEqual([0, 0, []]);
    expect(e.store.lastEventSeq()).toBe(seq);

    // "Tomorrow" for this clock is before the period the subscription is already in.
    const change = e.billing.scheduleChange(sub.id, { effectiveAt: Date.UTC(2025, 1, 21, 9), planId: pro.id });
    e.clock.set(Date.UTC(2025, 1, 22, 9));
    const r = await e.billing.runDue();
    expect(r.errors).toEqual([]);
    expect(e.store.requireScheduledChange(change.id).status).toBe("applied");
    const proration = invoicesOf(e, sub.id).find((i) => i.lines.some((l) => l.scheduledChangeId === change.id))!;
    // The whole new period is credited at the old price and charged at the new one: 2 x (15.00 - 10.00).
    expect(proration.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_credit", -2000], ["proration_charge", 3000]]);
    // Forward again: the next renewal happens once, on the new plan.
    e.clock.set(Date.UTC(2025, 2, 31, 9)); // the 31 January anchor is back on the 31st
    expect((await e.billing.runDue()).errors).toEqual([]);
    expect(invoicesOf(e, sub.id).filter((i) => i.periodStart === Date.UTC(2025, 2, 31, 9)).map((i) => i.total)).toEqual([3000]);
    for (const i of invoicesOf(e, sub.id)) if (i.periodStart !== null) expect(i.periodEnd!).toBeGreaterThan(i.periodStart);
    expectSettledOnce(e.store);
    expectNoEventGaps(e.store);
    expectClean(e.billing);
  });

  it("invoice numbers stay unique when the clock goes back into the previous year", async () => {
    const e = fileEngine(":memory:", { start: Date.UTC(2026, 0, 2) });
    const { customer, seats } = await basics(e.billing);
    e.clock.set(Date.UTC(2025, 11, 30));
    const c2 = e.billing.createCustomer({ email: "back@example.com", name: "Back" });
    await e.billing.createSubscription({ customerId: c2.id, planId: seats.id });
    e.clock.set(Date.UTC(2026, 0, 3));
    await e.billing.createSubscription({ customerId: customer.id, planId: seats.id });
    const numbers = e.store.listInvoices(null, 100, null).items.map((i) => i.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers.sort()).toEqual(["INV-2025-000001", "INV-2026-000001", "INV-2026-000002"]);
    expectClean(e.billing);
  });
});

describe("a run at the same instant twice", () => {
  it("the second run finds nothing to do and writes nothing", async () => {
    const e = fileEngine(":memory:", { start: T0 });
    const { subscription: sub } = await basics(e.billing);
    e.billing.scheduleChange(sub.id, { effectiveAt: T0 + 10 * DAY, quantity: 5 });
    e.billing.scheduleChange(sub.id, { atPeriodEnd: true, quantity: 7 });
    e.clock.set(sub.currentPeriodEnd);
    const first = await e.billing.runDue();
    expect(first.processed).toBeGreaterThan(0);
    const seq = e.store.lastEventSeq();
    const second = await e.billing.runDue();
    expect([second.processed, second.invoices, second.collected, second.errors]).toEqual([0, 0, [], []]);
    expect(e.store.lastEventSeq()).toBe(seq);
    expectSettledOnce(e.store);
    expectClean(e.billing);
  });
});

describe("a clock in the far future", () => {
  it("a change dated 2100 is refused (at most five years ahead), whatever the format", async () => {
    const e = fileEngine(":memory:", { start: T0 });
    const { subscription: sub } = await basics(e.billing);
    for (const at of ["2100-01-01T00:00:00Z", Date.UTC(2100, 0, 1)]) {
      try {
        e.billing.scheduleChange(sub.id, { effectiveAt: at, quantity: 3 });
        expect.unreachable();
      } catch (err) {
        expect(isBillingError(err) && err.message).toBe("effectiveAt may be at most five years ahead");
      }
    }
  });

  it("a jump to 2100 catches up every missed renewal once, in order; billing, scheduling and the forecast then work in 2100", async () => {
    const e = fileEngine(":memory:", { start: Date.UTC(2096, 1, 29, 9) }); // a leap day; 2100 is not a leap year
    const yearly = e.billing.createPlan({ name: "Y", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "per_unit", unitAmount: 12000 } });
    const monthly = e.billing.createPlan({ name: "M", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
    const c = e.billing.createCustomer({ email: "future@example.com", name: "Future" });
    const y = (await e.billing.createSubscription({ customerId: c.id, planId: yearly.id })).subscription;
    const m = (await e.billing.createSubscription({ customerId: c.id, planId: monthly.id })).subscription;
    e.clock.set(Date.UTC(2100, 5, 1));
    const run = await e.billing.runDue();
    expect(run.errors).toEqual([]);
    const yi = invoicesOf(e, y.id).map((i) => new Date(i.periodStart!).toISOString().slice(0, 10));
    expect(yi).toEqual(["2096-02-29", "2097-02-28", "2098-02-28", "2099-02-28", "2100-02-28"]);
    const mi = invoicesOf(e, m.id);
    expect(mi).toHaveLength(52); // periods starting 29 February 2096 to 29 May 2100: every month once
    expect(new Set(mi.map((i) => i.periodStart)).size).toBe(52);
    expect(new Date(e.store.requireSubscription(m.id).currentPeriodEnd).toISOString()).toBe("2100-06-29T09:00:00.000Z");
    // Scheduling and the forecast in 2100.
    const ch = e.billing.scheduleChange(m.id, { atPeriodEnd: true, quantity: 4 });
    expect(new Date(ch.effectiveAt).toISOString()).toBe("2100-06-29T09:00:00.000Z");
    const f = mrrForecast(e.billing.ctx, { months: 2, currency: null });
    expect(f.currencies[0]!.months.map((x) => [x.month, x.closing])).toEqual([["2100-07", 5000], ["2100-08", 5000]]);
    e.clock.set(ch.effectiveAt);
    expect((await e.billing.runDue()).errors).toEqual([]);
    expect(e.store.requireSubscription(m.id).quantity).toBe(4);
    expectSettledOnce(e.store);
    expectNoEventGaps(e.store);
    expectClean(e.billing);
  });
});
