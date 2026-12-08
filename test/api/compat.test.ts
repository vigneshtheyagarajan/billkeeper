import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

/**
 * Every existing route must answer exactly as it did before the scheduled-changes API was added.
 *
 * `UPDATE_GOLDEN=1 npx vitest run test/api/compat.test.ts` recorded test/api/golden/responses.json from the code as it
 * was before that work (random ids made deterministic, so ids, list orders and secrets repeat exactly). Without the
 * variable, the same sequence of real HTTP requests runs against the current code and is compared with that file:
 * - successful responses must be identical: status, content type, replay headers and body;
 * - errors must keep everything they had (the old body is kept at body.error.error) and may only add the documented
 *   body.error.code / .message / .details (see docs/api.md, "Errors");
 * Re-recorded after the bug-fix branch was merged in (BUG-20 error shape, BUG-21/22/29 credits, BUG-49 masked secrets, BUG-57
 * states): every difference from the 0.1.0 recording is one of those fixes or an id that moved because of them.
 * - /openapi.json is exempt (it describes the API, so it grows with it), but every old path and method must remain.
 */

let counter = 0;
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    // Deterministic and never repeating: SHA-256 of a counter, as many bytes as asked for.
    randomBytes: (n: number) => {
      const chunks: Buffer[] = [];
      for (let k = 0; chunks.length * 32 < n; k++) chunks.push(actual.createHash("sha256").update(`${counter}:${k}`).digest());
      counter += 1;
      return Buffer.concat(chunks).subarray(0, n);
    },
  };
});

const { Billing } = await import("../../src/billing/engine.js");
const { FakeGateway } = await import("../../src/gateway/fake.js");
const { Store } = await import("../../src/storage/store.js");
const { ManualClock } = await import("../../src/util/clock.js");
const { createApp } = await import("../../src/api/server.js");

const GOLDEN = new URL("./golden/responses.json", import.meta.url);
const KEY = "compat-test-key-0123456789";

export interface Recorded {
  readonly step: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly contentType: string;
  readonly replay: string | null;
  readonly body: unknown;
}

