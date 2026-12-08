/**
 * src/core/proration.ts: credit for unused time and charge for remaining time when a subscription changes mid-period
 * (docs/money-and-time.md: "Proration is by milliseconds: credit = paid amount x remaining time / period length").
 */
import { describe, expect, it } from "vitest";
import { money } from "../../src/core/money.js";
import {
  PRORATION_BEHAVIORS,
  chargeDescription,
  creditDescription,
  prorate,
  shortDate,
  unusedCredit,
} from "../../src/core/proration.js";
import { ValidationError } from "../../src/util/errors.js";
import { DAY, HOUR, utc } from "../helpers/index.js";

const usd = (n: number) => money(n, "USD");
// February 2026: 28 days.
const start = utc("2026-02-01T00:00:00Z");
const end = utc("2026-03-01T00:00:00Z");

describe("prorate", () => {
  it("lists the three documented behaviours", () => {
    expect(PRORATION_BEHAVIORS).toEqual(["create_prorations", "none", "always_invoice"]);
  });

  it("credits the unused part of the old price and charges the rest of the period at the new one", () => {
    // Upgrade from 10.00 to 30.00 with 7 of 28 days left: credit 2.50, charge 7.50, net 5.00.
    const p = prorate({ oldAmount: usd(1000), newAmount: usd(3000), periodStart: start, periodEnd: end, at: start + 21 * DAY, behavior: "create_prorations" });
    expect(p.credit).toEqual(usd(250));
    expect(p.charge).toEqual(usd(750));
    expect(p.net).toEqual(usd(500));
    expect(p.remaining).toEqual({ num: 7 * DAY, den: 28 * DAY });
  });

  it("gives a negative net on a downgrade", () => {
    const p = prorate({ oldAmount: usd(3000), newAmount: usd(1000), periodStart: start, periodEnd: end, at: start + 14 * DAY, behavior: "create_prorations" });
    expect(p.credit).toEqual(usd(1500));
    expect(p.charge).toEqual(usd(500));
    expect(p.net).toEqual(usd(-1000));
  });

  it("rounds credit and charge each once, half-up, from the exact millisecond fraction", () => {
    // 1 hour left of 28 days: 1000 x 1/672 = 1.488 -> 1; 10000 x 1/672 = 14.88 -> 15.
    const p = prorate({ oldAmount: usd(1000), newAmount: usd(10_000), periodStart: start, periodEnd: end, at: end - HOUR, behavior: "create_prorations" });
    expect(p.credit.amount).toBe(1);
    expect(p.charge.amount).toBe(15);
    expect(p.net.amount).toBe(14);
    // Exactly half of 3 minor units is 1.5, which rounds away from zero to 2.
    const half = prorate({ oldAmount: usd(3), newAmount: usd(3), periodStart: start, periodEnd: end, at: start + 14 * DAY, behavior: "create_prorations" });
    expect(half.credit.amount).toBe(2);
  });

  it("counts milliseconds, not whole days", () => {
    const oneMsIn = prorate({ oldAmount: usd(28 * 86_400_000), newAmount: usd(0), periodStart: start, periodEnd: end, at: start + 1, behavior: "create_prorations" });
    expect(oneMsIn.credit.amount).toBe(28 * 86_400_000 - 1);
  });

  it("credits everything at or before the start and nothing at or after the end", () => {
    for (const at of [start, start - DAY]) {
      const p = prorate({ oldAmount: usd(1000), newAmount: usd(3000), periodStart: start, periodEnd: end, at, behavior: "create_prorations" });
      expect([p.credit.amount, p.charge.amount, p.net.amount]).toEqual([1000, 3000, 2000]);
    }
    for (const at of [end, end + DAY]) {
      const p = prorate({ oldAmount: usd(1000), newAmount: usd(3000), periodStart: start, periodEnd: end, at, behavior: "create_prorations" });
      expect([p.credit.amount, p.charge.amount, p.net.amount]).toEqual([0, 0, 0]);
    }
  });

  it("nets to zero when the price does not change", () => {
    const p = prorate({ oldAmount: usd(999), newAmount: usd(999), periodStart: start, periodEnd: end, at: start + 5 * DAY + 17, behavior: "create_prorations" });
    expect(p.net.amount).toBe(0);
    expect(p.credit).toEqual(p.charge);
  });

  it("computes the same amounts for always_invoice (only when it is collected differs)", () => {
    const args = { oldAmount: usd(1000), newAmount: usd(3000), periodStart: start, periodEnd: end, at: start + 10 * DAY };
    expect(prorate({ ...args, behavior: "always_invoice" })).toEqual(prorate({ ...args, behavior: "create_prorations" }));
  });

  it("gives zeros in the currency for 'none', but still reports the remaining fraction", () => {
    const p = prorate({ oldAmount: money(1000, "EUR"), newAmount: money(3000, "EUR"), periodStart: start, periodEnd: end, at: start + 7 * DAY, behavior: "none" });
    expect(p.credit).toEqual(money(0, "EUR"));
    expect(p.charge).toEqual(money(0, "EUR"));
    expect(p.net).toEqual(money(0, "EUR"));
    expect(p.remaining).toEqual({ num: 21 * DAY, den: 28 * DAY });
  });

  it("works in zero- and three-decimal currencies", () => {
    const jpy = prorate({ oldAmount: money(1000, "JPY"), newAmount: money(3000, "JPY"), periodStart: start, periodEnd: end, at: start + 21 * DAY, behavior: "create_prorations" });
    expect(jpy.net).toEqual(money(500, "JPY"));
    const kwd = prorate({ oldAmount: money(1001, "KWD"), newAmount: money(1001, "KWD"), periodStart: start, periodEnd: end, at: start + 14 * DAY, behavior: "create_prorations" });
    expect(kwd.credit).toEqual(money(501, "KWD")); // 500.5 rounds up
  });

  it("refuses to mix currencies", () => {
    expect(() =>
      prorate({ oldAmount: usd(1000), newAmount: money(1000, "EUR"), periodStart: start, periodEnd: end, at: start + DAY, behavior: "create_prorations" }),
    ).toThrow(ValidationError);
  });

  it("refuses an empty or reversed period", () => {
    expect(() => prorate({ oldAmount: usd(1), newAmount: usd(1), periodStart: end, periodEnd: start, at: start, behavior: "create_prorations" })).toThrow(RangeError);
    expect(() => prorate({ oldAmount: usd(1), newAmount: usd(1), periodStart: start, periodEnd: start, at: start, behavior: "none" })).toThrow(RangeError);
  });
});

