/**
 * Slice 10, item 5: BUG-3, BUG-34, BUG-35 and BUG-49 fixed. No test here uses real DNS or the network: names are
 * answered by an injected resolver, or by node:dns/promises mocked below (the resolver the dispatcher uses by default).
 */
import { describe, expect, it, vi } from "vitest";
import { type Fetcher, dispatchDue, isPrivateHost } from "../../src/billing/dispatcher.js";
import { redactCardData, redactError } from "../../src/util/cards.js";
import { ValidationError } from "../../src/util/errors.js";
import { API_KEY, useBilling, webhookFixture } from "../helpers/index.js";
import { startApi } from "../s8/http.s8.js";

const lookups: string[] = [];
vi.mock("node:dns/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns/promises")>();
  const table: Record<string, string[]> = {
    "mixed.example.test": ["93.184.215.14", "10.0.0.9"], // one public, one private answer
    "mapped.example.test": ["::ffff:192.168.1.20"],
    "twice.example.test": ["10.1.1.1"],
  };
  const lookup = async (host: string) => {
    lookups.push(host);
    const list = table[host];
    if (!list) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return { ...real, default: { ...real, lookup }, lookup };
});

const hostOf = (url: string) => new URL(url).hostname;

describe("BUG-3: every private form is refused, and no public name is", () => {
  it.each([
    "http://[::]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:10.0.0.1]/", "http://[::ffff:169.254.169.254]/", "http://[::127.0.0.1]/",
    "http://[fe90::1]/", "http://[febf::1]/", "http://[fec0::1]/", "http://100.64.0.1/", "http://100.127.255.255/", "http://localhost./", "http://api.localhost./",
    "http://[::1]/", "http://[fd12:3456::1]/", "http://[fc00::1]/",
  ])("refuses %s", (url) => {
    expect(isPrivateHost(hostOf(url))).toBe(true);
  });

  it.each(["https://fdic.gov/", "https://fcbarcelona.com/", "https://fe80.example.com/", "http://100.128.0.1/", "http://100.63.255.255/", "http://8.8.8.8/", "http://[2001:4860:4860::8888]/", "http://[2606:4700::1111]/"])(
    "accepts %s",
    (url) => {
      expect(isPrivateHost(hostOf(url))).toBe(false);
    },
  );

  it("endpoints on these forms can be created (D33: creation only filters the obvious ones), but are never contacted", async () => {
    const t = useBilling();
    const api = await startApi(t);
    for (const url of ["https://[::ffff:127.0.0.1]/h", "https://100.64.1.1/h", "https://[fe90::1]/h"]) {
      expect((await api.req("POST", "/v1/webhooks", { body: { url, events: ["*"] } })).status, url).toBe(201);
    }
    t.customer();
    const sent: string[] = [];
    expect(await dispatchDue(t.ctx, { fetcher: async (u) => (sent.push(u), { status: 200 }) })).toMatchObject({ attempted: 3, retrying: 3 });
    expect(sent).toEqual([]);
    for (const hook of t.store.listWebhooks()) expect(t.store.listDeliveries(hook.id, 1)[0]?.lastError).toBe("the endpoint points at a private address");
  });
});

