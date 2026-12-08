/**
 * An end-to-end walk through Billkeeper on an in-memory database with a fake gateway and a manual clock.
 * Run it with: npm run demo
 */
import assert from "node:assert/strict";
import { Billing } from "../src/billing/engine.js";
import { dispatchDue } from "../src/billing/dispatcher.js";
import { agingReport, mrrReport } from "../src/billing/reports.js";
import { formatAmount } from "../src/core/money.js";
import { renderInvoiceText } from "../src/core/render.js";
import { FakeGateway } from "../src/gateway/fake.js";
import { Store } from "../src/storage/store.js";
import { ManualClock } from "../src/util/clock.js";

const clock = new ManualClock("2026-01-15T09:00:00Z");
const gateway = new FakeGateway();
const store = Store.open();
const billing = new Billing(store, gateway, clock);
const say = (s: string): void => console.log(`\n== ${s}`);

say("set up tax, a webhook, a plan with usage and a coupon");
billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
billing.setTaxConfig({ sellerCountry: "US", reverseChargeCountries: ["DE", "FR"], rounding: "per_invoice" });
const hook = store.tx(() => {
  const h = { id: "whk_demo", url: "https://example.com/hooks", secret: "whsec_demo_secret_value", events: ["invoice.*", "subscription.*"], active: true, createdAt: clock.now() };
  store.putWebhook(h);
  return h;
});
const plan = billing.createPlan({
  name: "Team",
  currency: "EUR",
  interval: { unit: "month", count: 1 },
  pricing: { model: "per_unit", unitAmount: 1500 },
  usage: { meter: "api_calls", aggregation: "sum", includedUnits: 10_000, pricing: { model: "per_unit", unitAmount: 1 } },
  trialDays: 14,
});
const coupon = billing.createCoupon({ code: "LAUNCH20", name: "Launch 20%", kind: "percent", percentOff: "20", duration: "repeating", durationInvoices: 2 });

say("a German consumer starts a 14 day trial with 5 seats");
const customer = billing.createCustomer({ email: "anna@example.com", name: "Anna Example", country: "DE" });
const started = await billing.createSubscription({ customerId: customer.id, planId: plan.id, quantity: 5, couponCode: coupon.code });
assert.equal(started.subscription.status, "trialing");
assert.equal(started.invoice, null);

say("the trial ends and the first invoice is paid");
clock.advanceDays(14);
let run = await billing.runDue();
assert.equal(run.invoices, 1);
const first = store.listInvoicesForCustomer(customer.id)[0]!;
console.log(renderInvoiceText(first, customer));
assert.equal(first.status, "paid");
// 5 x 15.00 = 75.00, minus 20% = 60.00, plus 19% VAT = 71.40
assert.equal(first.subtotal, 7500);
assert.equal(first.discountTotal, 1500);
assert.equal(first.total, 7140);

say("usage is recorded, a month passes, the renewal invoice includes it");
for (let i = 0; i < 4; i++) billing.recordUsage(started.subscription.id, { meter: "api_calls", quantity: 4000, idempotencyKey: `batch-${i}` });
clock.advanceDays(31);
run = await billing.runDue();
const second = store.listInvoicesForCustomer(customer.id)[1]!;
console.log(renderInvoiceText(second, customer));
assert.equal(second.lines.some((l) => l.kind === "usage" && l.amount === 6000), true);

say("a card starts failing: dunning schedules retries, then the subscription goes unpaid");
gateway.decline(customer.id, "insufficient_funds");
clock.advanceDays(31);
run = await billing.runDue();
assert.equal(store.requireSubscription(started.subscription.id).status, "past_due");
for (let i = 0; i < 5; i++) {
  clock.advanceDays(7);
  await billing.runDue();
}
console.log("subscription:", store.requireSubscription(started.subscription.id).status);
console.log("aging:", JSON.stringify(agingReport(billing.ctx, clock.now()).filter((b) => b.invoices > 0)));

say("the customer fixes the card and pays the overdue invoice; a partial refund is issued");
gateway.accept(customer.id);
const overdue = store.listInvoicesForCustomer(customer.id).filter((i) => i.status === "open" || i.status === "uncollectible");
for (const inv of overdue) {
  if (inv.status === "uncollectible") billing.payManually(inv.id, "bank-transfer-1");
  else await billing.collectInvoice(inv.id);
}
const paid = store.listInvoicesForCustomer(customer.id).find((i) => i.id === first.id)!;
const payment = store.listPaymentsForInvoice(paid.id).find((p) => p.status === "succeeded")!;
const refund = await billing.refundPayment({ paymentId: payment.id, amount: 1000, reason: "goodwill" });
console.log("credit note", refund.creditNote.number);

say("webhook deliveries (no network in the demo, so they are captured)");
const sent: string[] = [];
const report = await dispatchDue(billing.ctx, {
  allowPrivateHosts: true,
  fetcher: async (_url, init) => {
    sent.push(init.headers["billkeeper-event"] as string);
    return { status: 200 };
  },
});
console.log(`${report.delivered} delivered to ${hook.url}; first events:`, sent.slice(0, 6).join(", "));

say("reports");
console.log("MRR:", JSON.stringify(mrrReport(billing.ctx).mrr));
console.log("events recorded:", store.lastEventSeq());

say("a scheduled change: a second team books 3 seats now and 6 from the next renewal");
const team2 = billing.createCustomer({ email: "bo@example.com", name: "Bo Example", country: "DE" });
const bo = (await billing.createSubscription({ customerId: team2.id, planId: plan.id, quantity: 3, trialDays: 0 })).subscription;
const growth = billing.scheduleChange(bo.id, { atPeriodEnd: true, quantity: 6 });
console.log(`scheduled ${growth.action.type} to 6 seats for ${new Date(growth.effectiveAt).toISOString().slice(0, 10)} (status ${growth.status})`);
const upcoming = billing.previewNextInvoice(bo.id);
console.log(`preview of that renewal: ${upcoming.lines[0]!.description}, total ${formatAmount(upcoming.total, upcoming.currency)} ${upcoming.currency}`);
clock.set(growth.effectiveAt);
await billing.runDue();
const renewed = store.listInvoicesForSubscription(bo.id).at(-1)!;
console.log(`after the run: the change is ${store.requireScheduledChange(growth.id).status}; invoice ${renewed.number}: ${renewed.lines[0]!.description}, total ${formatAmount(renewed.total, renewed.currency)} ${renewed.currency}`);
assert.equal(store.requireScheduledChange(growth.id).status, "applied");
assert.equal(renewed.total, upcoming.total);
console.log("\nOK");
