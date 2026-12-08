import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEY, type TestServer, startServer } from "../api/server.js";
import { parseResponses, rawHttp } from "./kit.js";

/**
 * Item 4: header oddities. Each gets a clean answer in the documented error shape (or a correct success), nothing is
 * written by a refused request, and the server keeps working afterwards.
 */

let t: TestServer;
let n = 0;
beforeAll(async () => {
  t = await startServer();
});
afterAll(async () => {
  await t.close();
});

const customers = () => t.store.listCustomers(1000, null).items.length;
const body = () => JSON.stringify({ email: `h${n++}@example.com`, name: "H" });
function request(head: string[], payload = body(), extra = ""): string {
  return [`POST /v1/customers HTTP/1.1`, "host: x", ...head, "", payload + extra].join("\r\n");
}
const std = (payload: string) => [`authorization: Bearer ${KEY}`, "content-type: application/json", `content-length: ${Buffer.byteLength(payload)}`, "connection: close"];

/** Send raw bytes, then half-close (FIN): the server sees the end of the body early if the length says more. */
function halfClose(payload: string): Promise<string> {
  const u = new URL(t.base);
  return new Promise((resolve) => {
    let text = "";
    const s = connect(Number(u.port), u.hostname, () => {
      s.write(payload);
      s.end();
    });
    s.on("data", (c: Buffer) => (text += c.toString("latin1")));
    s.on("close", () => resolve(text));
    s.on("error", () => resolve(text));
    setTimeout(() => {
      s.destroy();
      resolve(text);
    }, 2000);
  });
}

describe("Idempotency-Key values", () => {
  it("too short, too long and far too long are refused; nothing is created", async () => {
    const before = customers();
    for (const [key, status, message] of [
      ["1234567", 400, "idempotency-key must be 8 to 100 characters"],
      ["k".repeat(101), 400, "idempotency-key must be 8 to 100 characters"],
      ["        ", 400, "idempotency-key must be 8 to 100 characters"],
    ] as const) {
      const r = await t.call("POST", "/v1/customers", body(), { "idempotency-key": key });
      expect(r.status).toBe(status);
      expect(r.body.error.message).toBe(message);
    }
    const huge = await t.call("POST", "/v1/customers", body(), { "idempotency-key": "k".repeat(20_000) });
    expect(huge.status).toBe(431);
    expect(huge.body.error.code).toBe("request_too_large");
    expect(customers()).toBe(before);
  });

  it("odd but valid keys (spaces, quotes, commas, Latin-1 and UTF-8 bytes) work as keys: the second request is a replay", async () => {
    for (const key of ['key with "quotes", commas and spaces', "ключ-идемпотентности", "clé-\u00e9\u00e8\u00ff-0001", "\u{1F511}-emoji-key"]) {
      const payload = body();
      const raw = Buffer.from(request([...std(payload), `idempotency-key: ${key}`], payload), "utf8");
      const [first] = parseResponses((await rawHttp(t.base, raw)).text);
      const [second] = parseResponses((await rawHttp(t.base, raw)).text);
      expect(first?.status, key).toBe(201);
      expect(second?.status, key).toBe(201);
      expect(second?.headers["idempotent-replay"]).toBe("true");
      expect(second?.body.id).toBe(first?.body.id);
    }
  });

  it("the same key with another body is a conflict; a key on a GET is ignored", async () => {
    const a = await t.call("POST", "/v1/customers", body(), { "idempotency-key": "conflict-key-1" });
    const b = await t.call("POST", "/v1/customers", body(), { "idempotency-key": "conflict-key-1" });
    expect([a.status, b.status]).toEqual([201, 409]);
    expect(b.body.error.message).toBe("this idempotency key was already used with a different request");
    expect((await t.call("GET", "/v1/customers?limit=1", undefined, { "idempotency-key": "x" })).status).toBe(200);
  });
});

