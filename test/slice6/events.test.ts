import { describe, expect, it } from "vitest";
import { at } from "../fixtures.js";
import { COMMON_FIELDS, fromTables, kit, rebuildFromEvents } from "./kit.js";

/**
 * The events of every schedule action: kind, order and payload (docs/events.md). Order is the global `seq` order, which
 * is the order of writes inside one transaction.
 */

const MOVED = "the renewal it was scheduled for moved when the billing schedule was re-anchored";

describe("scheduled", () => {
  it("one subscription.change_scheduled carrying the whole change, version 1", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const before = t.store.lastEventSeq();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, planId: t.pro, quantity: 3 });
    const evs = t.events(before);
    expect(evs.map((e) => e.type)).toEqual(["subscription.change_scheduled"]);
    expect(evs[0]).toMatchObject({ subject: sub, customerId: t.customer.id, createdAt: at(2025, 1, 31) });
    expect(evs[0]!.data).toEqual({
      payloadVersion: 1, changeId: c.id, subscriptionId: sub, effectiveAt: at(2025, 2, 28),
      action: { type: "update", planId: t.pro, quantity: 3, coupon: null, prorationBehavior: "create_prorations" },
      alignedToRenewal: true, status: "pending", note: null, createdAt: at(2025, 1, 31), settledAt: null,
    });
  });
});

describe("applied", () => {
  it("mid-period: applied, then the field events, then the proration invoice's events, in one transaction", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), planId: t.pro, quantity: 3, couponCode: "SAVE20" });
    const before = t.store.lastEventSeq();
    await t.run(at(2025, 2, 14));
    const evs = t.events(before);
    expect(evs.map((e) => e.type)).toEqual([
      "subscription.scheduled_change_applied",
      "subscription.plan_changed",
      "subscription.quantity_changed",
      "subscription.coupon_applied",
      "invoice.created",
      "invoice.finalized",
      "payment.succeeded",
      "invoice.paid",
    ]);
    expect(evs[0]!.data).toEqual({
      payloadVersion: 1, changeId: c.id, subscriptionId: sub, effectiveAt: at(2025, 2, 14), action: c.action,
      alignedToRenewal: false, status: "applied", note: null, createdAt: at(2025, 1, 31), settledAt: at(2025, 2, 14),
      timing: "mid_period", at: at(2025, 2, 14),
    });
    for (const e of evs.slice(1, 4)) expect(e.data["scheduledChangeId"]).toBe(c.id);
    const proration = t.store.requireInvoice(evs[4]!.subject);
    expect(proration.lines.every((l) => l.scheduledChangeId === c.id)).toBe(true);
  });

  it("on the renewal date: applied and the field events come before subscription.renewed and the renewal's invoice", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 5 });
    const before = t.store.lastEventSeq();
    await t.run(at(2025, 2, 28));
    expect(t.events(before).map((e) => e.type)).toEqual([
      "subscription.scheduled_change_applied",
      "subscription.quantity_changed",
      "subscription.renewed",
      "invoice.created",
      "invoice.finalized",
      "payment.succeeded",
      "invoice.paid",
    ]);
    expect(t.events(before)[0]!.data).toMatchObject({ changeId: c.id, timing: "renewal", status: "applied", settledAt: at(2025, 2, 28) });
    expect(t.store.listInvoicesForSubscription(sub).at(-1)!.lines[0]!.scheduledChangeId).toBe(c.id);
  });
});

describe("skipped", () => {
  it("one subscription.scheduled_change_skipped with the reason, nothing else", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), planId: t.pro });
    t.billing.updatePlan(t.pro, { active: false });
    const before = t.store.lastEventSeq();
    await t.run(at(2025, 2, 14));
    const evs = t.events(before);
    expect(evs.map((e) => e.type)).toEqual(["subscription.scheduled_change_skipped"]);
    expect(evs[0]!.data).toEqual({
      payloadVersion: 1, changeId: c.id, subscriptionId: sub, effectiveAt: at(2025, 2, 14), action: c.action, alignedToRenewal: false,
      status: "skipped", note: `plan ${t.pro} is no longer active`, createdAt: at(2025, 1, 31), settledAt: at(2025, 2, 14), reason: `plan ${t.pro} is no longer active`,
    });
  });
});

