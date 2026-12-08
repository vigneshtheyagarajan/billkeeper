import { describe, expect, it } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { ConflictError, StateError, ValidationError } from "../../src/util/errors.js";
import { at } from "../fixtures.js";
import { invoicesOf, newEngine, runAt } from "./helpers.js";

/**
 * Every way a scheduled change can meet something else that happens to its subscription, through the real billing
 * run. The rules are in docs/scheduled-changes.md, "Interactions"; each describe block is one row of that table.
 */

const MONTH = { unit: "month", count: 1 } as const;
const MOVED = "the renewal it was scheduled for moved when the billing schedule was re-anchored";

function setup() {
  const t = newEngine(at(2025, 1, 31));
  const plan = (name: string, pricing: Record<string, unknown>, interval: Record<string, unknown> = MONTH) =>
    t.billing.createPlan({ name, currency: "USD", interval, pricing }).id;
  const basic = plan("Basic", { model: "flat", amount: 3000 });
  const pro = plan("Pro", { model: "flat", amount: 6000 });
  const seats = plan("Seats", { model: "per_unit", unitAmount: 1000 });
  const seatsPro = plan("Seats Pro", { model: "per_unit", unitAmount: 1500 });
  const yearly = plan("Yearly", { model: "flat", amount: 30000 }, { unit: "year", count: 1 });
  t.billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
  const customer = t.billing.createCustomer({ email: "interplay@example.com", name: "Interplay" });
  const subscribe = async (planId: string, extra: Record<string, unknown> = {}) =>
    (await t.billing.createSubscription({ customerId: customer.id, planId, ...extra })).subscription.id;
  const schedule = (id: string, body: Record<string, unknown>) => t.billing.scheduleChange(id, body);
  const change = (id: string) => t.store.requireScheduledChange(id);
  const sub = (id: string) => t.store.requireSubscription(id);
  const types = (id: string) => t.store.listEvents(0, 10_000).filter((e) => e.subject === id).map((e) => e.type);
  const money = (id: string) => invoicesOf(t, id).map((i) => ({ period: i.periodStart, lines: i.lines.map((l) => [l.kind, l.amount]), total: i.total, discount: i.discountTotal, creditApplied: i.creditApplied }));
  const clean = () => expect(verifyIntegrity(t.billing.ctx).findings).toEqual([]);
  return { ...t, basic, pro, seats, seatsPro, yearly, customer, subscribe, schedule, change, sub, types, money, clean };
}

describe("an immediate plan or quantity change", () => {
  it("cancels pending changes to the same field; the others still apply on their date", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic);
    t.clock.set(at(2025, 2, 1));
    const toPro = t.schedule(id, { atPeriodEnd: true, planId: t.pro });
    const coupon = t.schedule(id, { effectiveAt: at(2025, 2, 20), couponCode: "SAVE20" });
    t.clock.set(at(2025, 2, 10));
    await t.billing.changeSubscription(id, { planId: t.seats, quantity: 2 });
    expect(t.change(toPro.id)).toMatchObject({ status: "canceled", note: "superseded by an immediate change" });
    await runAt(t, at(2025, 2, 20));
    await runAt(t, at(2025, 2, 28));
    expect(t.change(coupon.id).status).toBe("applied");
    // 10 Feb, 18 of 28 days left: credit 3000 -> 1929, charge 2000 -> 1286, so 643 of credit pays into the renewal.
    expect(t.money(id).slice(1)).toEqual([
      { period: null, lines: [["proration_credit", -1929], ["proration_charge", 1286]], total: 0, discount: 0, creditApplied: 0 },
      { period: at(2025, 2, 28), lines: [["subscription", 2000]], total: 1600, discount: 400, creditApplied: 643 },
    ]);
    t.clean();
  });

  it("leaves a pending change to another field alone: the targets are absolute, so they combine", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats, { quantity: 2 });
    const toPro = t.schedule(id, { atPeriodEnd: true, planId: t.seatsPro });
    t.clock.set(at(2025, 2, 10));
    await t.billing.changeSubscription(id, { quantity: 4 });
    await runAt(t, at(2025, 2, 28));
    expect(t.change(toPro.id).status).toBe("applied");
    expect(t.money(id).at(-1)).toMatchObject({ lines: [["subscription", 6000]] }); // Seats Pro x 4
    t.clean();
  });
});