describe("bearer token variants", () => {
  const variants: Array<[string, number]> = [
    [`Bearer ${KEY}`, 200],
    [`bearer ${KEY}`, 200],
    [`BEARER ${KEY}`, 200],
    [`Bearer    ${KEY}   `, 200],
    [`Bearer\t${KEY}`, 200],
    [`Bearer ${KEY} extra`, 401],
    [`Bearer ${KEY.slice(0, -1)}`, 401],
    [`Bearer ${KEY}x`, 401],
    [`Token ${KEY}`, 401],
    [`Basic ${Buffer.from(`user:${KEY}`).toString("base64")}`, 401],
    ["Bearer", 401],
    ["Bearer ", 401],
    [KEY, 401],
    ["", 401],
    [`Bearer ${"x".repeat(8000)}`, 401],
  ];
  for (const [value, status] of variants) {
    it(`${JSON.stringify(value.replace(KEY, "<key>").slice(0, 40))} -> ${status}`, async () => {
      const r = await t.call("GET", "/v1/customers?limit=1", undefined, { authorization: value });
      expect(r.status).toBe(status);
      if (status === 401) expect(r.body.error).toMatchObject({ code: "unauthorized", message: "missing or invalid API key" });
    });
  }

  it("a control character in the header is refused before routing; two authorization headers: Node keeps the first", async () => {
    const [bad] = parseResponses((await rawHttp(t.base, `GET /v1/customers HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${KEY}\u0000\r\n\r\n`)).text);
    expect(bad).toMatchObject({ status: 400, body: { error: { code: "bad_request" } } });
    const first = (order: string[]) => rawHttp(t.base, `GET /v1/customers?limit=1 HTTP/1.1\r\nhost: x\r\n${order.map((v) => `authorization: ${v}\r\n`).join("")}connection: close\r\n\r\n`);
    expect(parseResponses((await first([`Bearer ${KEY}`, "Bearer wrong"])).text)[0]?.status).toBe(200);
    expect(parseResponses((await first(["Bearer wrong", `Bearer ${KEY}`])).text)[0]?.status).toBe(401);
  });
});

describe("Content-Length that does not match the body", () => {
  it("a body shorter than its Content-Length, then the client stops sending: 400, nothing created", async () => {
    const before = customers();
    const payload = body();
    const head = [`authorization: Bearer ${KEY}`, "content-type: application/json", `content-length: ${payload.length + 50}`];
    const [r] = parseResponses(await halfClose(request(head, payload)));
    // Node notices the early end itself (the request is not valid HTTP) or our body reader does (cut short); either
    // way the answer is a 400 in the documented shape.
    expect(r?.status).toBe(400);
    expect(["the request is not valid HTTP", "the request body was cut short before the end"]).toContain(r?.body.error.message);
    expect(customers()).toBe(before);
  });

  it("a body longer than its Content-Length: the request reads only what was declared (invalid JSON), the rest is not HTTP", async () => {
    const before = customers();
    const payload = body();
    const text = (await rawHttp(t.base, request([`authorization: Bearer ${KEY}`, "content-type: application/json", "content-length: 10"], payload))).text;
    const statuses = parseResponses(text).map((r) => r.status);
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((s) => s === 400)).toBe(true);
    expect(customers()).toBe(before);
  });

  for (const [name, lengthHeaders] of [
    ["two different Content-Length headers", ["content-length: 5", "content-length: 6"]],
    ["a Content-Length that is not a number", ["content-length: abc"]],
    ["a negative Content-Length", ["content-length: -1"]],
    ["Content-Length and chunked together", ["content-length: 5", "transfer-encoding: chunked"]],
  ] as const) {
    it(`${name}: 400 before routing, nothing created`, async () => {
      const before = customers();
      const payload = body();
      const [r] = parseResponses((await rawHttp(t.base, request([`authorization: Bearer ${KEY}`, "content-type: application/json", ...lengthHeaders], payload))).text);
      expect(r).toMatchObject({ status: 400, body: { error: { code: "bad_request", message: "the request is not valid HTTP" } } });
      expect(customers()).toBe(before);
    });
  }
});

describe("duplicate headers", () => {
  it("two Idempotency-Key headers: refused (see defects.test.ts); two Content-Type headers: the first counts", async () => {
    const payload = body();
    const [ct] = parseResponses((await rawHttp(t.base, request([`authorization: Bearer ${KEY}`, "content-type: application/json", "content-type: text/plain", `content-length: ${payload.length}`, "connection: close"], payload))).text);
    expect(ct?.status).toBe(201);
    const payload2 = body();
    const [ct2] = parseResponses((await rawHttp(t.base, request([`authorization: Bearer ${KEY}`, "content-type: text/plain", "content-type: application/json", `content-length: ${payload2.length}`, "connection: close"], payload2))).text);
    expect(ct2).toMatchObject({ status: 400, body: { error: { message: "send the body as application/json" } } });
  });

  it("two X-Request-Id headers are echoed joined and cut to 64 characters", async () => {
    const [r] = parseResponses((await rawHttp(t.base, `GET /healthz HTTP/1.1\r\nhost: x\r\nx-request-id: ${"a".repeat(50)}\r\nx-request-id: ${"b".repeat(50)}\r\nconnection: close\r\n\r\n`)).text);
    expect(r?.status).toBe(200);
    expect(r?.headers["x-request-id"]).toBe(`${"a".repeat(50)}, ${"b".repeat(12)}`);
  });
});

describe("afterwards", () => {
  it("the server still answers reads and writes", async () => {
    expect((await t.call("GET", "/healthz")).status).toBe(200);
    expect((await t.call("POST", "/v1/customers", body())).status).toBe(201);
  });
});
