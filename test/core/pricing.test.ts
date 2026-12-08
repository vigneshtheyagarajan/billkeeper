/**
 * src/core/pricing.ts: what a quantity costs under each pricing model, metered usage above an allowance, and the
 * monthly normalization used by MRR reports (README "Plans and pricing"; reports.ts).
 */
import { describe, expect, it } from "vitest";
import {
  chargeFor,
  describePricing,
  effectiveUnitAmount,
  isUsagePricing,
  monthlyEquivalent,
  usageCharge,
} from "../../src/core/pricing.js";
import type { Pricing } from "../../src/core/plans.js";
import { ValidationError } from "../../src/util/errors.js";
import { flat, graduated, perUnit, pkg, tier, usageSpec, volume } from "../helpers/index.js";

const amountOf = (p: Pricing, q: number, c = "USD") => chargeFor(p, q, c).amount.amount;

// Three bands: units 1-10 at 1.00, units 11-20 at 0.80, units 21+ at 0.50.
const bands = [tier(10, 100), tier(20, 80), tier(null, 50)];

describe("flat", () => {
  it("charges the same fee at any quantity, as one step", () => {
    for (const q of [1, 5, 1000]) {
      expect(chargeFor(flat(4900), q, "USD")).toEqual({
        amount: { amount: 4900, currency: "USD" },
        steps: [{ description: "Flat fee", quantity: 1, unitAmount: 4900, flatAmount: 0, amount: 4900 }],
      });
    }
  });
});

describe("per_unit", () => {
  it("multiplies the unit price by the quantity", () => {
    expect(chargeFor(perUnit(250), 3, "USD")).toEqual({
      amount: { amount: 750, currency: "USD" },
      steps: [{ description: "3 x 2.50", quantity: 3, unitAmount: 250, flatAmount: 0, amount: 750 }],
    });
  });

  it("charges nothing, with no steps, for zero units", () => {
    expect(chargeFor(perUnit(250), 0, "USD")).toEqual({ amount: { amount: 0, currency: "USD" }, steps: [] });
  });

  it("formats the unit price in the currency's own decimals", () => {
    expect(chargeFor(perUnit(500), 2, "JPY").steps[0]?.description).toBe("2 x 500");
    expect(chargeFor(perUnit(1500), 2, "KWD").steps[0]?.description).toBe("2 x 1.500");
  });
});

describe("tiered_graduated", () => {
  it.each([
    [0, 0],
    [1, 100],
    [10, 1000], // all in band 1; the upper limit is inclusive
    [11, 1080], // 10 x 1.00 + 1 x 0.80
    [20, 1800],
    [25, 2050], // 10 x 1.00 + 10 x 0.80 + 5 x 0.50
  ])("charges %i units %i", (q, amount) => {
    expect(amountOf(graduated(...bands), q)).toBe(amount);
  });

  it("explains each band it used", () => {
    expect(chargeFor(graduated(...bands), 25, "USD").steps).toEqual([
      { description: "Units 1-10", quantity: 10, unitAmount: 100, flatAmount: 0, amount: 1000 },
      { description: "Units 11-20", quantity: 10, unitAmount: 80, flatAmount: 0, amount: 800 },
      { description: "Units 21+", quantity: 5, unitAmount: 50, flatAmount: 0, amount: 250 },
    ]);
    expect(chargeFor(graduated(...bands), 0, "USD").steps).toEqual([]);
  });

  it("charges a band's flat amount once, only when the band is reached", () => {
    const p = graduated(tier(10, 100, 1000), tier(null, 50, 500));
    expect(amountOf(p, 0)).toBe(0);
    expect(amountOf(p, 1)).toBe(1100);
    expect(amountOf(p, 10)).toBe(2000);
    expect(amountOf(p, 11)).toBe(2550); // band 2 reached: + 0.50 + 5.00 flat
    expect(amountOf(p, 12)).toBe(2600);
  });

  it("supports a single open-ended band", () => {
    expect(amountOf(graduated(tier(null, 7, 100)), 3)).toBe(121);
  });
});