describe("an immediate interval change", () => {
  it("detaches a change attached to the old renewal, and keeps one with its own date", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic, { couponCode: "SAVE20" });
    const seatsAtEnd = t.schedule(id, { atPeriodEnd: true, quantity: 3 });
    const dropCoupon = t.schedule(id, { effectiveAt: at(2025, 3, 14), removeCoupon: true });
    t.clock.set(at(2025, 2, 10));
    await t.billing.changeSubscription(id, { planId: t.yearly });
    expect(t.change(seatsAtEnd.id)).toMatchObject({ status: "canceled", note: MOVED });
    expect(t.change(dropCoupon.id).status).toBe("pending");
    expect(t.store.storedDueAt(id)).toBe(at(2025, 3, 14));
    expect(await runAt(t, at(2025, 2, 28))).toMatchObject({ processed: 0, invoices: 0 }); // the old renewal is gone
    await runAt(t, at(2025, 3, 14));
    expect(t.change(dropCoupon.id).status).toBe("applied");
    expect(t.sub(id)).toMatchObject({ couponId: null, quantity: 1, currentPeriodEnd: at(2026, 2, 10) });
    t.clean();
  });

  it("turns a cancellation attached to the old renewal into cancel-at-period-end on the new schedule", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic);
    const leave = t.schedule(id, { atPeriodEnd: true, cancel: true, reason: "leaving" });
    t.clock.set(at(2025, 2, 10));
    await t.billing.changeSubscription(id, { planId: t.yearly });
    expect(t.change(leave.id)).toMatchObject({ status: "canceled", note: `${MOVED}; the subscription now cancels at the end of its new period` });
    expect(t.sub(id)).toMatchObject({ status: "active", cancelAtPeriodEnd: true });
    expect(t.types(id)).toContain("subscription.cancel_scheduled");
    expect((await runAt(t, at(2025, 2, 28))).processed).toBe(0);
    await runAt(t, at(2026, 2, 10));
    expect(t.sub(id)).toMatchObject({ status: "canceled", endedAt: at(2026, 2, 10) });
    expect(invoicesOf(t, id)).toHaveLength(2); // the first month and the year; nothing after the end
    t.clean();
  });
});

describe("cancel now", () => {
  it("cancels every pending change; later runs bill nothing", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats, { quantity: 2 });
    const a = t.schedule(id, { effectiveAt: at(2025, 2, 20), quantity: 3 });
    const b = t.schedule(id, { atPeriodEnd: true, planId: t.seatsPro });
    t.clock.set(at(2025, 2, 5));
    t.billing.cancelSubscription(id, { atPeriodEnd: false });
    for (const c of [a, b]) expect(t.change(c.id)).toMatchObject({ status: "canceled", note: "the subscription was canceled" });
    expect(t.store.storedDueAt(id)).toBeNull();
    for (const d of [at(2025, 2, 20), at(2025, 2, 28), at(2025, 3, 31)]) expect((await runAt(t, d)).processed).toBe(0);
    expect(invoicesOf(t, id)).toHaveLength(1);
    t.clean();
  });
});

