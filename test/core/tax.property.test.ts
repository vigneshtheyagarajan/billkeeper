/**
 * Randomized checks of tax selection and computation. Where BUG-6 makes a rule fail, the rule is stated twice: once as a
 * normal property over the inputs that work today (non-negative taxable totals, positive weight sums) and once as an
 * it.fails property whose generator only produces the broken inputs, so it fails on every run whatever the seed.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type TaxRate, allocateSigned, computeTax, inclusiveTax, selectRates } from "../../src/core/tax.js";
import { floorDiv, roundRational, taxConfig, taxContext, taxRate } from "../helpers/index.js";

// ---------------------------------------------------------------- generators

const lineArb = fc.record({
  amount: fc.oneof(fc.integer({ min: -100_000, max: 100_000 }), fc.integer({ min: -1e9, max: 1e9 }), fc.constant(0)),
  taxable: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
});
const linesArb = fc.array(lineArb, { minLength: 1, maxLength: 10 });
const taxableTotal = (lines: { amount: number; taxable: boolean }[]) => lines.filter((l) => l.taxable).reduce((s, l) => s + l.amount, 0);

let rateSeq = 0;
const rateArb = (inclusive?: boolean): fc.Arbitrary<TaxRate> =>
  fc.record({ ppm: fc.oneof(fc.integer({ min: 0, max: 1_000_000 }), fc.constantFrom(190_000, 88_750, 70_000, 1)), inclusive: inclusive === undefined ? fc.boolean() : fc.constant(inclusive) }).map(({ ppm, inclusive: inc }) => {
    rateSeq += 1;
    return taxRate({ id: `tax_p${String(rateSeq).padStart(6, "0")}`, name: `R${rateSeq}`, percentPpm: ppm, inclusive: inc });
  });
const ratesArb = fc.array(rateArb(), { minLength: 1, maxLength: 4 });
const exclusiveRatesArb = fc.array(rateArb(false), { minLength: 1, maxLength: 3 });

const ppmRound = (amount: number, ppm: number) => Number(roundRational(BigInt(amount) * BigInt(ppm), 1_000_000n, "half_up"));

// ---------------------------------------------------------------- allocateSigned

describe("allocateSigned properties", () => {
  const weightsArb = fc.array(fc.integer({ min: -1_000_000, max: 1_000_000 }), { minLength: 1, maxLength: 12 });
  const totalArb = fc.integer({ min: -1e12, max: 1e12 });

  /** Every exact share total * w / sum(w) fits in a safe integer (BUG-8 covers the cases where one does not). */
  const sharesAreSafe = (total: number, weights: number[]) => {
    const W = BigInt(weights.reduce((a, b) => a + b, 0));
    return weights.every((w) => {
      const q = (BigInt(total) * BigInt(w)) / W;
      return (q < 0n ? -q : q) < BigInt(Number.MAX_SAFE_INTEGER);
    });
  };

  it("adds up to the total and gives each part floor or floor+1 of its exact quota (weights with a positive sum)", () => {
    fc.assert(
      fc.property(totalArb, weightsArb.filter((w) => w.reduce((a, b) => a + b, 0) > 0), (total, weights) => {
        fc.pre(sharesAreSafe(total, weights));
        const parts = allocateSigned(total, weights);
        const W = BigInt(weights.reduce((a, b) => a + b, 0));
        expect(parts.reduce((a, b) => a + BigInt(b), 0n)).toBe(BigInt(total));
        parts.forEach((p, i) => {
          const lo = floorDiv(BigInt(total) * BigInt(weights[i] as number), W);
          expect(BigInt(p) === lo || BigInt(p) === lo + 1n).toBe(true);
        });
      }),
    );
  });

  it("splits zero over weights that add up to zero as all zeros", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -1000, max: 1000 }), { maxLength: 6 }), (ws) => {
        const weights = [...ws, -ws.reduce((a, b) => a + b, 0)];
        expect(allocateSigned(0, weights)).toEqual(weights.map(() => 0));
      }),
    );
  });

  // BUG-6: every generated case has a negative weight sum and a non-zero total, so the parts add up to -total.
  it("BUG-6: adds up to the total when the weights add up to a negative number", () => {
    fc.assert(
      fc.property(totalArb.filter((t) => t !== 0), weightsArb.filter((w) => w.reduce((a, b) => a + b, 0) < 0), (total, weights) => {
        fc.pre(sharesAreSafe(total, weights)); // unsafe shares are refused since the BUG-8 fix (tested in money-tax.s10)
        expect(allocateSigned(total, weights).reduce((a, b) => a + b, 0)).toBe(total);
      }),
    );
  });
});

