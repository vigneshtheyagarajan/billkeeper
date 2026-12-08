/**
 * src/core/customer.ts: customer input, patches and tax-id shape. Customer fields drive tax selection and reverse charge,
 * so their normalization (upper-case countries, no spaces in tax ids) matters beyond display.
 */
import { describe, expect, it } from "vitest";
import { type Customer, applyPatch, looksLikeTaxId, parseCustomerInput, parseCustomerPatch } from "../../src/core/customer.js";
import { ValidationError } from "../../src/util/errors.js";

const base = { email: "anna@example.com", name: "Anna Example" };

const stored: Customer = {
  id: "cus_1", email: "anna@example.com", name: "Anna", currency: "EUR", country: "DE", region: "BY", taxId: "DE123456789",
  business: true, balance: 1234, metadata: { crm: "42" }, createdAt: 1, deletedAt: null,
};

describe("parseCustomerInput", () => {
  it("reads a minimal customer with empty defaults", () => {
    expect(parseCustomerInput(base)).toEqual({ email: "anna@example.com", name: "Anna Example", country: null, region: null, taxId: null, business: false, metadata: {} });
  });

  it("trims and lower-cases the email", () => {
    expect(parseCustomerInput({ ...base, email: "  Anna.Example@Example.COM " }).email).toBe("anna.example@example.com");
  });

  it("upper-cases country and region, and strips spaces from the tax id", () => {
    const c = parseCustomerInput({ ...base, country: "de", region: "by", taxId: " de 123 456\t789 ", business: true, metadata: { crm: "42" } });
    expect(c).toMatchObject({ country: "DE", region: "BY", taxId: "DE123456789", business: true, metadata: { crm: "42" } });
  });

  it.each([
    ["a missing email", { name: "A" }],
    ["an email without @", { ...base, email: "anna.example.com" }],
    ["an email without a dot in the domain", { ...base, email: "anna@example" }],
    ["an email with a space", { ...base, email: "an na@example.com" }],
    ["an email over 254 characters", { ...base, email: `${"a".repeat(250)}@x.io` }],
    ["a missing name", { email: "a@b.co" }],
    ["a blank name", { ...base, name: "   " }],
    ["a name over 200 characters", { ...base, name: "x".repeat(201) }],
    ["a three-letter country", { ...base, country: "DEU" }],
    ["a country with digits", { ...base, country: "D1" }],
    ["a region over 10 characters", { ...base, region: "x".repeat(11) }],
    ["a tax id over 40 characters", { ...base, taxId: "D".repeat(41) }],
    ["a non-boolean business flag", { ...base, business: "yes" }],
    ["metadata with a number value", { ...base, metadata: { crm: 42 } }],
    ["a body that is not an object", null],
  ])("refuses %s", (_what, body) => {
    expect(() => parseCustomerInput(body)).toThrow(ValidationError);
  });
});

describe("parseCustomerPatch", () => {
  it("returns only the fields that were sent", () => {
    expect(parseCustomerPatch({})).toEqual({});
    expect(parseCustomerPatch({ name: "Anna B." })).toEqual({ name: "Anna B." });
  });

  it("normalizes fields like the create path", () => {
    expect(parseCustomerPatch({ email: " New@Example.com ", country: "fr", region: "idf", taxId: "fr 12 345" })).toEqual({
      email: "new@example.com", country: "FR", region: "IDF", taxId: "FR12345",
    });
  });

  it("clears country, region and tax id with null", () => {
    expect(parseCustomerPatch({ country: null, region: null, taxId: null })).toEqual({ country: null, region: null, taxId: null });
  });

  it("treats an empty region or tax id as clearing it", () => {
    expect(parseCustomerPatch({ region: "", taxId: "   " })).toEqual({ region: null, taxId: null });
  });

  it("reads business and metadata", () => {
    expect(parseCustomerPatch({ business: false, metadata: { a: "b" } })).toEqual({ business: false, metadata: { a: "b" } });
  });

  it.each(["id", "balance", "currency", "createdAt", "deletedAt", "unknown"])("refuses to change %s", (key) => {
    expect(() => parseCustomerPatch({ [key]: "x" })).toThrow(ValidationError);
  });

  it.each([
    ["an invalid email", { email: "nope" }],
    ["a null email", { email: null }],
    ["a null name", { name: null }],
    ["a bad country", { country: "Germany" }],
  ])("refuses %s", (_what, body) => {
    expect(() => parseCustomerPatch(body)).toThrow(ValidationError);
  });
});

describe("applyPatch", () => {
  it("changes only the patched fields", () => {
    expect(applyPatch(stored, { name: "Anna B." })).toEqual({ ...stored, name: "Anna B." });
    expect(applyPatch(stored, {})).toEqual(stored);
  });

  it("clears fields patched to null and sets business to false", () => {
    expect(applyPatch(stored, { country: null, region: null, taxId: null, business: false })).toEqual({ ...stored, country: null, region: null, taxId: null, business: false });
  });

  it("replaces metadata as a whole", () => {
    expect(applyPatch(stored, { metadata: { other: "1" } }).metadata).toEqual({ other: "1" });
  });

  it("never touches id, currency, balance or timestamps, whatever the patch object holds", () => {
    const sneaky = { balance: 0, currency: "USD", id: "cus_2", createdAt: 99, deletedAt: 5 } as unknown as Parameters<typeof applyPatch>[1];
    const out = applyPatch(stored, sneaky);
    expect([out.id, out.currency, out.balance, out.createdAt, out.deletedAt]).toEqual(["cus_1", "EUR", 1234, 1, null]);
  });

  it("does not modify the customer it was given", () => {
    const before = structuredClone(stored);
    applyPatch(stored, { name: "X", country: null });
    expect(stored).toEqual(before);
  });
});

describe("looksLikeTaxId", () => {
  it.each(["DE123456789", "FR12345678901", "GB123456789", "ATU12345678", "NL123456789B01", "XX12"])("accepts %s", (id) => {
    expect(looksLikeTaxId(id)).toBe(true);
  });

  it.each(["", "DE", "DE1", "de123456789", "1E123456789", "DE 123456789", "DE-123456789", `DE${"1".repeat(21)}`])("refuses %j", (id) => {
    expect(looksLikeTaxId(id)).toBe(false);
  });
});
