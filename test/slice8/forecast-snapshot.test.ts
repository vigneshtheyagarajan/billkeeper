import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mrrForecast } from "../../src/billing/forecast.js";
import { mrrReport } from "../../src/billing/reports.js";
import { type Subscription, startSubscription } from "../../src/core/subscription.js";
import { dueAtFor } from "../../src/core/schedule.js";
import { type Worker, fileEngine, startWorker, tempDir } from "./kit.js";

/**
 * Item 12: the MRR forecast while another process writes. The writer moves one seat at a time from one subscription to
 * another, in one transaction each, so the total number of seats (and so the MRR) never changes. The forecast reads
 * 1200 subscriptions in pages of 500: without one snapshot for all its reads, a move committed between two pages is
 * seen half (the seat counted twice or not at all). Every forecast must open at exactly the same MRR, and the writer
 * must keep committing quickly while forecasts run (a read transaction in WAL mode does not block writers).
 *
 * Changed in slice 10 to stay reliable under machine load: the proof that seats moved during the forecasts is now
 * counted per forecast (PRAGMA data_version, see below) instead of read from the final quantities, which return to
 * their starting values whenever the writer's pairing completes a full cycle (every 200 moves); and the commit-time
 * bounds are relative to the writer's own speed measured alone in the same run, not fixed numbers.
 */

const N = 1200;
const SEATS = 5;
const PRICE = 1000;
const TOTAL = N * SEATS * PRICE;
const tmp = tempDir();
const db = tmp.path("snap.db");
let writer: Worker;
let ids: string[] = [];

beforeAll(async () => {
  const e = fileEngine(db);
  const plan = e.billing.createPlan({ name: "Seat", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: PRICE } });
  const customer = e.billing.createCustomer({ email: "snap@example.com", name: "Snap" });
  e.store.tx(() => {
    for (let i = 0; i < N; i++) {
      const s: Subscription = startSubscription({ id: `sub_snap${String(i).padStart(12, "0")}`, customerId: customer.id, plan, quantity: SEATS, now: e.clock.now(), trialDays: 0 }).subscription;
      e.store.db.run("INSERT INTO subscriptions (id, customer_id, plan_id, status, due_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)", s.id, s.customerId, s.planId, s.status, dueAtFor(s, []), s.createdAt, JSON.stringify(s));
      ids.push(s.id);
    }
  });
  e.store.close();
  writer = await startWorker();
  await writer.send({ op: "open", db, gateway: tmp.path("snap.gw") });
}, 30_000);
afterAll(async () => {
  await writer?.send({ op: "exit" });
  tmp.remove();
});

describe("the forecast while another process writes", () => {
  it("every forecast (and every MRR report) is one consistent snapshot, and the writer is never held up", async () => {
    const reader = fileEngine(db);
    try {
      expect(mrrReport(reader.billing.ctx).mrr).toEqual({ USD: TOTAL });
      // Pairs across the pages: one subscription from the first page of 500, one from the last.
      const spread = ids.filter((_, i) => i < 100 || i >= 1100);
      // The writer alone first, on this machine under its current load: what its commits cost without any reader.
      const alone = await writer.send({ op: "shuffle", ids: spread, durationMs: 800 });
      const writing = writer.send({ op: "shuffle", ids: spread, durationMs: 2500 });
      const seen: number[] = [];
      const reports: number[] = [];
      // PRAGMA data_version changes on this connection when another connection commits. Read right before and right
      // after a forecast (nothing else runs on this thread in between), a change means the writer committed WHILE
      // that forecast was running: the forecast did not hold it up, and it had concurrent writes to be fooled by.
      const version = () => Number(reader.store.db.get("PRAGMA data_version")?.["data_version"]);
      let overlapped = 0;
      const until = Date.now() + 2300;
      while (Date.now() < until) {
        const v0 = version();
        const f = mrrForecast(reader.billing.ctx, { months: 1, currency: null });
        seen.push(f.currencies[0]!.opening, f.currencies[0]!.months[0]!.closing);
        reports.push(mrrReport(reader.billing.ctx).mrr["USD"] as number);
        if (version() !== v0) overlapped += 1;
        await new Promise((r) => setImmediate(r));
      }
      const w = await writing;
      expect(seen.length).toBeGreaterThan(10);
      expect(new Set(seen)).toEqual(new Set([TOTAL]));
      expect(new Set(reports)).toEqual(new Set([TOTAL]));
      // The writer kept committing while forecasts ran...
      expect(overlapped).toBeGreaterThanOrEqual(5);
      expect(w.commits).toBeGreaterThan(20);
      // ...and its commits cost about what they cost with no reader at all (a forecast holding the write lock would
      // make commits wait for whole forecasts, tens of milliseconds each, and stop the overlaps above).
      expect(w.p99Ms).toBeLessThan(Math.max(100, 4 * alone.p99Ms));
      expect(w.maxMs).toBeLessThan(Math.max(1000, 4 * alone.maxMs));
      // The invariant the snapshot check relies on still holds after all the moves.
      const quantities = reader.store.listSubscriptions(null, 2000, null).items.map((s) => s.quantity);
      expect(quantities.reduce((x, y) => x + y, 0)).toBe(N * SEATS);
    } finally {
      reader.store.close();
    }
  }, 30_000);
});
