import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import type { Invoice } from "../../src/core/invoice.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { at } from "../fixtures.js";

const MONTH = { unit: "month", count: 1 } as const;

/** A fresh engine at 31 January 2025 09:00 UTC with Basic (30.00 flat), Pro (60.00 a seat) and Yearly (600.00 flat) plans. */
function setup(path = ":memory:") {
  const clock = new ManualClock(at(2025, 1, 31));
  const gateway = new FakeGateway();
  const store = Store.open(path);
  const billing = new Billing(store, gateway, clock);
  const basic = billing.createPlan({ name: "Basic", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
  // Pro is priced per seat so quantity changes change the price (a flat price ignores quantity).
  const pro = billing.createPlan({ name: "Pro", currency: "USD", interval: MONTH, pricing: { model: "per_unit", unitAmount: 6000 } });
  const yearly = billing.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 60000 } });
  const customer = billing.createCustomer({ email: "jan31@example.com", name: "Jan" });
  const subscribe = async (planId = basic.id, extra: Record<string, unknown> = {}) =>
    (await billing.createSubscription({ customerId: customer.id, planId, ...extra })).subscription.id;
  /** The subscription's own events (invoice and payment events have other subjects). */
  const events = (subId: string) => store.listEvents(0, 10_000).filter((e) => e.subject === subId);
  const types = (subId: string) => events(subId).map((e) => e.type);
  /** Invoices of a subscription in number order, reduced to what matters here. */
  const invoices = (subId: string) =>
    store
      .listInvoicesForSubscription(subId)
      .sort((a, b) => String(a.number).localeCompare(String(b.number)))
      .map((i: Invoice) => ({
        period: i.periodStart === null ? null : [i.periodStart, i.periodEnd],
        total: i.total,
        status: i.status,
        lines: i.lines.map((l) => [l.kind, l.amount]),
      }));
  return { clock, gateway, store, billing, basic, pro, yearly, customer, subscribe, events, types, invoices };
}

const firstInvoice = { period: [at(2025, 1, 31), at(2025, 2, 28)], total: 3000, status: "paid", lines: [["subscription", 3000]] };

describe("a change on the renewal date (31 January anchor)", () => {
  it("run on time: the renewal bills the new plan, nothing is prorated", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.clock.set(at(2025, 2, 10));
    const change = t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id });
    expect(change.effectiveAt).toBe(at(2025, 2, 28));
    expect(t.store.storedDueAt(id)).toBe(at(2025, 2, 28));

    t.clock.set(at(2025, 2, 28));
    const run = await t.billing.runDue();
    expect(run).toMatchObject({ processed: 1, invoices: 1, errors: [] });
    expect(t.invoices(id)).toEqual([
      firstInvoice,
      { period: [at(2025, 2, 28), at(2025, 3, 31)], total: 6000, status: "paid", lines: [["subscription", 6000]] },
    ]);
    expect(t.store.requireSubscription(id)).toMatchObject({ planId: t.pro.id, currentPeriodStart: at(2025, 2, 28), currentPeriodEnd: at(2025, 3, 31), anchor: at(2025, 1, 31) });
    expect(t.store.requireScheduledChange(change.id)).toMatchObject({ status: "applied", settledAt: at(2025, 2, 28) });
    expect(t.store.storedDueAt(id)).toBe(at(2025, 3, 31));
    expect(t.types(id).slice(-4)).toEqual([
      "subscription.change_scheduled",
      "subscription.scheduled_change_applied",
      "subscription.plan_changed",
      "subscription.renewed",
    ]);
    const applied = t.events(id).find((e) => e.type === "subscription.scheduled_change_applied")!;
    expect(applied.data).toMatchObject({ changeId: change.id, timing: "renewal", at: at(2025, 2, 28) });
    expect(verifyIntegrity(t.billing.ctx).ok).toBe(true);
  });

  it("is not applied before its instant: a run one minute early changes nothing", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id });
    t.clock.set(at(2025, 2, 28) - 60_000);
    expect(await t.billing.runDue()).toMatchObject({ processed: 0, invoices: 0 });
    expect(t.store.requireSubscription(id).planId).toBe(t.basic.id);
  });

  it("a change at midnight on the renewal day is mid-period: nine hours are prorated", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 28, 0), planId: t.pro.id });
    t.clock.set(at(2025, 2, 28, 0));
    await t.billing.runDue();
    // 9 h of 28 days: 3000 x 9/672 = 40.18 and 6000 x 9/672 = 80.36
    expect(t.invoices(id)[1]).toEqual({ period: null, total: 40, status: "paid", lines: [["proration_credit", -40], ["proration_charge", 80]] });
  });
});

