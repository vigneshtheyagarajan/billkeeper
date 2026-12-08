/**
 * src/core/webhooks.ts: endpoint input, delivery signatures and retry backoff (docs/architecture.md "Events and
 * webhooks": signed with t=<seconds>,v1=<hmac>, retried with backoff from 1 minute up to 24 hours, then marked dead;
 * docs/api.md "Verifying a webhook": the default tolerance is five minutes).
 */
import { createHmac } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { EVENT_TYPES } from "../../src/core/events.js";
import {
  DELIVERY_BACKOFF_MS,
  maskSecret,
  newSecret,
  nextDeliveryAttempt,
  parseWebhookActive,
  parseWebhookInput,
  signPayload,
  verifySignature,
} from "../../src/core/webhooks.js";
import { ValidationError } from "../../src/util/errors.js";
import { HOUR, MINUTE, utc } from "../helpers/index.js";

const secret = "whsec_test_secret";
const body = JSON.stringify({ id: "evt_1", type: "invoice.paid", data: { amount: 7140 } });
const sentAt = utc("2026-03-01T12:00:00.750Z");

/** The documented signature, computed independently: HMAC-SHA256 of "<seconds>.<body>", hex. */
const expectedHeader = (s: string, b: string, ms: number) => {
  const t = Math.floor(ms / 1000);
  return `t=${t},v1=${createHmac("sha256", s).update(`${t}.${b}`).digest("hex")}`;
};

describe("parseWebhookInput", () => {
  it("reads an endpoint, defaulting to every event", () => {
    expect(parseWebhookInput({ url: "https://example.com/hooks" })).toEqual({ url: "https://example.com/hooks", events: ["*"] });
  });

  it("keeps listed types and families in order, without duplicates", () => {
    expect(parseWebhookInput({ url: "https://example.com/h", events: ["invoice.*", "subscription.canceled", "invoice.*", "*"] }).events).toEqual([
      "invoice.*", "subscription.canceled", "*",
    ]);
  });

  it("accepts every event type and every family of types", () => {
    const families = [...new Set(EVENT_TYPES.map((t) => `${t.split(".")[0]}.*`))];
    expect(parseWebhookInput({ url: "https://example.com/h", events: [...EVENT_TYPES] }).events).toHaveLength(EVENT_TYPES.length);
    expect(parseWebhookInput({ url: "https://example.com/h", events: families }).events).toEqual(families);
  });

  it("normalizes the URL and allows plain http", () => {
    expect(parseWebhookInput({ url: "HTTPS://Example.COM" }).url).toBe("https://example.com/");
    expect(parseWebhookInput({ url: "http://example.com:8080/a?b=c" }).url).toBe("http://example.com:8080/a?b=c");
  });

  it.each([
    ["a missing URL", {}],
    ["something that is not a URL", { url: "example.com/hooks" }],
    ["an ftp URL", { url: "ftp://example.com/x" }],
    ["a javascript URL", { url: "javascript:alert(1)" }],
    ["a file URL", { url: "file:///etc/passwd" }],
    ["credentials in the URL", { url: "https://user:pass@example.com/h" }],
    ["a user name in the URL", { url: "https://user@example.com/h" }],
    ["a URL over 2000 characters", { url: `https://example.com/${"a".repeat(2000)}` }],
    ["an empty event list", { url: "https://example.com/h", events: [] }],
    ["more than 50 events", { url: "https://example.com/h", events: new Array(51).fill("*") }],
    ["an unknown type", { url: "https://example.com/h", events: ["invoice.exploded"] }],
    ["an unknown family", { url: "https://example.com/h", events: ["order.*"] }],
    ["a bare wildcard suffix", { url: "https://example.com/h", events: [".*"] }],
    ["a leading wildcard", { url: "https://example.com/h", events: ["*.paid"] }],
    ["a non-string event", { url: "https://example.com/h", events: [1] }],
    ["events that are not a list", { url: "https://example.com/h", events: "invoice.*" }],
  ])("refuses %s", (_what, input) => {
    expect(() => parseWebhookInput(input)).toThrow(ValidationError);
  });

  it("reads the active flag for PATCH and requires it", () => {
    expect(parseWebhookActive({ active: false })).toBe(false);
    expect(() => parseWebhookActive({})).toThrow(ValidationError);
    expect(() => parseWebhookActive({ active: "false" })).toThrow(ValidationError);
  });
});

describe("secrets", () => {
  it("are whsec_ plus 48 hex characters, and never repeat", () => {
    const secrets = Array.from({ length: 2000 }, newSecret);
    for (const s of secrets) expect(s).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(new Set(secrets).size).toBe(secrets.length);
  });

  it("are masked to at most their first ten characters", () => {
    expect(maskSecret("whsec_0123456789abcdef")).toBe("whsec_0123***");
    expect(maskSecret("short")).toBe("whsec_***");
    expect(maskSecret("whsec_0123")).toBe("whsec_***");
    const s = newSecret();
    expect(maskSecret(s)).toBe(`${s.slice(0, 10)}***`);
    expect(maskSecret(s)).not.toContain(s.slice(10, 20));
  });
});

