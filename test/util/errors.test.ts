/**
 * src/util/errors.ts: every error Billkeeper throws on purpose has a stable code and HTTP status, and serializes to the
 * documented shape {"error": {"code", "message", "details"}} (docs/api.md).
 */
import { describe, expect, it } from "vitest";
import {
  AuthError,
  BillingError,
  ConflictError,
  GatewayError,
  NotFoundError,
  StateError,
  ValidationError,
  isBillingError,
} from "../../src/util/errors.js";

describe("error classes", () => {
  it.each([
    [new ValidationError("bad input"), "ValidationError", "validation_failed", 400],
    [new NotFoundError("customer", "cus_1"), "NotFoundError", "not_found", 404],
    [new ConflictError("taken"), "ConflictError", "conflict", 409],
    [new StateError("not now"), "StateError", "invalid_state", 409],
    [new AuthError(), "AuthError", "unauthorized", 401],
    [new GatewayError("timeout"), "GatewayError", "gateway_error", 502],
    [new BillingError("custom", "custom_code"), "BillingError", "custom_code", 400],
  ])("%s has name %s, code %s and status %i", (e, name, code, status) => {
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(BillingError);
    expect(e.name).toBe(name);
    expect(e.code).toBe(code);
    expect(e.status).toBe(status);
  });

  it("names what was not found", () => {
    const e = new NotFoundError("invoice", "inv_9");
    expect(e.message).toBe("invoice inv_9 does not exist");
    expect(e.details).toEqual({ kind: "invoice", id: "inv_9" });
  });

  it("has a default message for a missing key", () => {
    expect(new AuthError().message).toBe("missing or invalid API key");
  });
});

describe("toJSON", () => {
  it("serializes to the documented error shape", () => {
    expect(new ValidationError("amount must be an integer", { field: "amount" }).toJSON()).toEqual({
      error: { code: "validation_failed", message: "amount must be an integer", details: { field: "amount" } },
    });
  });

  it("leaves details out when there are none", () => {
    const body = new StateError("not now").toJSON();
    expect(body).toEqual({ error: { code: "invalid_state", message: "not now" } });
    expect("details" in body.error).toBe(false);
    expect(JSON.parse(JSON.stringify(new ConflictError("taken")))).toEqual({ error: { code: "conflict", message: "taken" } });
  });

  it("never includes a stack trace", () => {
    expect(JSON.stringify(new ValidationError("x", { a: 1 }))).not.toMatch(/stack|at .*\.ts/);
  });
});

describe("isBillingError", () => {
  it("is true only for errors thrown on purpose", () => {
    expect(isBillingError(new ValidationError("x"))).toBe(true);
    expect(isBillingError(new GatewayError("x"))).toBe(true);
    for (const other of [new Error("x"), new TypeError("x"), { code: "validation_failed", status: 400 }, "error", null, undefined]) {
      expect(isBillingError(other)).toBe(false);
    }
  });
});
