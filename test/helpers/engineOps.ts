/**
 * The random engine steps shared by the randomized engine tests (slice 4: test/billing/engine.property.test.ts; slice 6:
 * test/billing/engine-webhooks.property.s6.test.ts). One world (plans, coupons, tax rates) and one interpreter that
 * turns a generated step into engine calls. Known bugs that would stop a sequence without telling anything new are
 * steered around where noted (BUG-23, BUG-28).
 */
import fc from "fast-check";
import { expect } from "vitest";
import type { Invoice } from "../../src/core/invoice.js";
import { HOUR } from "../../src/util/clock.js";
import type { TestBilling } from "./engine.js";
import { makeBilling } from "./engine.js";

export type Op =
  | { op: "customer"; country: "DE" | "US" | "FR" }
  | { op: "subscribe"; c: number; plan: number; qty: number; coupon: number }
  | { op: "change"; s: number; plan: number; qty: number; behavior: "create_prorations" | "none" | "always_invoice" }
  | { op: "cancel"; s: number; atPeriodEnd: boolean; creditUnused: boolean }
  | { op: "undoCancel"; s: number }
  | { op: "pause"; s: number; resumeInDays: number }
  | { op: "resume"; s: number }
  | { op: "usage"; s: number; qty: number; key: number }
  | { op: "advance"; hours: number }
  | { op: "card"; c: number; mode: "decline" | "hard" | "accept" | "failNext" | "throw" }
  | { op: "payManually"; i: number }
  | { op: "refund"; p: number; part: number; toBalance: boolean }
  | { op: "credit"; c: number; amount: number }
  | { op: "void"; i: number }
  | { op: "preview"; s: number };

