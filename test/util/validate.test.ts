/**
 * src/util/validate.ts: checked readers for untrusted JSON. Each one accepts exactly its documented shape and throws a
 * ValidationError naming the field otherwise.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/util/errors.js";
import {
  asObject,
  isEmail,
  optBool,
  optCurrency,
  optEnum,
  optInt,
  optMetadata,
  optObject,
  optString,
  optTimestamp,
  parseTimestamp,
  reqArray,
  reqCurrency,
  reqEnum,
  reqInt,
  reqString,
  reqTimestamp,
} from "../../src/util/validate.js";
import { civilDateArb, civilToMs, monthLength, utc } from "../helpers/index.js";

/** Runs `fn` and returns the ValidationError it throws (fails the test if it throws anything else or nothing). */
function validationError(fn: () => unknown): ValidationError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return e as ValidationError;
  }
  throw new Error("expected a ValidationError");
}

describe("asObject", () => {
  it("accepts plain objects only", () => {
    const o = { a: 1 };
    expect(asObject(o)).toBe(o);
    for (const bad of [null, undefined, [], "x", 1, true]) expect(() => asObject(bad)).toThrow(ValidationError);
  });

  it("names what it expected", () => {
    expect(validationError(() => asObject([], "pricing")).message).toBe("pricing must be a JSON object");
    expect(validationError(() => asObject(null)).message).toBe("body must be a JSON object");
  });
});

describe("strings", () => {
  it("reqString needs a non-blank string within the limit and returns it unchanged", () => {
    expect(reqString({ n: " Anna " }, "n")).toBe(" Anna ");
    expect(reqString({ n: "x".repeat(500) }, "n")).toHaveLength(500);
    for (const bad of [undefined, null, "", "   ", 5, ["a"]]) expect(() => reqString({ n: bad }, "n")).toThrow(ValidationError);
    expect(() => reqString({ n: "x".repeat(501) }, "n")).toThrow(ValidationError);
    expect(() => reqString({ n: "abcd" }, "n", 3)).toThrow(ValidationError);
    expect(validationError(() => reqString({}, "name")).message).toMatch(/^name /);
  });

  it("optString treats null and undefined as absent, allows empty, and checks type and length", () => {
    expect(optString({}, "n")).toBeUndefined();
    expect(optString({ n: null }, "n")).toBeUndefined();
    expect(optString({ n: "" }, "n")).toBe("");
    expect(() => optString({ n: 1 }, "n")).toThrow(ValidationError);
    expect(() => optString({ n: "abcd" }, "n", 3)).toThrow(ValidationError);
  });
});

