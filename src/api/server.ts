import { randomUUID } from "node:crypto";
import { type Server, createServer } from "node:http";
import { dispatchDue } from "../billing/dispatcher.js";
import type { Billing } from "../billing/engine.js";
import { AuthError, ConflictError, NotFoundError, ValidationError } from "../util/errors.js";
import { type Handler, type Route, bearerToken, errorResponse, hashRequest, keyMatches, matchRoute, parseJson, readBody, send } from "./http.js";
import { buildOpenApi } from "./openapi.js";
import { redactError } from "../util/cards.js";
import { buildRoutes } from "./routes.js";

/** Status stored for an idempotency key whose request is still running. */
const IDEMPOTENCY_PENDING = 0;
/** A reservation older than this was left by a process that died mid-request (requests time out after 30 s). */
const STALE_RESERVATION_MS = 5 * 60_000;

export interface ServerOptions {
  readonly apiKey: string;
  readonly allowPrivateWebhookHosts?: boolean;
  /** Max requests per key per minute; 0 disables. */
  readonly rateLimitPerMinute?: number;
}

/** A fixed-window limiter: simple, predictable and cheap. */
class RateLimiter {
  private window = 0;
  private count = 0;
  constructor(private readonly perMinute: number, private readonly now: () => number) {}

  allow(): boolean {
    if (this.perMinute <= 0) return true;
    const w = Math.floor(this.now() / 60_000);
    if (w !== this.window) {
      this.window = w;
      this.count = 0;
    }
    this.count += 1;
    return this.count <= this.perMinute;
  }
}

export function createApp(billing: Billing, options: ServerOptions): { server: Server; routes: readonly Route[] } {
  if (options.apiKey.length < 16) throw new Error("the API key must be at least 16 characters long");
  const routes = buildRoutes(billing, options);
  const limiter = new RateLimiter(options.rateLimitPerMinute ?? 600, () => Date.now());

  const server = createServer(async (req, res) => {
    const requestId = (req.headers["x-request-id"] as string | undefined)?.slice(0, 64) || randomUUID();
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const method = (req.method ?? "GET").toUpperCase();
      if (url.pathname === "/openapi.json") return send(res, { status: 200, body: buildOpenApi(routes) }, requestId);
      if (url.pathname === "/healthz") return send(res, { status: 200, body: { ok: true } }, requestId);
      if (!keyMatches(bearerToken(req.headers["authorization"]), options.apiKey)) throw new AuthError();
      if (!limiter.allow()) return send(res, { status: 429, body: { error: { code: "rate_limited", message: "too many requests" } }, headers: { "retry-after": "60" } }, requestId);

      let handler: Handler | undefined;
      let params: Record<string, string> = {};
      let write = false;
      let pathKnown = false;
      for (const r of routes) {
        const m = matchRoute(r, method, url.pathname);
        if (m) {
          handler = r.handler;
          params = m;
          write = r.write;
          break;
        }
        if (matchRoute({ ...r, method }, method, url.pathname)) pathKnown = true;
      }
      if (!handler) {
        if (pathKnown) return send(res, { status: 405, body: { error: { code: "method_not_allowed", message: "method not allowed" } } }, requestId);
        throw new NotFoundError("route", `${method} ${url.pathname}`);
      }

      const rawBody = write ? await readBody(req) : "";
      if (write && rawBody !== "" && !String(req.headers["content-type"] ?? "").toLowerCase().includes("json")) {
        throw new ValidationError("send the body as application/json");
      }
      const body = write ? parseJson(rawBody) : undefined;
      const idemKey = write ? (req.headers["idempotency-key"] as string | undefined) : undefined;
      if (idemKey !== undefined && (idemKey.length < 8 || idemKey.length > 100)) throw new ValidationError("idempotency-key must be 8 to 100 characters");

      if (idemKey) {
        // The key is reserved before the handler runs, so a retry that arrives while the first request still runs
        // (typically waiting on the gateway) cannot run the work a second time: it gets a 409 "still in progress" and
        // retries later, when it gets the stored answer. This holds across processes sharing the database.
        const hash = hashRequest(method, url.pathname, rawBody);
        for (;;) {
          const seen = billing.store.getIdempotent(idemKey);
          if (seen && seen.requestHash !== hash) throw new ConflictError("this idempotency key was already used with a different request");
          if (seen && seen.status !== IDEMPOTENCY_PENDING) {
            return send(res, { status: seen.status, body: JSON.parse(seen.response) as unknown, headers: { "idempotent-replay": "true" } }, requestId);
          }
          if (seen) {
            const reservedAt = billing.store.idempotentCreatedAt(idemKey) ?? 0;
            if (billing.clock.now() - reservedAt < STALE_RESERVATION_MS) {
              throw new ConflictError("a request with this idempotency key is still in progress; retry it later", { retryable: true });
            }
            billing.store.releaseIdempotent(idemKey); // left behind by a process that died mid-request
            continue;
          }
          if (!billing.store.reserveIdempotent(idemKey, hash, billing.clock.now())) continue; // another process won the race
          try {
            const out = await handler({ method, path: url.pathname, query: url.searchParams, params, headers: req.headers, body, rawBody });
            if (out.status < 500 && !out.text) billing.store.completeIdempotent(idemKey, JSON.stringify((out.replayBody !== undefined ? out.replayBody : out.body) ?? null), out.status);
            else billing.store.releaseIdempotent(idemKey);
            return send(res, out, requestId);
          } catch (e) {
            billing.store.releaseIdempotent(idemKey); // errors are not stored (D16): the key can be used again
            throw e;
          }
        }
      }
      const out = await handler({ method, path: url.pathname, query: url.searchParams, params, headers: req.headers, body, rawBody });
      send(res, out, requestId);
    } catch (e) {
      // Logged without card details a gateway may have put in its error text (BUG-35).
      if (!(e instanceof Error) || e.name === "Error" || e.name === "TypeError") console.error(`[${requestId}]`, redactError(e));
      send(res, errorResponse(e), requestId);
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return { server, routes };
}

/** Start the server and a background loop that runs billing and delivers webhooks every `tickMs`. */
export function listen(
  billing: Billing,
  options: ServerOptions & { port: number; host?: string; tickMs?: number },
): { server: Server; stop: () => Promise<void>; ready: Promise<void> } {
  const { server } = createApp(billing, options);
  // `ready` settles when the port is bound, or fails with the bind error (e.g. EADDRINUSE); the background loop is
  // stopped then (BUG-58). It is marked handled, so callers that do not wait for it get no unhandled rejection.
  const ready = new Promise<void>((resolve, reject) => {
    const failed = (e: Error): void => {
      clearInterval(timer);
      reject(e);
    };
    server.once("error", failed);
    server.once("listening", () => {
      server.off("error", failed);
      resolve();
    });
  });
  ready.catch(() => {});
  server.listen(options.port, options.host ?? "127.0.0.1");
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await billing.runDue();
      await dispatchDue(billing.ctx, { allowPrivateHosts: options.allowPrivateWebhookHosts ?? false });
    } catch (e) {
      console.error("background run failed:", redactError(e));
    } finally {
      running = false;
    }
  }, options.tickMs ?? 30_000);
  timer.unref();
  return {
    server,
    ready,
    stop: () =>
      new Promise((resolve) => {
        clearInterval(timer);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
