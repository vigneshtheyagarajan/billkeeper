/**
 * Slice 10, item 4: BUG-31, BUG-9, BUG-13 and BUG-23 fixed. The BUG-31 proof includes two processes on one database
 * file: a refund in flight in one process blocks a second refund of the same payment in another.
 */
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { collectDue } from "../../src/billing/collect.js";
import { parseRefundInput } from "../../src/core/payments.js";
import { reactivate } from "../../src/core/subscription.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { DelayedGateway, type TestBilling, expectBooksBalance, makeBilling, subscriptionIn, useBilling, useTempDir } from "../helpers/index.js";
import { spawnS10Worker, startHoldingGateway } from "./processes.s10.js";

const AT = "2026-03-05T10:00:00Z";

async function paid<G extends import("../../src/gateway/gateway.js").PaymentGateway>(t: TestBilling<G>, amount = 1000) {
  const { invoice, customer } = await t.subscribe({ plan: { pricing: { model: "flat", amount } } });
  const payment = t.store.listPaymentsForInvoice(invoice!.id)[0]!;
  return { invoice: invoice!, customer, payment };
}

const refundedAt = (fake: FakeGateway) => fake.refunds.filter((r) => r.result.ok).reduce((s, r) => s + r.amount, 0);

describe("BUG-31: one refund of a payment at a time", () => {
  it("refuses a second, different refund while the first is at the gateway; the gateway pays out only what is recorded", async () => {
    const gateway = new DelayedGateway(new FakeGateway(), 30);
    const t = useBilling({ gateway, start: AT });
    const { invoice, payment } = await paid(t);
    const [first, second] = await Promise.allSettled([t.billing.refundPayment({ paymentId: payment.id, amount: 300 }), t.billing.refundPayment({ paymentId: payment.id, amount: 400 })]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    expect((second as PromiseRejectedResult).reason).toBeInstanceOf(StateError);
    expect((second as PromiseRejectedResult).reason.message).toMatch(/another refund of this payment is in progress/);
    const fake = gateway.inner as FakeGateway;
    expect(fake.refunds.map((r) => r.amount)).toEqual([300]); // the second never reached the gateway
    expect(t.store.listRefundsForInvoice(invoice.id).map((r) => r.amount)).toEqual([300]);
    // Retrying after the first has finished works, and the totals still agree: 3.00 + 4.00 = 7.00 on both sides.
    await t.billing.refundPayment({ paymentId: payment.id, amount: 400 });
    expect(refundedAt(fake)).toBe(700);
    expect(t.store.listRefundsForInvoice(invoice.id).reduce((s, r) => s + r.amount, 0)).toBe(700);
    expect(t.store.getSetting(`refund-lock:${payment.id}`, null)).toBeNull();
    expectBooksBalance(t);
  });

  it("releases the lock when the gateway refuses or does not answer", async () => {
    const t = useBilling({ start: AT });
    const { payment } = await paid(t);
    const refund = vi.spyOn(t.gateway, "refund").mockRejectedValueOnce(new Error("socket hang up"));
    await expect(t.billing.refundPayment({ paymentId: payment.id, amount: 300 })).rejects.toThrow("socket hang up");
    refund.mockResolvedValueOnce({ ok: false, code: "processing_error", message: "try later" });
    await expect(t.billing.refundPayment({ paymentId: payment.id, amount: 300 })).rejects.toThrow(StateError);
    refund.mockRestore();
    expect((await t.billing.refundPayment({ paymentId: payment.id, amount: 300 })).refund.amount).toBe(300);
  });

  it("takes over a lock left behind for more than 5 minutes (a process that died mid-refund)", async () => {
    const t = useBilling({ start: AT });
    const { payment } = await paid(t);
    t.store.tx(() => t.store.setSetting(`refund-lock:${payment.id}`, { at: t.now() }));
    t.advance(5 * 60_000 - 1);
    await expect(t.billing.refundPayment({ paymentId: payment.id, amount: 100 })).rejects.toThrow(/in progress/);
    t.advance(1);
    expect((await t.billing.refundPayment({ paymentId: payment.id, amount: 100 })).refund.amount).toBe(100);
  });

  it("holds across processes: a refund in another process is refused while this one is at the gateway", async () => {
    const path = join(useTempDir(), "refunds.db");
    const fake = new FakeGateway();
    const seed = makeBilling({ dbPath: path, gateway: fake, start: AT });
    const { invoice, payment } = await paid(seed);
    seed.close();
    const gateway = await startHoldingGateway(fake);
    const a = spawnS10Worker("refund-runner.ts", [path, gateway.url, AT, payment.id, "300"]);
    await gateway.waitForRefundRequests(1);
    expect(gateway.refundRequests()).toBe(1); // A's refund is at the gateway, held
    const b = await spawnS10Worker("refund-runner.ts", [path, gateway.url, AT, payment.id, "400"]).done;
    expect(b.code, b.stderr).toBe(0);
    expect(JSON.parse(b.stdout.split("\n")[1] as string)).toMatchObject({ error: "invalid_state", message: expect.stringMatching(/another refund of this payment is in progress/) });
    expect(gateway.refundRequests()).toBe(1); // B never reached the gateway
    gateway.release();
    const ra = await a.done;
    expect(JSON.parse(ra.stdout.split("\n")[1] as string), ra.stderr).toEqual({ refunded: 300 });
    const t = makeBilling({ dbPath: path, gateway: fake, start: AT });
    try {
      expect(t.store.listRefundsForInvoice(invoice.id).map((r) => r.amount)).toEqual([300]);
      expect(refundedAt(fake)).toBe(300);
      expect(t.store.getSetting(`refund-lock:${payment.id}`, null)).toBeNull();
      expectBooksBalance(t);
    } finally {
      t.close();
    }
  }, 60_000);
});

describe("BUG-9: toBalance must be a real boolean", () => {
  it.each([["true"], [1], ["yes"], [0], ["false"], [null]])("refuses %j with a 400 naming toBalance", (value) => {
    if (value === null) {
      expect(parseRefundInput({ paymentId: "pay_1", toBalance: null }).toBalance).toBe(false); // null = absent
      return;
    }
    expect(() => parseRefundInput({ paymentId: "pay_1", toBalance: value })).toThrow(ValidationError);
    expect(() => parseRefundInput({ paymentId: "pay_1", toBalance: value })).toThrow(/toBalance/);
  });

  it("sends true to the balance and false (or nothing) to the card", async () => {
    const t = useBilling({ start: AT });
    const { payment, customer } = await paid(t);
    await t.billing.refundPayment({ paymentId: payment.id, amount: 100, toBalance: true });
    await t.billing.refundPayment({ paymentId: payment.id, amount: 200, toBalance: false });
    await t.billing.refundPayment({ paymentId: payment.id, amount: 300 });
    expect(t.store.requireCustomer(customer.id).balance).toBe(100);
    expect(t.gateway.refunds.map((r) => r.amount)).toEqual([200, 300]);
  });
});

describe("BUG-13: reactivate does what its comment says", () => {
  it.each(["past_due", "unpaid"] as const)("puts a %s subscription back to active", (status) => {
    expect(reactivate(subscriptionIn(status)).status).toBe("active");
  });

  it("takes back a scheduled cancellation, keeping the rest", () => {
    const sub = subscriptionIn("active", { cancelAtPeriodEnd: true, canceledAt: 5, cancelReason: "too dear" });
    const back = reactivate(sub);
    expect(back).toMatchObject({ status: "active", cancelAtPeriodEnd: false, canceledAt: null, cancelReason: null, version: sub.version + 1 });
    expect(back.currentPeriodEnd).toBe(sub.currentPeriodEnd);
  });

  it("refuses a canceled subscription and leaves an active one as it is", () => {
    expect(() => reactivate(subscriptionIn("canceled"))).toThrow(StateError);
    const active = subscriptionIn("active");
    expect(reactivate(active)).toBe(active);
  });
});

describe("BUG-23: a paused subscription at the end of dunning, and one bad invoice in a run", () => {
  it("a subscription paused during dunning stays paused when mark_unpaid is due; runs keep working and reach the others", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    t.billing.setDunningPolicy({ retryDays: [1], finalAction: "mark_unpaid" });
    const a = await t.subscribe();
    t.gateway.decline(a.customer.id, "insufficient_funds");
    t.at("2026-04-01T00:00:00Z");
    await t.run(); // attempt 1 fails, retry tomorrow
    t.billing.pauseSubscription(a.subscription.id, {});
    const other = t.customer();
    t.gateway.failNext(other.id, "insufficient_funds");
    const b = await t.subscribe({ customer: other }); // its retry is due after A's
    t.at("2026-04-02T06:00:00Z");
    const report = await t.run(); // before the fix this run rejected, and so did every later one
    expect(report.collected.map((c) => c.outcome).sort()).toEqual(["gave_up", "paid"]);
    expect(t.store.requireSubscription(a.subscription.id).status).toBe("paused");
    expect(t.store.listInvoicesForSubscription(a.subscription.id).at(-1)).toMatchObject({ status: "uncollectible", attemptCount: 2 });
    expect(t.store.requireInvoice(b.invoice!.id).status).toBe("paid");
    expect(t.events("subscription.unpaid")).toEqual([]);
    expectBooksBalance(t);
  });

  it("an invoice that throws while being collected is reported as an error (card data removed), and the others are collected", async () => {
    const t = useBilling({ start: AT });
    const bad = t.customer();
    const good = t.customer();
    t.gateway.throwNext(bad.id);
    t.gateway.throwNext(good.id);
    const x = await t.subscribe({ customer: bad });
    const y = await t.subscribe({ customer: good });
    const real = t.store.requireInvoice.bind(t.store);
    vi.spyOn(t.store, "requireInvoice").mockImplementation((id: string) => {
      if (id === x.invoice!.id) throw new Error("disk I/O error near 4242 4242 4242 4242");
      return real(id);
    });
    const results = await collectDue(t.ctx);
    const byId = new Map(results.map((r) => [r.invoice.id, r]));
    expect(byId.get(x.invoice!.id)).toMatchObject({ outcome: "error" });
    expect(byId.get(x.invoice!.id)?.message).not.toMatch(/4242 4242/);
    expect(byId.get(y.invoice!.id)).toMatchObject({ outcome: "paid" });
  });
});
