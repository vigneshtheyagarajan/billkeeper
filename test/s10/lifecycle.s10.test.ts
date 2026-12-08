/**
 * Slice 10, item 3: BUG-26, BUG-29, BUG-27, BUG-30 and BUG-28 fixed. Same scenario as invoices.s10: a monthly EUR
 * subscription from 2026-03-01 00:00 UTC (31 days), acted on at 2026-03-16 12:00 UTC, exactly half-way.
 */
import { describe, expect, it } from "vitest";
import { StateError } from "../../src/util/errors.js";
import { expectBooksBalance, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const HALF_WAY = "2026-03-16T12:00:00Z";
const PERIOD_END = "2026-04-01T00:00:00Z";
const METERED = { usage: { meter: "api_calls", aggregation: "sum", pricing: { model: "per_unit", unitAmount: 10 } } }; // 0.10 a call

async function monthly(opts: { price?: number; vat?: boolean; decline?: boolean; usage?: boolean } = {}) {
  const t = useBilling({ start: START });
  if (opts.vat) t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  const customer = t.customer({ country: "DE" });
  if (opts.decline) t.gateway.decline(customer.id, "card_declined");
  const plan = t.plan({ currency: "EUR", pricing: { model: "flat", amount: opts.price ?? 1000 }, ...(opts.usage ? METERED : {}) });
  const made = await t.subscribe({ plan, customer });
  return { t, ...made, customer };
}

describe("BUG-26: no credit for time that was never paid for", () => {
  it("cancel-now with creditUnused on an unpaid 10.00 period credits nothing (before: 5.00 while 10.00 was owed)", async () => {
    const { t, subscription, invoice, customer } = await monthly({ decline: true });
    expect(invoice?.status).toBe("open");
    t.at(HALF_WAY);
    const out = t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true });
    expect(out.credited).toBe(0);
    expect(t.store.requireCustomer(customer.id).balance).toBe(0);
    expect(t.store.requireInvoice(invoice!.id)).toMatchObject({ status: "open", amountDue: 1000 }); // still owed
    expectBooksBalance(t);
  });

  it("the same cancellation after the invoice was paid by hand credits half: 10.00 x 1/2 = 5.00", async () => {
    const { t, subscription, invoice, customer } = await monthly({ decline: true });
    t.billing.payManually(invoice!.id, "bank transfer 42");
    t.at(HALF_WAY);
    expect(t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true }).credited).toBe(500);
    expect(t.store.requireCustomer(customer.id).balance).toBe(500);
    expectBooksBalance(t);
  });

  it("a downgrade on an unpaid period charges the new half month and credits nothing (before: 40.00 credit on 100.00 owed)", async () => {
    const { t, subscription } = await monthly({ price: 10_000, decline: true });
    const small = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 2000 } });
    t.at(HALF_WAY);
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: small.id });
    // charge 20.00 x 1/2 = 10.00; credit 0
    expect(invoice?.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_charge", 1000]]);
  });
});

describe("BUG-29: the cancel-now credit includes the tax that was paid on the period", () => {
  it("a VAT customer who paid 119.00 and cancels half-way gets 59.50 (before: 50.00)", async () => {
    const { t, subscription, invoice, customer } = await monthly({ price: 10_000, vat: true });
    expect([invoice?.total, invoice?.status]).toEqual([11_900, "paid"]);
    t.at(HALF_WAY);
    // paid 100.00 + 19.00 tax = 119.00; half of it is 59.50
    expect(t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true }).credited).toBe(5950);
    expect(t.store.requireCustomer(customer.id).balance).toBe(5950);
    expectBooksBalance(t);
  });

  it("an inclusive rate was already inside the price: paid 100.00 incl. 19% VAT, credit 50.00", async () => {
    const t = useBilling({ start: START });
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19", inclusive: true });
    const { subscription, invoice } = await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 10_000 } }, customer: { country: "DE" } });
    expect(invoice?.total).toBe(10_000);
    t.at(HALF_WAY);
    expect(t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true }).credited).toBe(5000);
  });
});

