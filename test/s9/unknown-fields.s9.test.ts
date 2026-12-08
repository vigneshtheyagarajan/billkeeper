/**
 * Slice 9, item 9: BUG-48 fixed. Unknown fields used to be dropped silently on every write but PATCH customer and
 * PATCH plan, so a misspelt field fell back to its default (`amout` refunded the whole payment). The decision (D57):
 *   - every write route that reads a body refuses a field it does not know, with a 400 that names the field and lists
 *     the fields it takes; nested objects too (interval, pricing, tiers, usage, catalog entries);
 *   - the nine routes that take no body (DELETE customer and webhook, undo-cancel, resume, pay, void, uncollectible,
 *     run, dispatch) ignore whatever body is sent, as before: they have no field to misspell;
 *   - the library refuses the same fields as the API (the parsers are shared).
 * One test per write route below (29), each on a fresh target, and each checks that nothing changed.
 */
import { describe, expect, it } from "vitest";
import { COUPON_FIELDS } from "../../src/core/discounts.js";
import { type TestBilling, errorOf, useBilling } from "../helpers/index.js";
import { SCHEDULE_FIELDS } from "../../src/core/schedule.js";
import { fingerprint, startApi } from "../s8/http.s8.js";
import { ROUTES, World, routeKey } from "../s8/routes.s8.js";

/** What each body-reading route says about an unknown field `zzTypo`. */
const REFUSAL: Record<string, string> = {
  "POST /v1/customers": "expected one of: email, name, country, region, taxId, business, metadata",
  "PATCH /v1/customers/:id": "zzTypo cannot be changed on a customer",
  "POST /v1/customers/:id/balance": "expected one of: amount, reason",
  "POST /v1/plans": "expected one of: name, currency, interval, pricing, usage, trialDays, metadata",
  "PATCH /v1/plans/:id": "zzTypo cannot be changed on a plan; create a new plan instead",
  "POST /v1/coupons": `expected one of: ${COUPON_FIELDS.join(", ")}`,
  "PATCH /v1/coupons/:id": "expected one of: active",
  "POST /v1/tax-rates": "expected one of: name, country, region, percent, inclusive",
  "PUT /v1/tax-config": "expected one of: sellerCountry, reverseChargeCountries, rounding",
  "PUT /v1/dunning-policy": "expected one of: retryDays, finalAction",
  "POST /v1/subscriptions": "expected one of: customerId, planId, quantity, trialDays, couponCode, startAt, metadata",
  "PATCH /v1/subscriptions/:id": "expected one of: planId, quantity, prorationBehavior",
  "POST /v1/subscriptions/:id/cancel": "expected one of: atPeriodEnd, reason, creditUnused",
  "POST /v1/subscriptions/:id/pause": "expected one of: resumesAt",
  "POST /v1/subscriptions/:id/usage": "expected one of: meter, quantity, timestamp, idempotencyKey",
  "POST /v1/invoices/:id/mark-paid": "expected one of: reference",
  "POST /v1/refunds": "expected one of: paymentId, amount, reason, toBalance",
  "POST /v1/catalog": "expected one of: version, exportedAt, plans, coupons, taxRates, taxConfig, dunning",
  "POST /v1/webhooks": "expected one of: url, events",
  "PATCH /v1/webhooks/:id": "expected one of: active",
  "POST /v1/subscriptions/:id/scheduled-changes": `expected one of: ${SCHEDULE_FIELDS.join(", ")}`,
};

/** Takes no body at all: anything but an empty object is refused as a whole ("this request takes no body"), with no field to name. */
const TAKES_NO_BODY = ["POST /v1/subscriptions/:id/scheduled-changes/:changeId/cancel"];

const WRITES = ROUTES.filter((r) => r.method !== "GET");

async function world(): Promise<{ t: TestBilling; w: World; api: Awaited<ReturnType<typeof startApi>> }> {
  const t = useBilling();
  return { t, w: new World(t), api: await startApi(t) };
}

it("covers all 31 write routes: 22 read a body, 9 take none (D57)", () => {
  expect(WRITES).toHaveLength(31);
  expect(WRITES.filter((r) => r.body === "required" || r.body === "optional").map(routeKey).sort()).toEqual([...Object.keys(REFUSAL), ...TAKES_NO_BODY].sort());
  expect(WRITES.filter((r) => r.body === "ignored")).toHaveLength(9);
});

