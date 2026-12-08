/**
 * fast-check generators shared by the property tests. They are biased towards the places bugs live: ties (x.5),
 * zero weights, month ends, leap days, the limits of safe integers and of each validator.
 */
import fc from "fast-check";
import { CURRENCY_EXPONENTS, ROUNDING_MODES, type RoundingMode } from "../../src/core/money.js";
import type { Pricing, Tier } from "../../src/core/plans.js";
import type { Interval } from "../../src/core/time.js";
import { type CivilDate, civilToMs, monthLength } from "./oracles.js";

export const MAX = Number.MAX_SAFE_INTEGER;
export const MIN = Number.MIN_SAFE_INTEGER;

export const currencyArb = fc.constantFrom(...Object.keys(CURRENCY_EXPONENTS));
export const roundingModeArb: fc.Arbitrary<RoundingMode> = fc.constantFrom(...ROUNDING_MODES);

/** Any safe integer, with extra weight on small values and on the two ends of the safe range. */
export const safeIntArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: -10_000, max: 10_000 }) },
  { weight: 3, arbitrary: fc.integer({ min: MIN, max: MAX }) },
  { weight: 1, arbitrary: fc.constantFrom(0, 1, -1, MAX, MIN, MAX - 1, MIN + 1) },
);

/** Amounts a real invoice could carry (up to +/- ten billion major units of a 2-decimal currency). */
export const amountArb = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: -100_000, max: 100_000 }) },
  { weight: 2, arbitrary: fc.integer({ min: -1e12, max: 1e12 }) },
);
export const nonNegAmountArb = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 100_000 }) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 1e12 }) },
);

/** Numerators/denominators for divRound: large values, and small ones that hit exact .5 ties often. */
export const bigNumeratorArb = fc.oneof(
  fc.bigInt({ min: -40n, max: 40n }),
  fc.bigInt({ min: -(2n ** 80n), max: 2n ** 80n }),
);
export const bigDivisorArb = fc.oneof(fc.bigInt({ min: 1n, max: 8n }), fc.bigInt({ min: 1n, max: 2n ** 40n }));

/** Allocation weights: zeros, equal weights (ties) and wildly unequal ones. */
export const weightsArb = fc.oneof(
  fc.array(fc.integer({ min: 0, max: 1_000_000_000 }), { minLength: 1, maxLength: 20 }),
  fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 1, maxLength: 12 }),
  fc.tuple(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: 12 })).map(([w, n]) => Array.from({ length: n }, () => w)),
);
/** Weights with at least one positive entry, so any total can be split. */
export const positiveWeightsArb = weightsArb.filter((w) => w.some((x) => x > 0));

// ---------------------------------------------------------------- time

export const YEAR_MIN = 1901;
export const YEAR_MAX = 2399; // 1901-2399 spans the 2000 (leap) and 2100/2200/2300 (not leap) century rules

/** A real calendar date. Days are drawn from 1-31 and clamped, which deliberately over-samples month ends. */
export const civilDateArb: fc.Arbitrary<CivilDate> = fc
  .record({ y: fc.integer({ min: YEAR_MIN, max: YEAR_MAX }), m: fc.integer({ min: 1, max: 12 }), d: fc.integer({ min: 1, max: 31 }) })
  .map(({ y, m, d }) => ({ y, m, d: Math.min(d, monthLength(y, m)) }));

export const msOfDayArb = fc.oneof(fc.constant(0), fc.constant(86_400_000 - 1), fc.integer({ min: 0, max: 86_400_000 - 1 }));

/** A UTC instant between 1901 and 2399 (before and after the epoch). */
export const instantArb = fc.tuple(civilDateArb, msOfDayArb).map(([c, ms]) => civilToMs(c, ms));

/** Instants in the range a live system actually bills in. */
export const modernInstantArb = fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2100, 0, 1) });

export const INTERVAL_LIMITS = { day: 365, week: 52, month: 36, year: 5 } as const;

export const intervalArb: fc.Arbitrary<Interval> = fc.oneof(
  fc.integer({ min: 1, max: INTERVAL_LIMITS.day }).map((count) => ({ unit: "day" as const, count })),
  fc.integer({ min: 1, max: INTERVAL_LIMITS.week }).map((count) => ({ unit: "week" as const, count })),
  fc.integer({ min: 1, max: INTERVAL_LIMITS.month }).map((count) => ({ unit: "month" as const, count })),
  fc.integer({ min: 1, max: INTERVAL_LIMITS.year }).map((count) => ({ unit: "year" as const, count })),
  // the common cases, over-sampled
  fc.constantFrom<Interval>({ unit: "month", count: 1 }, { unit: "year", count: 1 }, { unit: "month", count: 3 }),
);

// ---------------------------------------------------------------- pricing

const unitAmountArb = fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 100 }), fc.integer({ min: 0, max: 1_000_000 }));

/** A tier list that passes validateTiers: strictly increasing limits, last one open-ended. */
export const tiersArb: fc.Arbitrary<Tier[]> = fc
  .tuple(
    fc.uniqueArray(fc.integer({ min: 1, max: 10_000 }), { minLength: 0, maxLength: 6 }),
    fc.array(fc.tuple(unitAmountArb, fc.oneof(fc.constant(0), unitAmountArb)), { minLength: 7, maxLength: 7 }),
  )
  .map(([limits, amounts]) => {
    const ups = [...limits].sort((a, b) => a - b);
    const tiers: Tier[] = ups.map((upTo, i) => ({ upTo, unitAmount: (amounts[i] as [number, number])[0], flatAmount: (amounts[i] as [number, number])[1] }));
    const last = amounts[ups.length] as [number, number];
    tiers.push({ upTo: null, unitAmount: last[0], flatAmount: last[1] });
    return tiers;
  });

export const pricingArb: fc.Arbitrary<Pricing> = fc.oneof(
  unitAmountArb.map((amount) => ({ model: "flat" as const, amount })),
  unitAmountArb.map((unitAmount) => ({ model: "per_unit" as const, unitAmount })),
  tiersArb.map((tiers) => ({ model: "tiered_graduated" as const, tiers })),
  tiersArb.map((tiers) => ({ model: "tiered_volume" as const, tiers })),
  fc.tuple(fc.integer({ min: 1, max: 1_000_000 }), unitAmountArb).map(([packageSize, packageAmount]) => ({ model: "package" as const, packageSize, packageAmount })),
);

/** Quantities: mostly seat-sized, sometimes usage-sized. Products stay inside safe integers for the amounts above. */
export const quantityArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 200 }) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 20_000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 1_000_000_000 }) },
);