// ---------------------------------------------------------------- computeTax

describe("computeTax properties (every input)", () => {
  it("attributes all tax to lines: per-line tax adds up to exclusive + inclusive", () => {
    fc.assert(
      fc.property(linesArb, ratesArb, fc.constantFrom("per_line", "per_invoice") as fc.Arbitrary<"per_line" | "per_invoice">, (lines, rates, rounding) => {
        const r = computeTax(lines, rates, "USD", rounding);
        expect(r.perLine).toHaveLength(lines.length);
        expect(r.perLine.reduce((a, b) => a + b, 0)).toBe(r.exclusiveTotal + r.inclusiveTotal);
        expect(r.breakdown.reduce((a, b) => a + b.taxAmount, 0)).toBe(r.exclusiveTotal + r.inclusiveTotal);
      }),
    );
  });

  it("never taxes an exempt or zero line", () => {
    fc.assert(
      fc.property(linesArb, ratesArb, fc.constantFrom("per_line", "per_invoice") as fc.Arbitrary<"per_line" | "per_invoice">, (lines, rates, rounding) => {
        const r = computeTax(lines, rates, "USD", rounding);
        lines.forEach((l, i) => {
          if (!l.taxable || l.amount === 0) expect(r.perLine[i]).toBe(0);
        });
      }),
    );
  });

  it("with per_line rounding, each exclusive rate is the sum of each line rounded on its own", () => {
    fc.assert(
      fc.property(linesArb, exclusiveRatesArb, (lines, rates) => {
        const r = computeTax(lines, rates, "USD", "per_line");
        const expected = rates.reduce((s, rate) => s + lines.filter((l) => l.taxable).reduce((t, l) => t + ppmRound(l.amount, rate.percentPpm), 0), 0);
        expect(r.exclusiveTotal).toBe(expected);
      }),
    );
  });
});

describe("computeTax properties (taxable total of zero or more)", () => {
  const nonNegative = linesArb.filter((ls) => taxableTotal(ls) >= 0);

  it("with per_invoice rounding, each exclusive rate is rounded once on the taxable total", () => {
    fc.assert(
      fc.property(nonNegative, exclusiveRatesArb, (lines, rates) => {
        const r = computeTax(lines, rates, "USD", "per_invoice");
        const total = taxableTotal(lines);
        r.breakdown.forEach((b, k) => expect(b.taxAmount).toBe(ppmRound(total, (rates[k] as TaxRate).percentPpm)));
      }),
    );
  });

  it("per_invoice and per_line differ by no more than the rounding of each line allows", () => {
    fc.assert(
      fc.property(nonNegative, exclusiveRatesArb, (lines, rates) => {
        const n = lines.filter((l) => l.taxable && l.amount !== 0).length;
        const a = computeTax(lines, rates, "USD", "per_invoice").exclusiveTotal;
        const b = computeTax(lines, rates, "USD", "per_line").exclusiveTotal;
        expect(Math.abs(a - b)).toBeLessThanOrEqual(rates.length * Math.floor((n + 1) / 2));
      }),
    );
  });

  it("extracts inclusive tax once at the combined rate, split between the rates by rate", () => {
    fc.assert(
      fc.property(nonNegative, fc.array(rateArb(true), { minLength: 1, maxLength: 3 }), (lines, rates) => {
        const r = computeTax(lines, rates, "USD", "per_invoice");
        const total = taxableTotal(lines);
        if (lines.every((l) => !l.taxable || l.amount === 0)) return;
        const combined = rates.reduce((s, x) => s + x.percentPpm, 0);
        expect(r.inclusiveTotal).toBe(inclusiveTax(total, combined, "USD"));
        expect(r.exclusiveTotal).toBe(0);
        if (combined > 0) expect(r.breakdown.map((b) => b.taxAmount)).toEqual(allocateSigned(r.inclusiveTotal, rates.map((x) => x.percentPpm)));
      }),
    );
  });
});

