import { Ajv } from "ajv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { matchRoute } from "../../src/api/http.js";
import { openApiPath } from "../../src/api/openapi.js";
import { at } from "../fixtures.js";
import { type Reply, type TestServer, startServer } from "./server.js";

/**
 * Contract test: real requests to every route, each real response checked against the OpenAPI schema the server
 * publishes for that route and status (JSON bodies with ajv, closed objects included; text bodies by content type).
 * A status the document does not list for the route is a mismatch too.
 */

let t: TestServer;
let doc: any;
const seen: Array<{ method: string; path: string; route: string; reply: Reply }> = [];
const mismatches: string[] = [];

beforeAll(async () => {
  t = await startServer();
  doc = await (await fetch(`${t.base}/openapi.json`)).json();
  await exercise();
});
afterAll(async () => {
  await t.close();
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> {
  const reply = await t.call(method, path, body, headers);
  const route = t.routes.find((r) => matchRoute(r, method, path.split("?")[0] as string));
  seen.push({ method, path, route: route ? `${route.method} ${route.pattern}` : `(no route) ${method} ${path}`, reply });
  return reply.body;
}

/** Every route, with data set up so each one also answers successfully at least once. */
async function exercise(): Promise<void> {
  const anna = await call("POST", "/v1/customers", { email: "anna@example.com", name: "Anna", country: "DE" });
  await call("POST", "/v1/customers", { name: "no email" });
  await call("GET", "/v1/customers?limit=1");
  await call("GET", `/v1/customers/${anna.id}`);
  await call("GET", "/v1/customers/cus_missing");
  await call("PATCH", `/v1/customers/${anna.id}`, { name: "Anna E." });
  await call("POST", "/v1/tax-rates", { name: "VAT", country: "DE", percent: "19" });
  await call("GET", "/v1/tax-rates");
  await call("PUT", "/v1/tax-config", { sellerCountry: "FR", reverseChargeCountries: [], rounding: "per_invoice" });
  await call("GET", "/v1/dunning-policy");
  await call("PUT", "/v1/dunning-policy", { retryDays: [1, 3] });
  const seats = await call("POST", "/v1/plans", { name: "Seats", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const tiers = await call("POST", "/v1/plans", {
    name: "Tiered", currency: "EUR", interval: { unit: "month", count: 1 },
    pricing: { model: "tiered_graduated", tiers: [{ upTo: 10, unitAmount: 100 }, { upTo: null, unitAmount: 50, flatAmount: 200 }] },
    usage: { meter: "calls", aggregation: "max", includedUnits: 5, pricing: { model: "package", packageSize: 100, packageAmount: 900 } }, trialDays: 7,
  });
  const yearly = await call("POST", "/v1/plans", { name: "Yearly", currency: "EUR", interval: { unit: "year", count: 1 }, pricing: { model: "tiered_volume", tiers: [{ upTo: null, unitAmount: 10000 }] } });
  await call("GET", "/v1/plans?active=true");
  await call("GET", `/v1/plans/${tiers.id}`);
  await call("PATCH", `/v1/plans/${tiers.id}`, { name: "Tiered EUR" });
  await call("POST", "/v1/coupons", { code: "SAVE20", kind: "percent", percentOff: "20", duration: "repeating", durationInvoices: 3, appliesToPlans: [seats.id], maxRedemptions: 50, expiresAt: "2030-01-01T00:00:00Z" });
  const old = await call("POST", "/v1/coupons", { code: "OLD", kind: "fixed", amountOff: 100, currency: "EUR", duration: "once" });
  await call("GET", "/v1/coupons");
  await call("GET", `/v1/coupons/${old.id}`);
  await call("PATCH", `/v1/coupons/${old.id}`, { active: false });
  const sub = (await call("POST", "/v1/subscriptions", { customerId: anna.id, planId: seats.id, quantity: 2, couponCode: "SAVE20", metadata: { team: "core" } })).subscription;
  const trial = (await call("POST", "/v1/subscriptions", { customerId: anna.id, planId: tiers.id })).subscription;
  await call("GET", "/v1/subscriptions?status=active");
  await call("GET", `/v1/subscriptions/${sub.id}`);
  await call("GET", `/v1/customers/${anna.id}/subscriptions`);
  await call("POST", `/v1/subscriptions/${trial.id}/usage`, { meter: "calls", quantity: 250, idempotencyKey: "u-1" });
  await call("POST", `/v1/subscriptions/${trial.id}/usage`, { meter: "calls", quantity: 250, idempotencyKey: "u-1" });
  // Scheduled changes: every route, every kind, and the errors.
  const c1 = await call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes`, { atPeriodEnd: true, planId: yearly.id });
  const c2 = await call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes`, { effectiveAt: "2025-02-14T09:00:00Z", quantity: 3, removeCoupon: true, prorationBehavior: "none" });
  await call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes`, { effectiveAt: at(2025, 2, 20), couponCode: "SAVE20" });
  await call("POST", `/v1/subscriptions/${trial.id}/scheduled-changes`, { atPeriodEnd: true, cancel: true, reason: "trying it out", creditUnused: false });
  await call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes`, { atPeriodEnd: true, quantity: 0 });
  await call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes`, { effectiveAt: at(2025, 2, 14), quantity: 5 });
  await call("GET", `/v1/subscriptions/${sub.id}/scheduled-changes?limit=2`);
  await call("GET", `/v1/subscriptions/${sub.id}/scheduled-changes?status=pending&kind=plan,cancel&from=2025-02-01T00:00:00Z`);
  await call("GET", `/v1/subscriptions/${sub.id}/scheduled-changes?kind=everything`);
  await call("GET", `/v1/subscriptions/${sub.id}/scheduled-changes/${c1.id}`);
  await call("GET", `/v1/subscriptions/${sub.id}/scheduled-changes/sch_0000000000000000`);
  await call("GET", `/v1/subscriptions/${sub.id}/upcoming-invoice`);
  await call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes/${c2.id}/cancel`);
  await call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes/${c2.id}/cancel`);
  t.clock.set(at(2025, 2, 10));
  await call("PATCH", `/v1/subscriptions/${sub.id}`, { quantity: 4 });
  await call("GET", `/v1/subscriptions/${sub.id}/invoices`);
  await call("POST", `/v1/subscriptions/${trial.id}/pause`, { resumesAt: "2025-03-01T09:00:00Z" });
  await call("POST", `/v1/subscriptions/${trial.id}/resume`);
  await call("POST", `/v1/subscriptions/${sub.id}/cancel`, { atPeriodEnd: true });
  await call("POST", `/v1/subscriptions/${sub.id}/undo-cancel`);
  const invoices = await call("GET", "/v1/invoices?limit=50");
  const paid = invoices.items.find((i: any) => i.status === "paid");
  await call("GET", `/v1/invoices/${paid.id}`);
  await call("GET", `/v1/invoices/${paid.id}/render`);
  await call("GET", `/v1/invoices/${paid.id}/render?format=html`);
  const payments = await call("GET", `/v1/invoices/${paid.id}/payments`);
  await call("POST", `/v1/invoices/${paid.id}/pay`);
  await call("POST", "/v1/refunds", { paymentId: payments.items[0].id, amount: 50, toBalance: true, reason: "goodwill" });
  const bob = await call("POST", "/v1/customers", { email: "bob@example.com", name: "Bob" });
  t.gateway.decline(bob.id, "insufficient_funds");
  const b1 = await call("POST", "/v1/subscriptions", { customerId: bob.id, planId: seats.id });
  const b2 = await call("POST", "/v1/subscriptions", { customerId: bob.id, planId: seats.id });
  const b3 = await call("POST", "/v1/subscriptions", { customerId: bob.id, planId: seats.id });
  await call("POST", `/v1/invoices/${b1.invoice.id}/mark-paid`, { reference: "wire-1" });
  await call("POST", `/v1/invoices/${b2.invoice.id}/void`);
  await call("POST", `/v1/invoices/${b3.invoice.id}/uncollectible`);
  await call("GET", `/v1/customers/${anna.id}/credit-notes`);
  await call("GET", `/v1/customers/${anna.id}/balance`);
  await call("POST", `/v1/customers/${anna.id}/balance`, { amount: 125, reason: "goodwill" });
  await call("GET", `/v1/customers/${anna.id}/invoices?status=paid`);
  await call("GET", `/v1/customers/${anna.id}/statement?from=2025-01-01T00:00:00Z`);
  await call("GET", "/v1/exports/invoices.csv");
  t.clock.set(at(2025, 3, 5));
  await call("POST", "/v1/run");
  await call("GET", "/v1/reports/overview");
  await call("GET", "/v1/reports/mrr");
  await call("GET", "/v1/reports/mrr-forecast?months=3");
  await call("GET", "/v1/reports/mrr-forecast?months=25");
  await call("GET", "/v1/reports/aging");
  await call("GET", "/v1/reports/revenue?from=2025-01-01T00:00:00Z");
  await call("GET", "/v1/reports/integrity");
  await call("GET", "/metrics");
  const catalog = await call("GET", "/v1/catalog");
  await call("POST", "/v1/catalog", catalog);
  await call("GET", "/v1/currencies");
  await call("GET", "/v1/search/customers?q=an");
  await call("GET", "/v1/search/invoices?status=paid&minTotal=1&overdue=true");
  await call("GET", "/v1/events?limit=500");
  const hook = await call("POST", "/v1/webhooks", { url: "https://example.com/hooks", events: ["invoice.paid"] });
  await call("GET", "/v1/webhooks");
  await call("PATCH", `/v1/webhooks/${hook.id}`, { active: false });
  await call("GET", `/v1/webhooks/${hook.id}/deliveries`);
  await call("POST", "/v1/webhooks/dispatch");
  await call("DELETE", `/v1/webhooks/${hook.id}`);
  const carl = await call("POST", "/v1/customers", { email: "carl@example.com", name: "Carl" });
  await call("DELETE", `/v1/customers/${carl.id}`);
  await call("PUT", "/v1/customers");
  await call("GET", "/v1/nope");
  await call("GET", "/v1/customers", undefined, { authorization: "" });
}

function validatorFor(schema: object) {
  const ajv = new Ajv({ strict: false, allErrors: true });
  return ajv.compile({ ...schema, components: doc.components });
}

describe("every real response matches the OpenAPI document", () => {
  it("checks each response against the schema for its route and status", () => {
    for (const s of seen) {
      const where = `${s.method} ${s.path} -> ${s.reply.status}`;
      const route = t.routes.find((r) => `${r.method} ${r.pattern}` === s.route);
      const op = route ? doc.paths[openApiPath(route)]?.[route.method.toLowerCase()] : undefined;
      const res = op?.responses[String(s.reply.status)];
      if (!res) {
        // Unknown routes and methods are not in the document; their errors must still have the Error shape.
        if (!route && s.reply.status >= 400) {
          const ok = validatorFor({ $ref: "#/components/schemas/Error" });
          if (!ok(s.reply.body)) mismatches.push(`${where}: ${JSON.stringify(ok.errors)}`);
          continue;
        }
        mismatches.push(`${where}: status not documented for ${s.route}`);
        continue;
      }
      const type = (s.reply.headers.get("content-type") ?? "").split(";")[0];
      const documented = Object.keys(res.content);
      const match = documented.find((c) => c.split(";")[0] === type);
      if (!match) {
        mismatches.push(`${where}: content type ${type}, documented ${documented.join(", ")}`);
        continue;
      }
      if (type !== "application/json") continue;
      const validate = validatorFor(res.content[match].schema);
      if (!validate(s.reply.body)) mismatches.push(`${where}: ${JSON.stringify(validate.errors?.slice(0, 3))}`);
    }
    expect(mismatches).toEqual([]);
  });

  it("reached every route with at least one successful response", () => {
    const ok = new Set(seen.filter((s) => s.reply.status < 400).map((s) => s.route));
    expect(t.routes.map((r) => `${r.method} ${r.pattern}`).filter((r) => !ok.has(r))).toEqual([]);
    expect(seen.length).toBeGreaterThan(90);
  });
});
