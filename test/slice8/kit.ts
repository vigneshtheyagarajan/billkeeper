import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { expect } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";

/** Shared set-up for the slice 8 tests (limits, hostile input, two engines at once). */

export const ROOT = new URL("../../", import.meta.url).pathname;
export const KEY = "slice8-api-key-0123456789abcdef";

export function tempDir(prefix = "bk-slice8-"): { dir: string; path: (name: string) => string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, path: (name) => join(dir, name), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** An engine on a database file (or in memory) with a manual clock. */
export function fileEngine(path = ":memory:", opts: { start?: number; gateway?: PaymentGateway; busyTimeoutMs?: number } = {}) {
  const clock = new ManualClock(opts.start ?? Date.UTC(2025, 0, 31, 9));
  const gateway = opts.gateway ?? new FakeGateway();
  const store = Store.open(path, { busyTimeoutMs: opts.busyTimeoutMs ?? 5000 });
  const billing = new Billing(store, gateway, clock);
  return { clock, gateway, store, billing };
}

/** Plans, a customer and an active subscription, through the engine. */
export async function basics(b: Billing, email = "s8@example.com") {
  const seats = b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const pro = b.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const customer = b.createCustomer({ email, name: "S8" });
  const subscription = (await b.createSubscription({ customerId: customer.id, planId: seats.id, quantity: 2 })).subscription;
  return { seats, pro, customer, subscription };
}

// ------------------------------------------------------------------ raw HTTP

/**
 * Send bytes on a fresh TCP connection and collect everything the server sends back until it closes the connection
 * or `waitMs` passes. For what fetch will not send: wrong lengths, repeated headers, odd bytes.
 */
export function rawHttp(base: string, payload: string | Buffer, waitMs = 1500): Promise<{ text: string; closed: boolean }> {
  const u = new URL(base);
  return new Promise((resolve) => {
    let text = "";
    let done = false;
    const s = connect(Number(u.port), u.hostname, () => s.write(payload));
    const finish = (closed: boolean) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve({ text, closed });
    };
    s.on("data", (c: Buffer) => (text += c.toString("latin1")));
    s.on("end", () => finish(true));
    s.on("close", () => finish(true));
    s.on("error", () => finish(true));
    setTimeout(() => finish(false), waitMs);
  });
}

/** The status and JSON body of each HTTP/1.1 response in a raw reply (chunked or with content-length). */
export function parseResponses(text: string): Array<{ status: number; headers: Record<string, string>; body: any }> {
  const out: Array<{ status: number; headers: Record<string, string>; body: any }> = [];
  let rest = text;
  while (rest.startsWith("HTTP/1.1 ")) {
    const headEnd = rest.indexOf("\r\n\r\n");
    if (headEnd < 0) break;
    const head = rest.slice(0, headEnd).split("\r\n");
    const status = Number(head[0]!.split(" ")[1]);
    const headers: Record<string, string> = {};
    for (const h of head.slice(1)) {
      const i = h.indexOf(":");
      headers[h.slice(0, i).toLowerCase()] = h.slice(i + 1).trim();
    }
    let body = "";
    let after = rest.slice(headEnd + 4);
    if (headers["transfer-encoding"] === "chunked") {
      for (;;) {
        const nl = after.indexOf("\r\n");
        const size = parseInt(after.slice(0, nl), 16);
        after = after.slice(nl + 2);
        if (!size) {
          after = after.slice(2);
          break;
        }
        body += after.slice(0, size);
        after = after.slice(size + 2);
      }
    } else {
      const n = Number(headers["content-length"] ?? 0);
      body = after.slice(0, n);
      after = after.slice(n);
    }
    out.push({ status, headers, body: body ? JSON.parse(Buffer.from(body, "latin1").toString("utf8")) : null });
    rest = after;
  }
  return out;
}

// ------------------------------------------------------------------ processes

export interface Worker {
  readonly pid: number;
  send(cmd: Record<string, unknown>): Promise<any>;
  kill(signal?: NodeJS.Signals): void;
  readonly exited: Promise<number | null>;
  readonly stderr: () => string;
}

