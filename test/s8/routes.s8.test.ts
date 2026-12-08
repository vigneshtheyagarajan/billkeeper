/**
 * Slice 8, item 1: every route in the route table (src/api/routes.ts), eight ways each:
 *   right method; wrong method; no key; wrong key; no body; malformed JSON; an unknown field; a body of the wrong type
 *   (a JSON array and a JSON string).
 * The status and the error code are checked every time. Reads never look at a body, so for a GET the body cases send
 * one anyway (and the unknown field goes in the query string) and the answer must be the normal 200.
 *
 * Error codes are read with `errorOf`, which understands both error shapes; which shape each route uses is item 3
 * (error-shapes.s8.test.ts). `test/s8/routes.s8.ts` holds the route catalogue; the first test proves it matches the
 * live route table exactly, so a new route cannot be left out.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildRoutes } from "../../src/api/routes.js";
import { API_KEY, type TestBilling, errorOf, makeBilling, useBilling } from "../helpers/index.js";
import { type Api, startApiFor } from "./http.s8.js";
import { ROUTES, type RouteCase, World, routeKey, wrongMethod } from "./routes.s8.js";

type Case = "right method" | "wrong method" | "no key" | "wrong key" | "no body" | "malformed JSON" | "unknown field" | "wrong body type";

/** What each case must answer, from the route's body role. */
function expected(rc: RouteCase, c: Case): { status: number; code?: string } {
  const ok = { status: rc.ok };
  const invalid = { status: 400, code: "validation_failed" };
  switch (c) {
    case "right method":
      return ok;
    case "wrong method":
      return { status: 405, code: "method_not_allowed" };
    case "no key":
    case "wrong key":
      return { status: 401, code: "unauthorized" };
    case "no body":
      return rc.body === "required" ? invalid : ok;
    case "malformed JSON":
      return rc.body === "none" ? ok : invalid;
    case "unknown field":
      return rc.unknownField === "refused" ? invalid : ok;
    case "wrong body type":
      return rc.body === "required" || rc.body === "optional" ? invalid : ok;
  }
}

const CASES: Case[] = ["right method", "wrong method", "no key", "wrong key", "no body", "malformed JSON", "unknown field", "wrong body type"];

it("the catalogue has every route of the live route table exactly once, and nothing else", () => {
  const t = useBilling();
  const live = buildRoutes(t.billing, { apiKey: API_KEY }).map(routeKey);
  expect(new Set(live).size).toBe(live.length);
  expect(ROUTES.map(routeKey).sort()).toEqual([...live].sort());
  expect(live).toHaveLength(69);
});

for (const rc of ROUTES) {
  describe(routeKey(rc), () => {
    let t: TestBilling;
    let api: Api;
    let w: World;
    beforeAll(async () => {
      t = makeBilling();
      api = await startApiFor(t);
      w = new World(t);
    });
    afterAll(async () => {
      await api.close();
      t.close();
    });

    const send = async (c: Case) => {
      const call = await rc.prepare(w);
      const withUnknown = rc.body === "none" ? `${call.path}${call.path.includes("?") ? "&" : "?"}zzUnknown=1` : call.path;
      switch (c) {
        case "right method":
          return [await api.req(rc.method, call.path, { body: call.body })];
        case "wrong method":
          return [await api.req(wrongMethod(rc), call.path, { body: call.body })];
        case "no key":
          return [await api.req(rc.method, call.path, { body: call.body, key: null })];
        case "wrong key":
          return [await api.req(rc.method, call.path, { body: call.body, key: `${API_KEY}-not` })];
        case "no body":
          return [await api.req(rc.method, call.path)];
        case "malformed JSON":
          return [await api.req(rc.method, call.path, { body: '{"name": "unterminated' })];
        case "unknown field":
          return [await api.req(rc.method, withUnknown, { body: rc.body === "none" ? undefined : { ...((call.body as object) ?? {}), zzUnknown: 1 } })];
        case "wrong body type": {
          const second = await rc.prepare(w);
          return [await api.req(rc.method, call.path, { body: "[1, 2, 3]" }), await api.req(rc.method, second.path, { body: '"just text"' })];
        }
      }
    };

    for (const c of CASES) {
      const want = expected(rc, c);
      it(`${c}: ${want.status}${want.code ? ` ${want.code}` : ""}`, async () => {
        for (const r of await send(c)) {
          expect(r.status, r.text.slice(0, 300)).toBe(want.status);
          if (want.code) expect(errorOf(r.body).code).toBe(want.code);
          if (want.status < 300) {
            expect(r.headers["content-type"]).toBe(rc.contentType ?? "application/json; charset=utf-8");
            if (!rc.contentType) expect(r.body).not.toBeNull();
          }
        }
      });
    }
  });
}

