/**
 * src/core/money.ts: integer minor units, explicit rounding, exact allocation (docs/money-and-time.md).
 * Worked examples; the randomized versions of these rules live in money.property.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  CURRENCY_EXPONENTS,
  PPM,
  ROUNDING_MODES,
  type RoundingMode,
  abs,
  add,
  allocate,
  compare,
  divRound,
  exponentOf,
  formatAmount,
  formatMoney,
  isNegative,
  isSupportedCurrency,
  isZero,
  max,
  min,
  money,
  mulRatio,
  negate,
  parseAmount,
  percentOf,
  percentToPpm,
  ppmToPercent,
  shareOf,
  sub,
  sum,
  sumAmounts,
  times,
  zero,
} from "../../src/core/money.js";
import { ValidationError } from "../../src/util/errors.js";

const MAX = Number.MAX_SAFE_INTEGER;
const MIN = Number.MIN_SAFE_INTEGER;
const usd = (n: number) => money(n, "USD");

describe("currencies and exponents", () => {
  it("supports the 37 currencies the README promises", () => {
    expect(Object.keys(CURRENCY_EXPONENTS)).toHaveLength(37);
  });

  it.each([
    ["USD", 2], ["EUR", 2], ["GBP", 2], ["CHF", 2], ["INR", 2],
    // ISO 4217 zero-decimal currencies
    ["JPY", 0], ["KRW", 0], ["VND", 0], ["CLP", 0], ["ISK", 0], ["UGX", 0], ["XOF", 0], ["XAF", 0],
    // ISO 4217 three-decimal currencies
    ["KWD", 3], ["BHD", 3], ["OMR", 3], ["JOD", 3], ["TND", 3],
  ])("%s has %i decimal places", (code, e) => {
    expect(exponentOf(code)).toBe(e);
  });

  it("only uses exponents 0, 2 and 3", () => {
    expect(new Set(Object.values(CURRENCY_EXPONENTS))).toEqual(new Set([0, 2, 3]));
  });

  it("is case-sensitive about codes", () => {
    expect(isSupportedCurrency("USD")).toBe(true);
    for (const code of ["usd", "Usd", "", "XXX", "US"]) {
      expect(isSupportedCurrency(code), code).toBe(false);
      expect(() => exponentOf(code), code).toThrow(ValidationError);
      expect(() => money(1, code), code).toThrow(ValidationError);
    }
  });

  it("does not report object internals as supported currencies", () => {
    for (const code of ["toString", "__proto__", "constructor", "hasOwnProperty", "valueOf"]) {
      expect(isSupportedCurrency(code), code).toBe(false);
    }
  });

  // BUG-2 (docs/testing.md): exponentOf() looks the code up on a plain object without an own-property check, so
  // "toString" and friends resolve to Object.prototype functions. money(5, "toString") then succeeds and
  // formatAmount(5, "toString") prints ".5". Only reachable through the library API; HTTP input must be [A-Z]{3}.
  it("BUG-2: refuses object internals as currencies in exponentOf and money", () => {
    for (const code of ["toString", "__proto__", "constructor", "hasOwnProperty", "valueOf"]) {
      expect(() => exponentOf(code), code).toThrow(ValidationError);
      expect(() => money(1, code), code).toThrow(ValidationError);
    }
  });

  it("reports an unknown currency as a validation error naming it", () => {
    try {
      exponentOf("ABC");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).code).toBe("validation_failed");
      expect((e as ValidationError).details).toEqual({ currency: "ABC" });
    }
  });
});

describe("divRound", () => {
  // n / d, then the result in each mode, in the order of ROUNDING_MODES:
  //                 half_up half_down half_even down up floor ceil
  const table: Array<[bigint, bigint, number[]]> = [
    [5n, 2n, /* 2.5   */ [3, 2, 2, 2, 3, 2, 3]],
    [-5n, 2n, /* -2.5 */ [-3, -2, -2, -2, -3, -3, -2]],
    [7n, 2n, /* 3.5   */ [4, 3, 4, 3, 4, 3, 4]],
    [-7n, 2n, /* -3.5 */ [-4, -3, -4, -3, -4, -4, -3]],
    [9n, 4n, /* 2.25  */ [2, 2, 2, 2, 3, 2, 3]],
    [-9n, 4n, /* -2.25*/ [-2, -2, -2, -2, -3, -3, -2]],
    [11n, 4n, /* 2.75 */ [3, 3, 3, 2, 3, 2, 3]],
    [-11n, 4n, /*-2.75*/ [-3, -3, -3, -2, -3, -3, -2]],
    [1n, 3n, /* 0.33  */ [0, 0, 0, 0, 1, 0, 1]],
    [-1n, 3n, /* -0.33*/ [0, 0, 0, 0, -1, -1, 0]],
    [1n, 2n, /* 0.5   */ [1, 0, 0, 0, 1, 0, 1]],
    [-1n, 2n, /* -0.5 */ [-1, 0, 0, 0, -1, -1, 0]],
    [6n, 2n, /* 3     */ [3, 3, 3, 3, 3, 3, 3]],
    [-6n, 2n, /* -3   */ [-3, -3, -3, -3, -3, -3, -3]],
    [0n, 7n, /* 0     */ [0, 0, 0, 0, 0, 0, 0]],
  ];

  it("lists the seven documented modes", () => {
    expect(ROUNDING_MODES).toEqual(["half_up", "half_down", "half_even", "down", "up", "floor", "ceil"]);
  });

  for (const [n, d, expected] of table) {
    it(`${n}/${d} rounds as documented in every mode`, () => {
      const got = ROUNDING_MODES.map((mode) => Number(divRound(n, d, mode)));
      expect(got).toEqual(expected);
    });
  }

  it("works far beyond the safe-integer range", () => {
    const n = 2n ** 100n + 1n;
    expect(divRound(n, 2n, "half_up")).toBe(2n ** 99n + 1n);
    expect(divRound(n, 2n, "half_even")).toBe(2n ** 99n);
    expect(divRound(-n, 2n, "half_even")).toBe(-(2n ** 99n));
  });

  it("refuses a zero or negative divisor and an unknown mode", () => {
    expect(() => divRound(1n, 0n, "half_up")).toThrow(RangeError);
    expect(() => divRound(1n, -2n, "half_up")).toThrow(RangeError);
    expect(() => divRound(1n, 3n, "nearest" as RoundingMode)).toThrow(RangeError);
  });
});

