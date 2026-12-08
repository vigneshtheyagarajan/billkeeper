/**
 * src/core/tax.ts: tax rate input, which rates apply to a buyer (country, region, reverse charge), and how tax is
 * computed and spread over invoice lines (README "Tax": inclusive and exclusive rates by country and region,
 * per-line or per-invoice rounding, EU reverse charge).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TAX_CONFIG,
  EU_COUNTRIES,
  allocateSigned,
  computeTax,
  inclusiveTax,
  isReverseCharge,
  parseTaxRateInput,
  selectRates,
} from "../../src/core/tax.js";
import { ValidationError } from "../../src/util/errors.js";
import { taxConfig, taxContext, taxRate } from "../helpers/index.js";

const taxable = (amount: number) => ({ amount, taxable: true });
const exempt = (amount: number) => ({ amount, taxable: false });

describe("parseTaxRateInput", () => {
  it("reads a rate, upper-casing the place and defaulting to exclusive", () => {
    expect(parseTaxRateInput({ name: "VAT", country: "de", percent: "19" })).toEqual({ name: "VAT", country: "DE", region: null, percentPpm: 190_000, inclusive: false });
    expect(parseTaxRateInput({ name: "NY sales tax", country: "us", region: "ny", percent: 8.875, inclusive: true })).toEqual({
      name: "NY sales tax", country: "US", region: "NY", percentPpm: 88_750, inclusive: true,
    });
  });

  it("accepts * for every country", () => {
    expect(parseTaxRateInput({ name: "Digital levy", country: "*", percent: "2" }).country).toBe("*");
  });

  it.each([
    ["a three-letter country", { name: "VAT", country: "DEU", percent: "19" }],
    ["a one-letter country", { name: "VAT", country: "D", percent: "19" }],
    ["a country with digits", { name: "VAT", country: "D1", percent: "19" }],
    ["a missing country", { name: "VAT", percent: "19" }],
    ["a region on *", { name: "VAT", country: "*", region: "BY", percent: "19" }],
    ["a region longer than 10", { name: "VAT", country: "DE", region: "BAVARIA-NORTH", percent: "19" }],
    ["a missing percent", { name: "VAT", country: "DE" }],
    ["a boolean percent", { name: "VAT", country: "DE", percent: true }],
    ["more than 100%", { name: "VAT", country: "DE", percent: "101" }],
    ["a negative percent", { name: "VAT", country: "DE", percent: "-1" }],
    ["five decimals", { name: "VAT", country: "DE", percent: "8.87501" }],
    ["a missing name", { country: "DE", percent: "19" }],
    ["a name over 80 characters", { name: "x".repeat(81), country: "DE", percent: "19" }],
    ["a non-boolean inclusive flag", { name: "VAT", country: "DE", percent: "19", inclusive: "yes" }],
    ["a body that is not an object", ["VAT"]],
  ])("refuses %s", (_what, body) => {
    expect(() => parseTaxRateInput(body)).toThrow(ValidationError);
  });
});

describe("reverse charge", () => {
  const config = taxConfig({ sellerCountry: "DE", reverseChargeCountries: EU_COUNTRIES });
  const frBusiness = taxContext({ country: "FR", business: true, taxId: "FR12345678901" });

  it("applies to a business buyer with a tax id in another listed country", () => {
    expect(isReverseCharge(frBusiness, config)).toBe(true);
  });

  it.each([
    ["a consumer", { business: false }],
    ["a business without a tax id", { taxId: null }],
    ["a business with an empty tax id", { taxId: "" }],
    ["a buyer without a country", { country: null }],
    ["a buyer in the seller's own country", { country: "DE" }],
    ["a buyer outside the list", { country: "US" }],
  ])("does not apply to %s", (_what, patch) => {
    expect(isReverseCharge({ ...frBusiness, ...patch }, config)).toBe(false);
  });

  it("does not apply when the seller's country is unknown or outside the list", () => {
    expect(isReverseCharge(frBusiness, { ...config, sellerCountry: null })).toBe(false);
    expect(isReverseCharge(frBusiness, { ...config, sellerCountry: "US" })).toBe(false);
  });

  it("is off by default because the default configuration has no seller country", () => {
    expect(DEFAULT_TAX_CONFIG).toEqual({ sellerCountry: null, reverseChargeCountries: EU_COUNTRIES, rounding: "per_invoice" });
    expect(isReverseCharge(frBusiness, DEFAULT_TAX_CONFIG)).toBe(false);
  });

  it("lists the 27 EU member states", () => {
    expect(EU_COUNTRIES).toHaveLength(27);
    expect(new Set(EU_COUNTRIES).size).toBe(27);
    expect(EU_COUNTRIES).toEqual(expect.arrayContaining(["DE", "FR", "IE", "HR"]));
    for (const outside of ["GB", "CH", "NO", "US"]) expect(EU_COUNTRIES).not.toContain(outside);
  });
});

describe("selectRates", () => {
  const config = taxConfig();
  const ids = (rates: { id: string }[]) => rates.map((r) => r.id);

  it("picks active rates for the buyer's country and for every country", () => {
    const rates = [
      taxRate({ id: "t_de", name: "VAT", country: "DE" }),
      taxRate({ id: "t_fr", name: "VAT", country: "FR" }),
      taxRate({ id: "t_all", name: "Levy", country: "*" }),
      taxRate({ id: "t_off", name: "Old", country: "DE", active: false }),
    ];
    expect(ids(selectRates(rates, taxContext({ country: "DE" }), config))).toEqual(["t_all", "t_de"]);
  });

  it("gives a buyer with no country only the rates for every country", () => {
    const rates = [taxRate({ id: "t_de", country: "DE" }), taxRate({ id: "t_all", name: "Levy", country: "*" })];
    expect(ids(selectRates(rates, taxContext({ country: null }), config))).toEqual(["t_all"]);
  });

  it("applies a regional rate only in its region", () => {
    const rates = [taxRate({ id: "t_by", name: "Local", country: "DE", region: "BY" })];
    expect(ids(selectRates(rates, taxContext({ region: "BY" }), config))).toEqual(["t_by"]);
    expect(ids(selectRates(rates, taxContext({ region: "BE" }), config))).toEqual([]);
    expect(ids(selectRates(rates, taxContext({ region: null }), config))).toEqual([]);
  });

  it("lets a more specific rate of the same name replace a wider one, whatever the order", () => {
    const all = taxRate({ id: "t_all", name: "VAT", country: "*" });
    const de = taxRate({ id: "t_de", name: "VAT", country: "DE" });
    const by = taxRate({ id: "t_by", name: "VAT", country: "DE", region: "BY" });
    const orders = [[all, de, by], [by, de, all], [de, all, by], [by, all, de]];
    for (const order of orders) {
      expect(ids(selectRates(order, taxContext({ region: "BY" }), config))).toEqual(["t_by"]);
      expect(ids(selectRates(order, taxContext({ region: null }), config))).toEqual(["t_de"]);
      expect(ids(selectRates(order, taxContext({ country: "FR" }), config))).toEqual(["t_all"]);
    }
  });

  it("stacks rates with different names, sorted by name then id", () => {
    const rates = [
      taxRate({ id: "t_b", name: "State", country: "US", region: "NY" }),
      taxRate({ id: "t_c", name: "County", country: "US", region: "NY" }),
      taxRate({ id: "t_a", name: "State", country: "US", region: "CA" }),
    ];
    expect(ids(selectRates(rates, taxContext({ country: "US", region: "NY" }), config))).toEqual(["t_c", "t_b"]);
  });

  it("selects nothing under reverse charge", () => {
    const cfg = taxConfig({ sellerCountry: "DE", reverseChargeCountries: EU_COUNTRIES });
    const buyer = taxContext({ country: "FR", business: true, taxId: "FR1" });
    expect(selectRates([taxRate({ country: "FR" }), taxRate({ name: "Levy", country: "*" })], buyer, cfg)).toEqual([]);
  });

  // BUG-7 (docs/testing.md): two active rates with the same name for the same place (an old and a new VAT rate; there is
  // no API to deactivate a rate) resolve to whichever comes first in the input. The store lists rates by random id, so
  // which rate a customer pays is arbitrary.
  it("BUG-7: picks the same rate whatever the input order when two share a name and a place", () => {
    const old = taxRate({ id: "tax_b", percentPpm: 190_000, createdAt: 1 });
    const current = taxRate({ id: "tax_a", percentPpm: 200_000, createdAt: 2 });
    const ctx = taxContext();
    expect(selectRates([old, current], ctx, config)).toEqual(selectRates([current, old], ctx, config));
  });
});

describe("inclusiveTax", () => {
  it.each([
    [11_900, 190_000, 1900], // 119.00 gross at 19% contains 19.00
    [100, 190_000, 16], // net 84.03 -> 84, tax 16
    [-11_900, 190_000, -1900], // credits extract negative tax
    [5000, 0, 0],
    [0, 190_000, 0],
    [1000, 1_000_000, 500], // 100%: half of the gross is tax
  ])("extracts the tax from %i gross at %i ppm: %i", (gross, ppm, tax) => {
    expect(inclusiveTax(gross, ppm, "USD")).toBe(tax);
  });
});

describe("computeTax", () => {
  const vat = taxRate({ id: "t_vat", name: "VAT", percentPpm: 190_000 });

  it("returns zeros and no breakdown without rates or taxable lines", () => {
    const none = { perLine: [0, 0], exclusiveTotal: 0, inclusiveTotal: 0, breakdown: [] };
    expect(computeTax([taxable(1000), taxable(500)], [], "EUR", "per_invoice")).toEqual(none);
    expect(computeTax([exempt(1000), taxable(0)], [vat], "EUR", "per_invoice")).toEqual(none);
  });

  it("adds exclusive tax on top (demo: 19% on 60.00 after discount = 11.40)", () => {
    expect(computeTax([taxable(6000)], [vat], "EUR", "per_invoice")).toEqual({
      perLine: [1140],
      exclusiveTotal: 1140,
      inclusiveTotal: 0,
      breakdown: [{ rateId: "t_vat", name: "VAT", percentPpm: 190_000, inclusive: false, taxableAmount: 6000, taxAmount: 1140 }],
    });
  });

  it("gives exempt and zero lines no tax, and leaves them out of the taxable amount", () => {
    const r = computeTax([taxable(1000), exempt(5000), taxable(0), taxable(2000)], [vat], "EUR", "per_invoice");
    expect(r.perLine).toEqual([190, 0, 0, 380]);
    expect(r.breakdown[0]?.taxableAmount).toBe(3000);
  });

  it("rounds once per rate on the invoice total with per_invoice, and once per line with per_line", () => {
    const tenPercent = taxRate({ percentPpm: 100_000 });
    const lines = [taxable(5), taxable(5), taxable(5)]; // 0.5 tax per line
    expect(computeTax(lines, [tenPercent], "USD", "per_invoice")).toMatchObject({ perLine: [1, 1, 0], exclusiveTotal: 2 }); // 1.5 -> 2
    expect(computeTax(lines, [tenPercent], "USD", "per_line")).toMatchObject({ perLine: [1, 1, 1], exclusiveTotal: 3 }); // 3 x (0.5 -> 1)
  });

  it("computes each exclusive rate on the same base, without tax on tax", () => {
    const state = taxRate({ id: "t_s", name: "State", percentPpm: 70_000 });
    const county = taxRate({ id: "t_c", name: "County", percentPpm: 20_000 });
    const r = computeTax([taxable(10_000)], [state, county], "USD", "per_invoice");
    expect(r.exclusiveTotal).toBe(900);
    expect(r.breakdown.map((b) => [b.rateId, b.taxAmount])).toEqual([["t_s", 700], ["t_c", 200]]);
  });

  it("reports inclusive tax without adding it, and attributes it to the lines", () => {
    const incl = taxRate({ id: "t_incl", inclusive: true });
    const r = computeTax([taxable(11_900), taxable(5950)], [incl], "EUR", "per_invoice");
    expect(r).toEqual({
      perLine: [1900, 950],
      exclusiveTotal: 0,
      inclusiveTotal: 2850,
      breakdown: [{ rateId: "t_incl", name: "VAT", percentPpm: 190_000, inclusive: true, taxableAmount: 17_850, taxAmount: 2850 }],
    });
  });

  it("combines inclusive rates before extracting, then splits the tax between them by rate", () => {
    const a = taxRate({ id: "t_a", name: "A", percentPpm: 100_000, inclusive: true });
    const b = taxRate({ id: "t_b", name: "B", percentPpm: 50_000, inclusive: true });
    const r = computeTax([taxable(11_500)], [a, b], "USD", "per_invoice");
    // 115.00 at a combined 15% is 100.00 net + 15.00 tax. Extracting 10% and 5% separately would take 15.93.
    expect(r.inclusiveTotal).toBe(1500);
    expect(r.breakdown.map((x) => [x.rateId, x.taxAmount])).toEqual([["t_a", 1000], ["t_b", 500]]);
  });

  it("lists exclusive rates first, then inclusive ones", () => {
    const incl = taxRate({ id: "t_incl", name: "Incl", inclusive: true });
    const excl = taxRate({ id: "t_excl", name: "Excl" });
    const r = computeTax([taxable(1000)], [incl, excl], "USD", "per_invoice");
    expect(r.breakdown.map((x) => x.rateId)).toEqual(["t_excl", "t_incl"]);
    expect(r.perLine[0]).toBe(r.exclusiveTotal + r.inclusiveTotal);
  });

  it("spreads tax over credit and charge lines by sign when the total is positive", () => {
    const r = computeTax([taxable(1000), taxable(-400)], [vat], "EUR", "per_invoice");
    expect(r).toMatchObject({ perLine: [190, -76], exclusiveTotal: 114 });
  });

  it("gives a credit-heavy invoice negative tax with per_line rounding", () => {
    // Downgrade: credit 50.00, charge 10.00. Tax must be refunded: -9.50 + 1.90 = -7.60.
    const r = computeTax([taxable(-5000), taxable(1000)], [vat], "EUR", "per_line");
    expect(r).toMatchObject({ perLine: [-950, 190], exclusiveTotal: -760 });
  });

  // BUG-6 (docs/testing.md): with per_invoice rounding (the default) and a negative taxable total, allocateSigned splits
  // the tax with the wrong sign: a credit-heavy invoice charges +7.60 tax instead of refunding 7.60. Reached through
  // changeSubscription on a mid-period downgrade; the customer is credited 15.20 too little.
  it("BUG-6: gives a credit-heavy invoice negative tax with per_invoice rounding", () => {
    const r = computeTax([taxable(-5000), taxable(1000)], [vat], "EUR", "per_invoice");
    expect(r).toMatchObject({ perLine: [-950, 190], exclusiveTotal: -760 });
  });

  it("BUG-6: extracts negative inclusive tax from a credit-heavy invoice with per_invoice rounding", () => {
    const incl = taxRate({ inclusive: true });
    const r = computeTax([taxable(-5000), taxable(1000)], [incl], "EUR", "per_invoice");
    expect(r.inclusiveTotal).toBe(inclusiveTax(-4000, 190_000, "EUR"));
  });

  it("uses the currency's own minor unit", () => {
    expect(computeTax([taxable(999)], [vat], "JPY", "per_invoice").exclusiveTotal).toBe(190); // 189.81 yen
  });
});

describe("allocateSigned", () => {
  it.each([
    [10, [1, 1], [5, 5]],
    [1, [1, 1], [1, 0]],
    [114, [1000, -400], [190, -76]],
    [-7, [1, 1, 1], [-2, -2, -3]], // floor(-7/3) = -3 each, the 2 leftover units go to the earliest
    [0, [1, -1], [0, 0]],
    [0, [0, 0], [0, 0]],
    [5, [0, 3, 0], [0, 5, 0]],
  ])("splits %i over %j as %j", (total, weights, parts) => {
    expect(allocateSigned(total, weights)).toEqual(parts);
  });

  it("refuses to split a non-zero amount over weights that add up to zero", () => {
    expect(() => allocateSigned(1, [1, -1])).toThrow(ValidationError);
    expect(() => allocateSigned(1, [0])).toThrow(ValidationError);
  });

  it("never returns negative zero", () => {
    for (const p of allocateSigned(-1, [1, 1, 1])) expect(Object.is(p, -0)).toBe(false);
  });

  // BUG-8 (docs/testing.md): with weights of both signs a part's exact share can be larger than the total, and beyond
  // the safe-integer range. allocateSigned then returns unsafe numbers that no longer add up, instead of refusing like
  // the rest of money.ts. Not reachable from computeTax, where every share is bounded by its line amount.
  it("BUG-8: refuses, or stays exact, when a share leaves the safe-integer range", () => {
    const total = -29_359_931_029;
    let parts: number[];
    try {
      parts = allocateSigned(total, [-984_386, 984_389]); // exact shares are about +/- 9.63e15
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      return;
    }
    expect(parts.every((p) => Number.isSafeInteger(p))).toBe(true);
    expect(parts.reduce((a, b) => a + BigInt(b), 0n)).toBe(BigInt(total));
  });

  // BUG-6: when the weights add up to a negative number, the parts add up to -total.
  it("BUG-6: adds up to the total when the weights add up to a negative number", () => {
    expect(allocateSigned(10, [-1, -1])).toEqual([5, 5]);
  });
});
