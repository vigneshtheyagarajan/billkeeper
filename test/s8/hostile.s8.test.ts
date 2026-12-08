/**
 * Slice 8, item 11: hostile input on the API. Every request below must get a clean answer (a JSON error from
 * Billkeeper, or Node's own bare 400/431 for requests HTTP itself forbids), must leave nothing half-written, and the
 * server must keep working afterwards: each test ends by checking /healthz and a real write.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_BODY_BYTES } from "../../src/api/http.js";
import { API_KEY, type TestBilling, errorOf, useBilling } from "../helpers/index.js";
import { type Api, bodyOf, fingerprint, startApi, statusOf } from "./http.s8.js";

let current: { t: TestBilling; api: Api } | null = null;

async function server() {
  const t = useBilling();
  const api = await startApi(t);
  current = { t, api };
  return current;
}

/** The server still answers, still writes, and nothing but that write was added. */
afterEach(async () => {
  if (!current) return;
  const { t, api } = current;
  current = null;
  expect((await api.req("GET", "/healthz", { key: null })).status).toBe(200);
  const before = t.store.db.all("SELECT id FROM customers").length;
  const ok = await api.req("POST", "/v1/customers", { body: { email: `still-ok-${before}@example.test`, name: "Still OK" } });
  expect(ok.status).toBe(201);
  expect(t.store.db.all("SELECT id FROM customers").length).toBe(before + 1);
});

const head = (extra: string, body = "") =>
  `POST /v1/customers HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${API_KEY}\r\nContent-Type: application/json\r\n${extra}Connection: close\r\n\r\n${body}`;

describe("very large bodies", () => {
  it("refuses a body over 256 KiB by its declared length, and when it is streamed without one", async () => {
    const { t, api } = await server();
    const before = fingerprint(t);
    const big = JSON.stringify({ email: "big@example.test", name: "x".repeat(MAX_BODY_BYTES) });
    const declared = await api.req("POST", "/v1/customers", { body: big });
    expect(declared.status).toBe(400);
    expect(errorOf(declared.body)).toEqual({ code: "validation_failed", message: "request body is too large", details: { limit: 262144 } });
    const chunk = "x".repeat(MAX_BODY_BYTES + 1);
    const streamed = await api.raw(head("Transfer-Encoding: chunked\r\n", `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`));
    expect(statusOf(streamed)).toBe(400);
    expect(errorOf(bodyOf(streamed)).message).toBe("request body is too large");
    expect(fingerprint(t)).toEqual(before);
  });

  it("accepts a body of exactly 256 KiB and refuses one byte more", async () => {
    const { api } = await server();
    const json = JSON.stringify({ email: "edge@example.test", name: "Edge" });
    const exact = json + " ".repeat(MAX_BODY_BYTES - json.length);
    expect((await api.req("POST", "/v1/customers", { body: exact })).status).toBe(201);
    const over = JSON.stringify({ email: "edge2@example.test", name: "Edge" });
    // The server answers 400 and closes the connection without reading the rest, so the client may see the reset first.
    const refused = await api.req("POST", "/v1/customers", { body: over + " ".repeat(MAX_BODY_BYTES - over.length + 1) }).then((r) => r.status, () => "connection closed");
    expect([400, "connection closed"]).toContain(refused);
  });
});

describe("deeply nested JSON", () => {
  it("answers 100,000 nested arrays and 10,000 nested objects with a 400, without a crash", async () => {
    const { t, api } = await server();
    const before = fingerprint(t);
    const arrays = await api.req("POST", "/v1/customers", { body: "[".repeat(100_000) + "]".repeat(100_000) });
    expect([arrays.status, errorOf(arrays.body).message]).toEqual([400, "body must be a JSON object"]);
    const objects = await api.req("POST", "/v1/customers", { body: `{"email":"deep@example.test","name":"d","metadata":${'{"a":'.repeat(10_000)}1${"}".repeat(10_000)}}` });
    expect([objects.status, errorOf(objects.body).message]).toEqual([400, "metadata.a must be a string of at most 500 characters"]);
    expect(fingerprint(t)).toEqual(before);
  });

  it("BUG-43 fixed: nesting inside an imported coupon is refused as an unknown field, a clean 400, nothing stored (before: a 500)", async () => {
    const { t, api } = await server();
    const before = fingerprint(t);
    const deep = "[".repeat(20_000) + "]".repeat(20_000);
    const r = await api.req("POST", "/v1/catalog", { body: `{"version":1,"plans":[],"coupons":[{"code":"DEEP","x":${deep}}]}` });
    expect(r.status).toBe(400);
    expect(errorOf(r.body)).toMatchObject({ code: "validation_failed", message: expect.stringMatching(/^coupons\[0\]: x is not a field/) });
    expect(fingerprint(t)).toEqual(before);
  });
});

