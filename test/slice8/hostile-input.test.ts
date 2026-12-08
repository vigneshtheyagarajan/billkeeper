import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEY, type TestServer, seed, startServer } from "../api/server.js";
import { parseResponses, rawHttp } from "./kit.js";

/**
 * Item 2: hostile input to the scheduled-change routes. Every request gets a clean answer in the documented error
 * shape (or, where the input is harmless, is stored exactly as given), nothing is half-written, nothing leaks onto
 * Object.prototype, and the server keeps answering.
 */

let t: TestServer;
let subId = "";
let proId = "";
const path = (rest = "") => `/v1/subscriptions/${subId}/scheduled-changes${rest}`;

beforeAll(async () => {
  t = await startServer();
  const s = await seed(t);
  subId = s.subscription.id;
  proId = s.pro.id;
});
afterAll(async () => {
  await t.close();
});

async function pending(): Promise<any[]> {
  return (await t.call("GET", path("?status=pending&limit=200"))).body.items;
}

function expectError(r: { status: number; body: any }, status: number, message: RegExp | string) {
  expect(r.status).toBe(status);
  expect(Object.keys(r.body)).toEqual(["error"]);
  expect(r.body.error.code).toBe(status === 400 ? "validation_failed" : status === 404 ? "not_found" : r.body.error.code);
  if (typeof message === "string") expect(r.body.error.message).toBe(message);
  else expect(r.body.error.message).toMatch(message);
}

