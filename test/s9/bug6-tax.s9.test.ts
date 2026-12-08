/**
 * Slice 9, item 1: BUG-6 fixed. `allocateSigned` multiplied by the sign of the weight sum twice, so when the weights
 * added up to a negative number (a credit-heavy invoice) the parts added up to -total; with per-invoice rounding (the
 * default) a downgrade charged VAT instead of refunding it. Every case below is worked out by hand in its comment,
 * in currencies with 0, 2 and 3 decimals, and the randomized part checks the rule for any weights.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type TaxRate, allocateSigned, computeTax } from "../../src/core/tax.js";
import { expectBooksBalance, floorDiv, useBilling } from "../helpers/index.js";

const rate = (percentPpm: number, inclusive = false): TaxRate => ({ id: `tax_${percentPpm}_${inclusive}`, name: "VAT", country: "*", region: null, percentPpm, inclusive, active: true, createdAt: 0 });
const lines = (...amounts: number[]) => amounts.map((amount) => ({ amount, taxable: true }));

describe("allocateSigned by hand", () => {
  it.each([
    // total, weights, parts, the arithmetic (quota = total x w / sum(w); floors, then the rest to the largest remainders)
    [10, [-1, -1], [5, 5], "10 x -1 / -2 = 5 each"],
    [-760, [-5000, 1000], [-950, 190], "-760 x -5000 / -4000 = -950; -760 x 1000 / -4000 = 190"],
    [-7, [-1, -1, -1], [-2, -2, -3], "-7/3 = -2.33 each; floors -3 x 3 = -9; 2 left go to the first two"],
    [1, [-3, 1], [2, -1], "1 x -3 / -2 = 1.5 -> 1; 1 x 1 / -2 = -0.5 -> -1; 1 left, remainders tie, the first gets it"],
    [-800, [-9999, 2000], [-1000, 200], "JPY: -1000.025 -> -1001 and 200.025 -> 200; 1 left to the larger remainder (0.975)"],
    [-500, [-12345, 2345], [-617, 117], "KWD: -617.25 -> -618 and 117.25 -> 117; 1 left to the larger remainder (0.75)"],
    [0, [-4, 1], [0, 0], "nothing to split"],
  ] as Array<[number, number[], number[], string]>)("splits %i over %j as %j (%s)", (total, weights, parts) => {
    expect(allocateSigned(total, weights)).toEqual(parts);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
  });

  it("adds up to the total and keeps every part within one unit of its exact share, for any weights (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1_000_000, max: 1_000_000 }), fc.array(fc.integer({ min: -100_000, max: 100_000 }), { minLength: 1, maxLength: 8 }), (total, weights) => {
        const sum = weights.reduce((a, b) => a + b, 0);
        if (sum === 0) return;
        const parts = allocateSigned(total, weights);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
        weights.forEach((w, i) => {
          // floor(total x w / sum) <= part <= floor(...) + 1, with the division done on the exact rational
          const num = BigInt(total) * BigInt(w) * (sum < 0 ? -1n : 1n);
          const lo = floorDiv(num, BigInt(Math.abs(sum)));
          const p = BigInt(parts[i] as number);
          expect(p >= lo && p <= lo + 1n, `part ${i}`).toBe(true);
        });
      }),
    );
  });
});

describe("per-invoice tax on credit-heavy invoices, by hand", () => {
  it("EUR 19% exclusive: a 50.00 credit and a 10.00 charge refund 7.60 of VAT, split -9.50 / +1.90", () => {
    // -4000 x 19% = -760; split over -5000 and 1000 (see above).
    expect(computeTax(lines(-5000, 1000), [rate(190_000)], "EUR", "per_invoice")).toMatchObject({ perLine: [-950, 190], exclusiveTotal: -760 });
  });

  it("JPY 10% exclusive (no decimals): -7999 yen of lines refund 800 yen, split -1000 / +200", () => {
    // -7999 x 10% = -799.9, rounded half-up once (away from zero) to -800.
    expect(computeTax(lines(-9999, 2000), [rate(100_000)], "JPY", "per_invoice")).toMatchObject({ perLine: [-1000, 200], exclusiveTotal: -800 });
  });

  it("KWD 5% exclusive (three decimals): -10.000 of lines refund 0.500, split -0.617 / +0.117", () => {
    // -10000 x 5% = -500 fils.
    expect(computeTax(lines(-12345, 2345), [rate(50_000)], "KWD", "per_invoice")).toMatchObject({ perLine: [-617, 117], exclusiveTotal: -500 });
  });

  it("USD 20% inclusive: -48.00 gross holds -8.00 of tax, split -10.00 / +2.00", () => {
    // -4800 x 20 / 120 = -800.
    expect(computeTax(lines(-6000, 1200), [rate(200_000, true)], "USD", "per_invoice")).toMatchObject({ perLine: [-1000, 200], inclusiveTotal: -800 });
  });

  it("EUR 19% over three lines: per-invoice rounds once (-1.08), per-line rounds each (-1.07); they differ by at most 2 units", () => {
    // per line: -333 x 19% = -63.27 -> -63, twice; 100 x 19% = 19 -> -107.
    // per invoice: -566 x 19% = -107.54 -> -108; quotas -63.54, -63.54, 19.08 -> floors -64, -64, 19 = -109; 1 left to the
    // first of the two equal largest remainders -> -63, -64, 19.
    const args = [lines(-333, -333, 100), [rate(190_000)], "EUR"] as const;
    expect(computeTax(...args, "per_line")).toMatchObject({ perLine: [-63, -63, 19], exclusiveTotal: -107 });
    expect(computeTax(...args, "per_invoice")).toMatchObject({ perLine: [-63, -64, 19], exclusiveTotal: -108 });
  });

  it("a charge-heavy invoice is unchanged by the fix: +10.00 and -2.00 at 19% tax 1.52, split +1.90 / -0.38", () => {
    // 800 x 19% = 152; 152 x 1000 / 800 = 190; 152 x -200 / 800 = -38.
    expect(computeTax(lines(1000, -200), [rate(190_000)], "EUR", "per_invoice")).toMatchObject({ perLine: [190, -38], exclusiveTotal: 152 });
  });
});

describe("downgrades through the engine with per-invoice rounding (the default), by hand", () => {
  /** A plan change exactly half-way through April 2026 (30 days): half of each price is credited or charged. */
  async function downgrade(currency: string, country: string, percent: string, from: number, to: number) {
    const t = useBilling({ start: "2026-04-01T00:00:00Z" });
    t.billing.createTaxRate({ name: "VAT", country, percent });
    const big = t.plan({ currency, pricing: { model: "flat", amount: from } });
    const small = t.plan({ currency, pricing: { model: "flat", amount: to } });
    const { subscription, customer } = await t.subscribe({ customer: { country }, plan: big });
    t.at("2026-04-16T00:00:00Z");
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: small.id });
    return { t, invoice: invoice!, customerId: customer.id };
  }

  it("JPY 10,000 -> 2,000 with 10% VAT: credit 5,000, charge 1,000, VAT -400, 4,400 yen to the balance", async () => {
    const { t, invoice, customerId } = await downgrade("JPY", "JP", "10", 10_000, 2_000);
    expect(invoice).toMatchObject({ subtotal: -4000, taxExclusive: -400, total: 0, balanceCredited: 4400 }); // before the fix: +400 and 3,600
    expect(t.store.requireCustomer(customerId).balance).toBe(4400);
    expectBooksBalance(t);
  });

  it("KWD 20.000 -> 4.000 with 5% VAT: credit 10.000, charge 2.000, VAT -0.400, 8.400 to the balance", async () => {
    const { t, invoice, customerId } = await downgrade("KWD", "KW", "5", 20_000, 4_000);
    expect(invoice).toMatchObject({ subtotal: -8000, taxExclusive: -400, total: 0, balanceCredited: 8400 }); // before: 7.600
    expect(t.store.requireCustomer(customerId).balance).toBe(8400);
    expectBooksBalance(t);
  });

  it("EUR 99.99 -> 33.33 with 19% VAT: credit 50.00, charge 16.67 (each rounded half-up), VAT -6.33, 39.66 to the balance", async () => {
    // 9999 / 2 = 4999.5 -> 5000; 3333 / 2 = 1666.5 -> 1667; net -3333; x 19% = -633.27 -> -633.
    const { t, invoice, customerId } = await downgrade("EUR", "DE", "19", 9999, 3333);
    expect(invoice.lines.map((l) => l.amount)).toEqual([-5000, 1667]);
    expect(invoice).toMatchObject({ subtotal: -3333, taxExclusive: -633, balanceCredited: 3966 });
    expect(invoice.lines.map((l) => l.taxAmount)).toEqual([-950, 317]); // the split adds up to -633
    expect(t.store.requireCustomer(customerId).balance).toBe(3966);
  });
});
