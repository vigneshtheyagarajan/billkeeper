/**
 * The error body shape promised by docs/api.md: {"error": {"code": "...", "message": "...", "details": {}}}.
 * (The rest of src/api is slice 6; this file starts it because the bug below was found while testing idempotency keys.)
 */
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { createApp } from "../../src/api/server.js";
import { errorResponse } from "../../src/api/http.js";
import { NotFoundError, ValidationError } from "../../src/util/errors.js";
import { useBilling } from "../helpers/index.js";

const API_KEY = "test-api-key-0123456789";

async function get(path: string, auth = true): Promise<{ status: number; body: any }> {
  const t = useBilling();
  const { server } = createApp(t.billing, { apiKey: API_KEY });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers: auth ? { authorization: `Bearer ${API_KEY}` } : {} });
  return { status: res.status, body: await res.json() };
}

describe("error responses", () => {
  it("hide internals of unexpected errors behind one documented-shape body", () => {
    expect(errorResponse(new Error("SQLITE_CORRUPT at /var/lib/x.db"))).toEqual({ status: 500, body: { error: { code: "internal_error", message: "something went wrong on our side" } } });
  });

  it("use the error's HTTP status", () => {
    expect(errorResponse(new NotFoundError("customer", "cus_1")).status).toBe(404);
    expect(errorResponse(new ValidationError("bad")).status).toBe(400);
  });

  // BUG-20 (docs/testing.md): errorResponse wraps BillingError.toJSON(), which already returns {"error": {...}}, so every
  // deliberate error (400, 401, 404, 409) reaches clients as {"error": {"error": {...}}} and `body.error.code` is
  // undefined. Only the hand-built 405, 429 and 500 bodies have the documented shape.
  it("BUG-20: give deliberate errors the documented shape {error: {code, message, details}}", () => {
    expect(errorResponse(new NotFoundError("customer", "cus_1")).body).toEqual({
      error: { code: "not_found", message: "customer cus_1 does not exist", details: { kind: "customer", id: "cus_1" } },
    });
  });

  it("BUG-20: give a 404 over HTTP the documented shape", async () => {
    const r = await get("/v1/customers/cus_missing");
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe("not_found");
  });

  it("BUG-20: give a 401 over HTTP the documented shape", async () => {
    const r = await get("/v1/customers", false);
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("unauthorized");
  });
});