describe("BUG-27: usage recorded before a pause is billed", () => {
  it("40 calls before the pause are on the resume invoice: 4.00 next to the new period's 10.00", async () => {
    const { t, subscription } = await monthly({ usage: true });
    t.at("2026-03-05T00:00:00Z");
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 40, idempotencyKey: "u-1" });
    t.at("2026-03-10T00:00:00Z");
    t.billing.pauseSubscription(subscription.id, {});
    t.at("2026-04-20T00:00:00Z");
    const { invoice } = await t.billing.resumeSubscription(subscription.id);
    // usage of [1 Mar, 10 Mar): 40 x 0.10 = 4.00; before the fix nothing ever billed it
    expect(invoice?.lines.map((l) => [l.kind, l.amount])).toEqual([["subscription", 1000], ["usage", 400]]);
    expect(invoice?.total).toBe(1400);
    // and it is never billed a second time
    t.at("2026-06-01T00:00:00Z");
    await t.run();
    const usage = t.store.listInvoicesForSubscription(subscription.id).flatMap((i) => i.lines.filter((l) => l.kind === "usage"));
    expect(usage.reduce((s, l) => s + l.amount, 0)).toBe(400);
    expectBooksBalance(t);
  });
});

describe("BUG-30: usage at the end of a subscription is billed or refused, never lost", () => {
  it("cancel-now bills usage stamped up to 5 minutes ahead of the clock", async () => {
    const { t, subscription } = await monthly({ usage: true });
    t.at(HALF_WAY);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 10, idempotencyKey: "u-now", timestamp: HALF_WAY });
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 5, idempotencyKey: "u-ahead", timestamp: "2026-03-16T12:04:00Z" });
    const { invoice } = t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    // (10 + 5) x 0.10 = 1.50; before the fix the record 4 minutes ahead was left out
    expect(invoice?.lines.map((l) => [l.kind, l.quantity, l.amount])).toEqual([["usage", 15, 150]]);
  });

  it("a subscription scheduled to end refuses usage stamped at or after its end, and bills what came before", async () => {
    const { t, subscription } = await monthly({ usage: true });
    t.billing.cancelSubscription(subscription.id, {});
    t.at("2026-03-31T23:58:00Z");
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 7, idempotencyKey: "u-last", timestamp: "2026-03-31T23:59:59.999Z" });
    expect(() => t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 3, idempotencyKey: "u-after", timestamp: PERIOD_END })).toThrow(StateError);
    t.at(PERIOD_END);
    await t.run();
    const usage = t.store.listInvoicesForSubscription(subscription.id).flatMap((i) => i.lines.filter((l) => l.kind === "usage"));
    expect(usage.map((l) => [l.quantity, l.amount])).toEqual([[7, 70]]);
    expect(t.store.requireSubscription(subscription.id).status).toBe("canceled");
  });
});

describe("BUG-28: the preview of a subscription that ends at the period end", () => {
  it("shows only the final usage invoice: 25 calls = 2.50, no subscription charge", async () => {
    const { t, subscription } = await monthly({ usage: true });
    t.at("2026-03-10T00:00:00Z");
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 25, idempotencyKey: "u-1" });
    t.billing.cancelSubscription(subscription.id, {});
    const preview = t.billing.previewNextInvoice(subscription.id);
    expect(preview.lines.map((l) => [l.kind, l.amount])).toEqual([["usage", 250]]);
    expect(preview.total).toBe(250);
  });

  it("refuses (409) when nothing more will be invoiced, naming when it ends", async () => {
    const { t, subscription } = await monthly();
    t.billing.cancelSubscription(subscription.id, {});
    expect(() => t.billing.previewNextInvoice(subscription.id)).toThrow(StateError);
    try {
      t.billing.previewNextInvoice(subscription.id);
    } catch (e) {
      expect((e as StateError).details).toMatchObject({ endsAt: utc(PERIOD_END) });
    }
  });

  it("shows the full renewal again once the cancellation is taken back", async () => {
    const { t, subscription } = await monthly();
    t.billing.cancelSubscription(subscription.id, {});
    t.billing.undoCancel(subscription.id);
    expect(t.billing.previewNextInvoice(subscription.id).lines.map((l) => [l.kind, l.amount])).toEqual([["subscription", 1000]]);
  });
});
