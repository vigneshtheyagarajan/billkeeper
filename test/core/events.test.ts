/**
 * src/core/events.ts: the event types and the patterns webhooks subscribe with ("invoice.*", "*").
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { EVENT_TYPES, event, isEventType, matchesPattern } from "../../src/core/events.js";

describe("event types", () => {
  it("are unique and all shaped family.action", () => {
    expect(new Set(EVENT_TYPES).size).toBe(EVENT_TYPES.length);
    for (const t of EVENT_TYPES) expect(t).toMatch(/^[a-z_]+\.[a-z_]+$/);
  });

  it("include the ones the docs and the demo rely on", () => {
    for (const t of ["invoice.created", "invoice.finalized", "invoice.paid", "invoice.payment_failed", "subscription.created", "subscription.trial_ended", "subscription.canceled", "payment.succeeded", "refund.created", "credit_note.created", "usage.recorded"]) {
      expect(EVENT_TYPES).toContain(t);
    }
  });

  it("are recognized by isEventType, and nothing else is", () => {
    for (const t of EVENT_TYPES) expect(isEventType(t)).toBe(true);
    for (const v of ["invoice.*", "*", "invoice", "INVOICE.PAID", "invoice.paid ", "", 1, null, undefined, ["invoice.paid"]]) expect(isEventType(v)).toBe(false);
  });

  it("builds a new event value", () => {
    expect(event("invoice.paid", "inv_1", "cus_1", { amount: 5 }, 123)).toEqual({ type: "invoice.paid", subject: "inv_1", customerId: "cus_1", data: { amount: 5 }, createdAt: 123 });
  });
});

describe("matchesPattern", () => {
  it.each([
    ["invoice.paid", "*", true],
    ["invoice.paid", "invoice.paid", true],
    ["invoice.paid", "invoice.created", false],
    ["invoice.paid", "invoice.*", true],
    ["invoice.paid", "subscription.*", false],
    ["invoices.paid", "invoice.*", false], // a family match needs the dot
    ["invoice", "invoice.*", false],
    ["invoice.paid", "invoice", false],
    ["invoice.paid", "*.paid", false], // only trailing wildcards exist
    ["invoice.paid", "", false],
  ])("%s against %j is %s", (type, pattern, result) => {
    expect(matchesPattern(type, pattern)).toBe(result);
  });

  it("matches a family pattern exactly for the types of that family (property)", () => {
    const families = [...new Set(EVENT_TYPES.map((t) => t.split(".")[0] as string))];
    fc.assert(
      fc.property(fc.constantFrom(...EVENT_TYPES), fc.constantFrom(...families), (type, family) => {
        expect(matchesPattern(type, `${family}.*`)).toBe(type.split(".")[0] === family);
        expect(matchesPattern(type, "*")).toBe(true);
        expect(matchesPattern(type, type)).toBe(true);
      }),
    );
  });
});
