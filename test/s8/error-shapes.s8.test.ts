/**
 * Slice 8, item 3: the error body of every route that can fail, and which of the two shapes it has.
 *
 *   documented ("new"):  {"error": {"code": "...", "message": "...", "details": {...}}}      docs/api.md
 *   nested ("old"):      {"error": {"error": {"code": "...", "message": "...", ...}}}      BUG-20
 *
 * BUG-20 is fixed (slice 9, D56): every failure of every route now has the documented shape, the errors Billkeeper
 * throws on purpose (400, 401, 404 and 409, including the router's own 404 and the idempotency 409) as well as the
 * three answers the server builds by hand (405, 429, 500). Before the fix the first group was nested. Every route can
 * fail with 401, 405 and 429; the others are triggered where the route can produce them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_KEY, errorOf, useBilling } from "../helpers/index.js";
import { type Reply, startApi } from "./http.s8.js";
import { ROUTES, type RouteCase, World, routeKey, wrongMethod } from "./routes.s8.js";

type Shape = "nested" | "documented";

function shapeOf(body: any): Shape | "other" {
  if (!body || typeof body !== "object" || Object.keys(body).join() !== "error") return "other";
  const inner = body.error;
  if (inner && typeof inner === "object" && Object.keys(inner).join() === "error" && typeof inner.error?.code === "string") return "nested";
  if (inner && typeof inner.code === "string" && typeof inner.message === "string") return "documented";
  return "other";
}

/** The shape every status must have today. */
const SHAPE_BY_STATUS: Record<number, Shape> = { 400: "documented", 401: "documented", 404: "documented", 409: "documented", 405: "documented", 429: "documented", 500: "documented" };

/** A query that makes a GET route answer 400, for the GET routes that read their query. */
const BAD_QUERY: Record<string, string> = {
  "GET /v1/customers": "?limit=0",
  "GET /v1/subscriptions": "?limit=0",
  "GET /v1/invoices": "?limit=0",
  "GET /v1/events": "?limit=0",
  "GET /v1/webhooks/:id/deliveries": "?limit=0",
  "GET /v1/search/invoices": "?from=yesterday",
  "GET /v1/reports/revenue": "?from=yesterday",
  "GET /v1/exports/invoices.csv": "?from=yesterday",
  "GET /v1/customers/:id/statement": "?from=yesterday",
  "GET /v1/invoices/:id/render": "?format=pdf",
};

/** Routes whose :id is never looked up, so an unknown id is not a 404. */
const NO_404 = new Set(["GET /v1/webhooks/:id/deliveries"]);

afterEach(() => {
  vi.useRealTimers();
});

async function failuresOf(rc: RouteCase): Promise<Array<{ status: number; reply: Reply; how: string }>> {
  const t = useBilling();
  const api = await startApi(t);
  const w = new World(t);
  const out: Array<{ status: number; reply: Reply; how: string }> = [];
  const add = (how: string, reply: Reply) => out.push({ status: reply.status, reply, how });
  const call = await rc.prepare(w);
  add("no key", await api.req(rc.method, call.path, { body: call.body, key: null }));
  add("wrong method", await api.req(wrongMethod(rc), call.path, { body: call.body }));
  if (rc.body === "required" || rc.body === "optional") add("body of the wrong type", await api.req(rc.method, call.path, { body: "[]" }));
  const bad = BAD_QUERY[routeKey(rc)];
  if (bad) add("bad query", await api.req(rc.method, call.path.replace(/\?.*$/, "") + bad));
  if (routeKey(rc) === "GET /v1/search/customers") add("one-letter search", await api.req("GET", "/v1/search/customers?q=a"));
  if (rc.pattern.includes(":id") && !NO_404.has(routeKey(rc))) {
    add("unknown id", await api.req(rc.method, call.path.replace(/^(\/v1\/[\w-]+\/)[^/?]+/, "$1zz_unknown_id"), { body: call.body }));
  }
  if (rc.method !== "GET") {
    const key = `shape-key-${Math.random()}`;
    await api.req("POST", "/v1/customers", { body: { email: `shape-${Math.random()}@example.test`, name: "S" }, headers: { "idempotency-key": key } });
    add("idempotency key of another request", await api.req(rc.method, call.path, { body: call.body, headers: { "idempotency-key": key } }));
  }
  return out;
}

describe("every route's failures have the shape their status dictates", () => {
  for (const rc of ROUTES) {
    it(`${routeKey(rc)}`, async () => {
      const failures = await failuresOf(rc);
      for (const f of failures) {
        expect(f.status, `${f.how}: ${f.reply.text}`).toBeGreaterThanOrEqual(400);
        expect(shapeOf(f.reply.body), `${f.how} (${f.status})`).toBe(SHAPE_BY_STATUS[f.status]);
        expect(f.reply.headers["content-type"]).toBe("application/json; charset=utf-8");
      }
      // At least a 401 and a 405 everywhere.
      expect(failures.map((f) => f.status)).toEqual(expect.arrayContaining([401, 405]));
    });
  }
});