describe("hostile bodies on POST /v1/subscriptions/:id/scheduled-changes", () => {
  it("a very large body is refused whole, declared or streamed, and the connection is closed", async () => {
    const big = JSON.stringify({ atPeriodEnd: true, cancel: true, reason: "x".repeat(1_000_000) });
    expectError(await t.call("POST", path(), big), 400, "request body is too large");
    const streamed = await rawHttp(t.base, `POST ${path()} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${KEY}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n` + `10000\r\n${"x".repeat(0x10000)}\r\n`.repeat(6));
    expect(parseResponses(streamed.text)[0]).toMatchObject({ status: 400, body: { error: { message: "request body is too large" } } });
    expect(streamed.closed).toBe(true);
    expect(await pending()).toEqual([]);
  });

  it("deeply nested JSON (100 000 levels) is refused without a stack overflow", async () => {
    expectError(await t.call("POST", path(), "[".repeat(100_000) + "]".repeat(100_000)), 400, "body must be a JSON object");
    expectError(await t.call("POST", path(), `{"atPeriodEnd":true,"cancel":true,"reason":${"[".repeat(100_000)}${"]".repeat(100_000)}}`), 400, "reason must be a string");
    expectError(await t.call("POST", path(), `{"atPeriodEnd":true,"cancel":true,"x":${'{"a":'.repeat(40_000)}1${"}".repeat(40_000)}}`), 400, /x is not a field of the request body/);
    // Unbalanced nesting is not JSON at all.
    expectError(await t.call("POST", path(), "{".repeat(100_000)), 400, "request body is not valid JSON");
    expect(await pending()).toEqual([]);
  });

  it("null bytes: refused in ids (no such plan or coupon), kept as given in a reason", async () => {
    expectError(await t.call("POST", path(), { atPeriodEnd: true, planId: `${proId}\u0000` }), 404, `plan ${proId}\u0000 does not exist`);
    expectError(await t.call("POST", path(), { atPeriodEnd: true, couponCode: "SAVE\u000020" }), 400, "a coupon code is 3 to 32 characters: letters, digits, _ and -");
    const r = await t.call("POST", path(), { atPeriodEnd: true, cancel: true, reason: "a\u0000b\u0001c" });
    expect(r.status).toBe(201);
    expect(r.body.action.reason).toBe("a\u0000b\u0001c");
    expect(r.text).toContain("a\\u0000b\\u0001c");
    expect((await t.call("GET", path(`/${r.body.id}`))).body.action.reason).toBe("a\u0000b\u0001c");
    expect((await t.call("POST", path(`/${r.body.id}/cancel`))).status).toBe(200);
  });

  it("lone surrogates and invalid UTF-8 do not break storage or the response", async () => {
    const r = await t.call("POST", path(), '{"atPeriodEnd":true,"cancel":true,"reason":"\\ud800 and \\udfff"}');
    expect(r.status).toBe(201);
    expect(r.body.action.reason).toBe("\ud800 and \udfff");
    expect(r.text).toContain("\\ud800 and \\udfff");
    expect((await t.call("GET", path(`/${r.body.id}`))).body.action.reason).toBe("\ud800 and \udfff");
    expect((await t.call("POST", path(`/${r.body.id}/cancel`))).status).toBe(200);
    expectError(await t.call("POST", path(), '{"atPeriodEnd":true,"couponCode":"\\ud800AB"}'), 400, "a coupon code is 3 to 32 characters: letters, digits, _ and -");
    // Bytes that are not UTF-8 at all become U+FFFD: here inside a field name, which is then unknown.
    const raw = Buffer.concat([Buffer.from('{"atPeriodEnd":true,"'), Buffer.from([0xff, 0xfe]), Buffer.from('":1}')]);
    const res = await rawHttp(t.base, Buffer.concat([Buffer.from(`POST ${path()} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${KEY}\r\ncontent-type: application/json\r\ncontent-length: ${raw.length}\r\nconnection: close\r\n\r\n`), raw]));
    expect(parseResponses(res.text)[0]).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("\ufffd\ufffd is not a field of the request body") } } });
    expect(await pending()).toEqual([]);
  });

  it('keys named "__proto__", "constructor" and "prototype" are unknown fields, and nothing reaches Object.prototype', async () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expectError(await t.call("POST", path(), `{"atPeriodEnd":true,"quantity":3,"${key}":{"cancel":true,"polluted":"yes"}}`), 400, new RegExp(`${key} is not a field of the request body`));
    }
    expectError(await t.call("POST", path(), '{"__proto__":{"quantity":5},"atPeriodEnd":true}'), 400, /__proto__ is not a field of the request body/);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(({} as Record<string, unknown>)["cancel"]).toBeUndefined();
    expect(await pending()).toEqual([]);
  });

  it("repeated keys are refused, however they are spelled", async () => {
    expectError(await t.call("POST", path(), '{"atPeriodEnd":true,"quantity":3,"quantity":4}'), 400, "the body gives quantity more than once");
    expectError(await t.call("POST", path(), '{"atPeriodEnd":true,"quantity":3,"quan\\u0074ity":4}'), 400, "the body gives quantity more than once");
    expectError(await t.call("POST", path(), '{"effectiveAt":"2025-03-01T00:00:00Z","atPeriodEnd":true,"atPeriodEnd":false,"quantity":3}'), 400, "the body gives atPeriodEnd more than once");
    expect(await pending()).toEqual([]);
  });

  const wrong: Array<[string, string, string | RegExp]> = [
    ["quantity as a string", '{"atPeriodEnd":true,"quantity":"3"}', "quantity must be an integer"],
    ["quantity with a fraction", '{"atPeriodEnd":true,"quantity":3.5}', "quantity must be an integer"],
    ["quantity 1e400 (Infinity)", '{"atPeriodEnd":true,"quantity":1e400}', "quantity must be an integer"],
    ["quantity -0", '{"atPeriodEnd":true,"quantity":-0}', "quantity must be between 1 and 1000000"],
    ["quantity as an array", '{"atPeriodEnd":true,"quantity":[3]}', "quantity must be an integer"],
    ["quantity as an object", '{"atPeriodEnd":true,"quantity":{"valueOf":3}}', "quantity must be an integer"],
    ["effectiveAt as digits in a string", '{"effectiveAt":"1767225600000","quantity":3}', /effectiveAt must be an ISO-8601 time with a zone/],
    ["effectiveAt with a fraction of a millisecond", '{"effectiveAt":1767225600000.5,"quantity":3}', "effectiveAt must be a non-negative integer of milliseconds"],
    ["effectiveAt negative", '{"effectiveAt":-1,"quantity":3}', "effectiveAt must be a non-negative integer of milliseconds"],
    ["effectiveAt true", '{"effectiveAt":true,"quantity":3}', "effectiveAt must be a time"],
    ["atPeriodEnd as a string", '{"atPeriodEnd":"true","quantity":3}', "atPeriodEnd must be true or false"],
    ["atPeriodEnd as 1", '{"atPeriodEnd":1,"quantity":3}', "atPeriodEnd must be true or false"],
    ["cancel as a string", '{"atPeriodEnd":true,"cancel":"yes"}', "cancel must be true or false"],
    ["planId as a number", '{"atPeriodEnd":true,"planId":42}', "planId must be a string"],
    ["planId empty", '{"atPeriodEnd":true,"planId":""}', "planId must not be empty"],
    ["planId blank", '{"atPeriodEnd":true,"planId":"   "}', "planId must not be empty"],
    ["couponCode as an array", '{"atPeriodEnd":true,"couponCode":["SAVE20"]}', "couponCode must be a string"],
    ["prorationBehavior unknown", '{"atPeriodEnd":true,"quantity":3,"prorationBehavior":"sometimes"}', "prorationBehavior must be one of: create_prorations, none, always_invoice"],
    ["a body that is an array", "[1,2]", "body must be a JSON object"],
    ["a body that is null", "null", "body must be a JSON object"],
    ["a body that is a number", "42", "body must be a JSON object"],
    ["a body that is a string", '"quantity"', "body must be a JSON object"],
    ["trailing garbage", '{"atPeriodEnd":true,"quantity":3} x', "request body is not valid JSON"],
    ["single quotes", "{'atPeriodEnd':true}", "request body is not valid JSON"],
    ["a comment", '{"atPeriodEnd":true /* x */,"quantity":3}', "request body is not valid JSON"],
  ];
  for (const [name, body, message] of wrong) {
    it(`wrong type: ${name}`, async () => {
      expectError(await t.call("POST", path(), body), 400, message);
    });
  }

  it("a body without the JSON content type is refused; an empty body is refused", async () => {
    expectError(await t.call("POST", path(), '{"atPeriodEnd":true,"quantity":3}', { "content-type": "text/plain" }), 400, "send the body as application/json");
    expectError(await t.call("POST", path(), ""), 400, "body must be a JSON object");
  });
});

