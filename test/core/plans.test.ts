/**
 * src/core/plans.ts: plan input and pricing validation (README "Plans and pricing"; engine.updatePlan: prices never
 * change once set, create a new plan instead).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AGGREGATIONS,
  PRICING_MODELS,
  type Pricing,
  type Tier,
  metersOf,
  parsePlanInput,
  parsePlanPatch,
  parsePricing,
  parseTier,
  parseUsageSpec,
  validatePricing,
  validateTiers,
} from "../../src/core/plans.js";
import { ValidationError } from "../../src/util/errors.js";
import { planFixture, tier, tiersArb, usageSpec } from "../helpers/index.js";

const MAX_AMOUNT = 10_000_000_000;
const planBody = { name: "Pro", currency: "USD", interval: { unit: "month" }, pricing: { model: "flat", amount: 4900 } };

describe("models", () => {
  it("lists the five pricing models and three aggregations", () => {
    expect(PRICING_MODELS).toEqual(["flat", "per_unit", "tiered_graduated", "tiered_volume", "package"]);
    expect(AGGREGATIONS).toEqual(["sum", "max", "last"]);
  });
});

describe("validateTiers", () => {
  it("accepts 1 to 50 tiers with increasing limits and an open last tier", () => {
    expect(validateTiers([tier(null, 5)])).toHaveLength(1);
    expect(validateTiers([tier(1, 5), tier(2, 4), tier(null, 3, 100)])).toHaveLength(3);
    const fifty = [...Array.from({ length: 49 }, (_, i) => tier(i + 1, 1)), tier(null, 1)];
    expect(validateTiers(fifty)).toHaveLength(50);
  });

  it.each([
    ["no tiers", [] as Tier[]],
    ["51 tiers", [...Array.from({ length: 50 }, (_, i) => tier(i + 1, 1)), tier(null, 1)]],
    ["a closed last tier", [tier(10, 1), tier(20, 1)]],
    ["an open tier before the last", [tier(null, 1), tier(null, 1)]],
    ["equal limits", [tier(10, 1), tier(10, 1), tier(null, 1)]],
    ["decreasing limits", [tier(20, 1), tier(10, 1), tier(null, 1)]],
    ["a zero limit", [tier(0, 1), tier(null, 1)]],
    ["a fractional limit", [tier(1.5, 1), tier(null, 1)]],
    ["a negative unit amount", [tier(null, -1)]],
    ["a fractional unit amount", [tier(null, 0.5)]],
    ["a unit amount above the maximum", [tier(null, MAX_AMOUNT + 1)]],
    ["a negative flat amount", [tier(null, 1, -1)]],
    ["a flat amount given as text", [{ upTo: null, unitAmount: 1, flatAmount: "5" as unknown as number }]],
  ])("refuses %s", (_what, tiers) => {
    expect(() => validateTiers(tiers)).toThrow(ValidationError);
  });

  it("accepts every well-formed tier list and refuses the same list with its last tier closed (property)", () => {
    fc.assert(
      fc.property(tiersArb, (tiers) => {
        expect(validateTiers(tiers)).toBe(tiers);
        const closed = [...tiers.slice(0, -1), { ...(tiers[tiers.length - 1] as Tier), upTo: 1_000_000 }];
        expect(() => validateTiers(closed)).toThrow(ValidationError);
      }),
    );
  });
});

describe("validatePricing", () => {
  it.each([
    [{ model: "flat", amount: 0 }],
    [{ model: "flat", amount: MAX_AMOUNT }],
    [{ model: "per_unit", unitAmount: 250 }],
    [{ model: "tiered_graduated", tiers: [tier(10, 100), tier(null, 50)] }],
    [{ model: "tiered_volume", tiers: [tier(null, 50)] }],
    [{ model: "package", packageSize: 1, packageAmount: 500 }],
    [{ model: "package", packageSize: 1_000_000, packageAmount: 0 }],
  ] as Array<[Pricing]>)("accepts %j", (p) => {
    expect(validatePricing(p)).toBe(p);
  });

  it.each([
    [{ model: "flat", amount: MAX_AMOUNT + 1 }],
    [{ model: "flat", amount: -1 }],
    [{ model: "per_unit", unitAmount: 2.5 }],
    [{ model: "package", packageSize: 0, packageAmount: 5 }],
    [{ model: "package", packageSize: 1_000_001, packageAmount: 5 }],
    [{ model: "package", packageSize: 10, packageAmount: -5 }],
    [{ model: "tiered_volume", tiers: [] }],
    [{ model: "bogus" }],
  ])("refuses %j", (p) => {
    expect(() => validatePricing(p as unknown as Pricing)).toThrow(ValidationError);
  });
});

describe("parsePricing and parseTier", () => {
  it("reads each model from request JSON", () => {
    expect(parsePricing({ model: "flat", amount: 4900 })).toEqual({ model: "flat", amount: 4900 });
    expect(parsePricing({ model: "per_unit", unitAmount: 250 })).toEqual({ model: "per_unit", unitAmount: 250 });
    expect(parsePricing({ model: "package", packageSize: 100, packageAmount: 500 })).toEqual({ model: "package", packageSize: 100, packageAmount: 500 });
    expect(parsePricing({ model: "tiered_graduated", tiers: [{ upTo: 10, unitAmount: 100 }, { unitAmount: 50, flatAmount: 200 }] })).toEqual({
      model: "tiered_graduated",
      tiers: [{ upTo: 10, unitAmount: 100, flatAmount: 0 }, { upTo: null, unitAmount: 50, flatAmount: 200 }],
    });
  });

  it("defaults a tier's amounts to zero and a missing or null limit to open-ended", () => {
    expect(parseTier({}, 0)).toEqual({ upTo: null, unitAmount: 0, flatAmount: 0 });
    expect(parseTier({ upTo: null, unitAmount: 3 }, 0)).toEqual({ upTo: null, unitAmount: 3, flatAmount: 0 });
  });

  it.each([
    ["an unknown model", { model: "freemium" }],
    ["a missing model", { amount: 5 }],
    ["a flat price without amount", { model: "flat" }],
    ["an amount as text", { model: "flat", amount: "49.00" }],
    ["tiers that are not a list", { model: "tiered_volume", tiers: { upTo: 1 } }],
    ["more than 50 tiers", { model: "tiered_volume", tiers: new Array(51).fill({ unitAmount: 1 }) }],
    ["a tier that is not an object", { model: "tiered_volume", tiers: [5] }],
    ["a tier limit of zero", { model: "tiered_volume", tiers: [{ upTo: 0, unitAmount: 1 }, { unitAmount: 1 }] }],
    ["a package size of zero", { model: "package", packageSize: 0, packageAmount: 1 }],
  ])("refuses %s", (_what, body) => {
    expect(() => parsePricing(body)).toThrow(ValidationError);
  });
});

describe("parseUsageSpec", () => {
  const pricing = { model: "per_unit", unitAmount: 1 };

  it("reads a metered price, defaulting to sum with nothing included", () => {
    expect(parseUsageSpec({ meter: "api_calls", pricing })).toEqual({ meter: "api_calls", aggregation: "sum", pricing: { model: "per_unit", unitAmount: 1 }, includedUnits: 0 });
    expect(parseUsageSpec({ meter: "seats.peak-v2", aggregation: "max", includedUnits: 1_000_000_000, pricing })).toMatchObject({ aggregation: "max", includedUnits: 1_000_000_000 });
  });

  it.each([
    ["a flat usage price", { meter: "m", pricing: { model: "flat", amount: 5 } }],
    ["a meter with capitals", { meter: "ApiCalls", pricing }],
    ["a meter starting with a digit", { meter: "1calls", pricing }],
    ["a meter with a space", { meter: "api calls", pricing }],
    ["a meter over 60 characters", { meter: "m".repeat(61), pricing }],
    ["an unknown aggregation", { meter: "m", aggregation: "avg", pricing }],
    ["negative included units", { meter: "m", includedUnits: -1, pricing }],
    ["more than 1e9 included units", { meter: "m", includedUnits: 1_000_000_001, pricing }],
    ["a missing price", { meter: "m" }],
  ])("refuses %s", (_what, body) => {
    expect(() => parseUsageSpec(body)).toThrow(ValidationError);
  });
});

describe("parsePlanInput", () => {
  it("reads a plan with defaults: monthly count 1, no usage, no trial, no metadata", () => {
    expect(parsePlanInput(planBody)).toEqual({
      name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 4900 }, usage: null, trialDays: 0, metadata: {},
    });
  });

  it("reads every field", () => {
    const p = parsePlanInput({
      ...planBody, currency: "EUR", interval: { unit: "year", count: 2 }, trialDays: 14, metadata: { tier: "gold" },
      usage: { meter: "api_calls", includedUnits: 10_000, pricing: { model: "per_unit", unitAmount: 1 } },
    });
    expect(p).toMatchObject({ currency: "EUR", interval: { unit: "year", count: 2 }, trialDays: 14, metadata: { tier: "gold" }, usage: { meter: "api_calls", includedUnits: 10_000 } });
    expect(parsePlanInput({ ...planBody, usage: null }).usage).toBeNull();
  });

  it.each([
    ["an unsupported currency", { ...planBody, currency: "XXX" }],
    ["a lower-case currency", { ...planBody, currency: "usd" }],
    ["a missing interval", { ...planBody, interval: undefined }],
    ["an interval given as text", { ...planBody, interval: "month" }],
    ["an unknown interval unit", { ...planBody, interval: { unit: "quarter" } }],
    ["53 weeks", { ...planBody, interval: { unit: "week", count: 53 } }],
    ["6 years", { ...planBody, interval: { unit: "year", count: 6 } }],
    ["a zero interval count", { ...planBody, interval: { unit: "month", count: 0 } }],
    ["a missing name", { ...planBody, name: undefined }],
    ["a name over 120 characters", { ...planBody, name: "x".repeat(121) }],
    ["a missing price", { ...planBody, pricing: undefined }],
    ["a negative trial", { ...planBody, trialDays: -1 }],
    ["a trial over 365 days", { ...planBody, trialDays: 366 }],
    ["a bad usage price", { ...planBody, usage: { meter: "m", pricing: { model: "flat", amount: 1 } } }],
    ["usage given as text", { ...planBody, usage: "api_calls" }],
    ["a body that is not an object", "Pro"],
  ])("refuses %s", (_what, body) => {
    expect(() => parsePlanInput(body)).toThrow(ValidationError);
  });
});

describe("parsePlanPatch", () => {
  it("changes only name, active flag and metadata", () => {
    expect(parsePlanPatch({})).toEqual({});
    expect(parsePlanPatch({ name: "Pro 2", active: false, metadata: { a: "b" } })).toEqual({ name: "Pro 2", active: false, metadata: { a: "b" } });
  });

  it.each(["pricing", "currency", "interval", "usage", "trialDays", "id"])("refuses to change %s (prices are immutable)", (key) => {
    expect(() => parsePlanPatch({ [key]: "x" })).toThrow(/create a new plan/);
  });

  it("checks the values it accepts", () => {
    expect(() => parsePlanPatch({ name: "" })).toThrow(ValidationError);
    expect(() => parsePlanPatch({ active: "no" })).toThrow(ValidationError);
  });
});

describe("metersOf", () => {
  it("lists the plan's meter, if any", () => {
    expect(metersOf(planFixture())).toEqual([]);
    expect(metersOf(planFixture({ usage: usageSpec({ meter: "storage_gb" }) }))).toEqual(["storage_gb"]);
  });
});