export const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ op: fc.constant("customer" as const), country: fc.constantFrom("DE" as const, "US" as const, "FR" as const) }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("subscribe" as const), c: fc.nat(), plan: fc.nat(), qty: fc.integer({ min: 1, max: 5 }), coupon: fc.nat({ max: 5 }) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("change" as const), s: fc.nat(), plan: fc.nat(), qty: fc.integer({ min: 1, max: 5 }), behavior: fc.constantFrom("create_prorations" as const, "none" as const, "always_invoice" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("cancel" as const), s: fc.nat(), atPeriodEnd: fc.boolean(), creditUnused: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("undoCancel" as const), s: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("pause" as const), s: fc.nat(), resumeInDays: fc.integer({ min: 0, max: 40 }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("resume" as const), s: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("usage" as const), s: fc.nat(), qty: fc.integer({ min: 0, max: 5000 }), key: fc.nat({ max: 30 }) }) },
  { weight: 6, arbitrary: fc.record({ op: fc.constant("advance" as const), hours: fc.oneof(fc.integer({ min: 1, max: 48 }), fc.integer({ min: 24, max: 24 * 45 })) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("card" as const), c: fc.nat(), mode: fc.constantFrom("decline" as const, "hard" as const, "accept" as const, "failNext" as const, "throw" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("payManually" as const), i: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("refund" as const), p: fc.nat(), part: fc.integer({ min: 1, max: 100 }), toBalance: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("credit" as const), c: fc.nat(), amount: fc.integer({ min: 1, max: 5000 }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("void" as const), i: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("preview" as const), s: fc.nat() }) },
);

export function comparable(inv: Invoice) {
  return {
    subtotal: inv.subtotal, discountTotal: inv.discountTotal, taxExclusive: inv.taxExclusive, taxInclusive: inv.taxInclusive, total: inv.total,
    balanceCredited: inv.balanceCredited, creditApplied: inv.creditApplied, amountDue: inv.amountDue, periodStart: inv.periodStart, periodEnd: inv.periodEnd,
    couponId: inv.couponId, currency: inv.currency,
    lines: inv.lines.map((l) => ({ kind: l.kind, description: l.description, quantity: l.quantity, unitAmount: l.unitAmount, amount: l.amount, discountAmount: l.discountAmount, taxAmount: l.taxAmount })),
  };
}

export async function world(): Promise<{ t: TestBilling; plans: string[] }> {
  const t = makeBilling({ start: "2026-01-15T09:30:00Z" });
  t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  t.billing.createTaxRate({ name: "TVA", country: "FR", percent: "20", inclusive: true });
  t.billing.createCoupon({ code: "ONCE50", kind: "percent", percentOff: "50", duration: "once" });
  t.billing.createCoupon({ code: "FOREVER10", kind: "percent", percentOff: "10", duration: "forever" });
  t.billing.createCoupon({ code: "FIX5", kind: "fixed", amountOff: 500, currency: "EUR", duration: "repeating", durationInvoices: 2 });
  const usage = { meter: "api_calls", includedUnits: 1000, pricing: { model: "tiered_graduated", tiers: [{ upTo: 5000, unitAmount: 2 }, { unitAmount: 1 }] } };
  const plans = [
    t.plan({ name: "Basic", currency: "EUR", pricing: { model: "flat", amount: 1000 } }),
    t.plan({ name: "Team", currency: "EUR", pricing: { model: "per_unit", unitAmount: 700 }, usage }),
    t.plan({ name: "Annual", currency: "EUR", interval: { unit: "year" }, pricing: { model: "flat", amount: 9900 } }),
    t.plan({ name: "Weekly", currency: "EUR", interval: { unit: "week" }, pricing: { model: "flat", amount: 300 }, usage }),
    t.plan({ name: "Trial", currency: "EUR", trialDays: 7, pricing: { model: "tiered_volume", tiers: [{ upTo: 2, unitAmount: 1500 }, { unitAmount: 1200 }] } }),
  ].map((p) => p.id);
  return { t, plans };
}

const pick = <T>(list: readonly T[], n: number): T | undefined => (list.length === 0 ? undefined : list[n % list.length]);

export async function step(t: TestBilling, plans: string[], o: Op, onPreview?: () => void): Promise<void> {
  const s = t.store;
  const customers = s.listCustomers(1000, null).items;
  const subs = s.listSubscriptions(null, 1000, null).items;
  const invoices = s.listInvoices(null, 1000, null).items;
  const open = invoices.filter((i) => i.status === "open" || i.status === "uncollectible");
  const payments = invoices.flatMap((i) => s.listPaymentsForInvoice(i.id)).filter((p) => p.status === "succeeded" && p.refunded < p.amount);
  const coupons = [null, "ONCE50", "FOREVER10", "FIX5", null, null];

  switch (o.op) {
    case "customer":
      t.customer({ country: o.country });
      return;
    case "subscribe": {
      const c = pick(customers, o.c);
      if (!c) return;
      const coupon = coupons[o.coupon];
      await t.billing.createSubscription({ customerId: c.id, planId: pick(plans, o.plan), quantity: o.qty, ...(coupon ? { couponCode: coupon } : {}) });
      return;
    }
    case "change": {
      const sub = pick(subs, o.s);
      if (sub) await t.billing.changeSubscription(sub.id, { planId: pick(plans, o.plan), quantity: o.qty, prorationBehavior: o.behavior });
      return;
    }
    case "cancel": {
      const sub = pick(subs, o.s);
      if (sub) t.billing.cancelSubscription(sub.id, { atPeriodEnd: o.atPeriodEnd, creditUnused: !o.atPeriodEnd && o.creditUnused });
      return;
    }
    case "undoCancel": {
      const sub = pick(subs, o.s);
      if (sub) t.billing.undoCancel(sub.id);
      return;
    }
    case "pause": {
      const sub = pick(subs, o.s);
      // BUG-23: pausing a past-due subscription makes the final dunning action throw and stalls every later run.
      if (!sub || sub.status === "past_due") return;
      t.billing.pauseSubscription(sub.id, o.resumeInDays === 0 ? {} : { resumesAt: t.now() + o.resumeInDays * 24 * HOUR });
      return;
    }
    case "resume": {
      const sub = pick(subs, o.s);
      if (sub) await t.billing.resumeSubscription(sub.id);
      return;
    }
    case "usage": {
      const sub = pick(subs, o.s);
      if (sub) t.billing.recordUsage(sub.id, { meter: "api_calls", quantity: o.qty, idempotencyKey: `k${o.key}` });
      return;
    }
    case "advance":
      t.advance(o.hours * HOUR);
      await t.run();
      return;
    case "card": {
      const c = pick(customers, o.c);
      if (!c) return;
      if (o.mode === "decline") t.gateway.decline(c.id, "insufficient_funds");
      if (o.mode === "hard") t.gateway.decline(c.id, "card_stolen");
      if (o.mode === "accept") t.gateway.accept(c.id);
      if (o.mode === "failNext") t.gateway.failNext(c.id, "processing_error");
      if (o.mode === "throw") t.gateway.throwNext(c.id);
      return;
    }
    case "payManually": {
      const inv = pick(open, o.i);
      if (inv) t.billing.payManually(inv.id, "bank transfer");
      return;
    }
    case "refund": {
      const p = pick(payments, o.p);
      if (!p) return;
      const amount = Math.max(1, Math.floor(((p.amount - p.refunded) * o.part) / 100));
      await t.billing.refundPayment({ paymentId: p.id, amount, toBalance: o.toBalance || p.gatewayRef.startsWith("manual:") });
      return;
    }
    case "credit": {
      const c = pick(customers, o.c);
      if (c) t.billing.adjustBalance(c.id, o.amount, "goodwill");
      return;
    }
    case "void": {
      const inv = pick(open.filter((i) => i.status === "open" && i.amountPaid === 0), o.i);
      if (inv) t.billing.voidInvoice(inv.id);
      return;
    }
    case "preview": {
      // Only a plain renewal can be compared: active, not scheduled to cancel (BUG-28), the customer's only live
      // subscription (so no other invoice of theirs takes credit in the same run), no open invoice of theirs that a
      // retry in the same run could settle with credit, and the renewal still ahead.
      const eligible = subs.filter(
        (x) => x.status === "active" && !x.cancelAtPeriodEnd && x.currentPeriodEnd >= t.now() &&
          subs.filter((y) => y.customerId === x.customerId && y.status !== "canceled").length === 1 &&
          !open.some((i) => i.customerId === x.customerId),
      );
      const sub = pick(eligible, o.s);
      if (!sub) return;
      t.at(sub.currentPeriodEnd);
      const preview = t.billing.previewNextInvoice(sub.id);
      const before = new Set(s.listInvoicesForSubscription(sub.id).map((i) => i.id));
      await t.run();
      const real = s.listInvoicesForSubscription(sub.id).filter((i) => !before.has(i.id));
      expect(real, "the renewal produced exactly one invoice").toHaveLength(1);
      expect(comparable(real[0] as Invoice), "the preview equals the real renewal invoice").toEqual(comparable(preview));
      onPreview?.();
      return;
    }
  }
}