describe("integers", () => {
  it("reqInt accepts integers inside the bounds, inclusive", () => {
    expect(reqInt({ q: 0 }, "q", 0, 10)).toBe(0);
    expect(reqInt({ q: 10 }, "q", 0, 10)).toBe(10);
    expect(reqInt({ q: -5 }, "q")).toBe(-5);
    expect(reqInt({ q: Number.MAX_SAFE_INTEGER }, "q")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([["5"], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], [null], [undefined], [true]])("reqInt refuses %j", (v) => {
    expect(() => reqInt({ q: v }, "q")).toThrow(ValidationError);
  });

  it("reqInt refuses values outside the bounds, naming them", () => {
    expect(() => reqInt({ q: -1 }, "q", 0, 10)).toThrow(ValidationError);
    expect(validationError(() => reqInt({ quantity: 11 }, "quantity", 0, 10)).message).toBe("quantity must be between 0 and 10");
  });

  it("reqInt refuses integers beyond the safe range by default", () => {
    expect(() => reqInt({ q: 2 ** 53 }, "q")).toThrow(ValidationError);
  });

  it("optInt treats null and undefined as absent and checks anything else", () => {
    expect(optInt({}, "q")).toBeUndefined();
    expect(optInt({ q: null }, "q")).toBeUndefined();
    expect(optInt({ q: 3 }, "q", 1, 5)).toBe(3);
    expect(() => optInt({ q: 9 }, "q", 1, 5)).toThrow(ValidationError);
    expect(() => optInt({ q: "3" }, "q")).toThrow(ValidationError);
  });
});

describe("booleans, enums, objects, arrays", () => {
  it("optBool accepts only true and false", () => {
    expect(optBool({ b: true }, "b")).toBe(true);
    expect(optBool({ b: false }, "b")).toBe(false);
    expect(optBool({}, "b")).toBeUndefined();
    expect(optBool({ b: null }, "b")).toBeUndefined();
    for (const bad of ["true", 1, 0, "false", []]) expect(() => optBool({ b: bad }, "b")).toThrow(ValidationError);
  });

  it("reqEnum accepts only listed values, case-sensitively, and lists them on error", () => {
    const values = ["sum", "max", "last"] as const;
    expect(reqEnum({ a: "max" }, "a", values)).toBe("max");
    for (const bad of ["MAX", "avg", "", 1, null, "toString", "constructor"]) expect(() => reqEnum({ a: bad }, "a", values)).toThrow(ValidationError);
    expect(validationError(() => reqEnum({}, "aggregation", values)).message).toBe("aggregation must be one of: sum, max, last");
    expect(optEnum({}, "a", values)).toBeUndefined();
    expect(optEnum({ a: null }, "a", values)).toBeUndefined();
    expect(() => optEnum({ a: "avg" }, "a", values)).toThrow(ValidationError);
  });

  it("optObject returns nested objects and refuses other types", () => {
    expect(optObject({ o: { x: 1 } }, "o")).toEqual({ x: 1 });
    expect(optObject({}, "o")).toBeUndefined();
    expect(() => optObject({ o: [1] }, "o")).toThrow(ValidationError);
    expect(validationError(() => optObject({ interval: "month" }, "interval")).message).toBe("interval must be a JSON object");
  });

  it("reqArray needs an array no longer than the limit", () => {
    expect(reqArray({ a: [1, 2] }, "a")).toEqual([1, 2]);
    expect(reqArray({ a: [] }, "a")).toEqual([]);
    expect(() => reqArray({ a: [1, 2, 3] }, "a", 2)).toThrow(ValidationError);
    expect(reqArray({ a: new Array(1000).fill(0) }, "a")).toHaveLength(1000);
    expect(() => reqArray({ a: new Array(1001).fill(0) }, "a")).toThrow(ValidationError);
    for (const bad of [undefined, null, "a", { 0: 1, length: 1 }]) expect(() => reqArray({ a: bad }, "a")).toThrow(ValidationError);
  });
});

describe("timestamps", () => {
  it.each([
    ["2026-03-01T00:00:00Z", "2026-03-01T00:00:00.000Z"],
    ["2026-03-01T00:00Z", "2026-03-01T00:00:00.000Z"],
    ["2026-03-01T12:34:56.7Z", "2026-03-01T12:34:56.700Z"],
    ["2026-03-01T12:34:56.789Z", "2026-03-01T12:34:56.789Z"],
    ["2026-03-01T01:00:00+01:00", "2026-03-01T00:00:00.000Z"],
    ["2026-02-28T20:00:00-05:30", "2026-03-01T01:30:00.000Z"],
    ["2024-02-29T00:00:00Z", "2024-02-29T00:00:00.000Z"],
  ])("reads %s as %s", (text, isoUtc) => {
    expect(parseTimestamp(text, "t")).toBe(Date.parse(isoUtc));
  });

  it("accepts epoch milliseconds from 0 up to the largest safe integer", () => {
    expect(parseTimestamp(0, "t")).toBe(0);
    expect(parseTimestamp(utc("2026-03-01T00:00:00Z"), "t")).toBe(utc("2026-03-01T00:00:00Z"));
  });

  it.each([
    ["a time without a zone", "2026-03-01T00:00:00"],
    ["a date without a time", "2026-03-01"],
    ["a space instead of T", "2026-03-01 00:00:00Z"],
    ["a lower-case z", "2026-03-01T00:00:00z"],
    ["an offset without a colon", "2026-03-01T00:00:00+0100"],
    ["four fractional digits", "2026-03-01T00:00:00.1234Z"],
    ["a two-digit year", "26-03-01T00:00:00Z"],
    ["month 13", "2026-13-01T00:00:00Z"],
    ["minute 60", "2026-03-01T00:60:00Z"],
    ["second 60", "2026-03-01T00:00:60Z"],
    ["an offset of 25 hours", "2026-03-01T00:00:00+25:00"],
    ["English text", "March 1, 2026"],
    ["a negative number", -1],
    ["a fractional number", 1.5],
    ["NaN", Number.NaN],
    ["an unsafe integer", 2 ** 53],
    ["a boolean", true],
    ["an object", { t: 1 }],
    ["null", null],
  ])("refuses %s", (_what, v) => {
    expect(() => parseTimestamp(v, "t")).toThrow(ValidationError);
  });

  it("names the field in its messages", () => {
    expect(validationError(() => parseTimestamp("2026-03-01", "startAt")).message).toMatch(/^startAt must be an ISO-8601 time with a zone/);
  });

  it("optTimestamp treats null and undefined as absent; reqTimestamp requires a value", () => {
    expect(optTimestamp({}, "t")).toBeUndefined();
    expect(optTimestamp({ t: null }, "t")).toBeUndefined();
    expect(optTimestamp({ t: 5 }, "t")).toBe(5);
    expect(reqTimestamp({ t: "2026-03-01T00:00:00Z" }, "t")).toBe(utc("2026-03-01T00:00:00Z"));
    expect(() => reqTimestamp({}, "t")).toThrow(ValidationError);
  });

  it("reads every real calendar date and time in UTC and with an offset (property)", () => {
    fc.assert(
      fc.property(
        civilDateArb.filter((c) => c.y >= 1970 && c.y <= 9999),
        fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }), fc.integer({ min: 0, max: 59 }), fc.integer({ min: 0, max: 999 }),
        fc.integer({ min: -14 * 60, max: 14 * 60 }),
        (c, h, mi, se, ms, offsetMin) => {
          const p2 = (n: number) => String(n).padStart(2, "0");
          const date = `${c.y}-${p2(c.m)}-${p2(c.d)}`;
          const time = `${p2(h)}:${p2(mi)}:${p2(se)}.${String(ms).padStart(3, "0")}`;
          const instant = civilToMs(c, ((h * 60 + mi) * 60 + se) * 1000 + ms);
          expect(parseTimestamp(`${date}T${time}Z`, "t")).toBe(instant);
          const sign = offsetMin < 0 ? "-" : "+";
          const off = Math.abs(offsetMin);
          const zone = `${sign}${p2(Math.floor(off / 60))}:${p2(off % 60)}`;
          expect(parseTimestamp(`${date}T${time}${zone}`, "t")).toBe(instant - offsetMin * 60_000);
        },
      ),
    );
  });

  // BUG-4 (docs/testing.md), at its source: Date.parse rolls impossible days over into the next month, and the
  // "is not a real date" check only catches NaN. A coupon expiring on "30 February" expires on 2 March instead.
  it("BUG-4: refuses 30 February", () => {
    expect(() => parseTimestamp("2026-02-30T00:00:00Z", "t")).toThrow(ValidationError);
  });

  it("BUG-4: refuses 29 February in a common year", () => {
    expect(() => parseTimestamp("2026-02-29T00:00:00Z", "t")).toThrow(ValidationError);
  });

  it("BUG-4: refuses 31 April", () => {
    expect(() => parseTimestamp("2026-04-31T00:00:00Z", "t")).toThrow(ValidationError);
  });

  it("BUG-4: refuses hour 24, which Date.parse reads as midnight of the next day", () => {
    expect(() => parseTimestamp("2026-01-01T24:00:00Z", "t")).toThrow(ValidationError);
  });

  // Every generated case is an impossible day (29-31 in a month that is shorter), so this fails on every run until fixed.
  it("BUG-4: refuses every day that is past the end of its month (property)", () => {
    const impossible = fc
      .record({ y: fc.integer({ min: 1970, max: 2399 }), m: fc.constantFrom(2, 4, 6, 9, 11), d: fc.integer({ min: 29, max: 31 }) })
      .filter(({ y, m, d }) => d > monthLength(y, m));
    fc.assert(
      fc.property(impossible, ({ y, m, d }) => {
        const text = `${y}-${String(m).padStart(2, "0")}-${d}T00:00:00Z`;
        expect(() => parseTimestamp(text, "t")).toThrow(ValidationError);
      }),
    );
  });
});

