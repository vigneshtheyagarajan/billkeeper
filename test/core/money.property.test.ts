/**
 * Randomized checks of the money rules. Each property compares against an independent oracle (test/helpers/oracles.ts)
 * or an algebraic law. Reproduce a failure with the seed fast-check prints: FC_SEED=<seed> npx vitest run <file>.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ROUNDING_MODES,
  add,
  allocate,
  divRound,
  exponentOf,
  formatAmount,
  money,
  mulRatio,
  negate,
  parseAmount,
  percentToPpm,
  ppmToPercent,
  shareOf,
  sub,
  sum,
  sumAmounts,
} from "../../src/core/money.js";
import { ValidationError } from "../../src/util/errors.js";
import {
  MAX,
  MIN,
  amountArb,
  bigDivisorArb,
  bigNumeratorArb,
  currencyArb,
  floorDiv,
  positiveWeightsArb,
  roundRational,
  roundingModeArb,
  safeIntArb,
} from "../helpers/index.js";

const inSafeRange = (n: bigint): boolean => n <= BigInt(MAX) && n >= BigInt(MIN);

describe("divRound properties", () => {
  it("agrees with the rational oracle in every mode", () => {
    fc.assert(
      fc.property(bigNumeratorArb, bigDivisorArb, roundingModeArb, (n, d, mode) => {
        expect(divRound(n, d, mode)).toBe(roundRational(n, d, mode));
      }),
    );
  });

  it("lands on one of the two integers around the exact quotient", () => {
    fc.assert(
      fc.property(bigNumeratorArb, bigDivisorArb, roundingModeArb, (n, d, mode) => {
        const q = divRound(n, d, mode);
        const lo = floorDiv(n, d);
        expect(q === lo || q === lo + 1n).toBe(true);
      }),
    );
  });

  it("treats signs symmetrically for the sign-neutral modes, and swaps floor and ceil", () => {
    const symmetric = ["half_up", "half_down", "half_even", "down", "up"] as const;
    fc.assert(
      fc.property(bigNumeratorArb, bigDivisorArb, (n, d) => {
        for (const mode of symmetric) expect(divRound(-n, d, mode)).toBe(-divRound(n, d, mode));
        expect(divRound(-n, d, "floor")).toBe(-divRound(n, d, "ceil"));
      }),
    );
  });

  it("orders the modes: floor <= down/up/half_* <= ceil", () => {
    fc.assert(
      fc.property(bigNumeratorArb, bigDivisorArb, (n, d) => {
        const f = divRound(n, d, "floor");
        const c = divRound(n, d, "ceil");
        for (const mode of ROUNDING_MODES) {
          const q = divRound(n, d, mode);
          expect(q >= f && q <= c).toBe(true);
        }
      }),
    );
  });
});

describe("Money arithmetic properties", () => {
  it("adds exactly, and refuses exactly when the true sum leaves the safe range", () => {
    fc.assert(
      fc.property(safeIntArb, safeIntArb, (a, b) => {
        const exact = BigInt(a) + BigInt(b);
        if (inSafeRange(exact)) expect(BigInt(add(money(a, "USD"), money(b, "USD")).amount)).toBe(exact);
        else expect(() => add(money(a, "USD"), money(b, "USD"))).toThrow(ValidationError);
      }),
    );
  });

  it("subtracts as the inverse of adding", () => {
    fc.assert(
      fc.property(amountArb, amountArb, (a, b) => {
        const x = money(a, "EUR");
        const y = money(b, "EUR");
        expect(sub(add(x, y), y)).toEqual(x);
        expect(add(x, y)).toEqual(add(y, x));
      }),
    );
  });

  it("negates as an involution that never yields negative zero", () => {
    fc.assert(
      fc.property(safeIntArb, (a) => {
        const n = negate(money(a, "USD"));
        expect(Object.is(n.amount, -0)).toBe(false);
        expect(negate(n).amount).toBe(a);
      }),
    );
  });

  it("sums to the exact BigInt total, or refuses when that total is not safe", () => {
    fc.assert(
      fc.property(fc.array(safeIntArb, { maxLength: 30 }), (xs) => {
        const exact = xs.reduce((s, x) => s + BigInt(x), 0n);
        if (inSafeRange(exact)) {
          expect(BigInt(sum(xs.map((x) => money(x, "USD")), "USD").amount)).toBe(exact);
          expect(BigInt(sumAmounts(xs))).toBe(exact);
        } else {
          expect(() => sumAmounts(xs)).toThrow(ValidationError);
        }
      }),
    );
  });

  it("mulRatio rounds amount x num / den exactly once, as the oracle does", () => {
    fc.assert(
      fc.property(safeIntArb, fc.nat({ max: 2_000_000 }), fc.integer({ min: 1, max: 2_000_000 }), roundingModeArb, (a, num, den, mode) => {
        const exact = roundRational(BigInt(a) * BigInt(num), BigInt(den), mode);
        if (inSafeRange(exact)) expect(BigInt(mulRatio(money(a, "USD"), num, den, mode).amount)).toBe(exact);
        else expect(() => mulRatio(money(a, "USD"), num, den, mode)).toThrow(ValidationError);
      }),
    );
  });

  it("mulRatio by k/k is the identity, for any k", () => {
    fc.assert(
      fc.property(safeIntArb, fc.integer({ min: 1, max: MAX }), roundingModeArb, (a, k, mode) => {
        expect(mulRatio(money(a, "USD"), k, k, mode).amount).toBe(a);
      }),
    );
  });
});

describe("percentage properties", () => {
  it("round-trips every ppm from 0 to 100% through its text form", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), (ppm) => {
        expect(percentToPpm(ppmToPercent(ppm))).toBe(ppm);
      }),
    );
  });

  it("reads any percentage with up to four decimals exactly", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 9999 }), fc.integer({ min: 1, max: 4 }), (whole, frac, places) => {
        const f = frac % 10 ** places;
        if (whole === 100 && f > 0) return;
        const text = `${whole}.${String(f).padStart(places, "0")}`;
        expect(percentToPpm(text)).toBe(whole * 10_000 + f * 10 ** (4 - places));
      }),
    );
  });
});

describe("formatAmount / parseAmount properties", () => {
  it("parses back exactly what it formats, in every currency", () => {
    fc.assert(
      fc.property(safeIntArb, currencyArb, (a, c) => {
        expect(parseAmount(formatAmount(a, c), c)).toBe(a);
      }),
    );
  });

  it("prints exactly as many decimals as the currency has", () => {
    fc.assert(
      fc.property(safeIntArb, currencyArb, (a, c) => {
        const text = formatAmount(a, c);
        const e = exponentOf(c);
        expect(text).toMatch(e === 0 ? /^-?\d+$/ : new RegExp(`^-?\\d+\\.\\d{${e}}$`));
        expect(text.startsWith("-")).toBe(a < 0);
      }),
    );
  });
});

describe("allocate properties", () => {
  const exactParts = (total: number, weights: number[]) => {
    const W = weights.reduce((s, w) => s + BigInt(w), 0n);
    const mag = BigInt(Math.abs(total));
    return weights.map((w) => ({ floor: (mag * BigInt(w)) / W, rem: (mag * BigInt(w)) % W }));
  };

  it("always adds up to the total exactly", () => {
    fc.assert(
      fc.property(safeIntArb, positiveWeightsArb, (total, weights) => {
        expect(BigInt(sumAmounts(allocate(total, weights)))).toBe(BigInt(total));
      }),
    );
  });

  it("gives each part its exact quota rounded down or up, never further off", () => {
    fc.assert(
      fc.property(safeIntArb, positiveWeightsArb, (total, weights) => {
        const parts = allocate(total, weights);
        exactParts(total, weights).forEach(({ floor }, i) => {
          const mag = BigInt(Math.abs(parts[i] as number));
          expect(mag === floor || mag === floor + 1n).toBe(true);
        });
      }),
    );
  });

  it("gives the extra units to the largest remainders, earlier index first on ties", () => {
    fc.assert(
      fc.property(safeIntArb, positiveWeightsArb, (total, weights) => {
        const parts = allocate(total, weights);
        const exact = exactParts(total, weights);
        const bumped = exact.map(({ floor }, i) => BigInt(Math.abs(parts[i] as number)) === floor + 1n);
        for (let i = 0; i < weights.length; i++) {
          for (let j = 0; j < weights.length; j++) {
            if (!bumped[i] || bumped[j]) continue;
            const ri = (exact[i] as { rem: bigint }).rem;
            const rj = (exact[j] as { rem: bigint }).rem;
            expect(ri > rj || (ri === rj && i < j)).toBe(true);
          }
        }
      }),
    );
  });

  it("gives nothing to zero weights and gives every part the sign of the total", () => {
    fc.assert(
      fc.property(safeIntArb, positiveWeightsArb, (total, weights) => {
        const parts = allocate(total, weights);
        parts.forEach((p, i) => {
          if (weights[i] === 0) expect(Object.is(p, 0)).toBe(true);
          if (total > 0) expect(p).toBeGreaterThanOrEqual(0);
          if (total < 0) expect(p).toBeLessThanOrEqual(0);
          expect(Object.is(p, -0)).toBe(false);
        });
      }),
    );
  });

  it("never gives a heavier weight less than a lighter one", () => {
    fc.assert(
      fc.property(safeIntArb, positiveWeightsArb, (total, weights) => {
        const parts = allocate(total, weights).map(Math.abs);
        for (let i = 0; i < weights.length; i++) {
          for (let j = 0; j < weights.length; j++) {
            if ((weights[i] as number) > (weights[j] as number)) expect(parts[i]).toBeGreaterThanOrEqual(parts[j] as number);
          }
        }
      }),
    );
  });

  it("mirrors a negative total and ignores a common factor in the weights", () => {
    fc.assert(
      fc.property(safeIntArb, positiveWeightsArb, fc.integer({ min: 2, max: 1000 }), (total, weights, k) => {
        const parts = allocate(total, weights);
        expect(allocate(-total, weights)).toEqual(parts.map((p) => (p === 0 ? 0 : -p)));
        if (weights.every((w) => Number.isSafeInteger(w * k))) expect(allocate(total, weights.map((w) => w * k))).toEqual(parts);
      }),
    );
  });
});

describe("shareOf properties (entries of one sign)", () => {
  const sameSignParts = fc
    .tuple(fc.array(fc.integer({ min: 0, max: 1e9 }), { minLength: 1, maxLength: 15 }), fc.boolean())
    .map(([xs, negative]) => (negative ? xs.map((x) => (x === 0 ? 0 : -x)) : xs));

  it("adds up to mulRatio of the total, and stays within 1.5 units of each entry's exact share", () => {
    fc.assert(
      fc.property(sameSignParts, fc.nat({ max: 1_000_000 }), fc.integer({ min: 1, max: 1_000_000 }), (parts, num, den) => {
        const total = sumAmounts(parts);
        const shares = shareOf(total, parts, "USD", num, den);
        expect(sumAmounts(shares)).toBe(mulRatio(money(total, "USD"), num, den).amount);
        shares.forEach((s, i) => {
          // |s - p*num/den| < 1.5  <=>  |2*s*den - 2*p*num| < 3*den
          const diff = 2n * BigInt(s) * BigInt(den) - 2n * BigInt(parts[i] as number) * BigInt(num);
          expect(diff < 0n ? -diff : diff).toBeLessThan(3n * BigInt(den));
        });
      }),
    );
  });
});