describe("unknown fields on write routes (BUG-48)", () => {
  it("refuses them on every route that reads a body, naming the field (BUG-48 fixed; before, only the two PATCH routes did)", async () => {
    const t = useBilling();
    const api = await startApiFor(t);
    const c = t.customer();
    const p = t.plan();
    const a = await api.req("PATCH", `/v1/customers/${c.id}`, { body: { nmae: "Typo" } });
    const b = await api.req("PATCH", `/v1/plans/${p.id}`, { body: { nmae: "Typo" } });
    expect([a.status, b.status]).toEqual([400, 400]);
    expect(errorOf(a.body).message).toBe("nmae cannot be changed on a customer");
    expect(errorOf(b.body).message).toMatch(/^nmae cannot be changed on a plan/);
    // ...and the two GET routes that came with scheduled changes refuse an unknown query parameter the same way.
    const strictGets = ["GET /v1/subscriptions/:id/scheduled-changes", "GET /v1/reports/mrr-forecast"];
    expect(ROUTES.filter((r) => r.unknownField === "refused").map(routeKey).sort()).toEqual([...ROUTES.filter((r) => r.body === "required" || r.body === "optional").map(routeKey), ...strictGets].sort());
    expect(ROUTES.filter((r) => r.unknownField === "refused")).toHaveLength(24);
  });

  it("BUG-48 fixed: a misspelt field is refused with its name (before the fix, `amout` refunded all 10.00 and `quantiy` gave 1 seat)", async () => {
    const t = useBilling();
    const api = await startApiFor(t);
    const { invoice } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 1000 } } });
    const payment = t.store.listPaymentsForInvoice(invoice!.id)[0]!;
    const refund = await api.req("POST", "/v1/refunds", { body: { paymentId: payment.id, amout: 100 } });
    expect([refund.status, errorOf(refund.body).message]).toEqual([400, "amout is not a field of the request body; expected one of: paymentId, amount, reason, toBalance"]);
    expect(t.gateway.refunds).toEqual([]);
    const seats = t.plan({ pricing: { model: "per_unit", unitAmount: 1000 } });
    const sub = await api.req("POST", "/v1/subscriptions", { body: { customerId: t.customer().id, planId: seats.id, quantiy: 5 } });
    expect([sub.status, errorOf(sub.body).message]).toEqual([400, "quantiy is not a field of the request body; expected one of: customerId, planId, quantity, trialDays, couponCode, startAt, metadata"]);
  });

  it("BUG-48: a misspelt field in a refund is refused with 400, and nothing is refunded", async () => {
    const t = useBilling();
    const api = await startApiFor(t);
    const { invoice } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 1000 } } });
    const payment = t.store.listPaymentsForInvoice(invoice!.id)[0]!;
    const refund = await api.req("POST", "/v1/refunds", { body: { paymentId: payment.id, amout: 100 } });
    expect(refund.status).toBe(400);
    expect(t.gateway.refunds).toEqual([]);
  });

  it("BUG-48: a misspelt field in a new subscription is refused with 400, and nothing is charged", async () => {
    const t = useBilling();
    const api = await startApiFor(t);
    const seats = t.plan({ pricing: { model: "per_unit", unitAmount: 1000 } });
    const sub = await api.req("POST", "/v1/subscriptions", { body: { customerId: t.customer().id, planId: seats.id, quantiy: 5 } });
    expect(sub.status).toBe(400);
    expect(t.gateway.charges).toEqual([]);
  });
});