describe("Money values", () => {
  it("holds a whole number of minor units in a supported currency", () => {
    expect(money(1234, "USD")).toEqual({ amount: 1234, currency: "USD" });
    expect(zero("JPY")).toEqual({ amount: 0, currency: "JPY" });
  });

  it.each([1.5, 0.1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, -(2 ** 53)])("refuses %s minor units", (n) => {
    expect(() => money(n, "USD")).toThrow(ValidationError);
  });

  it("refuses an unsupported currency", () => {
    expect(() => money(100, "usd")).toThrow(ValidationError);
  });

  it("adds and subtracts within one currency", () => {
    expect(add(usd(150), usd(-50))).toEqual(usd(100));
    expect(sub(usd(150), usd(200))).toEqual(usd(-50));
  });

  it("never combines two currencies", () => {
    const eur = money(100, "EUR");
    expect(() => add(usd(1), eur)).toThrow(ValidationError);
    expect(() => sub(usd(1), eur)).toThrow(ValidationError);
    expect(() => compare(usd(1), eur)).toThrow(ValidationError);
    expect(() => min(usd(1), eur)).toThrow(ValidationError);
    expect(() => max(usd(1), eur)).toThrow(ValidationError);
    expect(() => sum([usd(1), eur], "USD")).toThrow(ValidationError);
  });

  it("refuses results that leave the safe-integer range instead of rounding them", () => {
    expect(() => add(usd(MAX), usd(1))).toThrow(ValidationError);
    expect(() => sub(usd(MIN), usd(1))).toThrow(ValidationError);
    expect(add(usd(MAX - 1), usd(1)).amount).toBe(MAX);
  });

  it("negates without producing negative zero", () => {
    expect(negate(usd(5))).toEqual(usd(-5));
    expect(Object.is(negate(usd(0)).amount, 0)).toBe(true);
    expect(abs(usd(-7))).toEqual(usd(7));
    expect(abs(usd(7))).toEqual(usd(7));
  });

  it("answers zero, sign and order questions", () => {
    expect(isZero(usd(0))).toBe(true);
    expect(isZero(usd(1))).toBe(false);
    expect(isNegative(usd(-1))).toBe(true);
    expect(isNegative(usd(0))).toBe(false);
    expect(compare(usd(1), usd(2))).toBe(-1);
    expect(compare(usd(2), usd(2))).toBe(0);
    expect(compare(usd(3), usd(2))).toBe(1);
    expect(min(usd(3), usd(2))).toEqual(usd(2));
    expect(max(usd(3), usd(2))).toEqual(usd(3));
  });

  it("sums exactly, even when a running total would pass the safe range on the way", () => {
    expect(sum([], "USD")).toEqual(usd(0));
    expect(sum([usd(MAX), usd(1), usd(-1)], "USD")).toEqual(usd(MAX));
    expect(() => sum([usd(MAX), usd(1)], "USD")).toThrow(ValidationError);
    expect(sumAmounts([MAX, 1, -1])).toBe(MAX);
    expect(sumAmounts([])).toBe(0);
    expect(() => sumAmounts([MAX, MAX])).toThrow(ValidationError);
  });

  it("refuses to sum into the wrong currency", () => {
    expect(() => sum([usd(1)], "EUR")).toThrow(ValidationError);
  });
});

