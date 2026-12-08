import { describe, expect, it } from "vitest";
import { mrrReport } from "../../src/billing/reports.js";
import {
  type Contribution,
  type ForecastInput,
  type Movements,
  classify,
  forecastMrr,
  forecastPoints,
  monthLabel,
  mrrContribution,
} from "../../src/core/forecast.js";
import { DEFAULT_DUNNING } from "../../src/core/dunning.js";
import type { Plan } from "../../src/core/plans.js";
import { type Subscription, startSubscription } from "../../src/core/subscription.js";
import { at } from "../fixtures.js";
import { engine, generator, rows } from "./kit.js";

/** The pure parts of the forecast: the points, one subscription's contribution and its rounding, the movements. */

function plan(id: string, amount: number, unit: "day" | "week" | "month" | "year" = "month", count = 1, currency = "USD"): Plan {
  return { id, name: id, currency, interval: { unit, count }, pricing: { model: "flat", amount }, usage: null, trialDays: 0, active: true, metadata: {}, createdAt: 0 };
}

function active(id: string, p: Plan, now = at(2025, 1, 31)): Subscription {
  return startSubscription({ id, customerId: `cus_${id}`, plan: p, quantity: 1, now, trialDays: 0 }).subscription;
}

function input(subs: Subscription[], plans: Plan[], extra: Partial<ForecastInput> = {}): ForecastInput {
  return { now: at(2025, 1, 31), months: 12, subscriptions: subs, pending: [], plans, coupons: [], openInvoices: [], dunning: DEFAULT_DUNNING, ...extra };
}

describe("forecast points", () => {
  it("are 00:00 UTC on the 1st of each following month, labelled by that month", () => {
    const p = forecastPoints(at(2025, 1, 31), 3);
    expect(p.map((t) => new Date(t).toISOString())).toEqual(["2025-02-01T00:00:00.000Z", "2025-03-01T00:00:00.000Z", "2025-04-01T00:00:00.000Z"]);
    expect(p.map(monthLabel)).toEqual(["2025-02", "2025-03", "2025-04"]);
  });

  it("cross the year; from exactly a 1st at 00:00 the first point is the next month's; 24 months is the most", () => {
    expect(forecastPoints(Date.UTC(2025, 11, 15), 2).map(monthLabel)).toEqual(["2026-01", "2026-02"]);
    expect(forecastPoints(Date.UTC(2025, 2, 1), 1)).toEqual([Date.UTC(2025, 3, 1)]);
    const two = forecastPoints(Date.UTC(2024, 1, 29, 23, 59), 24);
    expect(two).toHaveLength(24);
    expect(monthLabel(two[23]!)).toBe("2026-02");
  });

  it("refuses a horizon outside 1..24 whole months", () => {
    for (const months of [0, 25, 1.5, -1, Number.NaN]) expect(() => forecastMrr(input([], [], { months }))).toThrow(/months must be a whole number from 1 to 24/);
  });
});

