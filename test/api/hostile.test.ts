import { request } from "node:http";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { firstDuplicateKey } from "../../src/api/http.js";
import { at } from "../fixtures.js";
import { KEY, type TestServer, seed, startServer } from "./server.js";

const require = createRequire(import.meta.url);
let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const path = (sub: string, rest = "") => `/v1/subscriptions/${sub}/scheduled-changes${rest}`;

function expectError(r: { status: number; body: any }, status: number, code: string, message?: RegExp) {
  expect(r.status).toBe(status);
  expect(r.body.error.code).toBe(code);
  if (message) expect(r.body.error.message).toMatch(message);
}

/** A raw HTTP/1.1 request, for what fetch will not send (a lying content-length, no content-length at all). */
function raw(base: string, opts: { method: string; path: string; headers: Record<string, string>; chunks: string[] }): Promise<{ status: number; body: any }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, method: opts.method, path: opts.path, headers: opts.headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }));
    });
    req.on("error", reject);
    for (const c of opts.chunks) req.write(c);
    req.end();
  });
}

describe("hostile requests to the scheduled-change routes", () => {
  it("an oversized body is refused (declared, or sent without a length) and nothing is stored", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    const big = JSON.stringify({ atPeriodEnd: true, quantity: 3, reason: "x".repeat(300_000) });
    expectError(await t.call("POST", path(subscription.id), big), 400, "validation_failed", /too large/);
    const chunked = await raw(t.base, {
      method: "POST", path: path(subscription.id),
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", "transfer-encoding": "chunked" },
      chunks: Array.from({ length: 40 }, () => "x".repeat(10_000)),
    });
    expect(chunked.status).toBe(400);
    expect(chunked.body.error.message).toMatch(/too large/);
    expect((await t.call("GET", path(subscription.id))).body.items).toEqual([]);
  });

  it("a wrong content type or malformed JSON is refused", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    const body = JSON.stringify({ atPeriodEnd: true, quantity: 3 });
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      expectError(await t.call("POST", path(subscription.id), body, { "content-type": type }), 400, "validation_failed", /application\/json/);
    }
    for (const bad of ["{", '{"atPeriodEnd": true,}', "{'quantity': 3}", '{"quantity": NaN}', "\u0000", '{"quantity": 3}}']) {
      expectError(await t.call("POST", path(subscription.id), bad), 400, "validation_failed", /not valid JSON/);
    }
    expect((await t.call("GET", path(subscription.id))).body.items).toEqual([]);
  });

  it("a repeated key is refused instead of silently taking the last one", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    expectError(await t.call("POST", path(subscription.id), '{"atPeriodEnd": true, "quantity": 1, "quantity": 1000}'), 400, "validation_failed", /gives quantity more than once/);
    expectError(await t.call("POST", path(subscription.id), '{"atPeriodEnd": true, "quantity": 3, "qu\\u0061ntity": 4}'), 400, "validation_failed", /gives quantity more than once/);
    expectError(await t.call("GET", path(subscription.id, "?status=pending&status=canceled")), 400, "validation_failed", /more than once/);
    // The same name at two levels, or inside strings, is not a repeat.
    expect(firstDuplicateKey('{"a": {"a": 1}, "b": "\\"a\\": 2", "c": [{"a": 1}, {"a": 2}]}')).toBeNull();
    expect(firstDuplicateKey('{"a": {"b": 1, "b": 2}}')).toBe("b");
    expect((await t.call("GET", path(subscription.id))).body.items).toEqual([]);
  });

  it("very long strings, ids, parameters and keys are refused, not stored", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, cancel: true, reason: "r".repeat(100_000) }), 400, "validation_failed", /at most 200/);
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, couponCode: "C".repeat(10_000) }), 400, "validation_failed", /at most 40/);
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, planId: "p".repeat(10_000) }), 400, "validation_failed", /at most 60/);
    expectError(await t.call("GET", path(subscription.id, `/sch_${"0".repeat(5_000)}`)), 404, "not_found");
    expectError(await t.call("GET", path("s".repeat(5_000))), 404, "not_found");
    expectError(await t.call("GET", path(subscription.id, `?after=${"A".repeat(5_000)}`)), 400, "validation_failed", /not a cursor/);
    expect((await t.call("GET", path(subscription.id, `?status=${"pending,".repeat(1_000)}`))).status).toBe(200); // repeats in a list are merged
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 3 }, { "idempotency-key": "k".repeat(101) }), 400, "validation_failed", /idempotency-key/);
    expect((await t.call("GET", path(subscription.id))).body.items).toEqual([]);
  });

  it("requests Node refuses before Billkeeper sees them still get the documented error shape", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    const huge = await fetch(`${t.base}${path(subscription.id, `?status=${"p".repeat(20_000)}`)}`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(huge.status).toBe(431);
    expect(huge.headers.get("content-type")).toContain("application/json");
    expect(await huge.json()).toMatchObject({ error: { code: "request_too_large", message: expect.any(String) } });
    const garbage = await new Promise<string>((resolve) => {
      const u = new URL(t.base);
      const s = require("node:net").connect(Number(u.port), u.hostname, () => s.write("NOT HTTP AT ALL\r\n\r\n"));
      let data = "";
      s.on("data", (c: Buffer) => (data += c.toString()));
      s.on("end", () => resolve(data));
    });
    expect(garbage).toMatch(/^HTTP\/1\.1 400/);
    expect(JSON.parse(garbage.slice(garbage.indexOf("\r\n\r\n") + 4))).toMatchObject({ error: { code: "bad_request" } });
  });

  it("odd JSON: __proto__ keys, deep nesting, huge numbers, unicode", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    expectError(await t.call("POST", path(subscription.id), '{"atPeriodEnd": true, "quantity": 3, "__proto__": {"admin": true}}'), 400, "validation_failed", /__proto__ is not a field of the request body/);
    expect(({} as Record<string, unknown>)["admin"]).toBeUndefined();
    const deep = '{"atPeriodEnd": true, "quantity": 3, "x": ' + "[".repeat(50_000) + "]".repeat(50_000) + "}";
    expectError(await t.call("POST", path(subscription.id), deep), 400, "validation_failed");
    expectError(await t.call("POST", path(subscription.id), '{"atPeriodEnd": true, "quantity": 1e999}'), 400, "validation_failed", /quantity/);
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, cancel: true, reason: "\u{1F4A5}".repeat(201) }), 400, "validation_failed", /at most 200/);
    const ok = await t.call("POST", path(subscription.id), { atPeriodEnd: true, cancel: true, reason: "Überweisung — 退会 \u{1F44B}" });
    expect([ok.status, ok.body.action.reason]).toEqual([201, "Überweisung — 退会 \u{1F44B}"]);
  });

  it("many requests at once: every one gets an answer, the limits hold, nothing breaks", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    // 100 schedules in parallel, each for its own instant: only MAX_PENDING_CHANGES (10) can be pending.
    const replies = await Promise.all(Array.from({ length: 100 }, (_, i) => t.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 1) + i * 3_600_000, quantity: 2 + (i % 5) })));
    const codes = replies.map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(10);
    expect(codes.filter((c) => c !== 201).every((c) => c === 409)).toBe(true);
    for (const r of replies.filter((x) => x.status === 409)) expect(r.body.error).toMatchObject({ code: "invalid_state", message: "a subscription can have at most 10 pending scheduled changes" });
    expect((await t.call("GET", path(subscription.id))).body.items).toHaveLength(10);
    // 100 reads at once.
    const reads = await Promise.all(Array.from({ length: 100 }, () => t.call("GET", path(subscription.id, "?limit=5"))));
    expect(reads.every((r) => r.status === 200 && r.body.items.length === 5)).toBe(true);
  });

  it("the rate limit answers 429 in the documented shape", async () => {
    t = await startServer({ rateLimitPerMinute: 20 });
    const replies = await Promise.all(Array.from({ length: 30 }, () => t.call("GET", "/v1/currencies")));
    const limited = replies.filter((r) => r.status === 429);
    expect(limited.length).toBe(10);
    for (const r of limited) {
      expect(r.body).toEqual({ error: { code: "rate_limited", message: "too many requests" } });
      expect(r.headers.get("retry-after")).toBe("60");
    }
  });
});