describe("cancel at period end", () => {
  it("a change before the end applies, one after it is canceled when the term ends, and none can be added", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats, { quantity: 2 });
    const before = t.schedule(id, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    const after = t.schedule(id, { effectiveAt: at(2025, 3, 14), quantity: 5 });
    t.clock.set(at(2025, 2, 1));
    t.billing.cancelSubscription(id, { atPeriodEnd: true });
    expect(() => t.schedule(id, { atPeriodEnd: true, quantity: 4 })).toThrow(StateError);
    expect(() => t.schedule(id, { effectiveAt: at(2025, 3, 1), quantity: 4 })).toThrow(StateError);
    await runAt(t, at(2025, 2, 14));
    await runAt(t, at(2025, 2, 28));
    expect(t.change(before.id).status).toBe("applied");
    expect(t.change(after.id)).toMatchObject({ status: "canceled", note: "the subscription ended" });
    expect(t.sub(id)).toMatchObject({ status: "canceled", endedAt: at(2025, 2, 28) });
    // 14 Feb: 2 to 3 seats for half of February (credit 1000, charge 1500); no renewal.
    expect(t.money(id).slice(1)).toEqual([{ period: null, lines: [["proration_credit", -1000], ["proration_charge", 1500]], total: 500, discount: 0, creditApplied: 0 }]);
    t.clean();
  });

  it("a change on the end date is skipped while the cancellation stands and applies once it is undone", async () => {
    const t = setup();
    const kept = await t.subscribe(t.seats, { quantity: 2 });
    const undone = await t.subscribe(t.seats, { quantity: 2 });
    const a = t.schedule(kept, { atPeriodEnd: true, quantity: 3 });
    const b = t.schedule(undone, { atPeriodEnd: true, quantity: 3 });
    t.clock.set(at(2025, 2, 10));
    t.billing.cancelSubscription(kept, { atPeriodEnd: true });
    t.billing.cancelSubscription(undone, { atPeriodEnd: true });
    t.billing.undoCancel(undone);
    await runAt(t, at(2025, 2, 28));
    expect(t.change(a.id)).toMatchObject({ status: "skipped", note: "the subscription ends on this date" });
    expect(t.change(b.id).status).toBe("applied");
    expect(t.money(undone).at(-1)).toMatchObject({ lines: [["subscription", 3000]] });
    expect(t.sub(kept).status).toBe("canceled");
    t.clean();
  });
});

describe("pause and resume", () => {
  it("with a resume date: held updates apply at resume, a change attached to the old renewal is detached, one with its own date applies", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic);
    const held = t.schedule(id, { effectiveAt: at(2025, 2, 14), planId: t.pro });
    const atEnd = t.schedule(id, { atPeriodEnd: true, couponCode: "SAVE20" });
    const later = t.schedule(id, { effectiveAt: at(2025, 3, 10), planId: t.basic });
    t.clock.set(at(2025, 2, 10));
    t.billing.pauseSubscription(id, { resumesAt: "2025-02-20T09:00:00Z" });
    expect(t.store.storedDueAt(id)).toBe(at(2025, 2, 20));
    await runAt(t, at(2025, 2, 14));
    expect(t.change(held.id).status).toBe("pending");
    await runAt(t, at(2025, 2, 20));
    expect(t.change(held.id)).toMatchObject({ status: "applied" });
    expect(t.change(atEnd.id)).toMatchObject({ status: "canceled", note: MOVED });
    await runAt(t, at(2025, 3, 10));
    await runAt(t, at(2025, 3, 20));
    expect(t.change(later.id).status).toBe("applied");
    // Resume on Pro [20 Feb, 20 Mar); 10 Mar, 10 of 28 days left, back to Basic: credit 2143, charge 1071; renewal on Basic.
    expect(t.money(id).slice(1)).toEqual([
      { period: at(2025, 2, 20), lines: [["subscription", 6000]], total: 6000, discount: 0, creditApplied: 0 },
      { period: null, lines: [["proration_credit", -2143], ["proration_charge", 1071]], total: 0, discount: 0, creditApplied: 0 },
      { period: at(2025, 3, 20), lines: [["subscription", 3000]], total: 3000, discount: 0, creditApplied: 1072 },
    ]);
    t.clean();
  });

  it("without a resume date: updates wait for a manual resume, a cancellation still happens on its date", async () => {
    const t = setup();
    const waits = await t.subscribe(t.basic);
    const ends = await t.subscribe(t.basic);
    const toPro = t.schedule(waits, { effectiveAt: at(2025, 2, 14), planId: t.pro });
    t.clock.set(at(2025, 2, 10));
    t.billing.pauseSubscription(waits, {});
    t.billing.pauseSubscription(ends, {});
    const leave = t.schedule(ends, { effectiveAt: at(2025, 3, 1), cancel: true });
    expect(t.store.storedDueAt(waits)).toBeNull();
    for (const d of [at(2025, 2, 14), at(2025, 3, 1)]) await runAt(t, d);
    expect(t.change(toPro.id).status).toBe("pending");
    expect(t.change(leave.id).status).toBe("applied");
    expect(t.sub(ends)).toMatchObject({ status: "canceled", endedAt: at(2025, 3, 1) });
    t.clock.set(at(2025, 3, 5));
    const { invoice } = await t.billing.resumeSubscription(waits);
    expect(t.change(toPro.id).status).toBe("applied");
    expect(invoice).toMatchObject({ periodStart: at(2025, 3, 5), periodEnd: at(2025, 4, 5), total: 6000 });
    t.clean();
  });
});