describe("tiered_volume", () => {
  it.each([
    [0, 0],
    [1, 100],
    [10, 1000], // 10 x 1.00
    [11, 880], // every unit at the 11-20 rate: 11 x 0.80
    [20, 1600],
    [21, 1050], // 21 x 0.50
  ])("charges %i units %i", (q, amount) => {
    expect(amountOf(volume(...bands), q)).toBe(amount);
  });

  it("may charge less for more units when a band boundary is crossed (that is what volume pricing means)", () => {
    expect(amountOf(volume(...bands), 11)).toBeLessThan(amountOf(volume(...bands), 10));
  });

  it("names the band that priced every unit", () => {
    expect(chargeFor(volume(...bands), 11, "USD").steps).toEqual([
      { description: "All 11 units at the 11-20 rate", quantity: 11, unitAmount: 80, flatAmount: 0, amount: 880 },
    ]);
    expect(chargeFor(volume(...bands), 25, "USD").steps[0]?.description).toBe("All 25 units at the 21+ rate");
  });

  it("charges the chosen band's flat amount once, and nothing at all for zero units", () => {
    const p = volume(tier(10, 100, 1000), tier(null, 50, 500));
    expect(amountOf(p, 0)).toBe(0);
    expect(chargeFor(p, 0, "USD").steps).toEqual([]);
    expect(amountOf(p, 10)).toBe(2000);
    expect(amountOf(p, 11)).toBe(1050);
  });
});

describe("package", () => {
  it.each([
    [0, 0],
    [1, 500],
    [100, 500],
    [101, 1000],
    [250, 1500],
  ])("charges %i units as whole packages of 100 at 5.00: %i", (q, amount) => {
    expect(amountOf(pkg(100, 500), q)).toBe(amount);
  });

  it("describes the packages it charged", () => {
    expect(chargeFor(pkg(100, 500), 1, "USD").steps).toEqual([{ description: "1 package of 100", quantity: 1, unitAmount: 500, flatAmount: 0, amount: 500 }]);
    expect(chargeFor(pkg(100, 500), 101, "USD").steps[0]?.description).toBe("2 packages of 100");
    expect(chargeFor(pkg(100, 500), 0, "USD").steps).toEqual([]);
  });
});

describe("quantity and currency checks", () => {
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])("refuses quantity %s", (q) => {
    for (const p of [flat(100), perUnit(100), graduated(...bands), volume(...bands), pkg(10, 100)]) {
      expect(() => chargeFor(p, q, "USD")).toThrow(ValidationError);
    }
  });

  it("refuses a total beyond safe integers instead of rounding it", () => {
    expect(() => chargeFor(perUnit(10_000_000_000), 1_000_000, "USD")).toThrow(ValidationError);
    expect(() => chargeFor(graduated(tier(null, 10_000_000_000)), 1_000_000, "USD")).toThrow(ValidationError);
  });

  it("refuses an unsupported currency", () => {
    expect(() => chargeFor(flat(100), 1, "ABC")).toThrow(ValidationError);
  });
});

describe("usageCharge", () => {
  const spec = usageSpec({ meter: "api_calls", includedUnits: 10_000, pricing: perUnit(1) });

  it("bills only the usage above the included units (demo: 16,000 calls, 10,000 included, 0.01 each = 60.00)", () => {
    expect(usageCharge(spec, 16_000, "EUR").amount).toEqual({ amount: 6000, currency: "EUR" });
  });

  it("bills nothing, with no steps, up to the allowance", () => {
    expect(usageCharge(spec, 0, "EUR")).toEqual({ amount: { amount: 0, currency: "EUR" }, steps: [] });
    expect(usageCharge(spec, 10_000, "EUR").amount.amount).toBe(0);
    expect(usageCharge(spec, 10_001, "EUR").amount.amount).toBe(1);
  });

  it("prefixes each step with the meter name", () => {
    expect(usageCharge(spec, 10_003, "USD").steps).toEqual([
      { description: "api_calls: 3 x 0.01", quantity: 3, unitAmount: 1, flatAmount: 0, amount: 3 },
    ]);
  });

  it("applies tiers to the billable units, counted from the end of the allowance", () => {
    const tiered = usageSpec({ includedUnits: 100, pricing: graduated(tier(10, 5), tier(null, 1)) });
    expect(usageCharge(tiered, 150, "USD").amount.amount).toBe(10 * 5 + 40 * 1);
  });

  it("refuses a negative or fractional measured quantity", () => {
    expect(() => usageCharge(spec, -1, "USD")).toThrow(ValidationError);
    expect(() => usageCharge(spec, 1.5, "USD")).toThrow(ValidationError);
  });
});

