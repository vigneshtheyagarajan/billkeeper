import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestServer, startServer } from "../api/server.js";
import { basics, fileEngine, startWorker, tempDir } from "./kit.js";

/**
 * Item 11: a request that cannot get the database's write lock (another process holds it: a second engine in a long
 * transaction, a backup, a migration). It waits the busy timeout (BILLKEEPER_BUSY_TIMEOUT_MS; 200 ms here), then gets
 * 503 `busy` with Retry-After, nothing is written, and the same request succeeds once the lock is free. Before this
 * fix it was a 500 `internal_error` that also logged a stack trace.
 */

const tmp = tempDir();
const path = tmp.path("locked.db");
let t: TestServer;
let holder: DatabaseSync;
let subId = "";
let e: ReturnType<typeof fileEngine>;

beforeAll(async () => {
  e = fileEngine(path, { busyTimeoutMs: 200 });
  subId = (await basics(e.billing)).subscription.id;
  t = await startServer({ billing: e.billing });
  holder = new DatabaseSync(path);
});
afterAll(async () => {
  holder.close();
  await t.close();
  tmp.remove();
});

function snapshot(): string {
  return JSON.stringify(["customers", "subscriptions", "scheduled_changes", "invoices", "events", "idempotency_keys"].map((x) => t.store.db.all(`SELECT * FROM ${x} ORDER BY rowid`)));
}

const BUSY = { code: "busy", message: "the database is busy; nothing was written, retry in a moment", details: { retryable: true } };

describe("a database locked by another process", () => {
  it("writes get 503 busy with Retry-After, nothing is written, and reads still work", async () => {
    const before = snapshot();
    holder.exec("BEGIN IMMEDIATE");
    try {
      const writes = [
        await t.call("POST", "/v1/customers", { email: "l1@example.com", name: "L1" }),
        await t.call("POST", "/v1/customers", { email: "l2@example.com", name: "L2" }, { "idempotency-key": "locked-key-0001" }),
        await t.call("POST", `/v1/subscriptions/${subId}/scheduled-changes`, { atPeriodEnd: true, quantity: 5 }),
        await t.call("POST", `/v1/subscriptions/${subId}/scheduled-changes`, { atPeriodEnd: true, quantity: 6 }, { "idempotency-key": "locked-key-0002" }),
      ];
      for (const r of writes) {
        expect(r.status).toBe(503);
        expect(r.headers.get("retry-after")).toBe("1");
        expect(r.body.error).toMatchObject(BUSY);
      }
      // Reads do not need the write lock (WAL): they answer, from the last committed state.
      expect((await t.call("GET", "/v1/customers?limit=10")).status).toBe(200);
      expect((await t.call("GET", `/v1/subscriptions/${subId}/scheduled-changes`)).status).toBe(200);
      expect((await t.call("GET", "/v1/reports/mrr-forecast?months=2")).status).toBe(200);
      // A billing run reports the busy subscription as an error and moves on; nothing is half done.
      e.clock.set(t.store.requireSubscription(subId).currentPeriodEnd);
      const run = await t.call("POST", "/v1/run");
      expect(run.status).toBe(200);
      expect(run.body.errors).toEqual([{ subscriptionId: subId, message: BUSY.message }]);
    } finally {
      holder.exec("ROLLBACK");
    }
    expect(snapshot()).toBe(before);
  });

  it("once the lock is free the same requests succeed, each exactly once", async () => {
    const a = await t.call("POST", "/v1/customers", { email: "l1@example.com", name: "L1" });
    const b = await t.call("POST", "/v1/customers", { email: "l2@example.com", name: "L2" }, { "idempotency-key": "locked-key-0001" });
    const b2 = await t.call("POST", "/v1/customers", { email: "l2@example.com", name: "L2" }, { "idempotency-key": "locked-key-0001" });
    expect([a.status, b.status, b2.status]).toEqual([201, 201, 201]);
    expect(b2.headers.get("idempotent-replay")).toBe("true");
    expect(b2.body.id).toBe(b.body.id);
    // The renewal the locked run could not do is done now, once.
    const run = await t.call("POST", "/v1/run");
    expect(run.body.errors).toEqual([]);
    expect(run.body.processed).toBe(1);
    const c = await t.call("POST", `/v1/subscriptions/${subId}/scheduled-changes`, { atPeriodEnd: true, quantity: 6 }, { "idempotency-key": "locked-key-0002" });
    expect(c.status).toBe(201);
    expect(t.store.listCustomers(100, null).items.filter((x) => x.email.startsWith("l")).map((x) => x.email).sort()).toEqual(["l1@example.com", "l2@example.com"]);
  });

  it("a lock held by another process for less than the busy timeout is simply waited for", async () => {
    const w = await startWorker();
    try {
      await w.send({ op: "open", db: path, gateway: tmp.path("g.gw") });
      const holding = w.send({ op: "hold", ms: 80 });
      await new Promise((r) => setTimeout(r, 30)); // the other process now holds the lock
      const started = Date.now();
      const r = await t.call("POST", "/v1/customers", { email: "l3@example.com", name: "L3" });
      expect(r.status).toBe(201);
      expect(Date.now() - started).toBeGreaterThanOrEqual(20);
      expect(await holding).toEqual({ held: true });
    } finally {
      await w.send({ op: "exit" });
    }
  }, 20_000);
});
