/**
 * Collection (src/billing/collect.ts; docs/architecture.md "Charging a customer": issue, then gateway.charge with the
 * key <invoice>:<attempt> outside any transaction, then record the result in a transaction).
 */
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { collectDue } from "../../src/billing/collect.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../src/gateway/gateway.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { DAY, DelayedGateway, HOUR, expectBooksBalance, makeBilling, useBilling, useTempDir, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const RENEWAL = "2026-04-01T00:00:00Z";

/** A subscription whose renewal invoice is open and never attempted yet (the gateway "timed out" on it once). */
async function openRenewal<G extends PaymentGateway>(t: ReturnType<typeof useBilling<G>>, fake: FakeGateway) {
  const made = await t.subscribe();
  fake.throwNext(made.customer.id);
  t.at(RENEWAL);
  await t.run();
  const invoice = t.store.listInvoicesForCustomer(made.customer.id)[1] as NonNullable<ReturnType<typeof t.store.getInvoice>>;
  expect(invoice).toMatchObject({ status: "open", attemptCount: 0 });
  return { ...made, invoice };
}

describe("collecting one invoice", () => {
  it("approved: records the payment, marks the invoice paid, and emits payment.succeeded then invoice.paid", async () => {
    const t = useBilling({ start: START });
    const { invoice, customer } = await openRenewal(t, t.gateway);
    const result = await t.billing.collectInvoice(invoice.id);
    expect(result).toMatchObject({ outcome: "paid", invoice: { status: "paid", amountPaid: 1000, paidAt: t.now() } });
    const [payment] = t.store.listPaymentsForInvoice(invoice.id);
    expect(payment).toMatchObject({ status: "succeeded", amount: 1000, attempt: 1, customerId: customer.id, gatewayRef: expect.stringMatching(/^ch_fake_/), failureCode: null });
    expect(t.gateway.charges.at(-1)).toMatchObject({ idempotencyKey: `${invoice.id}:1`, amount: 1000, currency: "USD", description: `Invoice ${invoice.number}` });
    expect(t.eventTypes().slice(-2)).toEqual(["payment.succeeded", "invoice.paid"]);
    expectBooksBalance(t);
  });

  it.each(["insufficient_funds", "card_declined", "processing_error", "expired_card", "do_not_honor", "network_error"])(
    "soft decline %s: records a failed payment, schedules the next retry and leaves the subscription past due",
    async (code) => {
      const t = useBilling({ start: START });
      const { invoice, customer, subscription } = await openRenewal(t, t.gateway);
      t.gateway.decline(customer.id, code);
      const result = await t.billing.collectInvoice(invoice.id);
      expect(result).toMatchObject({ outcome: "retry_scheduled", message: `the payment was declined (${code})` });
      expect(t.store.requireInvoice(invoice.id)).toMatchObject({ status: "open", attemptCount: 1, nextAttemptAt: t.now() + DAY, lastError: `the payment was declined (${code})` });
      expect(t.store.listPaymentsForInvoice(invoice.id)).toEqual([expect.objectContaining({ status: "failed", failureCode: code, attempt: 1 })]);
      expect(t.store.requireSubscription(subscription.id).status).toBe("past_due");
      expectBooksBalance(t);
    },
  );

  it.each(["card_stolen", "card_lost", "account_closed", "invalid_card", "fraudulent", "do_not_honor_permanent"])(
    "hard decline %s: gives up at once, marks the invoice uncollectible and applies the final action",
    async (code) => {
      const t = useBilling({ start: START });
      const { invoice, customer, subscription } = await openRenewal(t, t.gateway);
      t.gateway.decline(customer.id, code);
      const result = await t.billing.collectInvoice(invoice.id);
      expect(result).toMatchObject({ outcome: "gave_up", message: "the payment method was rejected permanently" });
      expect(t.store.requireInvoice(invoice.id)).toMatchObject({ status: "uncollectible", attemptCount: 1, nextAttemptAt: null });
      expect(t.store.requireSubscription(subscription.id).status).toBe("unpaid");
      expectBooksBalance(t);
    },
  );

  it("gateway timeout: leaves the invoice exactly as it was, records nothing, and the next attempt reuses the key", async () => {
    const t = useBilling({ start: START });
    const { invoice, customer, subscription } = await openRenewal(t, t.gateway);
    t.gateway.throwNext(customer.id);
    const before = t.store.requireInvoice(invoice.id);
    const result = await t.billing.collectInvoice(invoice.id);
    expect(result).toMatchObject({ outcome: "error", message: "gateway timeout" });
    expect(t.store.requireInvoice(invoice.id)).toEqual(before);
    expect(t.store.listPaymentsForInvoice(invoice.id)).toEqual([]);
    expect(t.store.requireSubscription(subscription.id).status).toBe("active");
    await t.billing.collectInvoice(invoice.id);
    expect(t.gateway.charges.filter((c) => c.idempotencyKey.startsWith(invoice.id)).map((c) => c.idempotencyKey)).toEqual([`${invoice.id}:1`]);
    expectBooksBalance(t);
  });

  it("an answer that arrives after the timeout: the gateway charged, the next attempt gets that charge back, once", async () => {
    const fake = new FakeGateway();
    let loseNextAnswer = false;
    const lossy: PaymentGateway = {
      async charge(r: ChargeRequest): Promise<ChargeResult> {
        const answer = await fake.charge(r); // the gateway did charge...
        if (loseNextAnswer) {
          loseNextAnswer = false;
          throw new Error("read timeout"); // ...but the answer never reached us
        }
        return answer;
      },
      refund: (r: RefundRequest): Promise<RefundResult> => fake.refund(r),
    };
    const t = useBilling({ start: START, gateway: lossy });
    const { invoice } = await openRenewal(t, fake);
    loseNextAnswer = true;
    expect((await t.billing.collectInvoice(invoice.id)).outcome).toBe("error");
    expect(fake.totalCharged()).toBe(2000); // money taken for the renewal, not recorded yet
    expect(t.store.requireInvoice(invoice.id).status).toBe("open");
    const report = await t.run();
    expect(report.collected.map((c) => c.outcome)).toEqual(["paid"]);
    expect(fake.totalCharged()).toBe(2000); // no second charge
    expect(t.store.listPaymentsForInvoice(invoice.id)).toHaveLength(1);
    expectBooksBalance(t);
  });

  it("a replay of the same payment key: the gateway answers from memory and nothing is charged twice", async () => {
    const t = useBilling({ start: START });
    const { invoice, customer } = await openRenewal(t, t.gateway);
    const first = await t.gateway.charge({ customerId: customer.id, amount: 1000, currency: "USD", description: "x", idempotencyKey: `${invoice.id}:1` });
    t.gateway.decline(customer.id); // would decline a new charge, but this key was already answered
    const result = await t.billing.collectInvoice(invoice.id);
    expect(result.outcome).toBe("paid");
    expect(t.store.listPaymentsForInvoice(invoice.id)[0]?.gatewayRef).toBe(first.ref);
    expect(t.gateway.charges.filter((c) => c.idempotencyKey === `${invoice.id}:1`)).toHaveLength(1);
    expectBooksBalance(t);
  });

  it("uses a new key for each attempt, so a retry after a decline is a new charge", async () => {
    const t = useBilling({ start: START });
    const { invoice, customer } = await openRenewal(t, t.gateway);
    t.gateway.failNext(customer.id, "insufficient_funds");
    await t.billing.collectInvoice(invoice.id);
    await t.billing.collectInvoice(invoice.id);
    expect(t.gateway.charges.filter((c) => c.idempotencyKey.startsWith(invoice.id)).map((c) => [c.idempotencyKey, c.result.ok])).toEqual([[`${invoice.id}:1`, false], [`${invoice.id}:2`, true]]);
    expectBooksBalance(t);
  });

  it("skips invoices that owe nothing or are closed, without calling the gateway", async () => {
    const t = useBilling({ start: START });
    const skipped = async (id: string, message: string) => {
      const charges = t.gateway.charges.length;
      expect(await t.billing.collectInvoice(id)).toMatchObject({ outcome: "skipped", message });
      expect(t.gateway.charges.length, "no gateway call").toBe(charges);
    };
    const { invoice: paid } = await t.subscribe();
    await skipped(paid?.id as string, "the invoice is paid");
    const { invoice: open, customer } = await openRenewal(t, t.gateway);
    t.billing.voidInvoice(open.id);
    await skipped(open.id, "the invoice is void");
    t.gateway.decline(customer.id, "card_stolen");
    const { invoice: third } = await t.subscribe({ customer });
    await skipped(third?.id as string, "the invoice is uncollectible");
    await expect(t.billing.collectInvoice("inv_missing")).rejects.toThrow(/does not exist/);
  });
});

