/**
 * Slice 9, item 7: BUG-38, BUG-39 and BUG-40 fixed.
 *   - BUG-38: ARR was 12 x the MRR, already rounded per subscription, so a 10.00 yearly plan showed 9.96. ARR is now
 *     each price made yearly and rounded once per subscription (D59).
 *   - BUG-39: `refunded` counted refunds to the account credit, which pay nothing back. It now counts money returned to
 *     the card only (D60), so collected - refunded is the cash kept.
 *   - BUG-40: a reversed range (from after to) was answered with an empty report or statement. It is now refused with
 *     a 400 by the revenue report, the statement and the CSV export, and by `billkeeper revenue`; an empty range
 *     (from = to) is still allowed (D41).
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mrrReport, revenueReport } from "../../src/billing/reports.js";
import { customerStatement } from "../../src/billing/statements.js";
import { ValidationError } from "../../src/util/errors.js";
import { errorOf, makeBilling, useBilling, useTempDir, utc } from "../helpers/index.js";
import { runCli } from "../s8/cli.s8.js";
import { startApi } from "../s8/http.s8.js";

describe("ARR (BUG-38 fixed)", () => {
  it("makes each price yearly and rounds once per subscription, by hand for every interval and several currencies", async () => {
    const t = useBilling();
    const sub = (currency: string, unit: string, count: number, amount: number) =>
      t.subscribe({ plan: { currency, interval: { unit, count }, pricing: { model: "flat", amount } } });
    await sub("EUR", "month", 1, 1999); //   19.99 x 12              = 239.88
    await sub("EUR", "year", 1, 12_000); //   120.00 x 1              = 120.00   (before: 10.00 x 12 = 120.00, by luck)
    await sub("EUR", "year", 1, 9999); //     99.99 x 1              =  99.99   (before: 8.33 x 12 = 99.96)
    await sub("EUR", "month", 3, 10_000); //  100.00 x 12 / 3        = 400.00   (before: 33.33 x 12 = 399.96)
    await sub("EUR", "year", 2, 100_000); //  1000.00 / 2            = 500.00   (before: 41.67 x 12 = 500.04)
    await sub("USD", "week", 1, 999); //      9.99 x 52              = 519.48   (before: 43.29 x 12 = 519.48)
    await sub("USD", "week", 6, 600); //      6.00 x 52 / 6 = 52.00             (before: 4.33 x 12 = 51.96)
    await sub("USD", "day", 7, 101); //       1.01 x 365 / 7 = 52.664 -> 52.66  (before: 4.39 x 12 = 52.68)
    await sub("JPY", "day", 1, 100); //       100 x 365              = 36500 yen
    await sub("KWD", "day", 14, 7000); //     7.000 x 365 / 14       = 182.500
    expect(mrrReport(t.ctx).arr).toEqual({
      EUR: 23_988 + 12_000 + 9999 + 40_000 + 50_000,
      USD: 51_948 + 5200 + 5266,
      JPY: 36_500,
      KWD: 182_500,
    });
  });

  it("is the same over HTTP, and for seats: 3 x 15.00 monthly = 540.00 a year", async () => {
    const t = useBilling();
    await t.subscribe({ plan: { currency: "EUR", pricing: { model: "per_unit", unitAmount: 1500 } }, body: { quantity: 3 } });
    const api = await startApi(t);
    expect((await api.req("GET", "/v1/reports/mrr")).body).toMatchObject({ mrr: { EUR: 4500 }, arr: { EUR: 54_000 } });
  });
});

describe("refunded revenue (BUG-39 fixed)", () => {
  it("counts money paid back to the card, not refunds to the account credit, in every currency", async () => {
    const t = useBilling({ start: "2026-03-02T10:00:00Z" });
    const eur = await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 5000 } } });
    const usd = await t.subscribe({ plan: { currency: "USD", pricing: { model: "flat", amount: 8000 } } });
    const pay = (s: typeof eur) => t.store.listPaymentsForInvoice(s.invoice!.id)[0]!;
    await t.billing.refundPayment({ paymentId: pay(eur).id, amount: 1200 }); //            card: counts
    await t.billing.refundPayment({ paymentId: pay(eur).id, amount: 800, toBalance: true }); // balance: does not
    await t.billing.refundPayment({ paymentId: pay(usd).id, amount: 8000, toBalance: true }); // balance: does not
    const r = revenueReport(t.ctx, utc("2026-03-01T00:00:00Z"), utc("2026-04-01T00:00:00Z"));
    expect(r).toMatchObject({ collected: { EUR: 5000, USD: 8000 }, refunded: { EUR: 1200 } }); // before: EUR 2000, USD 8000
    // collected - refunded = the cash the seller keeps: every charge minus every card refund.
    const charged = (c: string) => t.gateway.charges.filter((x) => x.result.ok && x.currency === c).reduce((s, x) => s + x.amount, 0);
    const paidBack = t.gateway.refunds.filter((x) => x.result.ok).reduce((s, x) => s + x.amount, 0);
    expect(r.collected.EUR! - (r.refunded.EUR ?? 0)).toBe(charged("EUR") - paidBack);
    expect(r.collected.USD! - (r.refunded.USD ?? 0)).toBe(charged("USD"));
  });
});

describe("reversed ranges (BUG-40 fixed)", () => {
  const later = utc("2026-04-01T00:00:00Z");
  const earlier = utc("2026-03-01T00:00:00Z");

  it("are refused by the revenue report and the statement functions; an empty range is not", async () => {
    const t = useBilling();
    const c = t.customer();
    expect(() => revenueReport(t.ctx, later, earlier)).toThrow(ValidationError);
    expect(() => revenueReport(t.ctx, later, earlier)).toThrow("from must not be after to");
    expect(() => customerStatement(t.ctx, c.id, later, earlier)).toThrow(ValidationError);
    expect(revenueReport(t.ctx, later, later).invoices).toBe(0);
    expect(customerStatement(t.ctx, c.id, later, later).lines).toEqual([]);
    expect(() => revenueReport(t.ctx, later, later - 1)).toThrow(ValidationError); // 1 ms is enough
  });

  it("are a 400 naming both ends over HTTP, for the revenue report, the statement and the CSV export", async () => {
    const t = useBilling();
    const c = t.customer();
    const api = await startApi(t);
    const q = "from=2026-04-01T00:00:00Z&to=2026-03-01T00:00:00Z";
    for (const path of [`/v1/reports/revenue?${q}`, `/v1/customers/${c.id}/statement?${q}`, `/v1/exports/invoices.csv?${q}`]) {
      const r = await api.req("GET", path);
      expect([r.status, errorOf(r.body)], path).toEqual([400, { code: "validation_failed", message: "from must not be after to", details: { from: later, to: earlier } }]);
    }
  });

  it("are refused by `billkeeper revenue` with an error line and exit 1", async () => {
    const path = join(useTempDir(), "cli.db");
    makeBilling({ dbPath: path }).close();
    expect(await runCli(["revenue", "--from", "2026-04-01T00:00:00Z", "--to", "2026-03-01T00:00:00Z"], { BILLKEEPER_DB: path })).toEqual({
      code: 1,
      out: "",
      err: "error: validation_failed: from must not be after to\n",
    });
  });
});
