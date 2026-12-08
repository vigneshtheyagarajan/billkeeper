/**
 * src/core/currencies.ts: the currency list behind GET /v1/currencies.
 */
import { describe, expect, it } from "vitest";
import { currencyInfo, listCurrencies } from "../../src/core/currencies.js";
import { CURRENCY_EXPONENTS } from "../../src/core/money.js";

describe("listCurrencies", () => {
  it("lists exactly the supported currencies, sorted by code, with their exponents", () => {
    const list = listCurrencies();
    expect(list.map((c) => c.code)).toEqual(Object.keys(CURRENCY_EXPONENTS).sort());
    expect(list).toHaveLength(37);
    for (const c of list) expect(c.exponent).toBe(CURRENCY_EXPONENTS[c.code]);
  });

  it("gives names and symbols where known and falls back to the code", () => {
    expect(currencyInfo("EUR")).toEqual({ code: "EUR", exponent: 2, name: "Euro", symbol: "€" });
    expect(currencyInfo("JPY")).toEqual({ code: "JPY", exponent: 0, name: "Japanese yen", symbol: "¥" });
    expect(currencyInfo("KWD")).toEqual({ code: "KWD", exponent: 3, name: "Kuwaiti dinar", symbol: "KD" });
    expect(currencyInfo("ISK")).toEqual({ code: "ISK", exponent: 0, name: "ISK", symbol: "ISK" });
    for (const c of listCurrencies()) {
      expect(c.name.length).toBeGreaterThan(0);
      expect(c.symbol.length).toBeGreaterThan(0);
    }
  });

  it("returns a fresh list each time", () => {
    const a = listCurrencies();
    (a as unknown as unknown[]).pop();
    expect(listCurrencies()).toHaveLength(37);
  });
});

describe("currencyInfo", () => {
  it("looks codes up case-insensitively", () => {
    expect(currencyInfo("usd")?.code).toBe("USD");
    expect(currencyInfo("Gbp")?.name).toBe("Pound sterling");
  });

  it("returns undefined for unknown codes", () => {
    for (const code of ["XXX", "", "US", "toString", "constructor"]) expect(currencyInfo(code)).toBeUndefined();
  });
});