describe("computeTax with a negative taxable total (BUG-6)", () => {
  // Every case: a credit-heavy invoice (taxable total at most -100) and an exclusive rate of at least 1%, so the tax is non-zero.
  const creditHeavy = linesArb.filter((ls) => taxableTotal(ls) <= -100);
  const meaningfulRates = fc.array(rateArb(false).filter((r) => r.percentPpm >= 10_000), { minLength: 1, maxLength: 3 });

  it("per_line rounding already refunds tax on a credit-heavy invoice", () => {
    fc.assert(
      fc.property(creditHeavy, meaningfulRates, (lines, rates) => {
        expect(computeTax(lines, rates, "USD", "per_line").exclusiveTotal).toBeLessThan(0);
      }),
    );
  });

  it("BUG-6: per_invoice rounding refunds tax on a credit-heavy invoice, rounded once on the total", () => {
    fc.assert(
      fc.property(creditHeavy, meaningfulRates, (lines, rates) => {
        const r = computeTax(lines, rates, "USD", "per_invoice");
        const total = taxableTotal(lines);
        expect(r.exclusiveTotal).toBe(rates.reduce((s, x) => s + ppmRound(total, x.percentPpm), 0));
      }),
    );
  });
});

describe("inclusiveTax properties", () => {
  it("splits a gross amount into net + tax, with the tax within one unit of net x rate", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1e12, max: 1e12 }), fc.integer({ min: 0, max: 1_000_000 }), (gross, ppm) => {
        const tax = inclusiveTax(gross, ppm, "USD");
        const net = gross - tax;
        // |tax - net * ppm / 1e6| <= 1  <=>  |tax*1e6 - net*ppm| <= 1e6
        const diff = BigInt(tax) * 1_000_000n - BigInt(net) * BigInt(ppm);
        expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(1_000_000n);
        if (gross >= 0) {
          expect(tax).toBeGreaterThanOrEqual(0);
          expect(tax).toBeLessThanOrEqual(gross);
        }
        // Mirror only non-zero amounts: negating 0 in the test would feed the code a -0 no caller produces.
        if (gross !== 0) expect(inclusiveTax(-gross, ppm, "USD")).toBe(tax === 0 ? 0 : -tax);
      }),
    );
  });
});

// ---------------------------------------------------------------- selectRates

describe("selectRates properties", () => {
  const COUNTRIES = ["DE", "FR", "US"] as const;
  const REGIONS = ["BY", "NY", "CA"] as const;
  const NAMES = ["VAT", "State", "Levy"] as const;

  /** A set of rates in which no two share a name and a place (the case the docs describe). */
  const ratesArb2 = fc
    .uniqueArray(
      fc.record({
        name: fc.constantFrom(...NAMES),
        country: fc.constantFrom("*", ...COUNTRIES),
        region: fc.constantFrom(null, ...REGIONS),
        active: fc.boolean(),
        ppm: fc.integer({ min: 0, max: 300_000 }),
      }).map((r) => (r.country === "*" ? { ...r, region: null } : r)),
      { selector: (r) => `${r.name}|${r.country}|${r.region}`, maxLength: 15 },
    )
    .map((rs) => rs.map((r, i) => taxRate({ id: `tax_s${String(i).padStart(4, "0")}`, name: r.name, country: r.country, region: r.region, active: r.active, percentPpm: r.ppm })));
  const ctxArb = fc.record({ country: fc.constantFrom(null, ...COUNTRIES), region: fc.constantFrom(null, ...REGIONS) }).map((c) => taxContext(c));

  const specificity = (r: TaxRate) => (r.region !== null ? 2 : r.country !== "*" ? 1 : 0);

  it("picks, for each name, the most specific active rate that matches the buyer", () => {
    fc.assert(
      fc.property(ratesArb2, ctxArb, (rates, ctx) => {
        const matching = rates.filter((r) => r.active && (r.country === "*" || r.country === ctx.country) && (r.region === null || r.region === ctx.region));
        const best = new Map<string, TaxRate>();
        for (const r of matching) {
          const have = best.get(r.name);
          if (!have || specificity(r) > specificity(have)) best.set(r.name, r);
        }
        const expected = [...best.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        expect(selectRates(rates, ctx, taxConfig())).toEqual(expected);
      }),
    );
  });

  it("does not depend on the order the rates are listed in", () => {
    fc.assert(
      fc.property(ratesArb2, ctxArb, fc.infiniteStream(fc.nat()), (rates, ctx, rnd) => {
        const shuffled = [...rates];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = (rnd.next().value as number) % (i + 1);
          [shuffled[i], shuffled[j]] = [shuffled[j] as TaxRate, shuffled[i] as TaxRate];
        }
        expect(selectRates(shuffled, ctx, taxConfig())).toEqual(selectRates(rates, ctx, taxConfig()));
      }),
    );
  });
});
