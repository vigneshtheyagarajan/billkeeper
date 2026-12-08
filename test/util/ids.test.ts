/**
 * src/util/ids.ts: readable random ids, `<prefix>_` + 16 Crockford base32 characters (80 random bits).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ID_PREFIXES, type IdKind, idFor, isIdOf, newId } from "../../src/util/ids.js";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const KINDS = Object.keys(ID_PREFIXES) as IdKind[];

describe("ids", () => {
  it("uses one distinct prefix per kind", () => {
    expect(ID_PREFIXES).toEqual({
      customer: "cus", plan: "plan", subscription: "sub", invoice: "inv", line: "li", coupon: "cpn", payment: "pay",
      refund: "re", usage: "use", taxRate: "tax", event: "evt", webhook: "whk", delivery: "dlv", creditNote: "cn", scheduledChange: "sch",
    });
    expect(new Set(Object.values(ID_PREFIXES)).size).toBe(KINDS.length);
  });

  it("builds ids as prefix_ plus 16 characters of Crockford base32 without i, l, o, u", () => {
    expect(ALPHABET).toHaveLength(32);
    for (const kind of KINDS) {
      const id = idFor(kind);
      expect(id).toMatch(new RegExp(`^${ID_PREFIXES[kind]}_[${ALPHABET}]{16}$`));
      expect(isIdOf(kind, id)).toBe(true);
    }
    expect(newId("x")).toMatch(/^x_[0-9a-hjkmnp-tv-z]{16}$/);
  });

  it("does not repeat in a large sample and uses every character", () => {
    const ids = Array.from({ length: 20_000 }, () => newId("t"));
    expect(new Set(ids).size).toBe(ids.length);
    const seen = new Set(ids.join("").replace(/t_/g, ""));
    expect([...seen].sort().join("")).toBe(ALPHABET);
  });

  it("recognizes only ids of the right kind and shape", () => {
    const id = idFor("customer");
    expect(isIdOf("invoice", id)).toBe(false);
    for (const bad of [
      `cus_${"a".repeat(15)}`, `cus_${"a".repeat(17)}`, `cus_${"a".repeat(15)}i`, `cus_${"a".repeat(15)}U`, `CUS_${"a".repeat(16)}`,
      `cus-${"a".repeat(16)}`, "", 42, null, undefined, { id },
    ]) {
      expect(isIdOf("customer", bad), String(bad)).toBe(false);
    }
  });

  it("accepts any 16-character string over the alphabet as the right shape", () => {
    fc.assert(
      fc.property(fc.constantFrom(...KINDS), fc.array(fc.constantFrom(...ALPHABET), { minLength: 16, maxLength: 16 }), (kind, chars) => {
        expect(isIdOf(kind, `${ID_PREFIXES[kind]}_${chars.join("")}`)).toBe(true);
      }),
    );
  });
});