describe("the list: which failure has which shape", () => {
  it("documented for every status on every route (BUG-20 fixed; 400, 401, 404 and 409 used to be nested)", async () => {
    const seen: Record<string, Set<number>> = {};
    for (const rc of ROUTES) {
      for (const f of await failuresOf(rc)) (seen[`${shapeOf(f.reply.body)}`] ??= new Set()).add(f.status);
    }
    expect(seen["nested"]).toBeUndefined();
    expect([...(seen["documented"] ?? [])].sort()).toEqual([400, 401, 404, 405, 409]);
    expect(seen["other"]).toBeUndefined();
  });

  it("a path no route knows is a documented 404, and /healthz and /openapi.json never fail", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const r = await api.req("GET", "/v1/nothing-here");
    expect(r.status).toBe(404);
    expect(shapeOf(r.body)).toBe("documented");
    expect(errorOf(r.body)).toEqual({ code: "not_found", message: "route GET /v1/nothing-here does not exist", details: { kind: "route", id: "GET /v1/nothing-here" } });
    for (const m of ["GET", "POST", "DELETE"]) {
      expect((await api.req(m, "/healthz", { key: null })).status).toBe(200);
      expect((await api.req(m, "/openapi.json", { key: null })).status).toBe(200);
    }
  });

  it("429 (rate limited) has the documented shape and a retry-after, on every route", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-01-15T09:30:10Z") }); // one fixed minute window
    const t = useBilling();
    const api = await startApi(t, { rateLimitPerMinute: 1 });
    const w = new World(t);
    expect((await api.req("GET", "/v1/currencies")).status).toBe(200); // the minute's only allowed request
    for (const rc of ROUTES) {
      const call = await rc.prepare(w);
      const r = await api.req(rc.method, call.path, { body: call.body });
      expect(r.status, routeKey(rc)).toBe(429);
      expect(r.body).toEqual({ error: { code: "rate_limited", message: "too many requests" } });
      expect(r.headers["retry-after"]).toBe("60");
    }
    // Requests without a valid key are refused before they are counted: still a 401 (documented shape).
    const unauth = await api.req("GET", "/v1/currencies", { key: `${API_KEY}x` });
    expect([unauth.status, shapeOf(unauth.body)]).toEqual([401, "documented"]);
  });

  it("500 has the documented shape and says nothing of the cause (POST /v1/catalog with a rate the database refuses)", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await api.req("POST", "/v1/catalog", { body: { version: 1, plans: [], taxRates: [{ name: "Nowhere", percentPpm: 1000, active: true }] } });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: { code: "internal_error", message: "something went wrong on our side" } });
    // The cause goes to the server's log, under the request id the client got back.
    expect(logged).toHaveBeenCalledWith(`[${r.headers["x-request-id"]}]`, expect.any(TypeError));
  });

  it("409 from the business rules has the documented shape too (paying twice, deleting a customer with a live subscription, turning a coupon back on)", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const w = new World(t);
    const inv = await w.open();
    await api.req("POST", `/v1/invoices/${inv.id}/mark-paid`, { body: { reference: "wire" } });
    const { customer } = await w.active();
    const coupon = w.coupon();
    for (const r of [
      await api.req("POST", `/v1/invoices/${inv.id}/mark-paid`, { body: { reference: "wire" } }),
      await api.req("DELETE", `/v1/customers/${customer.id}`),
      await api.req("PATCH", `/v1/coupons/${coupon.id}`, { body: { active: true } }),
    ]) {
      expect(r.status).toBe(409);
      expect(shapeOf(r.body)).toBe("documented");
      expect(errorOf(r.body).code).toBe("invalid_state");
    }
  });

  it("BUG-57 fixed: voiding or writing off a paid invoice is a 409 invalid_state in the documented shape, with its status", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const w = new World(t);
    const inv = await w.open();
    await api.req("POST", `/v1/invoices/${inv.id}/mark-paid`, { body: { reference: "wire 1" } });
    for (const action of ["void", "uncollectible"]) {
      const r = await api.req("POST", `/v1/invoices/${inv.id}/${action}`);
      expect([r.status, shapeOf(r.body), errorOf(r.body).code], action).toEqual([409, "documented", "invalid_state"]);
      expect((errorOf(r.body) as { details?: unknown }).details, action).toEqual({ status: "paid" });
    }
  });

  it("BUG-57: voiding or writing off an invoice that is not open is a 409 invalid_state, like paying one twice", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const w = new World(t);
    const inv = await w.open();
    await api.req("POST", `/v1/invoices/${inv.id}/void`);
    for (const action of ["void", "uncollectible"]) {
      const r = await api.req("POST", `/v1/invoices/${inv.id}/${action}`);
      expect([r.status, errorOf(r.body).code], action).toEqual([409, "invalid_state"]);
    }
  });
});