describe("unusedCredit", () => {
  it("credits the paid amount times the remaining fraction, rounded half-up", () => {
    expect(unusedCredit(usd(2800), start, end, start + 21 * DAY)).toEqual(usd(700));
    expect(unusedCredit(usd(1000), start, end, end - HOUR)).toEqual(usd(1));
    expect(unusedCredit(usd(1000), start, end, start)).toEqual(usd(1000));
    expect(unusedCredit(usd(1000), start, end, end)).toEqual(usd(0));
  });

  it("matches the credit side of prorate", () => {
    const at = start + 9 * DAY + 12_345;
    expect(unusedCredit(usd(4321), start, end, at)).toEqual(
      prorate({ oldAmount: usd(4321), newAmount: usd(0), periodStart: start, periodEnd: end, at, behavior: "create_prorations" }).credit,
    );
  });
});

describe("line descriptions", () => {
  it("writes dates as 'day Mon year' in UTC, even late in the day in a zone ahead of UTC", () => {
    expect(shortDate(utc("2026-03-12T00:00:00Z"))).toBe("12 Mar 2026");
    // 20:00 UTC on 31 January is 1 February in the suite's local zone; the invoice must still say 31 Jan.
    expect(shortDate(utc("2026-01-31T20:00:00Z"))).toBe("31 Jan 2026");
    expect(shortDate(utc("2025-12-31T23:59:59Z"))).toBe("31 Dec 2025");
  });

  it("names the plans and dates on credit and charge lines", () => {
    expect(creditDescription("Pro", utc("2026-02-22T00:00:00Z"))).toBe("Unused time on Pro after 22 Feb 2026");
    expect(chargeDescription("Team", utc("2026-02-22T00:00:00Z"), end)).toBe("Remaining time on Team (22 Feb 2026 to 1 Mar 2026)");
  });
});
