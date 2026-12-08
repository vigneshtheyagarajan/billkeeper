import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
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

function privateV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** The eight 16-bit groups of an IPv6 address (with an embedded IPv4 tail converted). */
function groupsOf(ip: string): number[] {
  let s = ip;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = (v4[1] as string).split(".").map(Number) as [number, number, number, number];
    s = s.slice(0, -(v4[1] as string).length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.includes("::") ? (s.split("::") as [string, string]) : [s, null];
  const h = head ? head.split(":") : [];
  const t = tail === null ? [] : tail ? tail.split(":") : [];
  const fill = tail === null ? [] : Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => parseInt(g, 16));
}

function privateV6(ip: string): boolean {
  const g = groupsOf(ip);
  const first6Zero = g.slice(0, 6).every((x) => x === 0);
  if (g.every((x) => x === 0)) return true; // :: (the host itself)
  if (first6Zero && g[6] === 0 && g[7] === 1) return true; // ::1
  const embedded = `${(g[6] as number) >> 8}.${(g[6] as number) & 255}.${(g[7] as number) >> 8}.${(g[7] as number) & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return privateV4(embedded); // IPv4-mapped
  if (first6Zero) return privateV4(embedded); // IPv4-compatible
  const f = g[0] as number;
  return (f & 0xfe00) === 0xfc00 || (f & 0xffc0) === 0xfe80 || (f & 0xffc0) === 0xfec0; // unique local, link-local, site-local
}

/**
 * Private and loopback addresses are refused unless explicitly allowed, so a webhook cannot be aimed at the host's own
 * network. IP literals are checked by address (IPv4, IPv6, and IPv4 inside IPv6); names only by the reserved names
 * below. Other names are resolved at delivery time and every address they resolve to is checked (BUG-3, BUG-34).
 */
export function isPrivateHost(hostname: string): boolean {
  let h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  const kind = isIP(h);
  if (kind === 4) return privateV4(h);
  if (kind === 6) return privateV6(h);
  return false;
}

/** The addresses a name resolves to ([] when it does not resolve). */
export type Resolver = (host: string) => Promise<string[]>;

/** Answers of the system resolver, kept for a minute (an answer, or none), so a dispatch does not ask again per delivery. */
const resolved = new Map<string, { at: number; addresses: Promise<string[]> }>();
const RESOLVE_TTL_MS = 60_000;
const RESOLVE_TIMEOUT_MS = 2000;

const systemResolver: Resolver = (host) => {
  const hit = resolved.get(host);
  if (hit && Date.now() - hit.at < RESOLVE_TTL_MS) return hit.addresses;
  const addresses = (async () => {
    try {
      const answer = dnsLookup(host, { all: true, verbatim: true }) as Promise<unknown>;
      const r = await Promise.race([answer, new Promise<null>((resolve) => setTimeout(resolve, RESOLVE_TIMEOUT_MS, null).unref())]);
      const list = (r === null ? [] : Array.isArray(r) ? r : [r]) as Array<{ address?: string }>;
      return list.map((a) => a.address ?? "").filter((a) => isIP(a) !== 0);
    } catch {
      return [];
    }
  })();
  resolved.set(host, { at: Date.now(), addresses });
  return addresses;
};

/** The real HTTP transport for a name that was checked: connects to the checked address, never looks the name up again. */
function pinnedFetcher(address: string): Fetcher {
  return (url, init) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const family = isIP(address);
      const lookup = (_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => (opts.all ? cb(null, [{ address, family }]) : cb(null, address, family));
      const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method: init.method, headers: init.headers, signal: init.signal, lookup: lookup as never }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      });
      req.on("error", reject);
      req.end(init.body);
    });
}

export interface DispatchOptions {
  readonly fetcher?: Fetcher;
  /** How names are resolved before sending (default: the system resolver). */
  readonly resolver?: Resolver;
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
  // One queue per endpoint, in event order; the endpoints are served side by side, so a slow or dead endpoint only
  // delays its own deliveries (BUG-33).
  const queues = new Map<string, Delivery[]>();
  for (const d of due) {
    const q = queues.get(d.webhookId);
    if (q) q.push(d);
    else queues.set(d.webhookId, [d]);
  }
  const report = { attempted: 0, delivered: 0, retrying: 0, dead: 0 };
  const perSend = (options.timeoutMs ?? 10_000) + RESOLVE_TIMEOUT_MS;
  await Promise.all([...queues.values()].map(async (listed) => {
    for (const d of claim(ctx, listed, perSend)) {
      report.attempted += 1;
      const outcome = await deliverOne(ctx, d, fetcher, options);
      if (outcome === "delivered") report.delivered += 1;
      else if (outcome === "retry") report.retrying += 1;
      else report.dead += 1;
    }
  }));
  return report;
}

/** How long a claim lasts beyond the worst-case sending time. */
const LEASE_MS = 60_000;

/**
 * Claims one endpoint's listed deliveries for this dispatcher (BUG-36): in one write transaction, each one that is still
 * pending and due is taken (claimDelivery, compare-and-set) by moving its next attempt past its lease, so no other
 * dispatcher (in this process or another one on the same file) sends it meanwhile. Deliveries another dispatcher
 * claimed first are left out. The lease of the n-th delivery covers the n sends up to it (each at most one timeout plus
 * name resolution) plus a minute; if this process dies mid-way, the unsent deliveries become due again when their
 * leases run out. Claiming the whole queue at once keeps an endpoint's deliveries in event order even with several
 * dispatchers.
 */
function claim(ctx: Ctx, listed: readonly Delivery[], perSend: number): Delivery[] {
  return ctx.store.tx(() => {
    const now = ctx.clock.now();
    const claimed: Delivery[] = [];
    for (const d of listed) {
      if (ctx.store.claimDelivery(d.id, d.nextAttemptAt, now + (claimed.length + 1) * perSend + LEASE_MS)) claimed.push(d);
    }
    return claimed;
  });
}

/** How long a claimed delivery is left alone before it counts as abandoned and may be sent again (a single send). */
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
  let send = fetcher;
  if (!options.allowPrivateHosts && isPrivateHost(host)) {
    error = "the endpoint points at a private address";
  } else if (!options.allowPrivateHosts && isIP(host.replace(/^\[|\]$/g, "")) === 0) {
    // A name: resolve it now and check every address, since DNS can point anywhere (BUG-34). The real transport then
    // connects to the checked address; an injected fetcher does its own networking and only gets the verdict.
    const addresses = await (options.resolver ?? systemResolver)(host.replace(/\.$/, ""));
    if (addresses.some((a) => isPrivateHost(a))) error = "the endpoint resolves to a private address";
    else if (!options.fetcher && addresses.length === 0) error = `the endpoint's name ${host} does not resolve`;
    else if (!options.fetcher) send = pinnedFetcher(addresses[0] as string);
  }
  if (error === null) {
    const body = JSON.stringify({ id: ev.id, type: ev.type, created: new Date(ev.createdAt).toISOString(), subject: ev.subject, customerId: ev.customerId, data: ev.data });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), options.timeoutMs ?? 10_000);
    try {
      const res = await send(hook.url, {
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