describe("BUG-34: names are resolved at delivery, and every address is checked", () => {
  function hookTo(url: string) {
    const t = useBilling();
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", url })));
    t.customer();
    const sent: string[] = [];
    const fetcher: Fetcher = async (u) => (sent.push(u), { status: 200 });
    return { t, sent, fetcher };
  }

  it("refuses a name when any of its addresses is private (one public, one private)", async () => {
    const { t, sent, fetcher } = hookTo("https://mixed.example.test/h");
    expect(await dispatchDue(t.ctx, { fetcher })).toMatchObject({ attempted: 1, retrying: 1 });
    expect(sent).toEqual([]);
    expect(t.store.listDeliveries("whk_a", 1)[0]?.lastError).toBe("the endpoint resolves to a private address");
  });

  it("refuses a name that resolves to an IPv4-mapped private IPv6 address", async () => {
    const { t, sent, fetcher } = hookTo("https://mapped.example.test/h");
    await dispatchDue(t.ctx, { fetcher });
    expect(sent).toEqual([]);
  });

  it("sends to a name whose addresses are all public (injected resolver, injected fetcher)", async () => {
    const { t, sent, fetcher } = hookTo("https://hooks.partner.example/h");
    expect(await dispatchDue(t.ctx, { fetcher, resolver: async () => ["93.184.215.14", "2606:2800:220:1::1"] })).toMatchObject({ delivered: 1 });
    expect(sent).toEqual(["https://hooks.partner.example/h"]);
  });

  it("with the real transport, a name that does not resolve is an error and nothing is sent", async () => {
    const { t } = hookTo("https://nowhere.example.test/h");
    expect(await dispatchDue(t.ctx, {})).toMatchObject({ retrying: 1 });
    expect(t.store.listDeliveries("whk_a", 1)[0]?.lastError).toBe("the endpoint's name nowhere.example.test does not resolve");
  });

  it("asks the system resolver once per name within a minute, not once per delivery", async () => {
    const t = useBilling();
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", url: "https://twice.example.test/h" })));
    for (let i = 0; i < 3; i++) t.customer();
    const before = lookups.filter((h) => h === "twice.example.test").length;
    await dispatchDue(t.ctx, { fetcher: async () => ({ status: 200 }) });
    expect(lookups.filter((h) => h === "twice.example.test").length - before).toBeLessThanOrEqual(1);
    expect(t.store.listDeliveries("whk_a", 10).map((d) => d.lastError)).toEqual(Array(3).fill("the endpoint resolves to a private address"));
  });

  it("skips resolution entirely when private hosts are allowed (tests, local development)", async () => {
    const { t, sent, fetcher } = hookTo("https://intranet.example.test/h");
    const resolver = vi.fn(async () => ["10.0.0.1"]);
    expect(await dispatchDue(t.ctx, { fetcher, resolver, allowPrivateHosts: true })).toMatchObject({ delivered: 1 });
    expect(resolver).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  });
});

describe("BUG-35: card details are removed from gateway texts", () => {
  it.each([
    ["card 4242 4242 4242 4242 was declined", "card [card number removed] was declined"],
    ["pan=4242-4242-4242-4242;", "pan=[card number removed];"],
    ["4000000000000002 insufficient funds", "[card number removed] insufficient funds"],
    ["amex 3782 822463 10005", "amex [card number removed]"], // 15 digits
    ["19 digits 6011000990139424123", "19 digits [card number removed]"],
    ["bad cvc: 123 for card", "bad [security code removed] for card"],
    ["CVV2=9876", "[security code removed]"],
  ])("redacts %j", (text, expected) => {
    expect(redactCardData(text)).toBe(expected);
  });

  it.each(["Invoice INV-2026-000001", "amount 10.00 EUR", "order 123456789012 (12 digits)", "twenty digits 12345678901234567890", "retry in 30 s"])("keeps %j", (text) => {
    expect(redactCardData(text)).toBe(text);
  });

  it("redactError keeps the class and name, and cleans message and stack", () => {
    const e = new ValidationError("card 4242424242424242 refused");
    const safe = redactError(e) as ValidationError;
    expect(safe).toBeInstanceOf(ValidationError);
    expect(safe.name).toBe(e.name);
    expect(safe.message).toBe("card [card number removed] refused");
    expect(safe.stack).not.toMatch(/4242424242424242/);
  });

  it("a decline that quotes the card is stored and returned without it (invoice, payment, collection result)", async () => {
    const t = useBilling();
    const c = t.customer();
    t.gateway.decline(c.id, "card 4242 4242 4242 4242 expired");
    const { invoice, collection } = await t.subscribe({ customer: c });
    const stored = t.store.requireInvoice(invoice!.id);
    const payment = t.store.listPaymentsForInvoice(invoice!.id)[0];
    for (const text of [collection?.message, stored.lastError, payment?.failureMessage]) {
      expect(text).toContain("[card number removed]");
      expect(text).not.toMatch(/4242/);
    }
  });
});

describe("BUG-49: the webhook secret is shown once", () => {
  it("a replay of the creation gets the secret masked, and the stored answer never holds it", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const headers = { "idempotency-key": "create-hook-0001" };
    const first = await api.req("POST", "/v1/webhooks", { body: { url: "https://hooks.partner.example/h", events: ["*"] }, headers });
    const replay = await api.req("POST", "/v1/webhooks", { body: { url: "https://hooks.partner.example/h", events: ["*"] }, headers });
    const secret = first.body.secret as string;
    expect(secret).toMatch(/^whsec_/);
    expect(replay.status).toBe(201);
    expect(replay.headers["idempotent-replay"]).toBe("true");
    expect(replay.body).toEqual({ ...first.body, secret: expect.not.stringContaining(secret.slice(6)) });
    expect(JSON.stringify(t.store.getIdempotent("create-hook-0001"))).not.toContain(secret);
    expect(t.store.getWebhook(first.body.id)?.secret).toBe(secret); // the endpoint itself keeps it, to sign with
    expect(API_KEY).toBeTruthy();
  });
});
