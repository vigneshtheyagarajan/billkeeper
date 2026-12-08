/**
 * Slice 11, item 3: the suite never makes a real DNS query. test/setup.ts stubs node:dns and node:dns/promises for
 * every test file (a file that mocks them itself wins): names are "not found", as on an offline machine, IP literals
 * and "localhost" are answered without a query, and every name asked for is recorded.
 */
import { lookup as callbackLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import { describe, expect, it } from "vitest";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { useBilling, webhookFixture } from "../helpers/index.js";

describe("name lookups in tests", () => {
  it("the dispatcher's lookup of a webhook name reaches the stub, which answers not found", async () => {
    const t = useBilling();
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", url: "https://hooks.isolation-check.example/h" })));
    t.customer();
    const before = globalThis.__dnsLookups.length;
    const sent: string[] = [];
    await dispatchDue(t.ctx, { fetcher: async (url) => (sent.push(url), { status: 200 }) });
    expect(globalThis.__dnsLookups.slice(before)).toEqual(["hooks.isolation-check.example"]);
    // An injected fetcher is still called for a name that does not resolve (D63); nothing left this machine.
    expect(sent).toEqual(["https://hooks.isolation-check.example/h"]);
  });

  it("the real transport gets no address for a name, so it never connects", async () => {
    const t = useBilling();
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", url: "https://real-transport.isolation-check.example/h" })));
    t.customer();
    expect(await dispatchDue(t.ctx, {})).toMatchObject({ attempted: 1, retrying: 1, delivered: 0 });
    expect(t.store.listDeliveries("whk_a", 1)[0]?.lastError).toBe("the endpoint's name real-transport.isolation-check.example does not resolve");
  });

  it("both node:dns forms answer from the stub: names fail with ENOTFOUND, IP literals and localhost succeed", async () => {
    await expect(lookup("example.com")).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(await lookup("10.1.2.3", { all: true })).toEqual([{ address: "10.1.2.3", family: 4 }]);
    expect(await lookup("localhost", { all: true })).toEqual([{ address: "127.0.0.1", family: 4 }]);
    const viaCallback = await new Promise<unknown>((resolve) => callbackLookup("example.org", (e) => resolve(e)));
    expect(viaCallback).toMatchObject({ code: "ENOTFOUND" });
    expect(globalThis.__dnsLookups).toEqual(expect.arrayContaining(["example.com", "example.org"]));
  });
});