describe("metadata", () => {
  it("returns an empty object when absent", () => {
    expect(optMetadata({})).toEqual({});
    expect(optMetadata({ metadata: null })).toEqual({});
  });

  it("accepts up to 20 string entries with keys of 1-50 and values up to 500 characters", () => {
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, "v"]));
    expect(optMetadata({ metadata: twenty })).toEqual(twenty);
    expect(optMetadata({ metadata: { ["k".repeat(50)]: "v".repeat(500), e: "" } })).toEqual({ ["k".repeat(50)]: "v".repeat(500), e: "" });
    expect(optMetadata({ labels: { a: "b" } }, "labels")).toEqual({ a: "b" });
  });

  it.each([
    ["21 entries", Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, "v"]))],
    ["an empty key", { "": "v" }],
    ["a 51-character key", { ["k".repeat(51)]: "v" }],
    ["a 501-character value", { k: "v".repeat(501) }],
    ["a number value", { k: 1 }],
    ["a nested object", { k: { a: "b" } }],
    ["a null value", { k: null }],
    ["an array", ["a"]],
    ["a string", "a=b"],
  ])("refuses %s", (_what, metadata) => {
    expect(() => optMetadata({ metadata })).toThrow(ValidationError);
  });
});

describe("currencies and emails", () => {
  it("reqCurrency needs three upper-case letters; whether the code is supported is checked elsewhere", () => {
    expect(reqCurrency({ currency: "USD" })).toBe("USD");
    expect(reqCurrency({ currency: "XXX" })).toBe("XXX");
    expect(reqCurrency({ c: "EUR" }, "c")).toBe("EUR");
    for (const bad of ["usd", "US", "USDT", "U$D", " USD", "", 840, null]) expect(() => reqCurrency({ currency: bad })).toThrow(ValidationError);
    expect(optCurrency({})).toBeUndefined();
    expect(optCurrency({ currency: null })).toBeUndefined();
    expect(() => optCurrency({ currency: "eur" })).toThrow(ValidationError);
  });

  it.each(["a@b.co", "anna.example+tag@example.co.uk", "x@y.z", "o'brien@example.com"])("isEmail accepts %s", (e) => {
    expect(isEmail(e)).toBe(true);
  });

  it.each(["", "a", "a@b", "@b.co", "a@.co", "a b@c.co", "a@b c.co", "a@@b.co", `${"a".repeat(250)}@b.co`])("isEmail refuses %j", (e) => {
    expect(isEmail(e)).toBe(false);
  });
});