describe("one subscription's MRR: the report's rule, rounded half-up once per subscription", () => {
  const cases: Array<[string, Plan, number]> = [
    ["monthly 2999", plan("m", 2999), 2999],
    ["yearly 29999: 2499.92 -> 2500", plan("y", 29999, "year"), 2500],
    ["yearly 30006: 2500.5 -> 2501 (half up)", plan("y2", 30006, "year"), 2501],
    ["yearly 30018: 2501.5 -> 2502 (half up, not to even)", plan("y3", 30018, "year"), 2502],
    ["quarterly 7999: 2666.33 -> 2666", plan("q", 7999, "month", 3), 2666],
    ["every 2 months 4501: 2250.5 -> 2251", plan("b", 4501, "month", 2), 2251],
    ["weekly 1000: x52/12 = 4333.33 -> 4333", plan("w", 1000, "week"), 4333],
    ["every 2 weeks 999: x26/12 = 2164.5 -> 2165", plan("w2", 999, "week", 2), 2165],
    ["daily 100: x365/12 = 3041.67 -> 3042", plan("d", 100, "day"), 3042],
    ["every 2 years 1: 0.04 -> 0", plan("y4", 1, "year", 2), 0],
  ];
  for (const [name, p, want] of cases) {
    it(name, () => {
      expect(mrrContribution(active("s", p), p)?.amount).toBe(want);
    });
  }

  it("counts active and past-due only, and nothing for a plan that is gone", () => {
    const p = plan("m", 1000);
    const s = active("s", p);
    expect(mrrContribution(s, p)).toEqual({ currency: "USD", amount: 1000, pastDue: false });
    expect(mrrContribution({ ...s, status: "past_due" }, p)).toEqual({ currency: "USD", amount: 1000, pastDue: true });
    for (const status of ["trialing", "paused", "unpaid", "canceled"] as const) expect(mrrContribution({ ...s, status }, p)).toBeNull();
    expect(mrrContribution(s, undefined)).toBeNull();
  });

  it("the remainder is not spread over the months: a yearly 29999 is 2500 in every row, like the report", () => {
    const p = plan("y", 29999, "year");
    const f = forecastMrr(input([active("s", p)], [p]));
    const c = f.currencies[0]!;
    expect(c.months.map((m) => m.closing)).toEqual(Array(12).fill(2500));
    // Twelve rows add up to 30000, six more than the price: the report's rounding, kept on purpose (at most 6 minor
    // units a year for a yearly plan, and 0.5 per subscription per month in general).
    expect(c.months.reduce((a, m) => a + m.closing, 0) - 29999).toBe(1);
  });

  it("sums per-subscription rounded amounts, exactly as the report does, not the rounded sum", async () => {
    const e = engine(at(2025, 1, 31));
    const y = e.billing.createPlan({ name: "Y", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 30006 } });
    for (let i = 0; i < 3; i++) {
      const c = e.billing.createCustomer({ email: `r${i}@example.com`, name: `R${i}` });
      await e.billing.createSubscription({ customerId: c.id, planId: y.id });
    }
    // 3 x round(2500.5) = 7503, where round(3 x 30006 / 12) would be 7502.
    expect(mrrReport(e.billing.ctx).mrr).toEqual({ USD: 7503 });
    const { mrrForecast } = await import("../../src/billing/forecast.js");
    const f = mrrForecast(e.billing.ctx, { months: 2, currency: null });
    expect(rows(f, "USD")).toEqual([
      ["2025-02", 7503, 0, 0, 0, 0, 7503, 0, 3],
      ["2025-03", 7503, 0, 0, 0, 0, 7503, 0, 3],
    ]);
  });
});