describe("mulRatio and times", () => {
  it("rounds once, half-up by default, away from zero on ties", () => {
    expect(mulRatio(usd(1000), 1, 3).amount).toBe(333);
    expect(mulRatio(usd(2000), 1, 3).amount).toBe(667);
    expect(mulRatio(usd(5), 1, 2).amount).toBe(3);
    expect(mulRatio(usd(-5), 1, 2).amount).toBe(-3);
  });

  it("honours an explicit rounding mode", () => {
    expect(mulRatio(usd(5), 1, 2, "half_even").amount).toBe(2);
    expect(mulRatio(usd(7), 1, 2, "half_even").amount).toBe(4);
    expect(mulRatio(usd(1000), 1, 3, "ceil").amount).toBe(334);
    expect(mulRatio(usd(-1000), 1, 3, "floor").amount).toBe(-334);
  });

  it("is exact for whole ratios and keeps the currency", () => {
    expect(mulRatio(money(999, "KWD"), 7, 7)).toEqual(money(999, "KWD"));
    expect(mulRatio(usd(999), 0, 5)).toEqual(usd(0));
  });

  it("computes with products far larger than 2^53 without losing precision", () => {
    // 9e15 * 9e15 overflows doubles by a lot; the answer must still be exact.
    expect(mulRatio(usd(MAX), MAX, MAX).amount).toBe(MAX);
    expect(mulRatio(usd(MAX), MAX - 1, MAX).amount).toBe(MAX - 1);
  });

  it("refuses a non-integer or non-positive denominator and a non-integer numerator", () => {
    expect(() => mulRatio(usd(1), 1, 0)).toThrow(ValidationError);
    expect(() => mulRatio(usd(1), 1, -3)).toThrow(ValidationError);
    expect(() => mulRatio(usd(1), 0.5, 1)).toThrow(ValidationError);
    expect(() => mulRatio(usd(1), 1, 1.5)).toThrow(ValidationError);
  });

  it("refuses a result outside the safe range", () => {
    expect(() => mulRatio(usd(MAX), 2, 1)).toThrow(ValidationError);
  });

  it("multiplies by whole quantities exactly", () => {
    expect(times(usd(1500), 5)).toEqual(usd(7500));
    expect(times(usd(1500), 0)).toEqual(usd(0));
    expect(() => times(usd(1), 1.5)).toThrow(ValidationError);
    expect(() => times(usd(MAX), 2)).toThrow(ValidationError);
  });
});