describe("a trial", () => {
  it("changes inside the trial bill nothing, a change at its end shapes the first invoice, a later one is prorated", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats, { trialDays: 14 });
    const inTrial = t.schedule(id, { effectiveAt: at(2025, 2, 5), quantity: 2 });
    const atEnd = t.schedule(id, { atPeriodEnd: true, planId: t.seatsPro });
    const after = t.schedule(id, { effectiveAt: at(2025, 2, 28), quantity: 3 });
    expect(atEnd.effectiveAt).toBe(at(2025, 2, 14));
    for (const d of [at(2025, 2, 5), at(2025, 2, 14), at(2025, 2, 28)]) await runAt(t, d);
    expect([inTrial, atEnd, after].map((c) => t.change(c.id).status)).toEqual(["applied", "applied", "applied"]);
    // Trial ends 14 Feb on Seats Pro x 2; 28 Feb is half of [14 Feb, 14 Mar): 2 to 3 seats, credit 1500, charge 2250.
    expect(t.money(id)).toEqual([
      { period: at(2025, 2, 14), lines: [["subscription", 3000]], total: 3000, discount: 0, creditApplied: 0 },
      { period: null, lines: [["proration_credit", -1500], ["proration_charge", 2250]], total: 750, discount: 0, creditApplied: 0 },
    ]);
    t.clean();
  });

  it("a pause and resume during the trial detaches the change attached to the trial end", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats, { trialDays: 14 });
    const atEnd = t.schedule(id, { atPeriodEnd: true, planId: t.seatsPro });
    t.clock.set(at(2025, 2, 5));
    t.billing.pauseSubscription(id, { resumesAt: "2025-02-10T09:00:00Z" });
    await runAt(t, at(2025, 2, 10));
    expect(t.change(atEnd.id)).toMatchObject({ status: "canceled", note: MOVED });
    expect(t.money(id)).toEqual([{ period: at(2025, 2, 10), lines: [["subscription", 1000]], total: 1000, discount: 0, creditApplied: 0 }]);
    t.clean();
  });
});

describe("past due, then paid", () => {
  it("held changes apply as of their own dates once paid, the renewal-date one on the renewal, before it is billed", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats);
    t.gateway.decline(t.customer.id, "insufficient_funds");
    await runAt(t, at(2025, 2, 28));
    expect(t.sub(id).status).toBe("past_due");
    t.clock.set(at(2025, 3, 1));
    const atEnd = t.schedule(id, { atPeriodEnd: true, planId: t.seatsPro });
    const mid = t.schedule(id, { effectiveAt: at(2025, 3, 14), quantity: 2 });
    expect(t.store.storedDueAt(id)).toBeNull();
    for (const d of [at(2025, 3, 14), at(2025, 3, 31)]) expect((await runAt(t, d)).processed).toBe(0);
    t.gateway.accept(t.customer.id);
    t.clock.set(at(2025, 4, 5));
    for (const inv of invoicesOf(t, id).filter((i) => i.status === "open")) t.billing.payManually(inv.id, "wire");
    await runAt(t, at(2025, 4, 5));
    expect([t.change(mid.id).status, t.change(atEnd.id).status]).toEqual(["applied", "applied"]);
    // 14 Mar: 17 of March's 31 days, 1 to 2 seats: credit 548, charge 1097. Then the 31 Mar renewal on Seats Pro x 2.
    expect(t.money(id).slice(2)).toEqual([
      { period: null, lines: [["proration_credit", -548], ["proration_charge", 1097]], total: 549, discount: 0, creditApplied: 0 },
      { period: at(2025, 3, 31), lines: [["subscription", 3000]], total: 3000, discount: 0, creditApplied: 0 },
    ]);
    t.clean();
  });
});