describe("effectiveUnitAmount", () => {
  it("is zero for no units", () => {
    expect(effectiveUnitAmount(perUnit(250), 0, "USD")).toEqual({ amount: 0, currency: "USD" });
    expect(effectiveUnitAmount(perUnit(250), -3, "USD")).toEqual({ amount: 0, currency: "USD" });
  });

  it("is the average price per unit, rounded half-up", () => {
    expect(effectiveUnitAmount(perUnit(250), 7, "USD").amount).toBe(250);
    expect(effectiveUnitAmount(graduated(...bands), 11, "USD").amount).toBe(98); // 1080 / 11 = 98.18
    expect(effectiveUnitAmount(flat(1000), 3, "USD").amount).toBe(333);
    expect(effectiveUnitAmount(flat(5), 2, "USD").amount).toBe(3); // 2.5 rounds up
    expect(effectiveUnitAmount(flat(1000), 8, "USD").amount).toBe(125);
  });
});

describe("describePricing", () => {
  it.each([
    [flat(4900), "USD", "49.00 USD flat"],
    [flat(500), "JPY", "500 JPY flat"],
    [perUnit(250), "USD", "2.50 USD per unit"],
    [pkg(100, 500), "EUR", "5.00 EUR per 100 units"],
    [graduated(...bands), "USD", "graduated USD: 1-10: 1.00; 11-20: 0.80; 21+: 0.50"],
    [volume(tier(10, 100, 500), tier(null, 50)), "USD", "volume USD: 1-10: 1.00 + 5.00 flat; 11+: 0.50"],
  ] as Array<[Pricing, string, string]>)("describes %j in %s", (p, currency, text) => {
    expect(describePricing(p, currency)).toBe(text);
  });
});

describe("monthlyEquivalent (MRR normalization)", () => {
  it.each([
    [1000, { unit: "month", count: 1 }, 1000],
    [3000, { unit: "month", count: 3 }, 1000],
    [1000, { unit: "month", count: 3 }, 333], // 333.33
    [2000, { unit: "month", count: 3 }, 667], // 666.67
    [12000, { unit: "year", count: 1 }, 1000], // yearly / 12
    [1000, { unit: "year", count: 1 }, 83], // 83.33
    [18, { unit: "year", count: 1 }, 2], // 1.5 rounds half-up
    [6, { unit: "year", count: 1 }, 1], // 0.5 rounds half-up
    [24000, { unit: "year", count: 2 }, 1000],
    [1000, { unit: "week", count: 1 }, 4333], // weekly x 52 / 12 = 4333.33
    [1000, { unit: "week", count: 2 }, 2167], // 2166.67
    [100, { unit: "day", count: 1 }, 3042], // daily x 365 / 12 = 3041.67
    [0, { unit: "year", count: 1 }, 0],
  ] as const)("%i every %j is %i a month", (amount, interval, monthly) => {
    expect(monthlyEquivalent(amount, interval)).toBe(monthly);
  });
});

describe("isUsagePricing", () => {
  it("is true for every model that can price metered usage, false for flat", () => {
    expect(isUsagePricing(flat(1))).toBe(false);
    for (const p of [perUnit(1), graduated(...bands), volume(...bands), pkg(10, 1)]) expect(isUsagePricing(p)).toBe(true);
  });
});
