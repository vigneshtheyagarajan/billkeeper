import { copyFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { SharedGateway } from "./harness/shared-gateway.js";
import { type Worker, expectClean, expectNoEventGaps, expectPaymentsRecordedOnce, expectSettledOnce, gatewayView, startWorker, tempDir } from "./kit.js";
import { RUN_AT, buildScenario, summary } from "./scenario.js";

/**
 * Item 10: kill the process doing a billing run (SIGKILL, no chance to clean up) at different moments, look at the
 * database as the crash left it, then restart and run again. At every crash point each scheduled change is either
 * still pending or applied completely (its event, its invoice, its subscription), the books pass `verify`, and after
 * the restart the result is exactly what an uninterrupted run produces. Besides fixed moments, two rounds watch the
 * database and kill once the run is certainly in the middle of applying changes, or of collecting. The book has 150 subscriptions and each gateway
 * call takes 1 to 4 ms, so the run lasts long enough to be cut while it applies changes and while it collects.
 */

const SUBSCRIPTIONS = 150;
const KILL_AFTER_MS = [10, 60, 150, 260, 330, 420, 520, 700];
const tmp = tempDir();
afterAll(() => tmp.remove());

/**
 * The book is built once; every round starts from a copy of it. The processes are started up front, all at once (one
 * to kill per round, and one that does every restart), so the rounds do not wait for Node to start.
 */
let victims: Worker[] = [];
let restarter: Worker;
beforeAll(async () => {
  const started = Promise.all([startWorker(), ...Array.from({ length: KILL_AFTER_MS.length + 3 }, () => startWorker())]);
  await buildScenario(tmp.path("base.db"), 3, declineVia(tmp.path("base.gw")), SUBSCRIPTIONS);
  const g = new SharedGateway(tmp.path("base.gw"));
  g.close();
  [restarter, ...victims] = await started;
}, 60_000);
afterAll(async () => {
  await restarter?.send({ op: "exit" });
});

function copyBase(name: string): { db: string; gw: string } {
  const db = tmp.path(`${name}.db`);
  const gw = tmp.path(`${name}.gw`);
  copyFileSync(tmp.path("base.db"), db);
  copyFileSync(tmp.path("base.gw"), gw);
  return { db, gw };
}

function declineVia(gwPath: string): (c: string) => void {
  return (c) => {
    const g = new SharedGateway(gwPath);
    g["db"].prepare("INSERT OR IGNORE INTO declines (customer) VALUES (?)").run(c);
    g.close();
  };
}

describe("a billing run killed part way, then restarted", () => {
  it("an uninterrupted run, for reference", async () => {
    const { db, gw } = copyBase("ref");
    const store = Store.open(db);
    const r = await new Billing(store, new SharedGateway(gw), new ManualClock(RUN_AT)).runDue();
    expect(r.errors).toEqual([]);
    store.close();
  });

  it("killed after the gateway charged but before the charge was recorded: the restart records it once, without charging again", async () => {
    const { db, gw } = copyBase("kill-after-charge");
    const w = victims.pop()!;
    await w.send({ op: "open", db, gateway: gw, clock: RUN_AT, afterMs: 400 });
    void w.send({ op: "run" }).catch(() => {});
    // Let the run apply every change and send its first charge, then kill it while it waits for the answer.
    for (let i = 0; i < 100 && gatewayView(gw).charges === 0; i++) await new Promise((r) => setTimeout(r, 20));
    w.kill("SIGKILL");
    await w.exited;
    const store = Store.open(db);
    const recordedAtCrash = Number(store.db.get("SELECT COUNT(*) AS n FROM payments WHERE json_extract(data, '$.gatewayRef') LIKE 'ch_shared_%'")?.["n"]);
    store.close();
    expect(gatewayView(gw).charges).toBe(1);
    expect(recordedAtCrash).toBe(0);
    await restarter.send({ op: "open", db, gateway: gw, clock: RUN_AT });
    expect((await restarter.send({ op: "run" })).errors).toEqual([]);
    expect(summary(db)).toEqual(summary(tmp.path("ref.db")));
    const after = Store.open(db);
    try {
      expectPaymentsRecordedOnce(after);
      const recorded = Number(after.db.get("SELECT COUNT(*) AS n FROM payments WHERE json_extract(data, '$.gatewayRef') LIKE 'ch_shared_%'")?.["n"]);
      expect(gatewayView(gw).charges).toBe(recorded);
    } finally {
      after.close();
    }
  }, 30_000);

  for (const phase of ["applying changes", "collecting"] as const) {
    it(`killed while ${phase} (watched, not timed): nothing half applied, and the restart finishes the job exactly`, async () => {
      const { db, gw } = copyBase(`kill-${phase.replace(" ", "-")}`);
      const w = victims.pop()!;
      await w.send({ op: "open", db, gateway: gw, clock: RUN_AT, delayMin: 1, delayMax: 4 });
      const watch = new DatabaseSync(db);
      const applied = watch.prepare("SELECT COUNT(*) AS n FROM scheduled_changes WHERE status = 'applied'");
      const payments = watch.prepare("SELECT COUNT(*) AS n FROM payments WHERE json_extract(data, '$.gatewayRef') LIKE 'ch_shared_%'");
      const total = Number((watch.prepare("SELECT COUNT(*) AS n FROM scheduled_changes").get() as { n: number }).n);
      const reached = () => (phase === "applying changes" ? Number((applied.get() as { n: number }).n) >= 10 : Number((payments.get() as { n: number }).n) >= 10);
      void w.send({ op: "run" }).catch(() => {});
      for (let i = 0; i < 5000 && !reached(); i++) await new Promise((r) => setTimeout(r, 1));
      w.kill("SIGKILL");
      await w.exited;
      const atCrash = { applied: Number((applied.get() as { n: number }).n), payments: Number((payments.get() as { n: number }).n) };
      watch.close();
      if (phase === "applying changes") {
        expect(atCrash.applied).toBeGreaterThanOrEqual(10);
        expect(atCrash.applied).toBeLessThan(total);
      } else {
        expect(atCrash.payments).toBeGreaterThanOrEqual(10);
      }
      const store = Store.open(db);
      try {
        expectSettledOnce(store);
        expectNoEventGaps(store);
        expectPaymentsRecordedOnce(store);
        const rep = verifyIntegrity(new Billing(store, new SharedGateway(gw), new ManualClock(RUN_AT)).ctx);
        expect(rep.findings.filter((f) => f.check !== "scheduled-change-overdue")).toEqual([]);
      } finally {
        store.close();
      }
      await restarter.send({ op: "open", db, gateway: gw, clock: RUN_AT });
      expect((await restarter.send({ op: "run" })).errors).toEqual([]);
      expect(summary(db)).toEqual(summary(tmp.path("ref.db")));
      const after = Store.open(db);
      try {
        expectSettledOnce(after);
        expectPaymentsRecordedOnce(after);
        expectClean(new Billing(after, new SharedGateway(gw), new ManualClock(RUN_AT)));
      } finally {
        after.close();
      }
    }, 30_000);
  }

  for (const killAfter of KILL_AFTER_MS) {
    it(`killed after ${killAfter} ms: nothing half applied, and the restart finishes the job exactly`, async () => {
      const { db, gw } = copyBase(`kill-${killAfter}`);
      const w = victims.pop()!;
      await w.send({ op: "open", db, gateway: gw, clock: RUN_AT, delayMin: 1, delayMax: 4 });
      void w.send({ op: "run" }).catch(() => {});
      await new Promise((r) => setTimeout(r, killAfter));
      w.kill("SIGKILL");
      await w.exited;

      // The database as the crash left it.
      const store = Store.open(db);
      try {
        expectSettledOnce(store);
        expectNoEventGaps(store);
        expectPaymentsRecordedOnce(store);
        // The only thing verify may say is that some changes are overdue: the run that should apply them was killed.
        const rep = verifyIntegrity(new Billing(store, new SharedGateway(gw), new ManualClock(RUN_AT)).ctx);
        expect(rep.findings.filter((f) => f.check !== "scheduled-change-overdue")).toEqual([]);
        if (process.env["SLICE8_STATS"]) {
          const g = gatewayView(gw);
          console.log(killAfter, JSON.stringify({ changes: store.db.all("SELECT status, COUNT(*) AS n FROM scheduled_changes GROUP BY status"), payments: store.db.get("SELECT COUNT(*) AS n FROM payments WHERE json_extract(data, '$.gatewayRef') LIKE 'ch_shared_%'"), gatewayCharges: g.charges }));
        }
        // An applied change has moved its subscription: no change is applied while its subscription still waits for it.
        for (const r of store.db.all("SELECT data FROM scheduled_changes WHERE status = 'applied'")) {
          const c = JSON.parse(String(r["data"]));
          const sub = store.requireSubscription(c.subscriptionId);
          if (c.action.type === "cancel") expect(sub.status === "canceled" || sub.cancelAtPeriodEnd).toBe(true);
          else if (c.action.quantity !== null && !store.pendingScheduledChanges(sub.id).some((p) => p.action.type === "update" && p.action.quantity !== null)) expect(sub.quantity).toBe(c.action.quantity);
        }
      } finally {
        store.close();
      }

      // Restart (another process) and run again at the same moment.
      await restarter.send({ op: "open", db, gateway: gw, clock: RUN_AT });
      expect((await restarter.send({ op: "run" })).errors).toEqual([]);
      expect(summary(db)).toEqual(summary(tmp.path("ref.db")));
      const after = Store.open(db);
      try {
        expectSettledOnce(after);
        expectPaymentsRecordedOnce(after);
        expectClean(new Billing(after, new SharedGateway(gw), new ManualClock(RUN_AT)));
        // Every charge the gateway made is recorded once: a charge made just before the kill was found again by its key.
        const recorded = Number(after.db.get("SELECT COUNT(*) AS n FROM payments WHERE json_extract(data, '$.gatewayRef') LIKE 'ch_shared_%'")?.["n"]);
        expect(gatewayView(gw).charges).toBe(recorded);
      } finally {
        after.close();
      }
    }, 30_000);
  }
});