describe("a misspelt field on each route that reads a body is refused, naming it, and nothing changes", () => {
  for (const rc of WRITES.filter((r) => REFUSAL[routeKey(r)])) {
    it(routeKey(rc), async () => {
      const { t, w, api } = await world();
      const call = await rc.prepare(w);
      const before = fingerprint(t);
      const r = await api.req(rc.method, call.path, { body: { ...((call.body as object) ?? {}), zzTypo: 1 } });
      expect(r.status).toBe(400);
      expect(errorOf(r.body).code).toBe("validation_failed");
      const message = errorOf(r.body).message as string;
      expect(message.startsWith("zzTypo ")).toBe(true);
      expect(message.endsWith(REFUSAL[routeKey(rc)] as string), message).toBe(true);
      expect(fingerprint(t)).toEqual(before);
      // The same body without the typo works.
      expect((await api.req(rc.method, call.path, { body: call.body })).status).toBe(rc.ok);
    });
  }
});

describe("the routes that take no body ignore one (D57)", () => {
  for (const rc of WRITES.filter((r) => r.body === "ignored")) {
    it(routeKey(rc), async () => {
      const { w, api } = await world();
      const call = await rc.prepare(w);
      expect((await api.req(rc.method, call.path, { body: { zzTypo: 1 } })).status).toBe(rc.ok);
    });
  }
});

describe("nested objects and the library", () => {
  it("refuses unknown fields inside interval, pricing, tiers and usage", async () => {
    const { api } = await world();
    const plan = { name: "Nested", currency: "EUR", interval: { unit: "month" }, pricing: { model: "flat", amount: 100 } };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...plan, interval: { unit: "month", cuont: 2 } }, "cuont is not a field of interval; expected one of: unit, count"],
      [{ ...plan, pricing: { model: "flat", amount: 100, unitAmount: 5 } }, "unitAmount is not a field of a flat price; expected one of: model, amount"],
      [{ ...plan, pricing: { model: "tiered_volume", tiers: [{ upTo: null, unitAmount: 5, flat: 1 }] } }, "flat is not a field of tiers[0]; expected one of: upTo, unitAmount, flatAmount"],
      [{ ...plan, usage: { meter: "calls", pricing: { model: "per_unit", unitAmount: 1 }, included: 100 } }, "included is not a field of usage; expected one of: meter, aggregation, pricing, includedUnits"],
    ];
    for (const [body, message] of cases) {
      const r = await api.req("POST", "/v1/plans", { body });
      expect([r.status, errorOf(r.body).message]).toEqual([400, message]);
    }
  });

  it("refuses an unknown field in a catalog plan, naming the entry; the export's own fields (id, active, createdAt) are fine", async () => {
    const { t, api } = await world();
    const plan = { id: "plan_from_elsewhere", active: true, createdAt: 1, name: "Imported", currency: "EUR", interval: { unit: "month" }, pricing: { model: "flat", amount: 100 }, usage: null, trialDays: 0, metadata: {} };
    expect((await api.req("POST", "/v1/catalog", { body: { version: 1, plans: [plan] } })).body).toMatchObject({ plans: 1 });
    const r = await api.req("POST", "/v1/catalog", { body: { version: 1, plans: [{ ...plan, name: "Other", trialDay: 3 }] } });
    expect([r.status, errorOf(r.body).message]).toEqual([400, "plans[0]: trialDay is not a field of the request body; expected one of: name, currency, interval, pricing, usage, trialDays, metadata"]);
    expect(t.store.listPlans().map((p) => p.name)).toEqual(["Imported"]);
  });

  it("makes the library refuse the same fields: Billing methods share the parsers", async () => {
    const t = useBilling();
    const c = t.customer();
    const p = t.plan();
    await expect(t.billing.createSubscription({ customerId: c.id, planId: p.id, quantiy: 5 })).rejects.toMatchObject({ code: "validation_failed" });
    expect(() => t.billing.createCustomer({ email: "lib@example.test", name: "Lib", emial: "x" })).toThrow(/^emial is not a field/);
    expect(() => t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19", rate: 19 })).toThrow(/^rate is not a field/);
    expect(t.store.listSubscriptionsForCustomer(c.id)).toEqual([]);
  });
});