describe("the billing run's collection", () => {
  it("follows a custom policy's retry timing step by step, and applies its final action at the end", async () => {
    const t = useBilling({ start: START });
    t.billing.setDunningPolicy({ retryDays: [0.5, 2, 10], finalAction: "cancel" });
    const { customer, subscription } = await t.subscribe();
    t.gateway.decline(customer.id, "insufficient_funds");
    t.at(RENEWAL);
    await t.run();
    const inv = () => t.store.listInvoicesForCustomer(customer.id)[1] as NonNullable<ReturnType<typeof t.store.getInvoice>>;
    const failedAt = utc(RENEWAL);
    expect(inv().nextAttemptAt).toBe(failedAt + 12 * HOUR);
    const schedule: Array<number | null> = [];
    for (let step = 0; step < 3; step++) {
      const due = inv().nextAttemptAt as number;
      t.at(due - 1);
      expect((await t.run()).collected).toEqual([]); // not yet
      t.at(due);
      await t.run();
      schedule.push(inv().nextAttemptAt);
    }
    expect(schedule).toEqual([failedAt + 12 * HOUR + 2 * DAY, failedAt + 12 * HOUR + 12 * DAY, null]);
    expect(inv()).toMatchObject({ status: "uncollectible", attemptCount: 4 });
    expect(t.store.requireSubscription(subscription.id)).toMatchObject({ status: "canceled", cancelReason: "payment failed" });
    expectBooksBalance(t);
  });

  it("uses the policy in force at each failure: a policy changed mid-dunning shapes the remaining steps", async () => {
    const t = useBilling({ start: START });
    const { customer } = await t.subscribe();
    t.gateway.decline(customer.id);
    t.at(RENEWAL);
    await t.run(); // default policy: next in 1 day
    t.billing.setDunningPolicy({ retryDays: [1, 30], finalAction: "mark_unpaid" });
    t.advance(DAY);
    await t.run();
    expect(t.store.listInvoicesForCustomer(customer.id)[1]?.nextAttemptAt).toBe(t.now() + 30 * DAY);
  });

  it("tries new invoices first, oldest first, then retries by due time, each at most once per run", async () => {
    const t = useBilling({ start: START });
    const names = ["a", "b", "c", "d"];
    const customers = names.map((n) => t.customer({ email: `${n}@example.test` })) as [ReturnType<typeof t.customer>, ReturnType<typeof t.customer>, ReturnType<typeof t.customer>, ReturnType<typeof t.customer>];
    // a and b: retries due at 09:00 and 08:00 tomorrow; c and d: new invoices issued at 10:00 and 11:00.
    for (const [c, hour] of [[customers[0], 9], [customers[1], 8]] as const) {
      t.at(utc(START) + hour * HOUR);
      t.gateway.failNext(c.id, "insufficient_funds");
      await t.subscribe({ customer: c });
    }
    for (const [c, hour] of [[customers[2], 10], [customers[3], 11]] as const) {
      t.at(utc(START) + hour * HOUR);
      t.gateway.throwNext(c.id); // issued but not charged yet
      await t.subscribe({ customer: c });
    }
    t.at(utc(START) + DAY + 12 * HOUR);
    const before = t.gateway.charges.length;
    const report = await t.run();
    const order = t.gateway.charges.slice(before).map((c) => customers.findIndex((x) => x.id === c.customerId)).map((i) => names[i]);
    expect(order).toEqual(["c", "d", "b", "a"]);
    expect(report.collected).toHaveLength(4);
    expectBooksBalance(t);
  });

  it("does not let one failing invoice stop the others: declines and gateway errors are per invoice", async () => {
    const t = useBilling({ start: START });
    const declined = await t.subscribe();
    const broken = await t.subscribe();
    const fine = await t.subscribe();
    t.gateway.decline(declined.customer.id);
    t.gateway.throwNext(broken.customer.id);
    t.at(RENEWAL);
    const report = await t.run();
    const byCustomer = Object.fromEntries(report.collected.map((c) => [c.invoice.customerId, c.outcome]));
    expect(byCustomer).toEqual({ [declined.customer.id]: "retry_scheduled", [broken.customer.id]: "error", [fine.customer.id]: "paid" });
    expectBooksBalance(t);
  });

  it("collects at most 200 new invoices in one run and the rest in the next", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan();
    for (let i = 0; i < 210; i++) {
      const c = t.customer();
      t.gateway.throwNext(c.id);
      await t.billing.createSubscription({ customerId: c.id, planId: plan.id });
    }
    expect((await t.run()).collected).toHaveLength(200);
    expect((await t.run()).collected).toHaveLength(10);
    expect(t.store.listInvoices("open", 1000, null).items).toEqual([]);
  });
});