describe("canceled, with its cause", () => {
  async function canceledEvent(t: ReturnType<typeof kit>, since: number) {
    const evs = t.events(since).filter((e) => e.type === "subscription.scheduled_change_canceled");
    expect(evs).toHaveLength(1);
    return evs[0]!;
  }

  it("requested: withdrawn by the caller", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    const before = t.store.lastEventSeq();
    t.billing.cancelScheduledChange(sub, c.id);
    expect(t.events(before).map((e) => e.type)).toEqual(["subscription.scheduled_change_canceled"]);
    expect((await canceledEvent(t, before)).data).toEqual({
      payloadVersion: 1, changeId: c.id, subscriptionId: sub, effectiveAt: at(2025, 2, 28), action: c.action, alignedToRenewal: true,
      status: "canceled", note: "canceled by request", createdAt: at(2025, 1, 31), settledAt: at(2025, 1, 31), reason: "canceled by request", cause: "requested",
    });
  });

  it("superseded: an immediate change to the same field; its own events come first", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    t.clock.set(at(2025, 2, 10));
    const before = t.store.lastEventSeq();
    await t.billing.changeSubscription(sub, { quantity: 4 });
    const types = t.events(before).map((e) => e.type);
    expect(types.slice(0, 2)).toEqual(["subscription.quantity_changed", "subscription.scheduled_change_canceled"]);
    expect((await canceledEvent(t, before)).data).toMatchObject({ changeId: c.id, status: "canceled", cause: "superseded", reason: "superseded by an immediate change", settledAt: at(2025, 2, 10) });
  });

  it("subscription_ended: canceled now, at the end of its term, or after failed payments", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 20), quantity: 3 });
    t.clock.set(at(2025, 2, 5));
    const before = t.store.lastEventSeq();
    t.billing.cancelSubscription(sub, { atPeriodEnd: false });
    expect(t.events(before).map((e) => e.type)).toEqual(["subscription.canceled", "subscription.scheduled_change_canceled"]);
    expect((await canceledEvent(t, before)).data).toMatchObject({ changeId: c.id, cause: "subscription_ended", reason: "the subscription was canceled" });
  });

  it("renewal_moved: the renewal it was tied to disappeared; a tied cancellation also schedules cancel-at-period-end", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const update = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    t.clock.set(at(2025, 2, 10));
    const before = t.store.lastEventSeq();
    await t.billing.changeSubscription(sub, { planId: t.yearly });
    expect((await canceledEvent(t, before)).data).toMatchObject({ changeId: update.id, cause: "renewal_moved", reason: MOVED });

    const t2 = kit();
    const sub2 = await t2.subscribe();
    const leave = t2.billing.scheduleChange(sub2, { atPeriodEnd: true, cancel: true });
    t2.clock.set(at(2025, 2, 10));
    const before2 = t2.store.lastEventSeq();
    await t2.billing.changeSubscription(sub2, { planId: t2.yearly });
    const types = t2.events(before2).map((e) => e.type);
    expect(types.indexOf("subscription.scheduled_change_canceled")).toBeLessThan(types.indexOf("subscription.cancel_scheduled"));
    expect((await canceledEvent(t2, before2)).data).toMatchObject({ changeId: leave.id, cause: "renewal_moved", reason: `${MOVED}; the subscription now cancels at the end of its new period` });
  });
});

describe("payloads carry enough to rebuild the schedule", () => {
  it("every schedule event has the same common fields, and replaying them gives the table", async () => {
    const t = kit();
    const sub = await t.subscribe();
    t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 10), quantity: 3 });
    const skipped = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 12), planId: t.pro });
    const canceled = t.billing.scheduleChange(sub, { atPeriodEnd: true, couponCode: "SAVE20" });
    t.billing.updatePlan(t.pro, { active: false });
    t.billing.cancelScheduledChange(sub, canceled.id);
    await t.run(at(2025, 2, 15));
    for (const e of t.events().filter((x) => x.type.includes("schedul") && x.type !== "subscription.cancel_scheduled" && x.type !== "subscription.cancel_unscheduled")) {
      for (const f of COMMON_FIELDS) expect(e.data, `${e.type} has ${f}`).toHaveProperty(f);
    }
    expect(rebuildFromEvents(t.events())).toEqual(fromTables(t.store));
    expect(fromTables(t.store).get(skipped.id)!.status).toBe("skipped");
  });
});
