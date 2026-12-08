/**
 * Slice 9, item 5: BUG-32 fixed. Two runners that collect the same invoice at the same moment used to record the one
 * gateway charge twice; the second recording found the invoice paid and credited the amount to the customer's
 * balance. Now a runner records a charge only if that attempt's charge is not recorded yet.
 *
 * The proof uses two real processes on one database file (test/s9/workers/collect-runner.ts), charging through one
 * gateway served over HTTP (test/s9/processes.s9.ts), which knows idempotency keys across both, as a real gateway
 * does. The gateway answers a charge only when both runners have asked for it, so for each of the 20 invoices both
 * runners are in flight at once: 20 repetitions of the race, every one forced rather than left to luck.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { expectBooksBalance, makeBilling, useTempDir } from "../helpers/index.js";
import { spawnWorker, startSharedGateway } from "./processes.s9.js";

const ROUNDS = 20;
const AT = "2026-01-16T09:30:00Z";

/** 20 customers, each with one open invoice of 10.00 that was never charged (the first attempt did not get through). */
async function openInvoices(path: string, gatewayFake: import("../../src/gateway/fake.js").FakeGateway): Promise<string[]> {
  const t = makeBilling({ dbPath: path, gateway: gatewayFake });
  const ids: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const c = t.customer();
    gatewayFake.throwNext(c.id); // no answer: the invoice stays open, attempt 0
    ids.push((await t.subscribe({ customer: c, plan: { pricing: { model: "flat", amount: 1000 } } })).invoice!.id);
  }
  t.close();
  return ids;
}

describe("two runners in two processes (BUG-32 fixed)", () => {
  it(`record each charge once and give no credit, in ${ROUNDS} forced races`, async () => {
    const path = join(useTempDir(), "runners.db");
    const gateway = await startSharedGateway({ barrier: 2 });
    const invoices = await openInvoices(path, gateway.fake);
    const [a, b] = [spawnWorker("collect-runner.ts", [path, gateway.url, AT, ...invoices]), spawnWorker("collect-runner.ts", [path, gateway.url, AT, ...invoices])];
    const [ra, rb] = await Promise.all([a.done, b.done]);
    expect([ra.code, rb.code], ra.stderr + rb.stderr).toEqual([0, 0]);

    // Both runners asked the gateway for every invoice: the race happened every time.
    for (const id of invoices) expect(gateway.requests.get(`${id}:1`), id).toBe(2);
    // One of them recorded each charge; the other saw it was already recorded.
    const outcomes = [...JSON.parse(ra.stdout).outcomes, ...JSON.parse(rb.stdout).outcomes].sort();
    expect(outcomes).toEqual([...Array(ROUNDS).fill("paid"), ...Array(ROUNDS).fill("skipped")]);

    const t = makeBilling({ dbPath: path, gateway: gateway.fake, start: AT });
    try {
      for (const id of invoices) {
        const inv = t.store.requireInvoice(id);
        expect(inv.status).toBe("paid");
        expect(t.store.listPaymentsForInvoice(id)).toHaveLength(1); // before the fix: 2, one of them credited
        expect(t.store.requireCustomer(inv.customerId).balance).toBe(0);
      }
      expect(gateway.fake.totalCharged()).toBe(ROUNDS * 1000);
      expectBooksBalance(t);
      expect(verifyIntegrity(t.ctx).findings).toEqual([]);
    } finally {
      t.close();
    }
  }, 60_000);
});