describe("signPayload", () => {
  it("signs t=<unix seconds>,v1=<hex HMAC-SHA256 of 't.body'>", () => {
    const header = signPayload(secret, body, sentAt);
    expect(header).toBe(expectedHeader(secret, body, sentAt));
    expect(header).toMatch(/^t=1772366400,v1=[0-9a-f]{64}$/);
  });

  it("changes with the secret, the body and the second, but not within a second", () => {
    const h = signPayload(secret, body, sentAt);
    expect(signPayload("whsec_other", body, sentAt)).not.toBe(h);
    expect(signPayload(secret, body + " ", sentAt)).not.toBe(h);
    expect(signPayload(secret, body, sentAt + 1000)).not.toBe(h);
    expect(signPayload(secret, body, sentAt - 750)).toBe(h);
  });
});

describe("verifySignature", () => {
  const header = signPayload(secret, body, sentAt);

  it("accepts a genuine delivery", () => {
    expect(verifySignature(secret, body, header, sentAt)).toBe(true);
  });

  it("accepts up to five minutes of age or clock skew, and refuses anything beyond", () => {
    const t = Math.floor(sentAt / 1000) * 1000;
    expect(verifySignature(secret, body, header, t + 5 * MINUTE)).toBe(true);
    expect(verifySignature(secret, body, header, t + 5 * MINUTE + 1)).toBe(false);
    expect(verifySignature(secret, body, header, t - 5 * MINUTE)).toBe(true);
    expect(verifySignature(secret, body, header, t - 5 * MINUTE - 1)).toBe(false);
  });

  it("honours a custom tolerance", () => {
    const t = Math.floor(sentAt / 1000) * 1000;
    expect(verifySignature(secret, body, header, t + HOUR, HOUR)).toBe(true);
    expect(verifySignature(secret, body, header, t + 2000, 1000)).toBe(false);
  });

  it("refuses a changed body, a wrong secret, a moved timestamp or a changed signature", () => {
    expect(verifySignature(secret, body.replace("7140", "1"), header, sentAt)).toBe(false);
    expect(verifySignature("whsec_other", body, header, sentAt)).toBe(false);
    const [t, v1] = header.split(",") as [string, string];
    const seconds = Number(t.slice(2));
    expect(verifySignature(secret, body, `t=${seconds + 1},${v1}`, sentAt)).toBe(false);
    const flipped = v1.slice(0, -1) + (v1.endsWith("0") ? "1" : "0");
    expect(verifySignature(secret, body, `${t},${flipped}`, sentAt)).toBe(false);
  });

  it("accepts the parts in either order", () => {
    const [t, v1] = header.split(",") as [string, string];
    expect(verifySignature(secret, body, `${v1},${t}`, sentAt)).toBe(true);
  });

  it.each([
    "", "garbage", "t=,v1=", "v1=abc", "t=1772366400", "t=abc,v1=00", "t=1772366400,v1=", "t=1772366400,v1=zz",
    "t=1772366400,v1=abcd", ",,,", "t=1772366400;v1=00",
  ])("returns false, without throwing, for the malformed header %j", (bad) => {
    expect(verifySignature(secret, body, bad, sentAt)).toBe(false);
  });
});

describe("delivery backoff", () => {
  it("waits 1 min, 5 min, 30 min, 2 h, 6 h and 24 h between attempts", () => {
    expect(DELIVERY_BACKOFF_MS).toEqual([MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR, 24 * HOUR]);
  });

  it("schedules the next attempt after each of the first six failures, and none after the seventh", () => {
    const now = utc("2026-03-01T00:00:00Z");
    expect([1, 2, 3, 4, 5, 6].map((n) => (nextDeliveryAttempt(n, now) as number) - now)).toEqual([...DELIVERY_BACKOFF_MS]);
    expect(nextDeliveryAttempt(7, now)).toBeNull();
    expect(nextDeliveryAttempt(100, now)).toBeNull();
  });

  it("gives a delivery seven attempts in all over about 32.6 hours", () => {
    let attempts = 1;
    let t = 0;
    for (let next = nextDeliveryAttempt(attempts, t); next !== null; next = nextDeliveryAttempt(attempts, t)) {
      t = next;
      attempts += 1;
    }
    expect(attempts).toBe(7);
    expect(t).toBe(MINUTE + 5 * MINUTE + 30 * MINUTE + 2 * HOUR + 6 * HOUR + 24 * HOUR);
  });
});

describe("signature properties", () => {
  it("verifies what it signs, for any secret, body and time, and matches the documented HMAC", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string(), fc.integer({ min: 0, max: Date.UTC(2100, 0, 1) }), fc.integer({ min: 0, max: 5 * MINUTE - 1000 }), (s, b, at, delay) => {
        const h = signPayload(s, b, at);
        expect(h).toBe(expectedHeader(s, b, at));
        expect(verifySignature(s, b, h, at + delay)).toBe(true);
      }),
    );
  });

  it("refuses any other body or secret", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string(), fc.string(), fc.string({ minLength: 1 }), (s, b, b2, s2) => {
        const h = signPayload(s, b, sentAt);
        if (b2 !== b) expect(verifySignature(s, b2, h, sentAt)).toBe(false);
        if (s2 !== s) expect(verifySignature(s2, b, h, sentAt)).toBe(false);
      }),
    );
  });

  it("never throws on arbitrary headers", () => {
    fc.assert(
      fc.property(fc.string(), (h) => {
        expect(typeof verifySignature(secret, body, h, sentAt)).toBe("boolean");
      }),
    );
  });
});
