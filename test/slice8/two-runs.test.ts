import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { Billing } from "../../src/billing/engine.js";
import { ManualClock } from "../../src/util/clock.js";
import { SharedGateway } from "./harness/shared-gateway.js";
import { type Worker, expectClean, expectNoEventGaps, expectPaymentsRecordedOnce, expectSettledOnce, gatewayView, startWorker, tempDir } from "./kit.js";
import { RUN_AT, buildScenario, summary } from "./scenario.js";

/**
 * Item 7: two billing runs at the same time, in two processes, on one database file. Each round builds a book whose
 * scheduled changes all come due at one run, starts both runs with a different head start and different gateway
 * delays, and checks that every change was applied once, with one invoice and one set of events, exactly as one
 * engine alone would have done it. 24 rounds.
 */

const ROUNDS = Number(process.env["SLICE8_ROUNDS"] ?? 24);
const tmp = tempDir();
let a: Worker;
let b: Worker;

beforeAll(async () => {
  [a, b] = await Promise.all([startWorker(), startWorker()]);
}, 30_000);
afterAll(async () => {
  await Promise.allSettled([a?.send({ op: "exit" }), b?.send({ op: "exit" })]);
  tmp.remove();
});

/** The same book billed by one engine alone: what the two together must produce. */
async function alone(seed: number) {
  const db = tmp.path(`alone-${seed}.db`);
  const gw = new SharedGateway(tmp.path(`alone-${seed}.gw`));
  const { changes } = await buildScenario(db, seed, (c) => void gw["db"].prepare("INSERT INTO declines (customer) VALUES (?)").run(c));
  const store = Store.open(db);
  const billing = new Billing(store, gw, new ManualClock(RUN_AT));
  const r = await billing.runDue();
  expect(r.errors).toEqual([]);
  store.close();
  gw.close();
  return { changes, summary: summary(db) };
}

describe("two billing runs at once on one database file", () => {
  for (let round = 0; round < ROUNDS; round++) {
    it(`round ${round}: every due change applied once, as by one engine`, async () => {
      const db = tmp.path(`two-${round}.db`);
      const gwPath = tmp.path(`two-${round}.gw`);
      const gw = new SharedGateway(gwPath);
      await buildScenario(db, round, (c) => void gw["db"].prepare("INSERT INTO declines (customer) VALUES (?)").run(c));
      gw.close();
      // Different timings each round: who starts first and by how much, and how long each gateway call takes.
      const delays = [[0, 0], [0, 5], [0, 20], [2, 12]][round % 4] as [number, number];
      await Promise.all([
        a.send({ op: "open", db, gateway: gwPath, clock: RUN_AT, delayMin: delays[0], delayMax: delays[1] }),
        b.send({ op: "open", db, gateway: gwPath, clock: RUN_AT, delayMin: delays[0], delayMax: delays[1] }),
      ]);
      const [ra, rb] = await Promise.all([a.send({ op: "run", waitMs: round % 3 }), b.send({ op: "run", waitMs: (round * 7) % 5 })]);
      expect(ra.errors).toEqual([]);
      expect(rb.errors).toEqual([]);
      // A third run afterwards finds nothing left to do.
      const again = await a.send({ op: "run" });
      expect(again.processed).toBe(0);
      expect(again.invoices).toBe(0);

      const ref = await alone(round);
      expect(summary(db)).toEqual(ref.summary);
      const store = Store.open(db);
      try {
        const { applied } = expectSettledOnce(store);
        expect(applied).toBeGreaterThan(0);
        expectPaymentsRecordedOnce(store);
        expectNoEventGaps(store);
        expectClean(new Billing(store, new SharedGateway(gwPath), new ManualClock(RUN_AT)));
        // The gateway charged each key once (a key both engines sent was answered once).
        const paymentsTried = Number(store.db.get("SELECT COUNT(*) AS n FROM payments WHERE json_extract(data, '$.gatewayRef') LIKE 'ch_shared_%'")?.["n"]);
        expect(gatewayView(gwPath).charges).toBe(paymentsTried);
      } finally {
        store.close();
      }
    }, 20_000);
  }
});
