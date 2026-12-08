import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestServer, startServer } from "../api/server.js";
import { ROOT } from "./kit.js";

/**
 * Item 1: the largest accepted value of every free-text field, of quantity and price, and of the number of pending
 * scheduled changes, each tested one under, at and one over the limit through the HTTP API. The same list is the table
 * "Limits" in docs/scheduled-changes.md; the last test checks that the table and this file agree.
 */

let t: TestServer;
let n = 0;
const uniq = () => `${Date.now().toString(36)}${(n++).toString(36)}`;
const a = (k: number) => "a".repeat(k);

/** What the requests need: plans, and a customer with a paid subscription (for refunds and balance changes). */
let seats: any;
let unit: any;
let sub: any;
let payment: any;
let balanceCustomer = "";

beforeAll(async () => {
  t = await startServer();
  seats = (await t.call("POST", "/v1/plans", { name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } })).body;
  unit = (await t.call("POST", "/v1/plans", { name: "Unit", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1 } })).body;
  const c = (await t.call("POST", "/v1/customers", { email: "lim@example.com", name: "Lim" })).body;
  const made = (await t.call("POST", "/v1/subscriptions", { customerId: c.id, planId: seats.id, quantity: 1 })).body;
  sub = made.subscription;
  payment = (await t.call("GET", `/v1/invoices/${made.invoice.id}/payments`)).body.items[0];
}, 30_000);
afterAll(async () => {
  await t.close();
});

