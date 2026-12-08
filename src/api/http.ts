import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AuthError, BillingError, ValidationError, isBillingError } from "../util/errors.js";

export const MAX_BODY_BYTES = 256 * 1024;

export interface Req {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly params: Record<string, string>;
  readonly headers: IncomingMessage["headers"];
  readonly body: unknown;
  readonly rawBody: string;
}

export interface Res {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
  /** What a replay under the same Idempotency-Key gets instead of `body` (a secret shown once is masked there). */
  readonly replayBody?: unknown;
  /** Raw text instead of JSON (for CSV and HTML). */
  readonly text?: { readonly contentType: string; readonly content: string };
}

export type Handler = (req: Req) => Promise<Res> | Res;

export interface Route {
  readonly method: string;
  readonly pattern: string;
  readonly segments: readonly string[];
  readonly handler: Handler;
  /** Writes are protected by the idempotency-key header when one is sent. */
  readonly write: boolean;
}

export function route(method: string, pattern: string, handler: Handler): Route {
  return { method, pattern, segments: pattern.split("/").filter(Boolean), handler, write: method !== "GET" };
}

/** Match "/v1/customers/:id" style patterns. Returns the captured params or null. */
export function matchRoute(r: Route, method: string, path: string): Record<string, string> | null {
  if (r.method !== method) return null;
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== r.segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const seg = r.segments[i] as string;
    const part = parts[i] as string;
    if (seg.startsWith(":")) {
      try {
        params[seg.slice(1)] = decodeURIComponent(part);
      } catch {
        return null;
      }
    } else if (seg !== part) return null;
  }
  return params;
}

export async function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new ValidationError("request body is too large", { limit: MAX_BODY_BYTES });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > MAX_BODY_BYTES) throw new ValidationError("request body is too large", { limit: MAX_BODY_BYTES });
      chunks.push(buf);
    }
  } catch (e) {
    if (e instanceof ValidationError) throw e;
    // The client went away before sending the whole body (fewer bytes than its Content-Length, a reset). That is the
    // client's doing, not a bug here: answer (if anyone still listens) with a plain error and log nothing.
    throw new ValidationError("the request body was cut short before the end");
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseJson(raw: string): unknown {
  if (raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError("request body is not valid JSON");
  }
}

/** Constant-time comparison of a presented API key against the configured one. */
export function keyMatches(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function bearerToken(header: string | string[] | undefined): string {
  const v = Array.isArray(header) ? header[0] : header;
  if (!v) throw new AuthError();
  const m = /^Bearer\s+(.+)$/i.exec(v.trim());
  if (!m) throw new AuthError();
  return (m[1] as string).trim();
}

export function hashRequest(method: string, path: string, rawBody: string): string {
  return createHash("sha256").update(`${method}\n${path}\n${rawBody}`).digest("hex");
}

export function send(res: ServerResponse, out: Res, requestId: string): void {
  const base = { "x-request-id": requestId, "cache-control": "no-store", "x-content-type-options": "nosniff", ...(out.headers ?? {}) };
  if (out.text) {
    res.writeHead(out.status, { ...base, "content-type": out.text.contentType });
    res.end(out.text.content);
    return;
  }
  const payload = out.body === undefined ? "" : JSON.stringify(out.body);
  res.writeHead(out.status, { ...base, "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

/**
 * Never leak internals: only errors Billkeeper threw on purpose are shown to the client. The body is the documented
 * { "error": { "code", "message", "details"? } }. Before 0.2 these errors came back nested one level deeper
 * ({ "error": { "error": { ... } } }); that copy is kept at error.error, unchanged, so clients that read it still work.
 */
export function errorResponse(e: unknown): Res {
  // toJSON() already has the documented shape {"error": {"code", "message", "details"?}} (D56).
  if (isBillingError(e)) {
    // A busy database is worth retrying shortly: say when.
    return { status: e.status, body: e.toJSON(), ...(e.code === "busy" ? { headers: { "retry-after": "1" } } : {}) };
  }
  return { status: 500, body: { error: { code: "internal_error", message: "something went wrong on our side" } } };
}

/**
 * The first key that appears twice in one object of a JSON text, or null. JSON.parse silently keeps the last one, so
 * {"quantity":1,"quantity":1000} would quietly mean 1000; the routes added in 0.2 refuse it. Call it only on text that
 * JSON.parse accepted. Iterative, so deep nesting cannot overflow the stack.
 */
export function firstDuplicateKey(raw: string): string | null {
  const stack: Array<Set<string> | null> = [];
  let expectKey = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < raw.length && raw[j] !== '"') j += raw[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top) {
        const key = JSON.parse(raw.slice(i, j + 1)) as string;
        if (top.has(key)) return key;
        top.add(key);
        expectKey = false;
      }
      i = j;
    } else if (ch === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (ch === "[") {
      stack.push(null);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === ",") {
      expectKey = stack[stack.length - 1] instanceof Set;
    }
  }
  return null;
}

export function ok(body: unknown, status = 200): Res {
  return { status, body };
}

export function created(body: unknown): Res {
  return { status: 201, body };
}

export function parseLimit(query: URLSearchParams, fallback = 50, max = 200): number {
  const raw = query.get("limit");
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new ValidationError(`limit must be a whole number from 1 to ${max}`);
  return n;
}

export type { BillingError };