describe("two changes for the same date", () => {
  it("one instant takes one change (combine them); two instants on the same day both apply, in order", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats);
    const first = t.schedule(id, { effectiveAt: at(2025, 2, 14), quantity: 2 });
    expect(() => t.schedule(id, { effectiveAt: at(2025, 2, 14), planId: t.seatsPro })).toThrow(ConflictError);
    const second = t.schedule(id, { effectiveAt: at(2025, 2, 14, 15), planId: t.seatsPro });
    await runAt(t, at(2025, 2, 15));
    expect([t.change(first.id).status, t.change(second.id).status]).toEqual(["applied", "applied"]);
    expect(t.sub(id)).toMatchObject({ planId: t.seatsPro, quantity: 2 });
    expect(invoicesOf(t, id)).toHaveLength(3); // the first invoice and one proration for each change
    t.clean();
  });
});

describe("a change dated in the past", () => {
  it("cannot be scheduled; a change that became past because the run was late applies as of its own date", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats);
    t.clock.set(at(2025, 2, 10));
    expect(() => t.schedule(id, { effectiveAt: at(2025, 2, 9), quantity: 2 })).toThrow(ValidationError);
    t.schedule(id, { effectiveAt: at(2025, 2, 14), quantity: 2 });
    await runAt(t, at(2025, 2, 20));
    expect(t.money(id)[1]).toMatchObject({ lines: [["proration_credit", -500], ["proration_charge", 1000]] }); // 14 of 28 days
  });

  it("'at period end' is refused once that period has ended (a past-due subscription not yet renewed)", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats);
    t.gateway.decline(t.customer.id, "insufficient_funds");
    await runAt(t, at(2025, 2, 28));
    t.clock.set(at(2025, 4, 2)); // its period ended on 31 March
    expect(() => t.schedule(id, { atPeriodEnd: true, quantity: 2 })).toThrow(StateError);
  });
});

describe("a change after the cancellation date", () => {
  it("is refused after a scheduled cancellation, and a cancellation before a pending change is refused", async () => {
    const t = setup();
    const a = await t.subscribe(t.seats);
    t.schedule(a, { effectiveAt: at(2025, 2, 20), cancel: true });
    expect(() => t.schedule(a, { effectiveAt: at(2025, 2, 25), quantity: 2 })).toThrow(StateError);
    const b = await t.subscribe(t.seats);
    t.schedule(b, { effectiveAt: at(2025, 2, 25), quantity: 2 });
    expect(() => t.schedule(b, { effectiveAt: at(2025, 2, 20), cancel: true })).toThrow(StateError);
    await runAt(t, at(2025, 2, 28));
    expect(t.sub(a)).toMatchObject({ status: "canceled", endedAt: at(2025, 2, 20) });
    t.clean();
  });
});