describe("percentages in parts per million", () => {
  it("uses one million parts for 100%", () => {
    expect(PPM).toBe(1_000_000);
  });

  it.each([
    ["19", 190_000],
    ["8.875", 88_750],
    ["12.5", 125_000],
    ["0", 0],
    ["0.0001", 1],
    ["100", 1_000_000],
    ["100.0000", 1_000_000],
    ["007", 70_000],
    [" 7.25 ", 72_500],
    [12.5, 125_000],
    [19, 190_000],
    [100, 1_000_000],
  ])("reads %j as %i ppm", (input, ppm) => {
    expect(percentToPpm(input)).toBe(ppm);
  });

  it.each([
    "100.0001", "101", "1000", "-1", "12.34567", "1e2", ".5", "5.", "", "abc", "12,5", "+5", "1 0",
  ])("refuses %j", (input) => {
    expect(() => percentToPpm(input)).toThrow(ValidationError);
  });

  it("refuses a float that is not a clean decimal instead of rounding it silently", () => {
    expect(() => percentToPpm(0.1 + 0.2)).toThrow(ValidationError);
    expect(() => percentToPpm(Number.NaN)).toThrow(ValidationError);
    expect(() => percentToPpm(-5)).toThrow(ValidationError);
  });

  it.each([
    [190_000, "19"], [88_750, "8.875"], [125_000, "12.5"], [1, "0.0001"], [10, "0.001"], [0, "0"], [1_000_000, "100"], [50_500, "5.05"],
  ])("writes %i ppm as %s%%", (ppm, text) => {
    expect(ppmToPercent(ppm)).toBe(text);
  });

  it("takes a percentage of an amount with one rounding", () => {
    expect(percentOf(usd(7500), 190_000).amount).toBe(1425); // 19% VAT on 75.00 (docs example)
    expect(percentOf(usd(10_000), 88_750).amount).toBe(888); // 887.5 rounds half-up
    expect(percentOf(usd(9_999), 88_750).amount).toBe(887); // 887.41
    expect(percentOf(usd(100), 25_000, "half_even").amount).toBe(2); // 2.5 to even
    expect(percentOf(usd(100), 25_000).amount).toBe(3);
    expect(percentOf(usd(123), 0).amount).toBe(0);
    expect(percentOf(usd(123), 1_000_000).amount).toBe(123);
  });

  it("refuses negative or fractional rates", () => {
    expect(() => percentOf(usd(100), -1)).toThrow(ValidationError);
    expect(() => percentOf(usd(100), 0.5)).toThrow(ValidationError);
  });
});

describe("allocate (largest remainder)", () => {
  it.each([
    [100, [1, 1, 1], [34, 33, 33]],
    [-100, [1, 1, 1], [-34, -33, -33]],
    [10, [0, 1, 0], [0, 10, 0]],
    [1, [1, 2], [0, 1]],
    [2, [1, 1, 1], [1, 1, 0]],
    [7, [3, 3, 1], [3, 3, 1]],
    [5, [1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 0, 0]],
    [1000, [333, 333, 334], [333, 333, 334]],
    [190, [333, 333, 334], [63, 63, 64]],
    [0, [5, 0, 7], [0, 0, 0]],
  ])("splits %i over %j as %j", (total, weights, parts) => {
    expect(allocate(total, weights)).toEqual(parts);
  });

  it("gives ties to the earlier index", () => {
    expect(allocate(1, [5, 5, 5])).toEqual([1, 0, 0]);
    expect(allocate(-1, [5, 5, 5])).toEqual([-1, 0, 0]);
  });

  it("never returns negative zero for a negative total", () => {
    const parts = allocate(-1, [0, 1, 1]);
    expect(parts).toEqual([0, -1, 0]);
    expect(Object.is(parts[0], 0)).toBe(true);
    expect(Object.is(parts[2], 0)).toBe(true);
  });

  it("splits the largest safe amounts exactly", () => {
    const parts = allocate(MAX, [1, 1]);
    expect(parts).toEqual([Math.ceil(MAX / 2), Math.floor(MAX / 2)]);
    expect(sumAmounts(parts)).toBe(MAX);
    expect(sumAmounts(allocate(MIN, [3, 7, 11]))).toBe(MIN);
  });

  it("splits zero across zero weights, but nothing else", () => {
    expect(allocate(0, [0, 0])).toEqual([0, 0]);
    expect(() => allocate(1, [0, 0])).toThrow(ValidationError);
  });

  it("refuses empty, negative and fractional weights and a fractional total", () => {
    expect(() => allocate(5, [])).toThrow(ValidationError);
    expect(() => allocate(5, [1, -1])).toThrow(ValidationError);
    expect(() => allocate(5, [1, 0.5])).toThrow(ValidationError);
    expect(() => allocate(5.5, [1])).toThrow(ValidationError);
    expect(() => allocate(5, [Number.NaN])).toThrow(ValidationError);
  });
});

