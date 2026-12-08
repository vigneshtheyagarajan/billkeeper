/**
 * Slice 9, item 4: BUG-20 fixed. The final error shape (D56) is the one docs/api.md documents:
 *
 *   {"error": {"code": "<stable code>", "message": "<text for people>", "details": {...}}}
 *
 * `details` is there only when the error has some. It is the same for the errors Billkeeper throws on purpose (400,
 * 401, 404, 409) and for the answers the server builds itself (405, 429, 500); before the fix the first group came
 * wrapped twice, {"error": {"error": {...}}}. test/s8/error-shapes.s8.test.ts checks every route's failures.
 */
import { describe, expect, it } from "vitest";
import { errorResponse } from "../../src/api/http.js";
import { AuthError, ConflictError, NotFoundError, StateError, ValidationError } from "../../src/util/errors.js";
import { useBilling } from "../helpers/index.js";
import { startApi } from "../s8/http.s8.js";

describe("the error shape (D56)", () => {
  it.each([
    [new ValidationError("bad", { field: "x" }), 400, { code: "validation_failed", message: "bad", details: { field: "x" } }],
    [new ValidationError("bad"), 400, { code: "validation_failed", message: "bad" }],
    [new AuthError(), 401, { code: "unauthorized", message: "missing or invalid API key" }],
    [new NotFoundError("customer", "cus_1"), 404, { code: "not_found", message: "customer cus_1 does not exist", details: { kind: "customer", id: "cus_1" } }],
    [new ConflictError("taken"), 409, { code: "conflict", message: "taken" }],
    [new StateError("not now", { status: "paid" }), 409, { code: "invalid_state", message: "not now", details: { status: "paid" } }],
  ] as const)("%s answers %i with {error: {code, message[, details]}}", (e, status, inner) => {
    expect(errorResponse(e)).toEqual({ status, body: { error: inner } });
  });

  it("hides the cause of an unexpected error behind the same shape", () => {
    expect(errorResponse(new TypeError("SQLITE_CORRUPT at /var/lib/x.db"))).toEqual({ status: 500, body: { error: { code: "internal_error", message: "something went wrong on our side" } } });
  });

  it("over HTTP, every kind of failure has exactly the keys error.code, error.message and, when present, error.details", async () => {
    const t = useBilling();
    const api = await startApi(t, { rateLimitPerMinute: 0 });
    const c = t.customer();
    const answers = [
      await api.req("POST", "/v1/customers", { body: { email: "nope" } }), // 400
      await api.req("GET", "/v1/customers", { key: null }), // 401
      await api.req("GET", "/v1/customers/cus_missing"), // 404 with details
      await api.req("GET", "/v1/no-such-route"), // the router's 404
      await api.req("PUT", "/v1/customers"), // 405
      await api.req("DELETE", `/v1/customers/${c.id}`, { body: "{}", headers: { "content-type": "text/plain" } }), // 400 content type
      await api.req("POST", "/v1/coupons", { body: { code: "DUPE1", kind: "percent", percentOff: "5", duration: "once" } }),
      await api.req("POST", "/v1/coupons", { body: { code: "DUPE1", kind: "percent", percentOff: "5", duration: "once" } }), // 409
    ];
    expect(answers.map((a) => a.status)).toEqual([400, 401, 404, 404, 405, 400, 201, 409]);
    for (const a of answers.filter((x) => x.status >= 400)) {
      expect(Object.keys(a.body)).toEqual(["error"]);
      expect(Object.keys(a.body.error).filter((k) => k !== "details")).toEqual(["code", "message"]);
      expect(typeof a.body.error.code).toBe("string");
      expect(a.body.error.error).toBeUndefined(); // the old double wrapping
      expect(a.headers["content-type"]).toBe("application/json; charset=utf-8");
    }
    expect(answers[2]?.body).toEqual({ error: { code: "not_found", message: "customer cus_missing does not exist", details: { kind: "customer", id: "cus_missing" } } });
    expect(answers[4]?.body).toEqual({ error: { code: "method_not_allowed", message: "method not allowed" } });
  });
});