describe("a change in the middle of a period (31 January anchor)", () => {
  it("run on time: prorated at 14 February exactly like an immediate change would be", async () => {
    const t = setup();
    const id = await t.subscribe();
    const twin = await t.subscribe();
    t.clock.set(at(2025, 2, 1));
    const change = t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    expect(t.store.storedDueAt(id)).toBe(at(2025, 2, 14));

    t.clock.set(at(2025, 2, 14));
    const run = await t.billing.runDue();
    expect(run).toMatchObject({ processed: 1, invoices: 1, errors: [] });
    // 14 of February's 28 days remain: half of each price.
    const proration = { period: null, total: 1500, status: "paid", lines: [["proration_credit", -1500], ["proration_charge", 3000]] };
    expect(t.invoices(id)).toEqual([firstInvoice, proration]);
    expect(t.store.requireSubscription(id)).toMatchObject({ planId: t.pro.id, currentPeriodStart: at(2025, 1, 31), currentPeriodEnd: at(2025, 2, 28) });
    expect(t.store.storedDueAt(id)).toBe(at(2025, 2, 28));
    expect(t.types(id).slice(-3)).toEqual(["subscription.change_scheduled", "subscription.scheduled_change_applied", "subscription.plan_changed"]);
    expect(t.events(id).at(-2)!.data).toMatchObject({ changeId: change.id, timing: "mid_period", at: at(2025, 2, 14) });

    // The same change made immediately at the same instant produces the same invoice, descriptions included.
    await t.billing.changeSubscription(twin, { planId: t.pro.id });
    const describe = (subId: string) => t.store.listInvoicesForSubscription(subId).filter((i) => i.periodStart === null).map((i) => i.lines.map((l) => [l.kind, l.description, l.amount]));
    expect(describe(id)).toEqual(describe(twin));

    t.clock.set(at(2025, 2, 28));
    await t.billing.runDue();
    expect(t.invoices(id)[2]).toEqual({ period: [at(2025, 2, 28), at(2025, 3, 31)], total: 6000, status: "paid", lines: [["subscription", 6000]] });
  });

  it("an interval change mid-period re-anchors like an immediate one: the unused part is credited, a year is invoiced", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.yearly.id });
    t.clock.set(at(2025, 2, 14));
    await t.billing.runDue();
    expect(t.invoices(id)[1]).toEqual({ period: [at(2025, 2, 14), at(2026, 2, 14)], total: 58500, status: "paid", lines: [["proration_credit", -1500], ["subscription", 60000]] });
    expect(t.store.storedDueAt(id)).toBe(at(2026, 2, 14));
  });
});

describe("a late run", () => {
  it("catches up in date order and bills exactly what on-time runs would have", async () => {
    const onTime = setup();
    const late = setup();
    const a = await onTime.subscribe();
    const b = await late.subscribe();
    for (const [t, id] of [[onTime, a], [late, b]] as const) {
      t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
      t.billing.scheduleChange(id, { effectiveAt: at(2025, 3, 31), quantity: 2 }); // lands on the 31 March renewal
    }
    for (const when of [at(2025, 2, 14), at(2025, 2, 28), at(2025, 3, 31), at(2025, 4, 5)]) {
      onTime.clock.set(when);
      await onTime.billing.runDue();
    }
    late.clock.set(at(2025, 4, 5)); // missed 14 Feb, 28 Feb and 31 Mar
    const run = await late.billing.runDue();
    expect(run).toMatchObject({ processed: 2, invoices: 3, errors: [] });

    expect(late.invoices(b)).toEqual(onTime.invoices(a));
    expect(late.invoices(b)).toEqual([
      firstInvoice,
      { period: null, total: 1500, status: "paid", lines: [["proration_credit", -1500], ["proration_charge", 3000]] },
      { period: [at(2025, 2, 28), at(2025, 3, 31)], total: 6000, status: "paid", lines: [["subscription", 6000]] },
      { period: [at(2025, 3, 31), at(2025, 4, 30)], total: 12000, status: "paid", lines: [["subscription", 12000]] },
    ]);
    expect(late.types(b).filter((x) => x !== "subscription.change_scheduled")).toEqual(onTime.types(a).filter((x) => x !== "subscription.change_scheduled"));
    expect(late.types(b).slice(-6)).toEqual([
      "subscription.scheduled_change_applied",
      "subscription.plan_changed",
      "subscription.renewed",
      "subscription.scheduled_change_applied",
      "subscription.quantity_changed",
      "subscription.renewed",
    ]);
    expect(late.store.requireSubscription(b)).toMatchObject({ planId: late.pro.id, quantity: 2, currentPeriodEnd: at(2025, 4, 30) });
    expect(late.store.storedDueAt(b)).toBe(at(2025, 4, 30));
    expect(verifyIntegrity(late.billing.ctx).ok).toBe(true);
  });
});