describe("hostile paths and queries", () => {
  it("odd subscription and change ids are not found, never an internal error", async () => {
    for (const id of ["%00", "..%2F..%2Fetc", "sub_%E2%80%AE", "%ZZ", "x".repeat(5000), "__proto__", "constructor"]) {
      const r = await t.call("GET", `/v1/subscriptions/${id}/scheduled-changes`);
      expect([400, 404], id.slice(0, 20)).toContain(r.status);
      expect(r.body.error.code).not.toBe("internal_error");
    }
    for (const id of ["%00", "sch_%FF", "x".repeat(5000), "__proto__"]) {
      const r = await t.call("POST", path(`/${id}/cancel`));
      expect([400, 404]).toContain(r.status);
    }
  });

  it("list queries with odd values are refused cleanly", async () => {
    for (const q of ["?status=pending%00", "?limit=1e2", "?limit=-1", "?limit=99999999999999999999", "?from=%00", "?after=" + "A".repeat(10_000), "?kind=plan&kind=plan", "?__proto__=1", "?status=" + "bogus,".repeat(1500)]) {
      const r = await t.call("GET", path(q));
      expect(r.status, q.slice(0, 30)).toBe(400);
      expect(r.body.error.code).toBe("validation_failed");
      expect(r.text.length).toBeLessThan(2000);
    }
    // The same value many times over is just that value.
    expect((await t.call("GET", path("?status=" + "pending,".repeat(1500)))).status).toBe(200);
    // A request line longer than Node's 16 KB header limit is refused before routing, in the same error shape.
    const huge = await t.call("GET", path("?status=" + "pending,".repeat(5000)));
    expect(huge.status).toBe(431);
    expect(huge.body).toEqual({ error: { code: "request_too_large", message: "the request line or headers are too large" } });
  });

  it("after all of it the server still answers and nothing was left behind", async () => {
    expect((await t.call("GET", "/healthz")).status).toBe(200);
    const r = await t.call("POST", path(), { atPeriodEnd: true, quantity: 3 });
    expect(r.status).toBe(201);
    expect((await pending()).map((c) => c.id)).toEqual([r.body.id]);
  });
});
