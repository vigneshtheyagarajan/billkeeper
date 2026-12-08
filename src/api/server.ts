import { randomUUID } from "node:crypto";
import { type Server, createServer } from "node:http";
import { dispatchDue } from "../billing/dispatcher.js";
import type { Billing } from "../billing/engine.js";
import { AuthError, ConflictError, NotFoundError, ValidationError } from "../util/errors.js";
import { type Handler, type Res, type Route, bearerToken, errorResponse, firstDuplicateKey, hashRequest, keyMatches, matchRoute, parseJson, readBody, send } from "./http.js";
import { buildOpenApi, specOf } from "./openapi.js";
import { redactError } from "../util/cards.js";
import { buildRoutes } from "./routes.js";

/** Options of the HTTP server: the API key (at least 16 characters), private webhook hosts, and the rate limit. */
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

/**
 * The HTTP API as a Node server that is not listening yet (no background billing loop): for embedding it in your own
 * process, or testing it. `listen` below starts one with the loop.
 */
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
      let strict = false;
      let pathKnown = false;
      for (const r of routes) {
        const m = matchRoute(r, method, url.pathname);
        if (m) {
          handler = r.handler;
          params = m;
          write = r.write;
          strict = specOf(r).strict === true;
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
      if (strict && rawBody !== "") {
        const repeated = firstDuplicateKey(rawBody);
        if (repeated !== null) throw new ValidationError(`the body gives ${repeated} more than once`, { field: repeated });
      }
      // Node joins repeated headers with ", ": two different keys would silently become a third one that neither
      // retry matches, so the request could run twice. Refuse it instead.
      const keyHeaders = req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === "idempotency-key").length;
      if (write && keyHeaders > 1) throw new ValidationError("Idempotency-Key is given more than once; send exactly one");
      const idemKey = write ? (req.headers["idempotency-key"] as string | undefined) : undefined;
      if (idemKey !== undefined && (idemKey.length < 8 || idemKey.length > 100)) throw new ValidationError("idempotency-key must be 8 to 100 characters");

      if (idemKey) {
        // The key is reserved before the handler runs, so a retry that arrives while the first request still runs
        // (typically waiting on the gateway) cannot run the work a second time: it gets a 409 "still in progress" and
        // retries later, when it gets the stored answer. This holds across processes sharing the database.
        const hash = hashRequest(method, url.pathname, rawBody);
        // Claimed atomically before the handler runs: two requests with one key at the same time cannot both run.
        const claim = billing.store.claimIdempotent(idemKey, hash, billing.clock.now());
        if (claim.state === "mismatch") throw new ConflictError("this idempotency key was already used with a different request");
        if (claim.state === "in_progress") throw new ConflictError("a request with this idempotency key is still being processed; retry in a moment", { retryable: true });
        if (claim.state === "replay") return send(res, { status: claim.status, body: JSON.parse(claim.response) as unknown, headers: { "idempotent-replay": "true" } }, requestId);
        let out: Res;
        try {
          out = await handler({ method, path: url.pathname, query: url.searchParams, params, headers: req.headers, body, rawBody });
        } catch (e) {
          // Give the key back so the request can be sent again. If even that cannot get the lock, the claim runs out
          // after two minutes; the client still gets the original error, not the release's.
          try {
            billing.store.releaseIdempotent(idemKey);
          } catch {
            /* see above */
          }
          throw e;
        }
        try {
          if (out.status < 500 && !out.text) billing.store.finishIdempotent(idemKey, JSON.stringify((out.replayBody !== undefined ? out.replayBody : out.body) ?? null), out.status);
          else billing.store.releaseIdempotent(idemKey);
        } catch (e) {
          // The work is done and committed: the client must hear that, not a 503 that invites a second try.
          console.error(`[${requestId}] could not store the answer for idempotency key replays:`, e instanceof Error ? e.message : e);
        }
        return send(res, out, requestId);
      }
      const out = await handler({ method, path: url.pathname, query: url.searchParams, params, headers: req.headers, body, rawBody });
      send(res, out, requestId);
    } catch (e) {
      if (!(e instanceof Error) || e.name === "Error" || e.name === "TypeError") console.error(`[${requestId}]`, redactError(e));
      const out = errorResponse(e);
      if (e instanceof ValidationError && e.message === "request body is too large") {
        // The rest of the body is never read: close the connection instead of leaving it half-read until it times out.
        send(res, { ...out, headers: { connection: "close" } }, requestId);
        res.on("finish", () => req.destroy());
        return;
      }
      send(res, out, requestId);
    }
  });
  // Requests Node refuses before they reach the handler (headers too large, not HTTP) get the documented error shape
  // too, instead of Node's empty-bodied default.
  server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
    if (!socket.writable) return socket.destroy();
    const tooLarge = err.code === "HPE_HEADER_OVERFLOW";
    const status = tooLarge ? 431 : 400;
    const body = JSON.stringify({ error: tooLarge ? { code: "request_too_large", message: "the request line or headers are too large" } : { code: "bad_request", message: "the request is not valid HTTP" } });
    socket.end(`HTTP/1.1 ${status} ${tooLarge ? "Request Header Fields Too Large" : "Bad Request"}\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return { server, routes };
}

/**
 * Start the server and a background loop that runs billing and delivers webhooks every `tickMs`. `ready` settles once
 * the port is bound (or could not be, for example because it is in use). Whatever goes wrong in the loop is logged
 * through the engine's logger: a subscription the run could not process, a charge that could not be recorded, a
 * delivery given up on, or the loop itself failing. `stop` stops accepting requests and then waits for a run in
 * progress to finish.
 */
export function listen(billing: Billing, options: ServerOptions & { port: number; host?: string; tickMs?: number }): { server: Server; ready: Promise<void>; stop: () => Promise<void> } {
  const { server } = createApp(billing, options);
  const log = billing.ctx.options.logger;
  const ready = new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", (e) => {
      clearInterval(timer); // a server that could not bind runs no background loop (BUG-58)
      reject(e);
    });
  });
  ready.catch(() => {});
  server.listen(options.port, options.host ?? "127.0.0.1");
  // The run in progress, if any: stop() waits for it, so a shutdown never closes the database under a charge that the
  // gateway has taken and the run has yet to record.
  let current: Promise<void> | null = null;
  const tick = async (): Promise<void> => {
    try {
      const run = await billing.runDue();
      for (const e of run.errors) log.error("billing run: a subscription could not be processed", { subscriptionId: e.subscriptionId, error: e.message });
      for (const c of run.collected) if (c.outcome === "error") log.error("billing run: a charge could not be recorded", { invoiceId: c.invoice.id, error: c.message ?? null });
      const sent = await dispatchDue(billing.ctx, { allowPrivateHosts: options.allowPrivateWebhookHosts ?? false });
      if (sent.dead > 0) log.warn("webhooks: deliveries given up after their last retry", { dead: sent.dead });
    } catch (e) {
      log.error("background run failed", { error: redactError(e) });
    }
  };
  const timer = setInterval(() => {
    if (current) return;
    current = tick().finally(() => (current = null));
  }, options.tickMs ?? 30_000);
  timer.unref();
  return {
    server,
    ready,
    stop: async () => {
      clearInterval(timer);
      await new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (current) await current;
    },
  };
}