describe("a plan archived before the change date", () => {
  it("skips a change to it, applies it if the plan is back by then, and never blocks changes on the current plan", async () => {
    const t = setup();
    const archived = await t.subscribe(t.basic);
    const restored = await t.subscribe(t.seats);
    const onArchived = await t.subscribe(t.seats);
    const a = t.schedule(archived, { effectiveAt: at(2025, 2, 14), planId: t.pro, couponCode: "SAVE20" });
    const b = t.schedule(restored, { effectiveAt: at(2025, 2, 14), planId: t.seatsPro });
    const c = t.schedule(onArchived, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    t.clock.set(at(2025, 2, 5));
    t.billing.updatePlan(t.pro, { active: false }); // stays archived
    t.billing.updatePlan(t.seatsPro, { active: false }); // back on 10 Feb
    t.billing.updatePlan(t.seats, { active: false }); // the plan two subscriptions are on
    t.clock.set(at(2025, 2, 10));
    t.billing.updatePlan(t.seatsPro, { active: true });
    await runAt(t, at(2025, 2, 14));
    expect(t.change(a.id)).toMatchObject({ status: "skipped", note: `plan ${t.pro} is no longer active` });
    expect(t.sub(archived)).toMatchObject({ planId: t.basic, couponId: null }); // the coupon part did not apply either
    expect(t.change(b.id).status).toBe("applied");
    expect(t.change(c.id).status).toBe("applied");
    expect(t.sub(onArchived)).toMatchObject({ planId: t.seats, quantity: 3 });
    t.clean();
  });
});

describe("a coupon that cannot be used on the date", () => {
  it("an expiry before the date is known when scheduling, so it is refused then", async () => {
    const t = setup();
    t.billing.createCoupon({ code: "SHORT", kind: "percent", percentOff: "10", duration: "forever", expiresAt: "2025-02-20T00:00:00Z" });
    const id = await t.subscribe(t.basic);
    expect(() => t.schedule(id, { atPeriodEnd: true, couponCode: "SHORT" })).toThrow("this coupon has expired on that date");
    const ok = t.schedule(id, { effectiveAt: at(2025, 2, 14), couponCode: "SHORT" });
    await runAt(t, at(2025, 2, 25)); // a late run: the coupon was valid on 14 Feb, its date
    expect(t.change(ok.id).status).toBe("applied");
  });

  it("deactivated, or used up by others, between scheduling and the date: the whole change is skipped", async () => {
    const t = setup();
    const gone = t.billing.createCoupon({ code: "GONE", kind: "percent", percentOff: "10", duration: "forever" });
    t.billing.createCoupon({ code: "ONCEONLY", kind: "percent", percentOff: "10", duration: "forever", maxRedemptions: 1 });
    const a = await t.subscribe(t.basic);
    const b = await t.subscribe(t.basic);
    const ca = t.schedule(a, { effectiveAt: at(2025, 2, 14), planId: t.pro, couponCode: "GONE" });
    const cb = t.schedule(b, { effectiveAt: at(2025, 2, 14), couponCode: "ONCEONLY" });
    t.clock.set(at(2025, 2, 5));
    t.billing.deactivateCoupon(gone.id);
    await t.subscribe(t.basic, { couponCode: "ONCEONLY" }); // someone else takes the only redemption
    await runAt(t, at(2025, 2, 14));
    expect(t.change(ca.id)).toMatchObject({ status: "skipped", note: "coupon GONE: this coupon is no longer active" });
    expect(t.change(cb.id)).toMatchObject({ status: "skipped", note: "coupon ONCEONLY: this coupon has been redeemed the maximum number of times" });
    expect(t.sub(a).planId).toBe(t.basic); // the plan part did not apply either
    t.clean();
  });
});

describe("quantity going to zero", () => {
  it("is refused, scheduled or immediate: a subscription has at least one unit; to stop, cancel", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats, { quantity: 2 });
    expect(() => t.schedule(id, { atPeriodEnd: true, quantity: 0 })).toThrow(ValidationError);
    await expect(t.billing.changeSubscription(id, { quantity: 0 })).rejects.toThrow(ValidationError);
    await runAt(t, at(2025, 2, 28));
    expect(t.sub(id).quantity).toBe(2);
    expect(t.money(id).at(-1)).toMatchObject({ lines: [["subscription", 2000]] });
  });
});
