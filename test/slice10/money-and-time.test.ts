import { describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { mrrReport } from "../../src/billing/reports.js";
import { discountFor } from "../../src/core/discounts.js";
import type { Coupon } from "../../src/core/discounts.js";
import { allocate, divRound, money, parseAmount, percentToPpm } from "../../src/core/money.js";
import { MAX_PERIOD_CHARGE, chargeFor, monthlyEquivalent } from "../../src/core/pricing.js";
import { prorate } from "../../src/core/proration.js";
import { computeTax, inclusiveTax } from "../../src/core/tax.js";
import type { TaxRate } from "../../src/core/tax.js";
import { MAX_USAGE_QUANTITY } from "../../src/core/usage.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { read } from "./kit.js";

/**
 * Item 12: docs/money-and-time.md. Its table of limits holds the limits the code enforces (each one accepted at the
 * limit and refused one over, where it can be reached), and every example in its rounding table is what the code
 * computes.
 */

const DOC = read("docs/money-and-time.md");

function table(heading: string): string[][] {
  const start = DOC.indexOf(`\n## ${heading}\n`);
  expect(start, heading).toBeGreaterThan(0);
  const end = DOC.indexOf("\n## ", start + 1);
  const rows = DOC.slice(start, end < 0 ? undefined : end).split("\n").filter((l) => l.startsWith("|")).slice(2);
  return rows.map((l) => l.slice(1, -1).split(" | ").map((c) => c.trim()));
}

const EUR = (text: string): number => parseAmount(text, "EUR");
const billing = () => new Billing(Store.open(), new FakeGateway());
const refused = (f: () => unknown): boolean => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};

describe("the limits table", () => {
  /** How each limit is checked: the value the code has, and (where it can be reached) accepted at it, refused over it. */
  const checks: Record<string, (n: number) => Promise<void> | void> = {
    "Any amount, sum or balance": (n) => {
      expect(n).toBe(Number.MAX_SAFE_INTEGER);
      expect(money(n, "EUR").amount).toBe(n);
      expect(refused(() => money(n + 1, "EUR"))).toBe(true);
    },
    "A price in a plan": (n) => {
      const b = billing();
      const plan = (amount: number) => b.createPlan({ name: "P", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount } });
      expect(plan(n).pricing).toMatchObject({ amount: n });
      expect(refused(() => plan(n + 1))).toBe(true);
    },
    "The price of one period": async (n) => {
      expect(n).toBe(MAX_PERIOD_CHARGE);
      const b = billing();
      const plan = b.createPlan({ name: "P", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 10_000_000_000 } });
      const c = b.createCustomer({ email: "limits@example.com", name: "L" });
      await expect(b.createSubscription({ customerId: c.id, planId: plan.id, quantity: n / 10_000_000_000 + 1 })).rejects.toThrow(/the most one period may cost/);
      expect((await b.createSubscription({ customerId: c.id, planId: plan.id, quantity: n / 10_000_000_000 })).invoice!.subtotal).toBe(n);
    },
    "The usage of one period": (n) => expect(n).toBe(MAX_PERIOD_CHARGE),
    "The quantity of one usage record": (n) => expect(n).toBe(MAX_USAGE_QUANTITY),
    "A subscription's quantity": async (n) => {
      const b = billing();
      const plan = b.createPlan({ name: "P", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1 } });
      const c = b.createCustomer({ email: "q@example.com", name: "Q" });
      await expect(b.createSubscription({ customerId: c.id, planId: plan.id, quantity: n + 1 })).rejects.toThrow(/quantity/);
      expect((await b.createSubscription({ customerId: c.id, planId: plan.id, quantity: n })).subscription.quantity).toBe(n);
    },
    "A fixed coupon's amount off": (n) => {
      const b = billing();
      const coupon = (code: string, amountOff: number) => b.createCoupon({ code, kind: "fixed", amountOff, currency: "EUR", duration: "once" });
      expect(coupon("MAXOFF", n).amountOff).toBe(n);
      expect(refused(() => coupon("OVEROFF", n + 1))).toBe(true);
    },
    "A customer's balance": (n) => expect(n).toBe(Number.MAX_SAFE_INTEGER),
    "An MRR or ARR total": (n) => expect(n).toBe(Number.MAX_SAFE_INTEGER),
  };

  it("lists exactly these limits, each with the value the code enforces", async () => {
    const rows = table("Limits on amounts");
    expect(rows.map((r) => r[0])).toEqual(Object.keys(checks));
    for (const [label, value] of rows) {
      const n = Number(/^(\d+)/.exec(value as string)![1]);
      await checks[label as string]!(n);
    }
  });
});