async function sequence(): Promise<Recorded[]> {
  counter = 0;
  const clock = new ManualClock("2025-01-31T09:00:00Z");
  const gateway = new FakeGateway();
  const billing = new Billing(Store.open(), gateway, clock);
  const { server } = createApp(billing, { apiKey: KEY, rateLimitPerMinute: 0 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const out: Recorded[] = [];
  const call = async (step: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> => {
    const init: RequestInit = { method, headers: { authorization: `Bearer ${KEY}`, ...headers } };
    if (body !== undefined) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
      (init.headers as Record<string, string>)["content-type"] ??= "application/json";
    }
    const r = await fetch(base + path, init);
    const text = await r.text();
    const contentType = r.headers.get("content-type") ?? "";
    const parsed = contentType.includes("json") && text !== "" ? JSON.parse(text) : text;
    out.push({ step, method, path, status: r.status, contentType, replay: r.headers.get("idempotent-replay"), body: parsed });
    return parsed;
  };
  try {
    await call("health", "GET", "/healthz");
    await call("openapi", "GET", "/openapi.json");
    await call("no key", "GET", "/v1/customers", undefined, { authorization: "" });
    await call("wrong key", "GET", "/v1/customers", undefined, { authorization: "Bearer not-the-right-key-000" });
    const anna = await call("create customer", "POST", "/v1/customers", { email: "anna@example.com", name: "Anna", country: "DE" });
    await call("bad json", "POST", "/v1/customers", "{not json", {});
    await call("wrong content type", "POST", "/v1/customers", "email=x", { "content-type": "application/x-www-form-urlencoded" });
    await call("duplicate email", "POST", "/v1/customers", { email: "anna@example.com", name: "Anna again" });
    await call("validation", "POST", "/v1/customers", { name: "No email" });
    await call("list customers", "GET", "/v1/customers");
    await call("get customer", "GET", `/v1/customers/${anna.id}`);
    await call("missing customer", "GET", "/v1/customers/cus_missing");
    await call("patch customer", "PATCH", `/v1/customers/${anna.id}`, { name: "Anna Example" });
    const basic = await call("create plan", "POST", "/v1/plans", { name: "Basic", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 2999 } });
    const seats = await call("create plan per seat", "POST", "/v1/plans", { name: "Seats", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
    const metered = await call("create metered plan", "POST", "/v1/plans", {
      name: "Metered", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 500 },
      usage: { meter: "calls", aggregation: "sum", includedUnits: 10, pricing: { model: "per_unit", unitAmount: 2 } },
    });
    await call("bad plan", "POST", "/v1/plans", { name: "Bad" });
    await call("list plans", "GET", "/v1/plans");
    await call("get plan", "GET", `/v1/plans/${basic.id}`);
    await call("patch plan", "PATCH", `/v1/plans/${basic.id}`, { name: "Basic EUR" });
    await call("create coupon", "POST", "/v1/coupons", { code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
    const old = await call("create coupon 2", "POST", "/v1/coupons", { code: "OLDONE", kind: "fixed", amountOff: 100, currency: "EUR", duration: "once" });
    await call("list coupons", "GET", "/v1/coupons");
    await call("get coupon", "GET", `/v1/coupons/${old.id}`);
    await call("deactivate coupon", "PATCH", `/v1/coupons/${old.id}`, { active: false });
    await call("reactivate coupon refused", "PATCH", `/v1/coupons/${old.id}`, { active: true });
    await call("create tax rate", "POST", "/v1/tax-rates", { name: "VAT", country: "DE", percent: "19" });
    await call("list tax rates", "GET", "/v1/tax-rates");
    await call("tax config", "PUT", "/v1/tax-config", { sellerCountry: "FR", reverseChargeCountries: [], rounding: "per_invoice" });
    await call("get dunning", "GET", "/v1/dunning-policy");
    await call("put dunning", "PUT", "/v1/dunning-policy", { retryDays: [1, 3], finalAction: "mark_unpaid" });
    const sub = await call("create subscription", "POST", "/v1/subscriptions", { customerId: anna.id, planId: seats.id, quantity: 2, couponCode: "SAVE20" });
    const msub = await call("create metered subscription", "POST", "/v1/subscriptions", { customerId: anna.id, planId: metered.id });
    await call("unknown plan", "POST", "/v1/subscriptions", { customerId: anna.id, planId: "plan_missing" });
    await call("list subscriptions", "GET", "/v1/subscriptions");
    await call("get subscription", "GET", `/v1/subscriptions/${sub.subscription.id}`);
    await call("customer subscriptions", "GET", `/v1/customers/${anna.id}/subscriptions`);
    await call("usage", "POST", `/v1/subscriptions/${msub.subscription.id}/usage`, { meter: "calls", quantity: 40, idempotencyKey: "batch-1" });
    await call("usage again", "POST", `/v1/subscriptions/${msub.subscription.id}/usage`, { meter: "calls", quantity: 40, idempotencyKey: "batch-1" });
    clock.set("2025-02-14T09:00:00Z");
    await call("change quantity", "PATCH", `/v1/subscriptions/${sub.subscription.id}`, { quantity: 3 });
    await call("nothing to change", "PATCH", `/v1/subscriptions/${sub.subscription.id}`, { quantity: 3 });
    await call("upcoming invoice", "GET", `/v1/subscriptions/${sub.subscription.id}/upcoming-invoice`);
    await call("subscription invoices", "GET", `/v1/subscriptions/${sub.subscription.id}/invoices`);
    await call("pause", "POST", `/v1/subscriptions/${msub.subscription.id}/pause`, { resumesAt: "2025-03-01T09:00:00Z" });
    await call("resume", "POST", `/v1/subscriptions/${msub.subscription.id}/resume`);
    await call("resume again refused", "POST", `/v1/subscriptions/${msub.subscription.id}/resume`);
    await call("cancel at period end", "POST", `/v1/subscriptions/${sub.subscription.id}/cancel`, { atPeriodEnd: true, reason: "too expensive" });
    await call("undo cancel", "POST", `/v1/subscriptions/${sub.subscription.id}/undo-cancel`);
    const invoices = await call("list invoices", "GET", "/v1/invoices");
    const first = invoices.items.find((i: any) => i.subscriptionId === sub.subscription.id);
    await call("get invoice", "GET", `/v1/invoices/${first.id}`);
    await call("render text", "GET", `/v1/invoices/${first.id}/render`);
    await call("render html", "GET", `/v1/invoices/${first.id}/render?format=html`);
    await call("render bad format", "GET", `/v1/invoices/${first.id}/render?format=pdf`);
    const payments = await call("invoice payments", "GET", `/v1/invoices/${first.id}/payments`);
    await call("pay a paid invoice", "POST", `/v1/invoices/${first.id}/pay`);
    await call("refund", "POST", "/v1/refunds", { paymentId: payments.items[0].id, amount: 100, reason: "goodwill" });
    await call("refund too much", "POST", "/v1/refunds", { paymentId: payments.items[0].id, amount: 999_999 });
    // Three open invoices: a declined card, then one is paid by hand, one voided, one written off.
    gateway.decline(anna.id, "insufficient_funds");
    const bob = await call("create customer 2", "POST", "/v1/customers", { email: "bob@example.com", name: "Bob", country: "DE" });
    gateway.decline(bob.id, "insufficient_funds");
    const b1 = await call("declined subscription 1", "POST", "/v1/subscriptions", { customerId: bob.id, planId: basic.id });
    const b2 = await call("declined subscription 2", "POST", "/v1/subscriptions", { customerId: bob.id, planId: basic.id });
    const b3 = await call("declined subscription 3", "POST", "/v1/subscriptions", { customerId: bob.id, planId: basic.id });
    await call("mark paid", "POST", `/v1/invoices/${b1.invoice.id}/mark-paid`, { reference: "wire-42" });
    await call("void", "POST", `/v1/invoices/${b2.invoice.id}/void`);
    await call("uncollectible", "POST", `/v1/invoices/${b3.invoice.id}/uncollectible`);
    await call("void a paid invoice", "POST", `/v1/invoices/${b1.invoice.id}/void`);
    await call("credit notes", "GET", `/v1/customers/${anna.id}/credit-notes`);
    await call("balance", "GET", `/v1/customers/${anna.id}/balance`);
    await call("adjust balance", "POST", `/v1/customers/${anna.id}/balance`, { amount: 250, reason: "goodwill" });
    await call("customer invoices", "GET", `/v1/customers/${anna.id}/invoices`);
    await call("statement", "GET", `/v1/customers/${anna.id}/statement`);
    await call("csv export", "GET", "/v1/exports/invoices.csv");
    gateway.accept(anna.id);
    clock.set("2025-03-05T09:00:00Z");
    await call("run", "POST", "/v1/run");
    await call("overview", "GET", "/v1/reports/overview");
    await call("mrr", "GET", "/v1/reports/mrr");
    await call("aging", "GET", "/v1/reports/aging");
    await call("revenue", "GET", "/v1/reports/revenue?from=2025-01-01T00:00:00Z&to=2025-04-01T00:00:00Z");
    await call("integrity", "GET", "/v1/reports/integrity");
    await call("metrics", "GET", "/metrics");
    const catalog = await call("export catalog", "GET", "/v1/catalog");
    await call("import catalog", "POST", "/v1/catalog", catalog);
    await call("currencies", "GET", "/v1/currencies");
    await call("search customers", "GET", "/v1/search/customers?q=anna");
    await call("search invoices", "GET", "/v1/search/invoices?status=paid");
    await call("events", "GET", "/v1/events?after=0&limit=500");
    const hook = await call("create webhook", "POST", "/v1/webhooks", { url: "https://example.com/hooks", events: ["coupon.deactivated"] });
    await call("private webhook refused", "POST", "/v1/webhooks", { url: "http://localhost/hooks" });
    await call("list webhooks", "GET", "/v1/webhooks");
    await call("pause webhook", "PATCH", `/v1/webhooks/${hook.id}`, { active: false });
    await call("deliveries", "GET", `/v1/webhooks/${hook.id}/deliveries`);
    await call("dispatch", "POST", "/v1/webhooks/dispatch");
    await call("delete webhook", "DELETE", `/v1/webhooks/${hook.id}`);
    await call("delete webhook again", "DELETE", `/v1/webhooks/${hook.id}`);
    const carl = await call("idempotent create", "POST", "/v1/customers", { email: "carl@example.com", name: "Carl" }, { "idempotency-key": "create-carl-0001" });
    await call("idempotent replay", "POST", "/v1/customers", { email: "carl@example.com", name: "Carl" }, { "idempotency-key": "create-carl-0001" });
    await call("idempotency key reused", "POST", "/v1/customers", { email: "other@example.com", name: "Other" }, { "idempotency-key": "create-carl-0001" });
    await call("idempotency key too short", "POST", "/v1/customers", { email: "short@example.com", name: "Short" }, { "idempotency-key": "short" });
    await call("delete customer", "DELETE", `/v1/customers/${carl.id}`);
    await call("delete customer with subscriptions", "DELETE", `/v1/customers/${anna.id}`);
    await call("method not allowed", "PUT", "/v1/customers");
    await call("unknown route", "GET", "/v1/nope");
    await call("bad limit", "GET", "/v1/customers?limit=0");
    await call("cancel now", "POST", `/v1/subscriptions/${sub.subscription.id}/cancel`, { atPeriodEnd: false, creditUnused: true });
  } finally {
    server.close();
    billing.store.close();
  }
  return out;
}

/** The error body as it was before 0.2: { error: { error: { code, message, details? } } } for Billkeeper errors. */
function errorOf(body: any): { code: string; message: string; details?: unknown } | undefined {
  return body?.error?.error ?? body?.error;
}

describe("existing routes answer exactly as before", () => {
  it("matches the recorded responses", async () => {
    const now = await sequence();
    if (process.env["UPDATE_GOLDEN"]) {
      mkdirSync(new URL("./golden/", import.meta.url), { recursive: true });
      writeFileSync(GOLDEN, JSON.stringify(now, null, 1) + "\n");
      return;
    }
    expect(existsSync(GOLDEN), "run with UPDATE_GOLDEN=1 once, on the code before the change").toBe(true);
    const before = JSON.parse(readFileSync(GOLDEN, "utf8")) as Recorded[];
    expect(now.map((r) => `${r.step}: ${r.method} ${r.path}`)).toEqual(before.map((r) => `${r.step}: ${r.method} ${r.path}`));
    let errors = 0;
    for (const [i, was] of before.entries()) {
      const is = now[i] as Recorded;
      const where = `${was.step} (${was.method} ${was.path})`;
      expect({ status: is.status, contentType: is.contentType, replay: is.replay }, where).toEqual({ status: was.status, contentType: was.contentType, replay: was.replay });
      if (was.path === "/openapi.json") {
        const oldPaths = (was.body as any).paths as Record<string, Record<string, unknown>>;
        const newPaths = (is.body as any).paths as Record<string, Record<string, unknown>>;
        for (const [p, ops] of Object.entries(oldPaths)) for (const m of Object.keys(ops)) expect(newPaths[p]?.[m], `${m} ${p} is still documented`).toBeDefined();
        continue;
      }
      if (was.status < 400) {
        expect(is.body, where).toEqual(was.body);
        continue;
      }
      errors += 1;
      const old = errorOf(was.body);
      expect(old, `${where}: the old error body`).toBeDefined();
      const nested = (was.body as any).error?.error !== undefined;
      // Everything the old body had is still there, at the same place...
      if (nested) expect((is.body as any).error.error, where).toEqual(old);
      else expect((is.body as any).error, where).toMatchObject(old as object);
      // ...and the documented shape is there too.
      expect((is.body as any).error, where).toMatchObject({ code: old!.code, message: old!.message });
    }
    expect(errors).toBeGreaterThan(15);
  });
});