/** Start test/slice8/harness/worker.ts in its own Node process (TypeScript through tsx). Resolves when it is ready. */
export async function startWorker(): Promise<Worker> {
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "test/slice8/harness/worker.ts"], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  let err = "";
  child.stderr!.on("data", (c: Buffer) => (err += c.toString()));
  const lines = createInterface({ input: child.stdout! });
  const waiting: Array<(v: any) => void> = [];
  let ready!: () => void;
  const isReady = new Promise<void>((r) => (ready = r));
  lines.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.ready) return ready();
    waiting.shift()?.(msg);
  });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  await Promise.race([isReady, exited.then(() => { throw new Error(`worker exited before it was ready:\n${err}`); })]);
  return {
    pid: child.pid as number,
    send(cmd) {
      return new Promise((resolve, reject) => {
        waiting.push((msg) => (msg.ok ? resolve(msg.value) : reject(new Error(`worker: ${msg.error}`))));
        child.stdin!.write(JSON.stringify(cmd) + "\n");
        void exited.then(() => reject(new Error(`worker ${child.pid} exited`)));
      });
    },
    kill(signal = "SIGKILL") {
      child.kill(signal);
    },
    exited,
    stderr: () => err,
  };
}

// ------------------------------------------------------------------ checks

/** The event log has no gap: sequence numbers are exactly 1..n. */
export function expectNoEventGaps(store: Store): void {
  const r = store.db.get("SELECT COUNT(*) AS n, MIN(seq) AS lo, MAX(seq) AS hi FROM events") as { n: number; lo: number; hi: number };
  expect({ n: r.n, lo: r.lo, hi: r.hi }).toEqual({ n: r.hi, lo: r.n > 0 ? 1 : null, hi: r.n > 0 ? r.n : null });
}

/** billkeeper verify finds nothing, not even a warning. */
export function expectClean(b: Billing): void {
  const rep = verifyIntegrity(b.ctx);
  expect(rep.findings).toEqual([]);
}

/**
 * Every scheduled change that is not pending was settled exactly once: one settling event (applied, skipped or
 * canceled) per change, and an applied change that prorated has exactly one invoice line naming it.
 */
export function expectSettledOnce(store: Store): { applied: number } {
  const changes = store.db.all("SELECT id, status FROM scheduled_changes").map((r) => ({ id: String(r["id"]), status: String(r["status"]) }));
  const counts = new Map<string, number>();
  for (const e of store.listEvents(0, 1_000_000)) {
    if (!["subscription.scheduled_change_applied", "subscription.scheduled_change_skipped", "subscription.scheduled_change_canceled"].includes(e.type)) continue;
    const id = String((e.data as Record<string, unknown>)["changeId"]);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  let applied = 0;
  for (const c of changes) {
    expect(counts.get(c.id) ?? 0, `settling events of ${c.id} (${c.status})`).toBe(c.status === "pending" ? 0 : 1);
    if (c.status === "applied") applied += 1;
  }
  // No change is named on lines of two different invoices, and no period was invoiced twice.
  const byChange = new Map<string, Set<string>>();
  for (const r of store.db.all("SELECT data FROM invoices")) {
    const inv = JSON.parse(String(r["data"]));
    for (const l of inv.lines) if (l.scheduledChangeId && l.kind !== "subscription") byChange.set(l.scheduledChangeId, new Set([...(byChange.get(l.scheduledChangeId) ?? []), inv.id]));
  }
  for (const [id, invs] of byChange) expect(invs.size, `invoices for change ${id}`).toBe(1);
  const dupPeriods = store.db.all("SELECT subscription_id, period_start, COUNT(*) AS n FROM invoices WHERE period_start IS NOT NULL GROUP BY subscription_id, period_start HAVING n > 1");
  expect(dupPeriods).toEqual([]);
  return { applied };
}

/** The gateway's own record: every idempotency key charged once, and each payment recorded at most once. */
export function gatewayView(path: string) {
  const db = new DatabaseSync(path);
  try {
    return {
      charges: Number((db.prepare("SELECT COUNT(*) AS n FROM charges").get() as { n: number }).n),
      sent: db.prepare("SELECT delivery, COUNT(*) AS n FROM sent GROUP BY delivery").all() as Array<{ delivery: string; n: number }>,
    };
  } finally {
    db.close();
  }
}

export function expectPaymentsRecordedOnce(store: Store): void {
  const dup = store.db.all("SELECT json_extract(data, '$.gatewayRef') AS ref, COUNT(*) AS n FROM payments GROUP BY ref HAVING n > 1");
  expect(dup).toEqual([]);
}
