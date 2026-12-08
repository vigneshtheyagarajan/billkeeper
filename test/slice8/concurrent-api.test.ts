import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { type Worker, KEY, basics, expectNoEventGaps, fileEngine, startWorker, tempDir } from "./kit.js";

/**
 * Item 8: 20 API requests at once against the same subscription, sent to two API server processes on one database
 * file (so they really run at the same time, on two connections). Exactly one request wins each race, the cap of 10
 * pending changes holds, and one Idempotency-Key does the work once.
 */

const T0 = Date.UTC(2025, 0, 31, 9);
const DAY = 86_400_000;
const tmp = tempDir();
const db = tmp.path("api.db");
const gw = tmp.path("api.gw");
let servers: Worker[] = [];
let bases: string[] = [];
let seats = "";
let customers = 0;

beforeAll(async () => {
  const e = fileEngine(db, { start: T0 });
  seats = (await basics(e.billing)).seats.id;
  e.store.close();
  servers = await Promise.all([startWorker(), startWorker()]);
  bases = [];
  for (const s of servers) {
    await s.send({ op: "open", db, gateway: gw, clock: T0, busyMs: 10_000 });
    bases.push(`http://127.0.0.1:${(await s.send({ op: "serve", apiKey: KEY })).port}`);
  }
}, 30_000);
afterAll(async () => {
  await Promise.allSettled(servers.map((s) => s.send({ op: "exit" })));
  tmp.remove();
});

interface Reply {
  status: number;
  body: any;
  replay: boolean;
}

/** Request i goes to server i % 2. */
async function call(i: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const r = await fetch(bases[i % 2] + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, replay: r.headers.get("idempotent-replay") === "true" };
}

async function newSubscription(): Promise<string> {
  const c = await call(0, "POST", "/v1/customers", { email: `race${customers++}@example.com`, name: "Race" });
  const s = await call(1, "POST", "/v1/subscriptions", { customerId: c.body.id, planId: seats, quantity: 1 });
  expect(s.status).toBe(201);
  return s.body.subscription.id as string;
}

async function pendingOf(sub: string): Promise<any[]> {
  return (await call(0, "GET", `/v1/subscriptions/${sub}/scheduled-changes?status=pending&limit=200`)).body.items;
}

const count = (rs: Reply[], status: number) => rs.filter((r) => r.status === status).length;

describe("20 requests at once on one subscription", () => {
  for (let round = 0; round < 3; round++) {
    it(`round ${round}: 20 schedules for the same date: exactly one wins, 19 conflict`, async () => {
      const sub = await newSubscription();
      const at = T0 + (5 + round) * DAY;
      const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => call(i, "POST", `/v1/subscriptions/${sub}/scheduled-changes`, { effectiveAt: at, quantity: i + 2 })));
      expect(count(rs, 201)).toBe(1);
      expect(count(rs, 409)).toBe(19);
      for (const r of rs.filter((x) => x.status === 409)) expect(r.body.error.code).toBe("conflict");
      const winner = rs.find((r) => r.status === 201)!;
      expect((await pendingOf(sub)).map((c) => c.id)).toEqual([winner.body.id]);
    });

    it(`round ${round}: 10 withdrawals and 10 schedules for the same date at once: one withdrawal, at most one new change`, async () => {
      const sub = await newSubscription();
      const at = T0 + 9 * DAY;
      const first = await call(0, "POST", `/v1/subscriptions/${sub}/scheduled-changes`, { effectiveAt: at, quantity: 2 });
      expect(first.status).toBe(201);
      const rs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? call(i, "POST", `/v1/subscriptions/${sub}/scheduled-changes/${first.body.id}/cancel`)
          : call(i, "POST", `/v1/subscriptions/${sub}/scheduled-changes`, { effectiveAt: at, quantity: 10 + i })));
      const cancels = rs.filter((_, i) => i % 2 === 0);
      const schedules = rs.filter((_, i) => i % 2 === 1);
      expect(count(cancels, 200)).toBe(1);
      expect(count(cancels, 409)).toBe(9);
      for (const r of cancels.filter((x) => x.status === 409)) expect(r.body.error.message).toBe("the scheduled change is already canceled");
      const won = schedules.filter((r) => r.status === 201);
      expect(won.length).toBeLessThanOrEqual(1);
      expect(count(schedules, 409)).toBe(10 - won.length);
      const pending = await pendingOf(sub);
      expect(pending.map((c) => c.id)).toEqual(won.map((r) => r.body.id));
    });

    it(`round ${round}: 20 schedules on different dates: the cap of 10 pending changes holds exactly`, async () => {
      const sub = await newSubscription();
      const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => call(i, "POST", `/v1/subscriptions/${sub}/scheduled-changes`, { effectiveAt: T0 + (i + 1) * DAY, quantity: i + 2 })));
      expect(count(rs, 201)).toBe(10);
      expect(count(rs, 409)).toBe(10);
      for (const r of rs.filter((x) => x.status === 409)) expect(r.body.error.message).toBe("a subscription can have at most 10 pending scheduled changes");
      expect(await pendingOf(sub)).toHaveLength(10);
    });

    it(`round ${round}: 20 requests with one Idempotency-Key: the work is done once, every answer is that one or "retry"`, async () => {
      const sub = await newSubscription();
      const key = `race-key-${round}-${sub}`;
      const body = { effectiveAt: T0 + 3 * DAY, quantity: 7 };
      const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => call(i, "POST", `/v1/subscriptions/${sub}/scheduled-changes`, body, { "idempotency-key": key })));
      const done = rs.filter((r) => r.status === 201 && !r.replay);
      expect(done).toHaveLength(1);
      const id = done[0]!.body.id;
      for (const r of rs) {
        if (r.status === 201) expect(r.body.id).toBe(id);
        else {
          expect(r.status).toBe(409);
          expect(r.body.error).toMatchObject({ code: "conflict", details: { retryable: true } });
        }
      }
      // Those told to retry get the stored answer when they do.
      for (let i = 0; i < rs.length; i++) {
        if (rs[i]!.status !== 409) continue;
        const again = await call(i, "POST", `/v1/subscriptions/${sub}/scheduled-changes`, body, { "idempotency-key": key });
        expect(again).toMatchObject({ status: 201, replay: true, body: { id } });
      }
      expect((await pendingOf(sub)).map((c) => c.id)).toEqual([id]);
    });
  }

  it("one Idempotency-Key with 20 different bodies at once: one request does its work, none of the others does", async () => {
    const sub = await newSubscription();
    const key = `race-key-different-${sub}`;
    const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => call(i, "POST", `/v1/subscriptions/${sub}/scheduled-changes`, { effectiveAt: T0 + (i + 1) * DAY, quantity: 2 }, { "idempotency-key": key })));
    expect(rs.filter((r) => r.status === 201 && !r.replay)).toHaveLength(1);
    for (const r of rs.filter((x) => x.status !== 201)) expect(r.status).toBe(409);
    expect(await pendingOf(sub)).toHaveLength(1);
  });

  it("afterwards the event log has no gap and every event is unique", () => {
    const store = Store.open(db);
    try {
      expectNoEventGaps(store);
      expect(store.db.get("SELECT COUNT(*) AS n FROM scheduled_changes WHERE status = 'pending'")?.["n"]).toBe(
        store.db.get("SELECT COUNT(*) AS n FROM (SELECT DISTINCT subscription_id, effective_at FROM scheduled_changes WHERE status = 'pending')")?.["n"],
      );
    } finally {
      store.close();
    }
  });
});
