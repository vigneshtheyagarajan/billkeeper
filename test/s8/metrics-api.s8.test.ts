/**
 * Slice 8, item 10: GET /metrics over HTTP: who may read it, what it answers with, and that reading it changes
 * nothing. (The numbers themselves are checked in test/s7/metrics.s7.test.ts.)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_KEY, errorOf, useBilling } from "../helpers/index.js";
import { parsePrometheus } from "../s7/helpers.s7.js";
import { fingerprint, startApi } from "./http.s8.js";
import { World } from "./routes.s8.js";

afterEach(() => {
  vi.useRealTimers();
});

async function busy() {
  const t = useBilling();
  const w = new World(t);
  await w.active();
  await w.open();
  w.webhook();
  await w.payment();
  return { t, api: await startApi(t) };
}

describe("authentication", () => {
  it("needs the API key as a bearer token, like every route but /healthz and /openapi.json", async () => {
    const { api } = await busy();
    const cases: Array<[string, Record<string, string | undefined>, number]> = [
      ["no header", { authorization: undefined }, 401],
      ["wrong key", { authorization: `Bearer ${API_KEY}-x` }, 401],
      ["the key without Bearer", { authorization: API_KEY }, 401],
      ["Basic instead of Bearer", { authorization: `Basic ${Buffer.from(`x:${API_KEY}`).toString("base64")}` }, 401],
      ["empty bearer", { authorization: "Bearer " }, 401],
      ["lower-case bearer", { authorization: `bearer ${API_KEY}` }, 200],
      ["extra spaces", { authorization: `Bearer    ${API_KEY}   ` }, 200],
    ];
    for (const [what, headers, status] of cases) {
      const r = await api.req("GET", "/metrics", { key: null, headers });
      expect(r.status, what).toBe(status);
      if (status === 401) expect(errorOf(r.body).code, what).toBe("unauthorized");
      if (status === 401) expect(r.text, what).not.toContain("billkeeper_");
    }
    expect((await api.req("GET", `/metrics?key=${API_KEY}`, { key: null })).status).toBe(401); // a key in the URL is not read
  });
});

describe("the answer", () => {
  it("is the Prometheus text format, version 0.0.4, not cached, and parses strictly", async () => {
    const { api } = await busy();
    const r = await api.req("GET", "/metrics");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("text/plain; version=0.0.4");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect([...parsePrometheus(r.text).keys()]).toHaveLength(10); // the eight, and the two of webhook deliveries once there is one
  });

  it("answers only GET: HEAD and POST are 405 (D52)", async () => {
    const { api } = await busy();
    for (const m of ["HEAD", "POST"]) expect((await api.req(m, "/metrics")).status, m).toBe(405);
  });
});

describe("a scrape changes nothing", () => {
  it("leaves every table, the event log and the idempotency keys exactly as they were, over 25 scrapes", async () => {
    const { t, api } = await busy();
    const before = fingerprint(t);
    const texts = new Set<string>();
    for (let i = 0; i < 25; i++) texts.add((await api.req("GET", "/metrics", { headers: { "idempotency-key": `scrape-key-${i}` } })).text);
    expect(fingerprint(t)).toEqual(before);
    expect(texts.size).toBe(1); // and it reads the same every time, as nothing changed
  });

  it("does not run anything that is due: due subscriptions, retries and deliveries stay due", async () => {
    const { t, api } = await busy();
    t.advanceDays(40);
    const before = fingerprint(t);
    const text = (await api.req("GET", "/metrics")).text;
    expect(text).toMatch(/^billkeeper_due_subscriptions [1-9]/m);
    expect(text).toMatch(/^billkeeper_webhook_deliveries_due [1-9]/m);
    expect(fingerprint(t)).toEqual(before);
  });

  it("D52: counts against the rate limit like any other request", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-01-15T09:30:10Z") });
    const t = useBilling();
    const api = await startApi(t, { rateLimitPerMinute: 2 });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await api.req("GET", "/metrics")).status);
    expect(statuses).toEqual([200, 200, 429]);
  });
});
