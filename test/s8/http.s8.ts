/**
 * Slice 8 helpers: a real API server on a loopback port, and two clients that, unlike fetch, can send anything:
 *   - `req` (node:http): any method, any header, a body on any method, no automatic content type;
 *   - `raw` (node:net): bytes exactly as written, for requests no well-behaved client would send.
 * Nothing here reaches beyond 127.0.0.1.
 */
import { type IncomingHttpHeaders, request } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { onTestFinished } from "vitest";
import { type ServerOptions, createApp } from "../../src/api/server.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { API_KEY, type TestBilling } from "../helpers/index.js";

export interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
  /** Parsed JSON, or null when the body is empty or not JSON. */
  readonly body: any;
}

export interface ReqOptions {
  /** A string or Buffer is sent as is; anything else is JSON-encoded. Leave out for no body. */
  readonly body?: unknown;
  /** Extra headers; a header set to undefined is removed. */
  readonly headers?: Record<string, string | string[] | undefined>;
  /** The API key to present; null sends no Authorization header. Defaults to the right key. */
  readonly key?: string | null;
}

export interface Api {
  readonly port: number;
  close(): Promise<void>;
  req(method: string, path: string, opts?: ReqOptions): Promise<Reply>;
  /** Send raw bytes; resolves with everything the server wrote back before closing. */
  raw(bytes: string | Buffer, timeoutMs?: number): Promise<string>;
}

export function parseBody(text: string): any {
  try {
    return text === "" ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** A server for one test; closed when the test finishes. */
export async function startApi<G extends PaymentGateway>(t: TestBilling<G>, options: Partial<ServerOptions> = {}): Promise<Api> {
  const api = await startApiFor(t, options);
  onTestFinished(() => api.close());
  return api;
}

/** A server closed by the caller (for servers shared by the tests of a describe block). */
export async function startApiFor<G extends PaymentGateway>(t: TestBilling<G>, options: Partial<ServerOptions> = {}): Promise<Api> {
  const { server } = createApp(t.billing, { apiKey: API_KEY, rateLimitPerMinute: 0, ...options });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    req(method, path, opts = {}) {
      const headers: Record<string, string | string[]> = {};
      const key = opts.key === undefined ? API_KEY : opts.key;
      if (key !== null) headers["authorization"] = `Bearer ${key}`;
      let payload: Buffer | undefined;
      if (opts.body !== undefined) {
        payload = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body), "utf8");
        headers["content-type"] = "application/json";
        headers["content-length"] = String(payload.length);
      }
      for (const [k, v] of Object.entries(opts.headers ?? {})) {
        if (v === undefined) delete headers[k.toLowerCase()];
        else headers[k.toLowerCase()] = v;
      }
      return new Promise<Reply>((resolve, reject) => {
        const r = request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body: parseBody(text) });
          });
          res.on("error", reject);
        });
        r.on("error", reject);
        if (payload) r.write(payload);
        r.end();
      });
    },
    raw(bytes, timeoutMs = 5000) {
      return new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1");
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => {
          socket.destroy();
          resolve(Buffer.concat(chunks).toString("utf8"));
        }, timeoutMs);
        socket.on("data", (c: Buffer) => chunks.push(c));
        socket.on("close", () => {
          clearTimeout(timer);
          resolve(Buffer.concat(chunks).toString("utf8"));
        });
        socket.on("error", (e) => {
          clearTimeout(timer);
          if ((e as NodeJS.ErrnoException).code === "ECONNRESET") resolve(Buffer.concat(chunks).toString("utf8"));
          else reject(e);
        });
        socket.write(bytes);
      });
    },
  };
}

/** The status code of a raw HTTP answer ("HTTP/1.1 400 Bad Request" -> 400), or 0 when nothing came back. */
export function statusOf(rawAnswer: string): number {
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(rawAnswer);
  return m ? Number(m[1]) : 0;
}

/** The body of a raw HTTP answer, parsed as JSON when it is JSON (chunked bodies are joined). */
export function bodyOf(rawAnswer: string): any {
  const i = rawAnswer.indexOf("\r\n\r\n");
  if (i < 0) return null;
  const head = rawAnswer.slice(0, i).toLowerCase();
  let rest = rawAnswer.slice(i + 4);
  if (head.includes("transfer-encoding: chunked")) {
    let out = "";
    for (;;) {
      const nl = rest.indexOf("\r\n");
      const size = parseInt(rest.slice(0, nl), 16);
      if (!size) break;
      out += rest.slice(nl + 2, nl + 2 + size);
      rest = rest.slice(nl + 2 + size + 2);
    }
    rest = out;
  }
  return parseBody(rest);
}

/**
 * A digest of every row of every table (optionally leaving some tables out), to prove a request changed nothing.
 * Tables are read in name order and rows in rowid order.
 */
export function fingerprint<G extends PaymentGateway>(t: TestBilling<G>, except: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const tables = t.store.db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => String(r["name"]));
  for (const name of tables) {
    if (except.includes(name)) continue;
    out[name] = JSON.stringify(t.store.db.all(`SELECT * FROM ${name} ORDER BY rowid`));
  }
  return out;
}