interface Case {
  /** As in the docs table. */
  readonly field: string;
  readonly limit: string;
  readonly values: readonly [unknown, unknown, unknown];
  readonly request: (v: any) => Promise<{ status: number; body: any }>;
  readonly overStatus: number;
  readonly overMessage: string;
  /** Status of an accepted value when it is not a success: an id of the right length that does not exist is 404. */
  readonly accepted?: number;
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => t.call("POST", path, body, headers);
const customer = (extra: Record<string, unknown>) => post("/v1/customers", { email: `${uniq()}@example.com`, name: "N", ...extra });
const plan = (extra: Record<string, unknown>, pricing: Record<string, unknown> = { model: "flat", amount: 100 }) =>
  post("/v1/plans", { name: `P${uniq()}`, currency: "USD", interval: { unit: "month", count: 1 }, pricing, ...extra });
const freshSub = async (quantity = 1, planId = unit.id) => {
  const c = (await customer({})).body;
  return post("/v1/subscriptions", { customerId: c.id, planId, quantity });
};
const schedule = async (body: Record<string, unknown>) => {
  const s = (await freshSub()).body.subscription;
  return post(`/v1/subscriptions/${s.id}/scheduled-changes`, body);
};
const meta = (entries: number, keyLength = 1, valueLength = 1) =>
  Object.fromEntries(Array.from({ length: entries }, (_, i) => [`${String(i).padStart(keyLength, "k")}`.slice(-keyLength) || "k", a(valueLength)]));

const CASES: Case[] = [
  { field: "Customer email", limit: "254 characters", values: [`${a(241)}@example.com`, `${a(242)}@example.com`, `${a(243)}@example.com`], request: (v) => post("/v1/customers", { email: v, name: "N" }), overStatus: 400, overMessage: "email must be at most 254 characters" },
  { field: "Customer name", limit: "200 characters", values: [a(199), a(200), a(201)], request: (v) => customer({ name: v }), overStatus: 400, overMessage: "name must be at most 200 characters" },
  { field: "Customer tax id", limit: "40 characters", values: [a(39), a(40), a(41)], request: (v) => customer({ taxId: v }), overStatus: 400, overMessage: "taxId must be at most 40 characters" },
  { field: "Customer region", limit: "10 characters", values: [a(9), a(10), a(11)], request: (v) => customer({ region: v }), overStatus: 400, overMessage: "region must be at most 10 characters" },
  { field: "Metadata entries", limit: "20", values: [19, 20, 21], request: (v) => customer({ metadata: meta(v, 2) }), overStatus: 400, overMessage: "metadata may have at most 20 entries" },
  { field: "Metadata key", limit: "50 characters", values: [49, 50, 51], request: (v) => customer({ metadata: { [a(v)]: "x" } }), overStatus: 400, overMessage: "metadata keys must be 1 to 50 characters" },
  { field: "Metadata value", limit: "500 characters", values: [499, 500, 501], request: (v) => customer({ metadata: { k: a(v) } }), overStatus: 400, overMessage: "metadata.k must be a string of at most 500 characters" },
  { field: "Plan name", limit: "120 characters", values: [a(119), a(120), a(121)], request: (v) => plan({ name: v }), overStatus: 400, overMessage: "name must be at most 120 characters" },
  { field: "Usage meter name", limit: "60 characters", values: [a(59), a(60), a(61)], request: (v) => plan({ usage: { meter: v, aggregation: "sum", pricing: { model: "per_unit", unitAmount: 1 } } }), overStatus: 400, overMessage: "meter must be at most 60 characters" },
  { field: "Price (any amount in a plan)", limit: "10000000000 minor units", values: [9_999_999_999, 10_000_000_000, 10_000_000_001], request: (v) => plan({}, { model: "per_unit", unitAmount: v }), overStatus: 400, overMessage: "unitAmount must be between 0 and 10000000000" },
  { field: "Tax rate name", limit: "80 characters", values: [a(79), a(80), a(81)], request: (v) => post("/v1/tax-rates", { name: v, country: "DE", percent: "19" }), overStatus: 400, overMessage: "name must be at most 80 characters" },
  { field: "Coupon code", limit: "32 characters", values: [`C${a(30)}`, `C${a(31)}`, `C${a(32)}`], request: (v) => post("/v1/coupons", { code: `${v.slice(0, -4)}${uniq().slice(-4)}`.toUpperCase().replace(/[^A-Z0-9]/g, "X"), kind: "percent", percentOff: "5", duration: "once" }), overStatus: 400, overMessage: "a coupon code is 3 to 32 characters: letters, digits, _ and -" },
  { field: "Coupon name", limit: "120 characters", values: [a(119), a(120), a(121)], request: (v) => post("/v1/coupons", { code: `N${uniq()}`.toUpperCase().replace(/[^A-Z0-9]/g, "X"), name: v, kind: "percent", percentOff: "5", duration: "once" }), overStatus: 400, overMessage: "name must be at most 120 characters" },
  { field: "Coupon amount off", limit: "1000000000 minor units", values: [999_999_999, 1_000_000_000, 1_000_000_001], request: (v) => post("/v1/coupons", { code: `F${uniq()}`.toUpperCase().replace(/[^A-Z0-9]/g, "X"), kind: "fixed", amountOff: v, currency: "USD", duration: "once" }), overStatus: 400, overMessage: "amountOff must be between 1 and 1000000000" },
  { field: "Subscription quantity", limit: "1000000", values: [999_999, 1_000_000, 1_000_001], request: (v) => freshSub(v), overStatus: 400, overMessage: "quantity must be between 1 and 1000000" },
  { field: "Price of one period (plan price x quantity)", limit: "1000000000000000 minor units", values: [99_999, 100_000, 100_001], request: async (v) => freshSub(v, (await plan({}, { model: "per_unit", unitAmount: 10_000_000_000 })).body.id), overStatus: 400, overMessage: "one period would cost more than 1000000000000000 minor units, the most one period may cost" },
  { field: "Scheduled change quantity", limit: "1000000", values: [999_999, 1_000_000, 1_000_001], request: (v) => schedule({ atPeriodEnd: true, quantity: v }), overStatus: 400, overMessage: "quantity must be between 1 and 1000000" },
  { field: "Scheduled change price after the change", limit: "1000000000000000 minor units", values: [99_999, 100_000, 100_001], request: async (v) => schedule({ atPeriodEnd: true, planId: (await plan({}, { model: "per_unit", unitAmount: 10_000_000_000 })).body.id, quantity: v }), overStatus: 400, overMessage: "after this change, one period would cost more than 1000000000000000 minor units, the most one period may cost" },
  { field: "Scheduled change reason", limit: "200 characters", values: [a(199), a(200), a(201)], request: (v) => schedule({ atPeriodEnd: true, cancel: true, reason: v }), overStatus: 400, overMessage: "reason must be at most 200 characters" },
  { field: "Scheduled change plan id", limit: "60 characters", values: [a(59), a(60), a(61)], request: (v) => schedule({ atPeriodEnd: true, planId: v }), overStatus: 400, overMessage: "planId must be at most 60 characters", accepted: 404 },
  { field: "Scheduled change coupon code", limit: "32 characters", values: [`X${a(30)}`, `X${a(31)}`, `X${a(32)}`], request: async (v) => {
    if (v.length <= 32) await post("/v1/coupons", { code: v, kind: "percent", percentOff: "5", duration: "once" });
    return schedule({ atPeriodEnd: true, couponCode: v });
  }, overStatus: 400, overMessage: "a coupon code is 3 to 32 characters: letters, digits, _ and -" },
  { field: "Scheduled change date", limit: "5 x 366 days ahead", values: [-1, 0, 1], request: (v) => schedule({ effectiveAt: t.clock.now() + 5 * 366 * 86_400_000 + v, quantity: 2 }), overStatus: 400, overMessage: "effectiveAt may be at most five years ahead" },
  { field: "Cancellation reason", limit: "200 characters", values: [a(199), a(200), a(201)], request: async (v) => post(`/v1/subscriptions/${(await freshSub()).body.subscription.id}/cancel`, { reason: v }), overStatus: 400, overMessage: "reason must be at most 200 characters" },
  { field: "Balance adjustment reason", limit: "200 characters", values: [a(199), a(200), a(201)], request: (v) => post(`/v1/customers/${sub.customerId}/balance`, { amount: 1, reason: v }), overStatus: 400, overMessage: "reason must be at most 200 characters" },
  { field: "Customer balance", limit: "9007199254740991 minor units", values: [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1], request: async (v) => {
    // One customer, topped up one unit at a time from 2^53 - 3: to 2^53 - 2, to 2^53 - 1, and then past it.
    if (v === Number.MAX_SAFE_INTEGER - 1) {
      const s = (await freshSub()).body.subscription;
      balanceCustomer = s.customerId;
      await post(`/v1/customers/${balanceCustomer}/balance`, { amount: Number.MAX_SAFE_INTEGER - 2, reason: "start" });
    }
    return post(`/v1/customers/${balanceCustomer}/balance`, { amount: 1, reason: "top up" });
  }, overStatus: 400, overMessage: "the balance would be more than 9007199254740991 minor units" },
  { field: "Manual payment reference", limit: "100 characters", values: [a(99), a(100), a(101)], request: async (v) => {
    const d = (await customer({})).body;
    t.gateway.decline(d.id);
    const open = (await post("/v1/subscriptions", { customerId: d.id, planId: seats.id })).body.invoice;
    return post(`/v1/invoices/${open.id}/mark-paid`, { reference: v });
  }, overStatus: 400, overMessage: "reference must be at most 100 characters" },
  { field: "Refund reason", limit: "200 characters", values: [a(199), a(200), a(201)], request: (v) => post("/v1/refunds", { paymentId: payment.id, amount: 1, reason: v, toBalance: true }), overStatus: 400, overMessage: "reason must be at most 200 characters" },
  { field: "Usage idempotency key", limit: "100 characters", values: [a(99), a(100), a(101)], request: async (v) => {
    const p = (await plan({ usage: { meter: "calls", aggregation: "sum", pricing: { model: "per_unit", unitAmount: 1 } } })).body;
    const s = (await freshSub(1, p.id)).body.subscription;
    return post(`/v1/subscriptions/${s.id}/usage`, { meter: "calls", quantity: 1, idempotencyKey: v });
  }, overStatus: 400, overMessage: "idempotencyKey must be at most 100 characters" },
  { field: "Webhook URL", limit: "2000 characters", values: [1999, 2000, 2001], request: (v) => post("/v1/webhooks", { url: `https://example.com/${a(v - 20)}` }), overStatus: 400, overMessage: "url must be at most 2000 characters" },
  { field: "Idempotency-Key header", limit: "100 characters (at least 8)", values: [a(99), a(100), a(101)], request: (v) => post("/v1/customers", { email: `${uniq()}@example.com`, name: "K" }, { "idempotency-key": v }), overStatus: 400, overMessage: "idempotency-key must be 8 to 100 characters" },
  { field: "Request body", limit: "262144 bytes", values: [-1, 0, 1], request: (v) => {
    const base = JSON.stringify({ email: `${uniq()}@example.com`, name: "B" });
    return post("/v1/customers", base + " ".repeat(262_144 + v - base.length)); // padded with blanks: unknown fields are refused
  }, overStatus: 400, overMessage: "request body is too large" },
];

describe("limits: one under, at and one over", () => {
  for (const c of CASES) {
    it(`${c.field}: ${c.limit}`, async () => {
      for (const i of [0, 1, 2]) {
        const r = await c.request(c.values[i]);
        if (i < 2) {
          if (c.accepted !== undefined) expect(r.status, `${c.field} ${i === 0 ? "under" : "at"} the limit`).toBe(c.accepted);
          else expect(r.status, `${c.field} ${i === 0 ? "under" : "at"} the limit: ${JSON.stringify(r.body).slice(0, 300)}`).toBeLessThan(300);
        }
        else {
          expect(r.status, `${c.field} over the limit`).toBe(c.overStatus);
          expect(r.body.error.message).toBe(c.overMessage);
        }
      }
    });
  }

  it("lengths are counted in UTF-16 code units: 200 emoji are 400 units, so a name of 100 emoji is the most", async () => {
    expect((await customer({ name: "\u{1F600}".repeat(100) })).status).toBe(201);
    expect((await customer({ name: "\u{1F600}".repeat(101) })).body.error.message).toBe("name must be at most 200 characters");
  });

  it("a subscription holds at most 10 pending scheduled changes; the 11th is refused, and one more fits after one is withdrawn", async () => {
    const s = (await freshSub()).body.subscription;
    const path = `/v1/subscriptions/${s.id}/scheduled-changes`;
    const at = (i: number) => t.clock.now() + (i + 1) * 86_400_000;
    const made: any[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await post(path, { effectiveAt: at(i), quantity: i + 2 });
      expect(r.status, `change ${i + 1}`).toBe(201);
      made.push(r.body);
    }
    const over = await post(path, { effectiveAt: at(10), quantity: 20 });
    expect(over.status).toBe(409);
    expect(over.body.error).toMatchObject({ code: "invalid_state", message: "a subscription can have at most 10 pending scheduled changes" });
    expect((await post(`${path}/${made[9].id}/cancel`, {})).status).toBe(200);
    expect((await post(path, { effectiveAt: at(10), quantity: 20 })).status).toBe(201);
    expect((await t.call("GET", `${path}?status=pending&limit=200`)).body.items).toHaveLength(10);
  });

  it("the limits table in docs/scheduled-changes.md lists every one of these limits with its error", () => {
    const doc = readFileSync(`${ROOT}docs/scheduled-changes.md`, "utf8");
    const table = doc.slice(doc.indexOf("### Limits of every field"));
    for (const c of CASES) {
      const row = table.split("\n").find((l) => l.startsWith(`| ${c.field} |`));
      expect(row, `docs row for ${c.field}`).toBeDefined();
      expect(row).toContain(`| ${c.limit} |`);
      expect(row).toContain(`${c.overStatus} \`${c.overMessage}\``);
    }
    expect(table).toContain("| Pending scheduled changes per subscription | 10 |");
  });
});