describe("null bytes", () => {
  it("keeps a NUL inside a JSON string (a name) exactly, and answers a NUL in the path with a clean 404", async () => {
    const { api } = await server();
    const made = await api.req("POST", "/v1/customers", { body: { email: "nul@example.test", name: "a\u0000b" } });
    expect(made.status).toBe(201);
    expect((await api.req("GET", `/v1/customers/${made.body.id}`)).body.name).toBe("a\u0000b");
    const path = await api.req("GET", "/v1/customers/cus_%00abc");
    expect([path.status, errorOf(path.body).code]).toEqual([404, "not_found"]);
  });

  it("refuses a raw NUL in a header at the HTTP level (Node's bare 400)", async () => {
    const { api } = await server();
    const r = await api.raw(`GET /v1/customers HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${API_KEY}\r\nX-Note: a\u0000b\r\nConnection: close\r\n\r\n`);
    expect(statusOf(r)).toBe(400);
  });

  it("BUG-55 fixed: an email with a NUL or another control character is refused; letters beyond ASCII are still fine", async () => {
    const { api } = await server();
    for (const email of ["n\u0000b@example.test", "bell\u0007@example.test", "del\u007f@example.test", "c1\u0085@example.test"]) {
      const r = await api.req("POST", "/v1/customers", { body: { email, name: "Ctl" } });
      expect(r.status, JSON.stringify(email)).toBe(400);
      expect(r.body.error.code).toBe("validation_failed");
    }
    expect((await api.req("POST", "/v1/customers", { body: { email: "zoë.ünal@example.test", name: "Ok" } })).status).toBe(201);
  });

  it("BUG-55: an email with a control character is refused", async () => {
    const { api } = await server();
    const r = await api.req("POST", "/v1/customers", { body: { email: "n\u0000b@example.test", name: "Ctl" } });
    expect(r.status).toBe(400);
  });
});

describe("lone surrogates and broken UTF-8", () => {
  it("keeps an escaped lone surrogate exactly (it round-trips through the API)", async () => {
    const { api } = await server();
    const made = await api.req("POST", "/v1/customers", { body: '{"email":"ls@example.test","name":"a\\ud800b"}' });
    expect(made.status).toBe(201);
    expect(made.text).toContain("a\\ud800b");
    expect((await api.req("GET", `/v1/customers/${made.body.id}`)).body.name).toBe("a\ud800b");
  });

  it("D53: replaces bytes that are not UTF-8 (an encoded surrogate, 0xFF) with U+FFFD, silently", async () => {
    const { api } = await server();
    const body = Buffer.concat([Buffer.from('{"email":"bytes@example.test","name":"a'), Buffer.from([0xed, 0xa0, 0x80, 0xff]), Buffer.from('b"}')]);
    const made = await api.req("POST", "/v1/customers", { body });
    expect(made.status).toBe(201);
    expect(made.body.name).toBe("a\ufffd\ufffd\ufffd\ufffdb");
  });
});

