/**
 * Randomized checks of the pricing models. Tiered prices are compared with a unit-by-unit oracle: walk the units one at a
 * time, find the band each one falls in, and add up. Slow and obviously right, unlike the band arithmetic it checks.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { validatePricing, type Pricing, type Tier } from "../../src/core/plans.js";
import { chargeFor, describePricing, effectiveUnitAmount, monthlyEquivalent, usageCharge } from "../../src/core/pricing.js";
import { currencyArb, intervalArb, nonNegAmountArb, pricingArb, quantityArb, roundRational, tiersArb } from "../helpers/index.js";

/** Index of the band unit number `u` (1-based) falls in: the first band whose upTo is >= u. */
function bandOf(tiers: readonly Tier[], u: number): number {
  return tiers.findIndex((t) => t.upTo === null || u <= t.upTo);
}

function graduatedOracle(tiers: readonly Tier[], q: number): number {
  let total = 0;
  const reached = new Set<number>();
  for (let u = 1; u <= q; u++) {
    const b = bandOf(tiers, u);
    total += (tiers[b] as Tier).unitAmount;
    if (!reached.has(b)) {
      reached.add(b);
      total += (tiers[b] as Tier).flatAmount;
    }
  }
  return total;
}

function volumeOracle(tiers: readonly Tier[], q: number): number {
  if (q === 0) return 0;
  const t = tiers[bandOf(tiers, q)] as Tier;
  return q * t.unitAmount + t.flatAmount;
}

const smallQuantityArb = fc.oneof(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 3000 }));

describe("every model", () => {
  it("explains its total: the steps add up to the amount, which is never negative", () => {
    fc.assert(
      fc.property(pricingArb, quantityArb, currencyArb, (p, q, c) => {
        validatePricing(p); // the generator only makes valid prices
        const priced = chargeFor(p, q, c);
        expect(priced.amount.currency).toBe(c);
        expect(priced.amount.amount).toBeGreaterThanOrEqual(0);
        expect(priced.steps.reduce((s, x) => s + x.amount, 0)).toBe(priced.amount.amount);
        for (const s of priced.steps) {
          expect(s.quantity).toBeGreaterThan(0);
          expect(s.amount).toBe(s.quantity * s.unitAmount + s.flatAmount);
        }
      }),
    );
  });

  it("describes every valid price in every currency", () => {
    fc.assert(
      fc.property(pricingArb, currencyArb, (p, c) => {
        expect(describePricing(p, c)).toContain(c);
      }),
    );
  });

  it("averages to the total over the quantity, rounded half-up", () => {
    fc.assert(
      fc.property(pricingArb, quantityArb, (p, q) => {
        fc.pre(q > 0);
        const total = chargeFor(p, q, "USD").amount.amount;
        expect(effectiveUnitAmount(p, q, "USD").amount).toBe(Number(roundRational(BigInt(total), BigInt(q), "half_up")));
      }),
    );
  });
});

describe("flat and per_unit", () => {
  it("flat ignores the quantity; per_unit is linear in it", () => {
    fc.assert(
      fc.property(nonNegAmountArb.filter((a) => a <= 10_000_000_000), fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 0, max: 1_000_000 }), (a, q1, q2) => {
        const f = { model: "flat", amount: a } as const;
        expect(chargeFor(f, q1 + 1, "USD").amount.amount).toBe(a);
        const unit = a % 1_000_000;
        const pu = { model: "per_unit", unitAmount: unit } as const;
        const c = (q: number) => chargeFor(pu, q, "USD").amount.amount;
        expect(c(q1 + q2)).toBe(c(q1) + c(q2));
        expect(c(q1)).toBe(q1 * unit);
      }),
    );
  });
});