describe("two runners collecting the same invoices at once", () => {
  /** Two engines on two connections to one database file, sharing one (slow) payment gateway. */
  async function twoRunners() {
    const path = join(useTempDir(), "shared.db");
    const fake = new FakeGateway();
    const gateway = new DelayedGateway(fake, 15);
    const a = makeBilling({ dbPath: path, start: START, gateway });
    onTestFinished(() => a.close());
    const customers = [];
    for (let i = 0; i < 3; i++) {
      const c = a.customer();
      fake.throwNext(c.id); // the first attempt "times out", so each invoice is waiting to be collected
      await a.subscribe({ customer: c });
      customers.push(c);
    }
    const storeB = Store.open(path);
    onTestFinished(() => storeB.close());
    const b = new Billing(storeB, gateway, new ManualClock(a.now()));
    return { a, b, fake, customers };
  }

  it("charges each invoice only once at the gateway", async () => {
    const { a, b, fake } = await twoRunners();
    await Promise.all([collectDue(a.ctx), collectDue(b.ctx)]);
    expect(fake.charges.filter((c) => c.result.ok)).toHaveLength(3);
    expect(fake.totalCharged()).toBe(3000);
    expect(a.store.listInvoices("paid", 100, null).items).toHaveLength(3);
  });

  // BUG-32 (docs/testing.md): both runners get the same answer for the same key and both record it. The second
  // recording sees the invoice already paid, takes the "invoice changed during the charge" path and credits the amount
  // to the customer's balance: one 10.00 charge becomes a paid invoice plus 10.00 of free credit.
  it("BUG-32: records one payment per charge and gives no credit", async () => {
    const { a, b, customers } = await twoRunners();
    await Promise.all([collectDue(a.ctx), collectDue(b.ctx)]);
    for (const c of customers) {
      expect(a.store.listInvoicesForCustomer(c.id).flatMap((i) => a.store.listPaymentsForInvoice(i.id))).toHaveLength(1);
      expect(a.store.requireCustomer(c.id).balance).toBe(0);
    }
  });

  it("is safe when the runners take turns (one after the other)", async () => {
    const { a, b } = await twoRunners();
    await collectDue(a.ctx);
    expect(await collectDue(b.ctx)).toEqual([]);
    expectBooksBalance(a);
  });
});