describe("very long and duplicate headers", () => {
  it("answers one 20 KB header, 3,000 headers and a 20 KB URL with Node's 431, and a 15 KB key with 401", async () => {
    const { api } = await server();
    const long = await api.raw(`GET /v1/customers HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${API_KEY}\r\nX-Long: ${"a".repeat(20_000)}\r\nConnection: close\r\n\r\n`);
    expect(statusOf(long)).toBe(431);
    const many = await api.raw(`GET /v1/customers HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${API_KEY}\r\n${Array.from({ length: 3000 }, (_, i) => `X-H${i}: v`).join("\r\n")}\r\nConnection: close\r\n\r\n`);
    expect(statusOf(many)).toBe(431);
    expect((await api.req("GET", `/v1/customers?x=${"b".repeat(20_000)}`)).status).toBe(431);
    const key = await api.req("GET", "/v1/customers", { key: "k".repeat(15_000) });
    expect([key.status, errorOf(key.body).code]).toEqual([401, "unauthorized"]);
  });

  it("D54: of two Authorization headers only the first counts", async () => {
    const { api } = await server();
    const get = (first: string, second: string) => api.raw(`GET /v1/customers HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${first}\r\nAuthorization: Bearer ${second}\r\nConnection: close\r\n\r\n`);
    expect(statusOf(await get("wrong-key-0123456789", API_KEY))).toBe(401);
    expect(statusOf(await get(API_KEY, "wrong-key-0123456789"))).toBe(200);
  });

  it("D54: two Idempotency-Key headers are refused with a 400 and nothing is stored (not joined into one key)", async () => {
    const { t, api } = await server();
    const body = '{"email":"two-keys@example.test","name":"Two"}';
    const r = await api.raw(head(`Idempotency-Key: key-one-1234\r\nIdempotency-Key: key-two-1234\r\nContent-Length: ${body.length}\r\n`, body));
    expect(statusOf(r)).toBe(400);
    expect(t.store.db.all("SELECT key FROM idempotency_keys")).toEqual([]);
  });

  it("refuses two different Content-Length headers, and Content-Length with Transfer-Encoding, at the HTTP level", async () => {
    const { t, api } = await server();
    const before = fingerprint(t);
    const body = '{"email":"smuggle@example.test","name":"S"}';
    expect(statusOf(await api.raw(head(`Content-Length: 5\r\nContent-Length: ${body.length}\r\n`, body)))).toBe(400);
    expect(statusOf(await api.raw(head(`Content-Length: 4\r\nTransfer-Encoding: chunked\r\n`, "0\r\n\r\n")))).toBe(400);
    expect(statusOf(await api.raw("GARBAGE\r\n\r\n"))).toBe(400);
    expect(fingerprint(t)).toEqual(before);
  });

  it("D54: of two Content-Type headers only the first counts", async () => {
    const { api } = await server();
    const body = '{"email":"two-types@example.test","name":"T"}';
    const r = await api.raw(`POST /v1/customers HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${API_KEY}\r\nContent-Type: text/plain\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    expect([statusOf(r), errorOf(bodyOf(r)).message]).toEqual([400, "send the body as application/json"]);
  });
});

describe("content types", () => {
  it("refuses a body without a JSON content type, or with a form or text type", async () => {
    const { t, api } = await server();
    const before = fingerprint(t);
    for (const type of [undefined, "text/plain", "application/x-www-form-urlencoded", "application/xml"]) {
      const r = await api.req("POST", "/v1/customers", { body: { email: "typed@example.test", name: "T" }, headers: { "content-type": type } });
      expect([r.status, errorOf(r.body).message], String(type)).toEqual([400, "send the body as application/json"]);
    }
    const form = await api.req("POST", "/v1/customers", { body: "email=a%40b.c&name=x", headers: { "content-type": "application/json" } });
    expect([form.status, errorOf(form.body).message]).toEqual([400, "request body is not valid JSON"]);
    expect(fingerprint(t)).toEqual(before);
  });

  it("D55: accepts any content type that contains \"json\", in any case", async () => {
    const { api } = await server();
    let n = 0;
    for (const type of ["APPLICATION/JSON; charset=latin1", "application/jsonp", "text/json", "multipart/form-data; boundary=json"]) {
      const r = await api.req("POST", "/v1/customers", { body: { email: `typed-${n++}@example.test`, name: "T" }, headers: { "content-type": type } });
      expect(r.status, type).toBe(201);
    }
  });

  it("needs no content type when there is no body", async () => {
    const { t, api } = await server();
    const c = t.customer();
    const r = await api.req("DELETE", `/v1/customers/${c.id}`, { headers: { "content-type": undefined } });
    expect(r.status).toBe(200);
  });
});

describe("a client that goes away", () => {
  it("survives a body cut off in the middle", async () => {
    const { t, api } = await server();
    const before = fingerprint(t);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await api.raw(head("Content-Length: 100\r\n", '{"email":"half'), 300);
    expect(r).toBe(""); // nothing was answered before the client left
    await new Promise((resolve) => setTimeout(resolve, 50));
    quiet.mockRestore();
    expect(fingerprint(t)).toEqual(before);
  });
});
