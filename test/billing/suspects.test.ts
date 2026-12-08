/**
 * The four engine suspects noted in slice 2b (docs/testing.md "Suspects"), each settled with a probe script and this
 * test. All four were confirmed, so each is pinned with it.fails and logged as a bug:
 *
 *   S1 -> BUG-21  a forever coupon is skipped on the invoice for the new period after an interval change
 *   S2 -> BUG-22  proration credits are computed from the list price, not from what was paid (also in change.test.ts)
 *   S3 -> BUG-23  the final dunning action "mark_unpaid" on a paused subscription throws, and every billing run after
 *                 that fails before collecting the retries queued behind it
 *   S4 -> BUG-24  with an invoice prefix containing a dash, verifyIntegrity can no longer see gaps in the numbering
 */
import { describe, expect, it } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { DAY, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const HALF_WAY = "2026-03-16T12:00:00Z";

describe("S1: coupon after an interval change (confirmed: BUG-21)", () => {
  it("BUG-21: discounts the first year by the forever coupon, like every later renewal", async () => {
    const t = useBilling({ start: START });
    t.billing.createCoupon({ code: "ALWAYS20", kind: "percent", percentOff: "20", duration: "forever" });
    const monthly = t.plan({ pricing: { model: "flat", amount: 10_000 } });
    const yearly = t.plan({ interval: { unit: "year" }, pricing: { model: "flat", amount: 100_000 } });
    const { subscription } = await t.subscribe({ plan: monthly, body: { couponCode: "ALWAYS20" } });
    t.at(HALF_WAY);
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: yearly.id });
    expect(invoice?.lines.find((l) => l.kind === "subscription")).toMatchObject({ amount: 100_000, discountAmount: 20_000 });
  });

  it("gets the coupon back from the second year on (what makes S1 visible)", async () => {
    const t = useBilling({ start: START });
    t.billing.createCoupon({ code: "ALWAYS20", kind: "percent", percentOff: "20", duration: "forever" });
    const monthly = t.plan({ pricing: { model: "flat", amount: 10_000 } });
    const yearly = t.plan({ interval: { unit: "year" }, pricing: { model: "flat", amount: 100_000 } });
    const { subscription } = await t.subscribe({ plan: monthly, body: { couponCode: "ALWAYS20" } });
    t.at(HALF_WAY);
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: yearly.id });
    expect(invoice?.discountTotal).toBe(20_000); // since the BUG-21 fix the first year is discounted too (was 0)
    t.at("2027-03-16T12:00:00Z");
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).at(-1)?.discountTotal).toBe(20_000);
  });
});

describe("S2: proration from the price paid (confirmed: BUG-22)", () => {
  it("BUG-22: credits half of the 80.00 paid after a forever 20% coupon (40.00), not half the list price (50.00)", async () => {
    const t = useBilling({ start: START });
    t.billing.createCoupon({ code: "ALWAYS20", kind: "percent", percentOff: "20", duration: "forever" });
    const basic = t.plan({ pricing: { model: "flat", amount: 10_000 } });
    const pro = t.plan({ pricing: { model: "flat", amount: 30_000 } });
    const { subscription, invoice } = await t.subscribe({ plan: basic, body: { couponCode: "ALWAYS20" } });
    expect(invoice?.amountPaid).toBe(8000);
    t.at(HALF_WAY);
    const out = await t.billing.changeSubscription(subscription.id, { planId: pro.id });
    expect(out.invoice?.lines.find((l) => l.kind === "proration_credit")?.amount).toBe(-4000);
  });
});

describe("S3: final dunning action on a paused subscription (confirmed: BUG-23)", () => {
  /** A customer whose renewal failed, who then paused; plus a second customer whose retry is due a day later. */
  async function scenario() {
    const t = useBilling({ start: START });
    t.billing.setDunningPolicy({ retryDays: [1], finalAction: "mark_unpaid" });
    const a = await t.subscribe({ customer: { email: "paused@example.test" } });
    t.gateway.decline(a.customer.id, "insufficient_funds");
    t.at("2026-04-01T00:00:00Z");
    await t.run(); // A: attempt 1 fails, retry on 2 April; A is past due
    t.billing.pauseSubscription(a.subscription.id, {});
    t.advance(3_600_000); // B fails an hour later, so its retry is queued strictly after A's
    const bystander = t.customer({ email: "bystander@example.test" });
    t.gateway.failNext(bystander.id, "insufficient_funds");
    const b = await t.subscribe({ customer: bystander }); // fails on creation; retry due at 01:00 tomorrow, after A's at 00:00
    expect(b.collection?.outcome).toBe("retry_scheduled");
    return { t, a, b };
  }

  it("BUG-23: gives up on the paused subscription's invoice without failing the billing run", async () => {
    const { t } = await scenario();
    t.advance(DAY);
    await expect(t.billing.runDue()).resolves.toBeDefined();
  });

  it("BUG-23: still collects other customers' retries in the same run", async () => {
    const { t, b } = await scenario();
    t.advance(DAY);
    try {
      await t.billing.runDue();
    } catch {
      /* the bug */
    }
    expect(t.store.listInvoicesForCustomer(b.customer.id).map((i) => i.status)).toEqual(["paid"]);
  });

  it("BUG-23 fixed: later runs succeed, the paused invoice is written off and the subscription stays paused (before: every run failed)", async () => {
    const { t, a, b } = await scenario();
    for (let i = 1; i <= 3; i++) {
      t.advance(DAY);
      await expect(t.billing.runDue()).resolves.toBeDefined();
    }
    expect(t.store.listInvoicesForCustomer(a.customer.id)[1]).toMatchObject({ status: "uncollectible", attemptCount: 2 });
    expect(t.store.requireSubscription(a.subscription.id).status).toBe("paused");
    expect(t.store.listInvoicesForCustomer(b.customer.id)[0]).toMatchObject({ status: "paid" });
  });
});

describe("S4: integrity check with a dashed invoice prefix (confirmed: BUG-24)", () => {
  it("BUG-24: reports nothing for a clean database with the prefix ACME-INV", async () => {
    const t = useBilling({ start: START, options: { invoicePrefix: "ACME-INV" } });
    await t.subscribe();
    expect(verifyIntegrity(t.ctx).findings).toEqual([]);
  });

  it("BUG-24: still reports a gap in the numbering with the prefix ACME-INV", async () => {
    const t = useBilling({ start: START, options: { invoicePrefix: "ACME-INV" } });
    const { invoice } = await t.subscribe();
    t.store.putInvoice({ ...(invoice as NonNullable<typeof invoice>), number: "ACME-INV-2026-000005" });
    expect(verifyIntegrity(t.ctx).findings.map((f) => f.check)).toContain("invoice-number-gap");
  });

  it("sees the same gap with the default prefix (the check itself works)", async () => {
    const t = useBilling({ start: START });
    const { invoice } = await t.subscribe();
    t.store.putInvoice({ ...(invoice as NonNullable<typeof invoice>), number: "INV-2026-000005" });
    expect(verifyIntegrity(t.ctx).findings.map((f) => f.check)).toEqual(["invoice-number-gap"]);
    expect(utc(START)).toBeGreaterThan(0);
  });
});