describe("formatAmount and parseAmount", () => {
  it.each([
    [1234, "USD", "12.34"],
    [-5, "USD", "-0.05"],
    [0, "USD", "0.00"],
    [100, "EUR", "1.00"],
    [5, "JPY", "5"],
    [-1200, "JPY", "-1200"],
    [1, "KWD", "0.001"],
    [123456, "BHD", "123.456"],
    [MAX, "USD", "90071992547409.91"],
    [MIN, "USD", "-90071992547409.91"],
  ])("formats %i %s as %s", (amount, currency, text) => {
    expect(formatAmount(amount, currency)).toBe(text);
  });

  it("formats Money with its code", () => {
    expect(formatMoney(usd(1234))).toBe("12.34 USD");
    expect(formatMoney(money(-7, "KWD"))).toBe("-0.007 KWD");
  });

  it.each([
    ["12.34", "USD", 1234],
    ["-0.05", "USD", -5],
    ["12", "USD", 1200],
    ["12.3", "USD", 1230],
    [" 12.34 ", "USD", 1234],
    ["0.001", "KWD", 1],
    ["5", "JPY", 5],
    ["90071992547409.91", "USD", MAX],
  ])("parses %j %s as %i", (text, currency, amount) => {
    expect(parseAmount(text, currency)).toBe(amount);
  });

  it("parses a negative zero as plain zero", () => {
    expect(Object.is(parseAmount("-0.00", "USD"), 0)).toBe(true);
  });

  it.each([
    ["12.345", "USD"], ["5.0", "JPY"], ["0.0001", "KWD"], ["1,000.00", "USD"], ["+1", "USD"], ["1.", "USD"], [".5", "USD"],
    ["", "USD"], ["12.34 USD", "USD"], ["1e3", "USD"], ["--1", "USD"],
  ])("refuses %j in %s", (text, currency) => {
    expect(() => parseAmount(text, currency)).toThrow(ValidationError);
  });

  it("refuses amounts beyond the safe range instead of rounding them", () => {
    expect(() => parseAmount("90071992547409.92", "USD")).toThrow(ValidationError);
  });

  it("refuses unknown currencies both ways", () => {
    expect(() => formatAmount(1, "ABC")).toThrow(ValidationError);
    expect(() => parseAmount("1", "ABC")).toThrow(ValidationError);
  });
});

describe("shareOf", () => {
  it("takes a ratio of each entry so that the shares add up to the rounded grand total", () => {
    expect(shareOf(300, [100, 200], "USD", 1, 2)).toEqual([50, 100]);
    // 19% of 10.00 split over three lines: 190 in total, never 189 or 191.
    expect(shareOf(1000, [333, 333, 334], "USD", 19, 100)).toEqual([63, 63, 64]);
    expect(shareOf(-300, [-100, -200], "USD", 1, 2)).toEqual([-50, -100]);
  });

  it("returns zeros when every entry is zero", () => {
    expect(shareOf(0, [0, 0, 0], "USD", 1, 2)).toEqual([0, 0, 0]);
  });

  // BUG-1 (docs/testing.md): with entries of both signs (a charge and a credit line) every share gets the sign of the
  // total, because the weights are taken as absolute values. Half of [100, -50] is [50, -25], not [17, 8].
  it("BUG-1: gives a credit entry a share with its own sign", () => {
    expect(shareOf(50, [100, -50], "USD", 1, 2)).toEqual([50, -25]);
  });
});