describe("the rounding table", () => {
  const rate = (ppm: number, inclusive: boolean): TaxRate => ({ id: "txr_x", name: "VAT", country: "DE", region: null, percentPpm: ppm, inclusive, active: true }) as TaxRate;
  const percent = (p: string): Coupon => ({ kind: "percent", percentPpm: percentToPpm(p), amountOff: null, minSubtotal: 0 }) as unknown as Coupon;
  const fixed = (off: number): Coupon => ({ kind: "fixed", percentPpm: null, amountOff: off, minSubtotal: 0 }) as unknown as Coupon;
  const lines = (...a: number[]) => a.map((amount) => ({ amount, discountable: true, taxable: true }));
  const pr = (amount: number, start: number, end: number, at: number) => prorate({ oldAmount: money(amount, "EUR"), newAmount: money(0, "EUR"), periodStart: start, periodEnd: end, at, behavior: "create_prorations" }).credit.amount;

  /** Each row's example, computed by the code named in the row. Results in cents. */
  const compute: Record<string, () => Promise<number | number[]> | number | number[]> = {
    "Proration (immediate change)": () => pr(EUR("10.00"), 0, 3, 2),
    "Proration tie": () => pr(EUR("0.05"), 0, 2, 1),
    // exactShare in src/billing/invoicing.ts: amount × num / den in BigInt, rounded half-up once.
    "Proration on what was paid (scheduled change)": () => Number(divRound(BigInt(EUR("10.01")) * 1n * 1n, 2n * 2n, "half_up")),
    "Percent coupon": () => discountFor(percent("12.5"), lines(333, 333, 333), "EUR").total,
    "Percent coupon, per line": () => discountFor(percent("12.5"), lines(333, 333, 333), "EUR").perLine as number[],
    "Fixed coupon": () => discountFor(fixed(EUR("5.00")), lines(EUR("3.00")), "EUR").total,
    "Exclusive tax, `per_invoice` (the default)": () => computeTax(lines(5, 5), [rate(100_000, false)], "EUR", "per_invoice").exclusiveTotal,
    "Exclusive tax, `per_line`": () => computeTax(lines(5, 5), [rate(100_000, false)], "EUR", "per_line").exclusiveTotal,
    "Inclusive tax": () => inclusiveTax(EUR("1.00"), 190_000, "EUR"),
    "Tax on a net credit": () => computeTax(lines(EUR("-0.25")), [rate(100_000, false)], "EUR", "per_invoice").exclusiveTotal,
    "Package pricing": () => chargeFor({ model: "package", packageSize: 10, packageAmount: EUR("5.00") }, 11, "EUR").amount.amount,
    "MRR of a yearly plan": () => monthlyEquivalent(EUR("100.00"), { unit: "year", count: 1 }),
    "MRR of a weekly plan": () => monthlyEquivalent(EUR("10.00"), { unit: "week", count: 1 }),
    "MRR of a daily plan": () => monthlyEquivalent(EUR("1.00"), { unit: "day", count: 1 }),
    "MRR total": async () => {
      const b = billing();
      const plan = b.createPlan({ name: "Y", currency: "EUR", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: EUR("100.00") } });
      for (const e of ["a@example.com", "b@example.com"]) await b.createSubscription({ customerId: b.createCustomer({ email: e, name: e }).id, planId: plan.id });
      return mrrReport(b.ctx).mrr["EUR"]!;
    },
    "Splitting a total": () => allocate(EUR("1.00"), [1, 1, 1]),
  };

  it("every example is what the code computes", async () => {
    const rows = table("Rounding, rule by rule");
    expect(rows.map((r) => r[0])).toEqual(Object.keys(compute));
    for (const [what, , example] of rows) {
      // The result is after the last "=": one amount, or several joined by " + ".
      const shown = (example as string).slice((example as string).lastIndexOf("= ") + 2).replace(/ \(.*\)$/, "");
      const expected = shown.split(" + ").map((x) => EUR(x));
      const got = await compute[what as string]!();
      expect(Array.isArray(got) ? got : [got], `${what}: ${example}`).toEqual(expected);
    }
  });

  it("'rounding each step would give 2.51' is true: the single rounding matters", () => {
    const twice = divRound(divRound(BigInt(EUR("10.01")), 2n, "half_up"), 2n, "half_up");
    expect(Number(twice)).toBe(EUR("2.51"));
  });
});
