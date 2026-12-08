import { HOUR } from "../util/clock.js";
import { type Delivery, nextDeliveryAttempt, signPayload } from "../core/webhooks.js";
import type { Ctx } from "./context.js";

export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number }>;

export interface DispatchReport {
  readonly attempted: number;
  readonly delivered: number;
  readonly retrying: number;
  readonly dead: number;
}

/** Private and loopback addresses are refused unless explicitly allowed, so a webhook cannot be aimed at the host's own network. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export interface DispatchOptions {
  readonly fetcher?: Fetcher;
  readonly allowPrivateHosts?: boolean;
  readonly timeoutMs?: number;
  readonly limit?: number;
}

const defaultFetcher: Fetcher = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: "manual" });
  return { status: res.status };
};

/** Send every due delivery. A 2xx marks it delivered; anything else (or a timeout) schedules a retry with backoff, then gives up. */
export async function dispatchDue(ctx: Ctx, options: DispatchOptions = {}): Promise<DispatchReport> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const due = ctx.store.dueDeliveries(ctx.clock.now(), options.limit ?? 100);
  let attempted = 0;
  let delivered = 0;
  let retrying = 0;
  let dead = 0;
  for (const d of due) {
    // Claimed first: another dispatcher running at the same time (a second process, an overlapping tick) skips it.
    // If this one dies while sending, the lease runs out and the delivery is tried again (at least once, never lost).
    if (!ctx.store.claimDelivery(d.id, d.nextAttemptAt, ctx.clock.now() + DELIVERY_LEASE_MS)) continue;
    attempted += 1;
    const outcome = await deliverOne(ctx, d, fetcher, options);
    if (outcome === "delivered") delivered += 1;
    else if (outcome === "retry") retrying += 1;
    else dead += 1;
  }
  return { attempted, delivered, retrying, dead };
}

/** How long a claimed delivery is left alone before it counts as abandoned and may be sent again. */
export const DELIVERY_LEASE_MS = 2 * 60_000;

async function deliverOne(ctx: Ctx, d: Delivery, fetcher: Fetcher, options: DispatchOptions): Promise<"delivered" | "retry" | "dead"> {
  const hook = ctx.store.getWebhook(d.webhookId);
  const ev = ctx.store.getEvent(d.eventSeq);
  const now = ctx.clock.now();
  if (!hook || !hook.active || !ev) {
    ctx.store.putDelivery({ ...d, status: "dead", nextAttemptAt: null, lastError: "endpoint or event no longer exists" });
    return "dead";
  }
  let error: string | null = null;
  let status: number | null = null;
  const host = new URL(hook.url).hostname;
  if (!options.allowPrivateHosts && isPrivateHost(host)) {
    error = "the endpoint points at a private address";
  } else {
    const body = JSON.stringify({ id: ev.id, type: ev.type, created: new Date(ev.createdAt).toISOString(), subject: ev.subject, customerId: ev.customerId, data: ev.data });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), options.timeoutMs ?? 10_000);
    try {
      const res = await fetcher(hook.url, {
        method: "POST",
        headers: { "content-type": "application/json", "billkeeper-event": ev.type, "billkeeper-delivery": d.id, "billkeeper-signature": signPayload(hook.secret, body, now) },
        body,
        signal: ctl.signal,
      });
      status = res.status;
      if (res.status < 200 || res.status >= 300) error = `the endpoint answered ${res.status}`;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timer);
    }
  }
  const attempts = d.attempts + 1;
  if (error === null) {
    ctx.store.putDelivery({ ...d, status: "delivered", attempts, nextAttemptAt: null, lastStatusCode: status, lastError: null, deliveredAt: now });
    return "delivered";
  }
  const next = nextDeliveryAttempt(attempts, now);
  if (next === null) {
    ctx.store.putDelivery({ ...d, status: "dead", attempts, nextAttemptAt: null, lastStatusCode: status, lastError: error });
    return "dead";
  }
  ctx.store.putDelivery({ ...d, attempts, nextAttemptAt: Math.max(next, now + HOUR / 60), lastStatusCode: status, lastError: error });
  return "retry";
}
