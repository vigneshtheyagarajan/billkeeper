/**
 * Slice 9, item 8: BUG-41, BUG-42 and BUG-43 fixed.
 *   - BUG-41: the integrity check read customers with `listCustomers`, which skips deleted ones, so their balances and
 *     ledgers were never checked. It now reads every customer (Store.listAllCustomers).
 *   - BUG-42: GET /v1/search/invoices read minTotal and maxTotal with Number(): "abc" became NaN and dropped the filter,
 *     "" became 0. Both now must be whole numbers, or the request is a 400 naming the parameter.
 *   - BUG-43: a catalog import stored coupons as given. Each coupon now goes through the parser POST /v1/coupons uses;
 *     a bad one refuses the whole import (nothing is stored), naming the entry and the field.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportCatalog, importCatalog } from "../../src/billing/catalog.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { ValidationError } from "../../src/util/errors.js";
import { errorOf, makeBilling, useBilling, useTempDir } from "../helpers/index.js";
import { runCli } from "../s8/cli.s8.js";
import { startApi } from "../s8/http.s8.js";

describe("deleted customers in the integrity check (BUG-41 fixed)", () => {
  async function deletedWithCredit(t = useBilling()) {
    const { customer, subscription } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 3000 } } });
    t.advanceDays(10);
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true });
    t.billing.deleteCustomer(customer.id);
    return { t, id: customer.id };
  }

  it("counts and checks them, and a clean database with deleted customers stays clean", async () => {
    const { t, id } = await deletedWithCredit();
    t.customer();
    const report = verifyIntegrity(t.ctx);
    expect(report).toMatchObject({ ok: true, findings: [], checked: { customers: 2 } }); // before the fix: 1
    expect(t.store.getCustomer(id)?.deletedAt).not.toBeNull();
    expect(t.store.getCustomer(id)?.balance).toBeGreaterThan(0);
  });

  it("reports a damaged balance, a broken running total and a negative ledger of a deleted customer", async () => {
    const { t, id } = await deletedWithCredit();
    const balance = t.store.getCustomer(id)!.balance;
    t.store.db.run("UPDATE customers SET data = json_set(data, '$.balance', ?) WHERE id = ?", balance + 5, id);
    expect(verifyIntegrity(t.ctx).findings.map((f) => [f.check, f.subject])).toEqual([["balance-ledger", id]]);
    t.store.db.run("UPDATE customers SET data = json_set(data, '$.balance', ?) WHERE id = ?", balance, id);
    t.store.db.run("UPDATE balance_entries SET balance_after = balance_after + 1 WHERE customer_id = ?", id);
    expect(verifyIntegrity(t.ctx).findings.map((f) => [f.check, f.subject])).toEqual([["ledger-running-total", id]]);
  });

  it("makes GET /v1/reports/integrity and `billkeeper verify` see it too (exit 2)", async () => {
    const path = join(useTempDir(), "deleted.db");
    const { t, id } = await deletedWithCredit(makeBilling({ dbPath: path }));
    t.store.db.run("UPDATE customers SET data = json_set(data, '$.balance', 1) WHERE id = ?", id);
    const api = await startApi(t);
    expect((await api.req("GET", "/v1/reports/integrity")).body).toMatchObject({ ok: false, checked: { customers: 1 } });
    t.close();
    const cli = await runCli(["verify"], { BILLKEEPER_DB: path });
    expect(cli.code).toBe(2);
    expect(cli.out).toContain(`ERROR [balance-ledger] ${id}: balance is 1 but the ledger adds up to`);
  });
});

describe("invoice totals in the search (BUG-42 fixed)", () => {
  async function three() {
    const t = useBilling();
    for (const amount of [500, 1500, 4500]) await t.subscribe({ plan: { pricing: { model: "flat", amount } } });
    return { t, api: await startApi(t) };
  }
  const totals = (body: { items: Array<{ total: number }> }) => body.items.map((i) => i.total).sort((a, b) => a - b);

  it("filters with whole numbers, bounds included, also 0 and negative ones", async () => {
    const { api } = await three();
    expect(totals((await api.req("GET", "/v1/search/invoices?minTotal=1500")).body)).toEqual([1500, 4500]);
    expect(totals((await api.req("GET", "/v1/search/invoices?maxTotal=1500")).body)).toEqual([500, 1500]);
    expect(totals((await api.req("GET", "/v1/search/invoices?minTotal=0&maxTotal=0")).body)).toEqual([]);
    expect(totals((await api.req("GET", "/v1/search/invoices?minTotal=-5")).body)).toEqual([500, 1500, 4500]);
    expect(totals((await api.req("GET", "/v1/search/invoices?minTotal=999999999999999")).body)).toEqual([]);
  });

  it("refuses anything else with a 400 naming the parameter, instead of dropping the filter (D61)", async () => {
    const { api } = await three();
    for (const bad of ["abc", "", "1.5", "1e3", " 5", "+3", "0x10", "5 ", "1234567890123456", "NaN", "Infinity"]) {
      for (const key of ["minTotal", "maxTotal"]) {
        const r = await api.req("GET", `/v1/search/invoices?${key}=${encodeURIComponent(bad)}`);
        expect([r.status, errorOf(r.body).message], `${key}=${JSON.stringify(bad)}`).toEqual([400, `${key} must be a whole number of minor units`]);
      }
    }
  });
});

describe("coupons in a catalog import (BUG-43 fixed)", () => {
  const good = { code: "GOOD", name: "Good", kind: "percent", percentPpm: 125_000, amountOff: null, currency: null, duration: "repeating", durationInvoices: 3, maxRedemptions: 10, expiresAt: 1_900_000_000_000, appliesToPlans: null, minSubtotal: 100, redeemedCount: 4, active: false, createdAt: 1 };
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["no code", { ...good, code: undefined }, "coupons[0]: code is required and must be a non-empty string"],
    ["a code with a space", { ...good, code: "TWO WORDS" }, "coupons[0]: a coupon code is 3 to 32 characters: letters, digits, _ and -"],
    ["an unknown kind", { ...good, kind: "bogus" }, "coupons[0]: kind must be one of: percent, fixed"],
    ["0 percent", { ...good, percentPpm: 0 }, "coupons[0]: percentOff must be above zero"],
    ["150 percent", { ...good, percentPpm: 1_500_000 }, "coupons[0]: a percentage cannot be above 100"],
    ["a negative fixed amount", { ...good, kind: "fixed", percentPpm: null, amountOff: -500, currency: "EUR" }, "coupons[0]: amountOff must be between 1 and 1000000000"],
    ["a fixed amount without a currency", { ...good, kind: "fixed", percentPpm: null, amountOff: 500 }, "coupons[0]: a fixed coupon needs a supported currency"],
    ["an unsupported currency", { ...good, kind: "fixed", percentPpm: null, amountOff: 500, currency: "XXX" }, "coupons[0]: a fixed coupon needs a supported currency"],
    ["repeating without a count", { ...good, durationInvoices: null }, "coupons[0]: durationInvoices is required for a repeating coupon"],
    ["0 redemptions", { ...good, maxRedemptions: 0 }, "coupons[0]: maxRedemptions must be between 1 and 1000000000"],
    ["a negative minimum", { ...good, minSubtotal: -1 }, "coupons[0]: minSubtotal must be between 0 and 1000000000"],
    ["an unreadable expiry", { ...good, expiresAt: "next week" }, "coupons[0]: expiresAt must be an ISO-8601 time with a zone, such as 2026-03-01T00:00:00Z"],
    ["active as text", { ...good, active: "yes" }, "coupons[0]: active must be true or false"],
    ["an unknown field", { ...good, discount: 50 }, "coupons[0]: discount is not a field of the request body; expected one of: code, name, kind, percentOff, amountOff, currency, duration, durationInvoices, maxRedemptions, expiresAt, appliesToPlans, minSubtotal"],
  ];

  for (const [what, coupon, message] of cases) {
    it(`refuses ${what}, naming the entry and the field, and stores nothing`, () => {
      const t = useBilling();
      const plan = { name: "Kept?", currency: "EUR", interval: { unit: "month" }, pricing: { model: "flat", amount: 100 } };
      let caught: unknown;
      try {
        importCatalog(t.ctx, { version: 1, plans: [plan], coupons: [coupon] });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as Error).message).toBe(message);
      expect([t.store.listPlans(), t.store.listCoupons()]).toEqual([[], []]); // the plan before it was rolled back
    });
  }

  it("imports a valid exported coupon with every field intact, inactive stays inactive, the count starts at 0", () => {
    const t = useBilling();
    expect(importCatalog(t.ctx, { version: 1, plans: [], coupons: [good] })).toEqual({ plans: 0, coupons: 1, taxRates: 0, skipped: [] });
    const stored = t.store.findCouponByCode("GOOD")!;
    const { id: _i, createdAt: _c, ...rest } = stored;
    const { createdAt: _gc, ...expected } = good;
    expect(rest).toEqual({ ...expected, redeemedCount: 0 }); // 12.5% went through percentOff "12.5" and back exactly
  });

  it("round-trips a real export, and refuses a bad coupon over HTTP with a 400", async () => {
    const source = useBilling();
    source.billing.createCoupon({ code: "SPRING", kind: "fixed", amountOff: 250, currency: "USD", duration: "once", expiresAt: "2027-03-01T00:00:00Z" });
    const dump = JSON.parse(JSON.stringify(exportCatalog(source.ctx)));
    const target = useBilling();
    const api = await startApi(target);
    expect((await api.req("POST", "/v1/catalog", { body: dump })).body).toMatchObject({ coupons: 1 });
    expect(target.store.findCouponByCode("SPRING")).toMatchObject({ kind: "fixed", amountOff: 250, currency: "USD", expiresAt: Date.parse("2027-03-01T00:00:00Z") });
    const bad = await api.req("POST", "/v1/catalog", { body: { version: 1, plans: [], coupons: [{ ...dump.coupons[0], code: "OTHER", amountOff: -1 }] } });
    expect([bad.status, errorOf(bad.body)]).toMatchObject([400, { code: "validation_failed", message: "coupons[0]: amountOff must be between 1 and 1000000000" }]);
  });
});