describe("tiered_graduated", () => {
  it("equals the unit-by-unit sum, with each band's flat fee once when first reached", () => {
    fc.assert(
      fc.property(tiersArb, smallQuantityArb, (tiers, q) => {
        expect(chargeFor({ model: "tiered_graduated", tiers }, q, "USD").amount.amount).toBe(graduatedOracle(tiers, q));
      }),
    );
  });

  it("never charges less for more units", () => {
    fc.assert(
      fc.property(tiersArb, quantityArb, fc.integer({ min: 1, max: 10_000 }), (tiers, q, more) => {
        const p: Pricing = { model: "tiered_graduated", tiers };
        expect(chargeFor(p, q + more, "USD").amount.amount).toBeGreaterThanOrEqual(chargeFor(p, q, "USD").amount.amount);
      }),
    );
  });

  it("charges the same as volume pricing when there is only one band", () => {
    fc.assert(
      fc.property(tiersArb.map((t) => [t[t.length - 1] as Tier]), quantityArb, (tiers, q) => {
        expect(chargeFor({ model: "tiered_graduated", tiers }, q, "USD")).toEqual({
          ...chargeFor({ model: "tiered_volume", tiers }, q, "USD"),
          steps: expect.any(Array),
        });
      }),
    );
  });
});

describe("tiered_volume", () => {
  it("prices every unit at the band the whole quantity falls in, plus that band's flat fee", () => {
    fc.assert(
      fc.property(tiersArb, quantityArb, (tiers, q) => {
        expect(chargeFor({ model: "tiered_volume", tiers }, q, "USD").amount.amount).toBe(volumeOracle(tiers, q));
      }),
    );
  });
});

describe("package", () => {
  it("charges whole packages, rounding any part of a package up", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: 0, max: 1_000_000 }), quantityArb, (size, amount, q) => {
        const packages = (BigInt(q) + BigInt(size) - 1n) / BigInt(size);
        expect(BigInt(chargeFor({ model: "package", packageSize: size, packageAmount: amount }, q, "USD").amount.amount)).toBe(packages * BigInt(amount));
      }),
    );
  });

  it("does not lose a package to floating-point division near the top of the safe range", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.bigInt({ min: 1n, max: BigInt(Number.MAX_SAFE_INTEGER) }), (size, qBig) => {
        const q = Number(qBig);
        const packages = (qBig + BigInt(size) - 1n) / BigInt(size);
        expect(BigInt(chargeFor({ model: "package", packageSize: size, packageAmount: 1 }, q, "USD").amount.amount)).toBe(packages);
      }),
    );
  });
});

describe("usageCharge", () => {
  it("is the usage price of the units above the allowance, and zero within it", () => {
    fc.assert(
      fc.property(pricingArb.filter((p) => p.model !== "flat"), fc.integer({ min: 0, max: 1_000_000 }), quantityArb, (pricing, included, used) => {
        const spec = { meter: "m", aggregation: "sum" as const, pricing: pricing as Exclude<Pricing, { model: "flat" }>, includedUnits: included };
        const billable = Math.max(0, used - included);
        expect(usageCharge(spec, used, "USD").amount).toEqual(chargeFor(pricing, billable, "USD").amount);
        if (used <= included) expect(usageCharge(spec, used, "USD").steps).toEqual([]);
      }),
    );
  });
});

describe("monthlyEquivalent", () => {
  it("is amount x months-per-interval, rounded half-up once", () => {
    const perMonth = { month: [1n, 1n], year: [1n, 12n], week: [52n, 12n], day: [365n, 12n] } as const;
    fc.assert(
      fc.property(nonNegAmountArb, intervalArb, (amount, interval) => {
        const [n, d] = perMonth[interval.unit];
        const expected = roundRational(BigInt(amount) * n, d * BigInt(interval.count), "half_up");
        expect(monthlyEquivalent(amount, interval)).toBe(Number(expected));
      }),
    );
  });

  it("is exact for a yearly price that is a multiple of twelve", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e10 }), (m) => {
        expect(monthlyEquivalent(m * 12, { unit: "year", count: 1 })).toBe(m);
      }),
    );
  });
});
