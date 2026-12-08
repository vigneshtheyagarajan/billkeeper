import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { Store } from "../../src/storage/store.js";
import { SystemClock } from "../../src/util/clock.js";
import { SharedGateway } from "./harness/shared-gateway.js";
import { type Worker, KEY, expectClean, expectNoEventGaps, expectPaymentsRecordedOnce, expectSettledOnce, gatewayView, startWorker, tempDir } from "./kit.js";

/**
 * Item 9: a billing run, the webhook dispatcher and API writers all at once, on one database file, each in its own
 * process, on the real clock. Writers create subscriptions and schedule, withdraw and change things due a few hundred
 * milliseconds later, so the billing run applies changes while they write. Afterwards `verify` is clean, the event
 * numbers have no gaps, every change was settled once and every webhook delivery was sent once.
 */

const DURATION = Number(process.env["SLICE8_TOGETHER_MS"] ?? 2500);
const tmp = tempDir();
const db = tmp.path("together.db");
const gw = tmp.path("together.gw");
let runner: Worker;
let dispatcher: Worker;
let apis: Worker[] = [];
let bases: string[] = [];

beforeAll(async () => {
  // The schema, two plans and a webhook endpoint that takes every event.
  const b = new Billing(Store.open(db), new SharedGateway(gw), new SystemClock());
  b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  b.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  b.store.close();
  [runner, dispatcher, ...apis] = await Promise.all([startWorker(), startWorker(), startWorker(), startWorker()]);
  for (const w of [runner, dispatcher, ...apis]) await w.send({ op: "open", db, gateway: gw, busyMs: 10_000, delayMin: 0, delayMax: 3 });
  bases = [];
  for (const a of apis) bases.push(`http://127.0.0.1:${(await a.send({ op: "serve", apiKey: KEY })).port}`);
}, 30_000);
afterAll(async () => {
  await Promise.allSettled([runner, dispatcher, ...apis].map((w) => w?.send({ op: "exit" })));
  tmp.remove();
});

async function call(i: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(bases[i % bases.length] + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

/** One writer: subscribe, then schedule, withdraw and change things on its subscriptions until time is up. */
async function writer(w: number, until: number, plans: string[]): Promise<{ ops: number; statuses: Record<number, number> }> {
  const statuses: Record<number, number> = {};
  let ops = 0;
  const note = (s: number) => (statuses[s] = (statuses[s] ?? 0) + 1);
  const subs: string[] = [];
  let i = 0;
  while (Date.now() < until) {
    i += 1;
    const k = w * 1000 + i;
    if (subs.length < 3 || i % 7 === 0) {
      const c = await call(k, "POST", "/v1/customers", { email: `w${w}-${i}@example.com`, name: `W${w}` });
      note(c.status);
      const s = await call(k, "POST", "/v1/subscriptions", { customerId: c.body.id, planId: plans[i % 2], quantity: 1 + (i % 3) });
      note(s.status);
      if (s.status === 201) subs.push(s.body.subscription.id);
      ops += 2;
      continue;
    }
    const sub = subs[i % subs.length]!;
    const path = `/v1/subscriptions/${sub}/scheduled-changes`;
    const soon = Date.now() + 150 + ((i * 37) % 600);
    let r: { status: number; body: any };
    switch (i % 6) {
      case 0:
        r = await call(k, "POST", path, { effectiveAt: soon, quantity: 1 + (i % 5) });
        break;
      case 1:
        r = await call(k, "POST", path, { effectiveAt: soon, planId: plans[(i + 1) % 2] });
        break;
      case 2: {
        const pending = (await call(k, "GET", `${path}?status=pending`)).body.items;
        r = pending.length ? await call(k, "POST", `${path}/${pending[0].id}/cancel`) : { status: 200, body: null };
        break;
      }
      case 3:
        r = await call(k, "PATCH", `/v1/subscriptions/${sub}`, { quantity: 1 + (i % 4) });
        break;
      case 4:
        r = await call(k, "POST", path, { atPeriodEnd: true, quantity: 2 });
        break;
      default:
        r = await call(k, "POST", path, { effectiveAt: soon + 400, cancel: true, reason: `writer ${w}` });
        break;
    }
    note(r.status);
    ops += 1;
  }
  return { ops, statuses };
}

describe("billing run, webhook dispatcher and API writers at once", () => {
  it(`${DURATION} ms of all three, then the books and the log are consistent`, async () => {
    const hook = await call(0, "POST", "/v1/webhooks", { url: "https://hooks.example.com/billkeeper", events: ["*"] });
    expect(hook.status).toBe(201);
    const plans = (await call(0, "GET", "/v1/plans")).body.items.map((p: any) => p.id);
    const until = Date.now() + DURATION;
    const [run, dispatched, ...writers] = await Promise.all([
      runner.send({ op: "loop", what: "run", durationMs: DURATION + 1500, pauseMs: 10 }),
      dispatcher.send({ op: "loop", what: "dispatch", durationMs: DURATION + 1500, pauseMs: 10 }),
      writer(1, until, plans),
      writer(2, until, plans),
      writer(3, until, plans),
    ]);
    // Only refusals a writer can cause (a clash, a change after a cancellation, an ended subscription): no 5xx.
    for (const w of writers) for (const s of Object.keys(w.statuses).map(Number)) expect([200, 201, 400, 409], `status ${s}`).toContain(s);
    expect(writers.reduce((a, w) => a + w.ops, 0)).toBeGreaterThan(30);
    expect(run.errors).toEqual([]);
    expect(dispatched.errors).toEqual([]);
    expect(run.rounds).toBeGreaterThan(10);
    // Finish: one last run once everything is due, and one last dispatch.
    await new Promise((r) => setTimeout(r, 1200));
    expect((await runner.send({ op: "run" })).errors).toEqual([]);
    await dispatcher.send({ op: "dispatch" });

    const store = Store.open(db);
    try {
      expectNoEventGaps(store);
      const { applied } = expectSettledOnce(store);
      expect(applied).toBeGreaterThan(0);
      if (process.env["SLICE8_STATS"]) console.log(JSON.stringify({ applied, writers, run: run.rounds, outcomes: run.outcomes, events: store.lastEventSeq(), changes: store.db.all("SELECT status, COUNT(*) AS n FROM scheduled_changes GROUP BY status") }));
      expectPaymentsRecordedOnce(store);
      expectClean(new Billing(store, new SharedGateway(gw), new SystemClock()));
      // Each event has exactly one delivery, and the dispatcher sent each delivery once.
      const events = Number(store.db.get("SELECT COUNT(*) AS n FROM events WHERE seq > (SELECT MIN(event_seq) - 1 FROM deliveries)")?.["n"]);
      const deliveries = store.db.all("SELECT event_seq, COUNT(*) AS n FROM deliveries GROUP BY event_seq HAVING n > 1");
      expect(deliveries).toEqual([]);
      expect(Number(store.db.get("SELECT COUNT(*) AS n FROM deliveries")?.["n"])).toBe(events);
      const view = gatewayView(gw);
      expect(view.sent.filter((s) => s.n > 1)).toEqual([]);
      expect(view.sent.length).toBe(Number(store.db.get("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'delivered'")?.["n"]));
    } finally {
      store.close();
    }
  }, 60_000);
});
