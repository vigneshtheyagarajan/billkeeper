/**
 * Slice 7, item 9: the open questions Q1, Q2 and Q3, settled. Each test pins today's behaviour; docs/testing.md says
 * which side is wrong.
 *
 *   Q1 (docs vs code: /openapi.json needs no key). Decision D46: the code is right and docs/api.md is wrong. The
 *      document describes routes only, holds no data, and declares the bearer scheme itself, like /healthz it is
 *      safe to serve openly. Pinned here so that a change in either direction is deliberate.
 *   Q2 (statements count refunds to the balance as owed). Settled as BUG-37: the code is wrong, and so is its doc
 *      comment. The convention (D36) is in statements.s7.test.ts.
 *   Q3 (catalog import ignores the tax config and dunning policy, and does not validate coupons). Settled as BUG-45
 *      and BUG-43: the code is wrong. More in catalog.s7.test.ts.
 */
import { describe, expect, it } from "vitest";
import { exportCatalog, importCatalog } from "../../src/billing/catalog.js";
import { customerStatement } from "../../src/billing/statements.js";
import { serveApi, useBilling } from "../helpers/index.js";

describe("Q1: /openapi.json without an API key (D46: the docs are wrong)", () => {
  it("Q1, current behaviour: answered without a key, for any method, and it holds routes, not data", async () => {
    const t = useBilling();
    t.customer({ name: "Canary Customer 7f3a", email: "canary-7f3a@example.test" });
    const api = await serveApi(t);
    const noKey = { authorization: "" };
    const r = await api("GET", "/openapi.json", undefined, noKey);
    expect(r.status).toBe(200);
    expect(r.body.openapi).toBe("3.0.3");
    expect(Object.keys(r.body.paths)).toEqual(expect.arrayContaining(["/v1/customers", "/v1/reports/revenue", "/metrics"]));
    expect(r.body.components.securitySchemes).toBeDefined();
    expect(r.text).not.toMatch(/canary/i);
    expect((await api("POST", "/openapi.json", {}, noKey)).status).toBe(200);
    // Everything else except /healthz needs the key.
    expect((await api("GET", "/healthz", undefined, noKey)).status).toBe(200);
    expect((await api("GET", "/v1/customers", undefined, noKey)).status).toBe(401);
    expect((await api("GET", "/metrics", undefined, noKey)).status).toBe(401);
  });
});

describe("Q2: refunds on statements (settled as BUG-37, fixed in slice 9)", () => {
  it("Q2 after the fix: a refund to the balance is its credit note and the credit given, and owes nothing", async () => {
    const t = useBilling();
    const { customer, invoice } = await t.subscribe();
    const payment = t.store.listPaymentsForInvoice(invoice!.id)[0]!;
    await t.billing.refundPayment({ paymentId: payment.id, amount: 400, toBalance: true });
    const s = customerStatement(t.ctx, customer.id, 0, t.now() + 1);
    expect(s.lines.slice(-2)).toMatchObject([{ kind: "credit", amount: -400, balanceOwed: -400 }, { kind: "refund", amount: 400, balanceOwed: 0 }]);
    expect(s.creditBalance).toBe(400); // the 4.00 is account credit, and only that (before the fix it was also "owed")
  });
});

describe("Q3: what a catalog import keeps (settled as BUG-45 and BUG-43; BUG-43 is fixed in slice 9)", () => {
  it("Q3 now: the dump's tax config and dunning policy are still ignored (BUG-45), and an invalid coupon is refused (BUG-43 fixed)", () => {
    const source = useBilling();
    source.billing.setTaxConfig({ sellerCountry: "FR", reverseChargeCountries: ["FR"], rounding: "per_line" });
    source.billing.setDunningPolicy({ retryDays: [1], finalAction: "pause" });
    const dump = JSON.parse(JSON.stringify(exportCatalog(source.ctx)));
    dump.coupons = [{ code: "NOT-CHECKED", kind: "percent", percentPpm: 1_500_000, duration: "forever", active: true }];
    const target = useBilling();
    const before = { tax: target.store.taxConfig(), dunning: target.store.dunningPolicy() };
    // Before the BUG-43 fix this 150% coupon was stored as given.
    expect(() => importCatalog(target.ctx, dump)).toThrow("coupons[0]: a percentage cannot be above 100");
    expect(target.store.findCouponByCode("NOT-CHECKED")).toBeUndefined();
    dump.coupons = [];
    expect(importCatalog(target.ctx, dump)).toEqual({ plans: 0, coupons: 0, taxRates: 0, skipped: [] });
    expect({ tax: target.store.taxConfig(), dunning: target.store.dunningPolicy() }).toEqual(before);
  });
});
