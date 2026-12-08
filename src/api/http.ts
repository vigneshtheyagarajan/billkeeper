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

/** A query parameter a route reads, for the OpenAPI document. */
export interface QueryParam {
  readonly name: string;
  readonly type: "string" | "integer" | "boolean";
  readonly format?: string;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly default?: string | number | boolean;
  readonly description?: string;
}

/** What the OpenAPI document says about a route beyond its method and path (BUG-51). */
export interface RouteDoc {
  /** The query parameters the handler reads. */
  readonly query?: readonly QueryParam[];
  /** The success status: 201 for routes that create something, 200 (the default) otherwise. */
  readonly status?: 200 | 201;
  /** The content types of a text answer; the answer is JSON when absent. */
  readonly produces?: readonly string[];
  /** What a write does with its JSON body: needs it ("required", the default), may take it, or ignores it. */
  readonly body?: "required" | "optional" | "ignored";
}

export interface Route {
  readonly method: string;
  readonly pattern: string;
  readonly segments: readonly string[];
  readonly handler: Handler;
  /** Writes are protected by the idempotency-key header when one is sent. */
  readonly write: boolean;
  readonly doc: RouteDoc;
}

export function route(method: string, pattern: string, handler: Handler, doc: RouteDoc = {}): Route {
  return { method, pattern, segments: pattern.split("/").filter(Boolean), handler, write: method !== "GET", doc };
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
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new ValidationError("request body is too large", { limit: MAX_BODY_BYTES });
    chunks.push(buf);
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

/** Never leak internals: only errors Billkeeper threw on purpose are shown to the client. */
export function errorResponse(e: unknown): Res {
  // toJSON() already has the documented shape {"error": {"code", "message", "details"?}} (D56).
  if (isBillingError(e)) return { status: e.status, body: e.toJSON() };
  return { status: 500, body: { error: { code: "internal_error", message: "something went wrong on our side" } } };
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