describe("movements", () => {
  const c = (amount: number, currency = "USD", pastDue = false): Contribution => ({ currency, amount, pastDue });
  const run = (b: Contribution | null, a: Contribution | null) => {
    const m = new Map<string, Movements>();
    classify(b, a, (cur) => m.get(cur) ?? (m.set(cur, { new: 0, expansion: 0, contraction: 0, churn: 0 }).get(cur) as Movements));
    return Object.fromEntries(m);
  };

  it("new, expansion, contraction and churn, by the amounts before and after", () => {
    expect(run(null, c(500))).toEqual({ USD: { new: 500, expansion: 0, contraction: 0, churn: 0 } });
    expect(run(c(500), c(800))).toEqual({ USD: { new: 0, expansion: 300, contraction: 0, churn: 0 } });
    expect(run(c(800), c(500))).toEqual({ USD: { new: 0, expansion: 0, contraction: -300, churn: 0 } });
    expect(run(c(800), null)).toEqual({ USD: { new: 0, expansion: 0, contraction: 0, churn: -800 } });
  });

  it("a free plan (0) counts as no MRR: 0 -> paid is new, paid -> 0 is churn, 0 -> 0 and unchanged are nothing", () => {
    expect(run(c(0), c(500))).toEqual({ USD: { new: 500, expansion: 0, contraction: 0, churn: 0 } });
    expect(run(c(500), c(0))).toEqual({ USD: { new: 0, expansion: 0, contraction: 0, churn: -500 } });
    expect(run(c(0), null)).toEqual({});
    expect(run(c(500), c(500, "USD", true))).toEqual({});
    expect(run(null, null)).toEqual({});
  });

  it("a change of currency (impossible for a subscription) would leave one currency and join the other", () => {
    expect(run(c(500, "USD"), c(700, "EUR"))).toEqual({ USD: { new: 0, expansion: 0, contraction: 0, churn: -500 }, EUR: { new: 700, expansion: 0, contraction: 0, churn: 0 } });
  });

  it("every row bridges: opening + new + expansion + contraction + churn = closing, and rows chain (random portfolios)", () => {
    const plans = [plan("a", 1000), plan("b", 2500), plan("c", 29999, "year"), plan("d", 999, "week"), plan("e", 4000, "month", 1, "EUR"), plan("f", 0)];
    for (let seed = 1; seed <= 30; seed++) {
      const r = generator(seed);
      const now = at(2025, 1, 31) + r.int(0, 40) * 86_400_000;
      const subs: Subscription[] = [];
      const pending = [];
      for (let i = 0; i < 40; i++) {
        const p = r.pick(plans);
        const started = startSubscription({ id: `sub_${seed}_${String(i).padStart(3, "0")}`, customerId: "cus", plan: p, quantity: r.int(1, 5), now: now - r.int(0, 60) * 86_400_000, trialDays: r.chance(0.3) ? r.int(1, 60) : 0 }).subscription;
        let s: Subscription = started;
        if (r.chance(0.15)) s = { ...s, cancelAtPeriodEnd: true, canceledAt: now };
        if (r.chance(0.1) && s.status === "active") s = { ...s, status: "paused", pausedAt: now, resumesAt: r.chance(0.5) ? now + r.int(1, 200) * 86_400_000 : null };
        subs.push(s);
        if (r.chance(0.5)) {
          const cancel = r.chance(0.3);
          const target = r.pick(plans.filter((x) => x.currency === p.currency));
          pending.push({
            id: `sch_${seed}_${i}`, subscriptionId: s.id, effectiveAt: now + r.int(1, 300) * 86_400_000,
            action: cancel ? { type: "cancel" as const, reason: null, creditUnused: false } : { type: "update" as const, planId: target.id, quantity: r.int(1, 6), coupon: null, prorationBehavior: "create_prorations" as const },
            alignedToRenewal: false, status: "pending" as const, note: null, createdAt: now, settledAt: null,
          });
        }
      }
      const f = forecastMrr(input(subs, plans, { now, months: 12, pending }));
      for (const cur of f.currencies) {
        let opening = cur.opening;
        for (const m of cur.months) {
          expect(m.opening).toBe(opening);
          expect(m.opening + m.new + m.expansion + m.contraction + m.churn).toBe(m.closing);
          expect(m.new).toBeGreaterThanOrEqual(0);
          expect(m.expansion).toBeGreaterThanOrEqual(0);
          expect(m.contraction).toBeLessThanOrEqual(0);
          expect(m.churn).toBeLessThanOrEqual(0);
          expect(m.atRisk).toBeLessThanOrEqual(m.closing);
          opening = m.closing;
        }
      }
      // Currencies never mix: the EUR rows only ever see the EUR plan.
      const eur = f.currencies.find((x) => x.currency === "EUR");
      if (eur) for (const m of eur.months) expect(m.closing % 4000).toBe(0);
    }
  });

  it("the currency filter keeps one currency, and lists it even when nothing is billed in it", () => {
    const usd = plan("u", 1000);
    const eur = plan("e", 2000, "month", 1, "EUR");
    const subs = [active("s1", usd), active("s2", eur)];
    const all = forecastMrr(input(subs, [usd, eur], { months: 1 }));
    expect(all.currencies.map((c) => [c.currency, c.opening])).toEqual([["EUR", 2000], ["USD", 1000]]);
    expect(forecastMrr(input(subs, [usd, eur], { months: 1, currency: "EUR" })).currencies.map((c) => c.currency)).toEqual(["EUR"]);
    const gbp = forecastMrr(input(subs, [usd, eur], { months: 1, currency: "GBP" }));
    expect(gbp.currencies).toEqual([{ currency: "GBP", opening: 0, subscriptions: 0, months: [{ month: "2025-02", at: Date.UTC(2025, 1, 1), opening: 0, new: 0, expansion: 0, contraction: 0, churn: 0, closing: 0, atRisk: 0, subscriptions: 0 }] }]);
  });

  it("does not change its input", () => {
    const p = plan("a", 1000);
    const s = { ...active("s", p), cancelAtPeriodEnd: true };
    const coupons = [{ id: "cpn_1", code: "X", name: "X", kind: "percent" as const, percentPpm: 100_000, amountOff: null, currency: null, duration: "forever" as const, durationInvoices: null, maxRedemptions: 1, redeemedCount: 0, expiresAt: null, appliesToPlans: null, minSubtotal: 0, active: true, createdAt: 0 }];
    const i = input([s], [p], { coupons });
    const before = JSON.stringify(i);
    forecastMrr(i);
    expect(JSON.stringify(i)).toBe(before);
  });
});