describe("running twice", () => {
  it("applies and bills a change once however many times the run repeats", async () => {
    const t = setup();
    const id = await t.subscribe();
    const change = t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    t.clock.set(at(2025, 2, 14));
    await t.billing.runDue();
    const invoices = t.invoices(id);
    const eventCount = t.store.lastEventSeq();
    const charges = t.gateway.charges.length;
    for (let i = 0; i < 3; i++) expect(await t.billing.runDue()).toMatchObject({ processed: 0, invoices: 0, errors: [] });
    t.clock.advance(60_000);
    expect(await t.billing.runDue()).toMatchObject({ processed: 0, invoices: 0 });
    expect(t.invoices(id)).toEqual(invoices);
    expect(t.store.lastEventSeq()).toBe(eventCount);
    expect(t.gateway.charges.length).toBe(charges);
    expect(t.billing.listScheduledChanges(id)).toEqual([expect.objectContaining({ id: change.id, status: "applied" })]);
  });

  it("two engines on the same database file apply and invoice a due change once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "billkeeper-run-"));
    try {
      const path = join(dir, "shared.db");
      const t = setup(path);
      const id = await t.subscribe();
      t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id });
      // One gateway for both engines: a real deployment shares one payment provider, which dedupes by idempotency key.
      const otherClock = new ManualClock(at(2025, 2, 28));
      const other = new Billing(Store.open(path), t.gateway, otherClock);
      t.clock.set(at(2025, 2, 28));
      const [first, second] = await Promise.all([t.billing.runDue(), other.runDue()]);
      expect(first.processed + second.processed).toBe(1);
      expect(first.invoices + second.invoices).toBe(1);
      expect(t.invoices(id).map((i) => i.total)).toEqual([3000, 6000]);
      const renewal = t.store.listInvoicesForSubscription(id).find((i) => i.periodStart === at(2025, 2, 28))!;
      expect(t.store.listPaymentsForInvoice(renewal.id)).toHaveLength(1);
      expect(t.store.requireCustomer(t.customer.id).balance).toBe(0);
      expect(t.store.listEvents(0, 10_000).filter((e) => e.type === "subscription.scheduled_change_applied")).toHaveLength(1);
      other.store.close();
      t.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the run does around the change", () => {
  it("skips a change whose plan was deactivated and records why", async () => {
    const t = setup();
    const id = await t.subscribe();
    const change = t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    t.billing.updatePlan(t.pro.id, { active: false });
    t.clock.set(at(2025, 2, 14));
    expect(await t.billing.runDue()).toMatchObject({ processed: 1, invoices: 0 });
    expect(t.store.requireScheduledChange(change.id)).toMatchObject({ status: "skipped", note: `plan ${t.pro.id} is no longer active` });
    expect(t.events(id).at(-1)).toMatchObject({ type: "subscription.scheduled_change_skipped", data: { changeId: change.id, reason: `plan ${t.pro.id} is no longer active` } });
    expect(t.store.requireSubscription(id).planId).toBe(t.basic.id);
  });

  it("attaches a coupon on the renewal date so the renewal is discounted", async () => {
    const t = setup();
    const coupon = t.billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { atPeriodEnd: true, couponCode: "save20" });
    expect(t.store.requireCoupon(coupon.id).redeemedCount).toBe(0);
    expect(t.billing.previewNextInvoice(id)).toMatchObject({ subtotal: 3000, discountTotal: 600, total: 2400 });
    t.clock.set(at(2025, 2, 28));
    await t.billing.runDue();
    expect(t.invoices(id)[1]).toMatchObject({ total: 2400 });
    expect(t.store.requireCoupon(coupon.id).redeemedCount).toBe(1);
    expect(t.store.getRedemption(id)).toMatchObject({ couponId: coupon.id, appliedCount: 1 });
    expect(t.types(id)).toContain("subscription.coupon_applied");
  });

  it("a cancellation mid-period ends the subscription then, bills nothing more and credits unused time if asked", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), cancel: true, reason: "moving on", creditUnused: true });
    t.clock.set(at(2025, 2, 20));
    await t.billing.runDue();
    expect(t.store.requireSubscription(id)).toMatchObject({ status: "canceled", endedAt: at(2025, 2, 14), cancelReason: "moving on" });
    expect(t.store.requireCustomer(t.customer.id).balance).toBe(1500);
    expect(t.store.storedDueAt(id)).toBeNull();
    expect(t.events(id).at(-1)).toMatchObject({ type: "subscription.canceled", data: { reason: "moving on", credited: 1500 } });
  });

  it("a cancellation on the renewal date ends the subscription at the boundary without a renewal invoice", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { atPeriodEnd: true, cancel: true });
    t.clock.set(at(2025, 2, 28));
    expect(await t.billing.runDue()).toMatchObject({ processed: 1, invoices: 0 });
    expect(t.store.requireSubscription(id)).toMatchObject({ status: "canceled", endedAt: at(2025, 2, 28) });
    expect(t.types(id).slice(-3)).toEqual(["subscription.scheduled_change_applied", "subscription.cancel_scheduled", "subscription.canceled"]);
    expect(t.invoices(id)).toEqual([firstInvoice]);
  });

  it("an immediate change supersedes pending changes to the same field and keeps the others", async () => {
    const t = setup();
    t.billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
    const id = await t.subscribe();
    t.clock.set(at(2025, 2, 10));
    const seats = t.billing.scheduleChange(id, { atPeriodEnd: true, quantity: 5 });
    const coupon = t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 20), couponCode: "SAVE20" });
    await t.billing.changeSubscription(id, { quantity: 3 });
    expect(t.store.requireScheduledChange(seats.id)).toMatchObject({ status: "canceled", note: "superseded by an immediate change" });
    expect(t.store.requireScheduledChange(coupon.id).status).toBe("pending");
    expect(t.types(id)).toContain("subscription.scheduled_change_canceled");
  });

  it("canceling now, and dunning giving up, cancel the pending changes in the same transaction", async () => {
    const t = setup();
    t.billing.setDunningPolicy({ retryDays: [1], finalAction: "cancel" });
    const now = await t.subscribe();
    const dunned = await t.subscribe();
    t.billing.scheduleChange(now, { effectiveAt: at(2025, 2, 14), quantity: 2 });
    t.billing.scheduleChange(dunned, { effectiveAt: at(2025, 3, 14), quantity: 2 }); // after the failed renewal
    t.clock.set(at(2025, 2, 1));
    t.billing.cancelSubscription(now, { atPeriodEnd: false });
    expect(t.billing.listScheduledChanges(now)[0]).toMatchObject({ status: "canceled", note: "the subscription was canceled" });
    t.gateway.decline(t.customer.id, "card_stolen"); // a hard failure: dunning gives up at once
    t.clock.set(at(2025, 2, 28));
    await t.billing.runDue();
    expect(t.store.requireSubscription(dunned).status).toBe("canceled");
    expect(t.billing.listScheduledChanges(dunned)[0]).toMatchObject({ status: "canceled", note: "the subscription was canceled after failed payments" });
    for (const id of [now, dunned]) expect(t.types(id)).toContain("subscription.scheduled_change_canceled");
    expect(verifyIntegrity(t.billing.ctx).findings.filter((f) => f.check.includes("pending") || f.check === "due-at")).toEqual([]);
  });

  it("end of term cancels a change dated after the end", async () => {
    const t = setup();
    const id = await t.subscribe();
    const later = t.billing.scheduleChange(id, { effectiveAt: at(2025, 3, 14), quantity: 2 });
    t.billing.cancelSubscription(id, { atPeriodEnd: true });
    t.clock.set(at(2025, 2, 28));
    await t.billing.runDue();
    expect(t.store.requireScheduledChange(later.id)).toMatchObject({ status: "canceled", note: "the subscription ended" });
  });

  it("holds an update while paused without making the subscription due, then applies it on resume", async () => {
    const t = setup();
    const id = await t.subscribe();
    const change = t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    t.clock.set(at(2025, 2, 10));
    t.billing.pauseSubscription(id, { resumesAt: "2025-03-10T09:00:00Z" });
    expect(t.store.storedDueAt(id)).toBe(at(2025, 3, 10));
    t.clock.set(at(2025, 2, 20));
    expect(await t.billing.runDue()).toMatchObject({ processed: 0 });
    expect(t.store.requireScheduledChange(change.id).status).toBe("pending");
    t.clock.set(at(2025, 3, 10));
    await t.billing.runDue();
    expect(t.store.requireSubscription(id)).toMatchObject({ status: "active", planId: t.pro.id, currentPeriodStart: at(2025, 3, 10), currentPeriodEnd: at(2025, 4, 10) });
    expect(t.invoices(id).at(-1)).toEqual({ period: [at(2025, 3, 10), at(2025, 4, 10)], total: 6000, status: "paid", lines: [["subscription", 6000]] });
    expect(t.events(id).find((e) => e.type === "subscription.scheduled_change_applied")!.data).toMatchObject({ timing: "resume", at: at(2025, 3, 10) });
    expect(t.types(id).slice(-3)).toEqual(["subscription.scheduled_change_applied", "subscription.plan_changed", "subscription.resumed"]);
  });

  it("holds an update while past due and applies it as of its own date once paid", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.gateway.decline(t.customer.id, "insufficient_funds");
    t.clock.set(at(2025, 2, 28));
    await t.billing.runDue(); // renewal fails: past due
    expect(t.store.requireSubscription(id).status).toBe("past_due");
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 3, 14), planId: t.pro.id });
    expect(t.store.storedDueAt(id)).toBeNull();
    t.clock.set(at(2025, 3, 20));
    expect((await t.billing.runDue()).processed).toBe(0);
    t.gateway.accept(t.customer.id);
    const open = t.store.listInvoicesForSubscription(id).find((i) => i.status === "open")!;
    t.billing.payManually(open.id, "wire-1");
    expect(t.store.requireSubscription(id).status).toBe("active");
    expect(t.store.storedDueAt(id)).toBe(at(2025, 3, 14));
    await t.billing.runDue();
    // 17 of March's 31 days remain after 14 March: 3000 x 17/31 = 1645.16, 6000 x 17/31 = 3290.32
    expect(t.invoices(id).at(-1)).toEqual({ period: null, total: 1645, status: "paid", lines: [["proration_credit", -1645], ["proration_charge", 3290]] });
  });

  it("a change at the end of a trial shapes the first paid invoice", async () => {
    const t = setup();
    const id = await t.subscribe(undefined, { trialDays: 14 });
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id, quantity: 2 });
    t.clock.set(at(2025, 2, 14));
    await t.billing.runDue();
    expect(t.invoices(id)).toEqual([{ period: [at(2025, 2, 14), at(2025, 3, 14)], total: 12000, status: "paid", lines: [["subscription", 12000]] }]);
  });

  it("bills the usage of the period that ends on the renewal date on the plan it was used under", async () => {
    const t = setup();
    const usage = (unitAmount: number) => ({ meter: "calls", aggregation: "sum", includedUnits: 0, pricing: { model: "per_unit", unitAmount } });
    const cheap = t.billing.createPlan({ name: "Metered", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 1000 }, usage: usage(1) });
    const dear = t.billing.createPlan({ name: "Metered Plus", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 2000 }, usage: usage(10) });
    const id = await t.subscribe(cheap.id);
    t.billing.recordUsage(id, { meter: "calls", quantity: 100, idempotencyKey: "feb" });
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: dear.id });
    expect(t.billing.previewNextInvoice(id).lines.map((l) => [l.kind, l.amount])).toEqual([["subscription", 2000], ["usage", 100]]);
    t.clock.set(at(2025, 2, 28));
    await t.billing.runDue();
    // February's 100 calls at the old plan's 0.01, not the new plan's 0.10; the new period at the new price.
    expect(t.invoices(id)[1]).toMatchObject({ period: [at(2025, 2, 28), at(2025, 3, 31)], lines: [["subscription", 2000], ["usage", 100]] });
  });

  it("the upcoming-invoice preview shows a change on the renewal date", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id, quantity: 2 });
    const preview = t.billing.previewNextInvoice(id);
    expect(preview.lines.map((l) => [l.kind, l.amount, l.periodStart, l.periodEnd])).toEqual([["subscription", 12000, at(2025, 2, 28), at(2025, 3, 31)]]);
    expect(t.store.requireSubscription(id).planId).toBe(t.basic.id);
  });

  it("the integrity check notices a due_at that does not match the subscription and its changes", async () => {
    const t = setup();
    const id = await t.subscribe();
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), quantity: 2 });
    expect(verifyIntegrity(t.billing.ctx).ok).toBe(true);
    t.store.db.run("UPDATE subscriptions SET due_at = ? WHERE id = ?", at(2025, 2, 28), id);
    const report = verifyIntegrity(t.billing.ctx);
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([expect.objectContaining({ check: "due-at", subject: id })]);
  });
});
