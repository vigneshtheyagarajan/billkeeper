/**
 * Scheduled changes, worked through: an upgrade in the middle of a period, a downgrade at the period end, a
 * cancellation at the period end, and a scheduled change replaced by an immediate one. An in-memory database, a fake
 * gateway and a manual clock, so the output is the same on every run (test/slice10/examples.test.ts pins it, and
 * docs/guide-scheduled-changes.md explains it line by line).
 *
 * Run it with: npm run example:scheduled-changes
 */
import { Billing } from "../src/billing/engine.js";
import type { Invoice } from "../src/core/invoice.js";
import { formatAmount } from "../src/core/money.js";
import { FakeGateway } from "../src/gateway/fake.js";
import { Store } from "../src/storage/store.js";
import { ManualClock } from "../src/util/clock.js";

const clock = new ManualClock("2025-04-01T09:00:00Z"); // April has 30 days: half a period is exactly 15 days
const store = Store.open();
const billing = new Billing(store, new FakeGateway(), clock);
const usd = (minor: number): string => `${formatAmount(minor, "USD")} USD`;
const day = (t: number): string => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const show = (inv: Invoice): void => {
  // Invoice numbers are not shown: subscriptions due at the same instant are billed in id order, and ids are random.
  console.log(`  invoice of ${day(inv.createdAt)}: total ${usd(inv.total)}`);
  for (const l of inv.lines) console.log(`    ${l.description.padEnd(58)} ${usd(l.amount).padStart(14)}`);
};
const invoicesOf = (subscriptionId: string): Invoice[] => store.listInvoicesForSubscription(subscriptionId).sort((a, b) => a.createdAt - b.createdAt || (a.number ?? "").localeCompare(b.number ?? ""));

const team = billing.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
const business = billing.createPlan({ name: "Business", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 2500 } });
const subscribe = async (name: string, planId: string, quantity: number) => {
  const c = billing.createCustomer({ email: `${name.toLowerCase()}@example.com`, name });
  return (await billing.createSubscription({ customerId: c.id, planId, quantity })).subscription;
};
console.log("Plans: Team 15.00 USD per seat a month, Business 25.00 USD per seat a month. Today: 2025-04-01 09:00 UTC.");

console.log("\n1. Anna: an upgrade in the middle of the period");
const anna = await subscribe("Anna", team.id, 4);
show(invoicesOf(anna.id)[0]!);
const up = billing.scheduleChange(anna.id, { effectiveAt: "2025-04-16T09:00:00Z", planId: business.id });
console.log(`  scheduled: Business from ${day(up.effectiveAt)} (mid-period: prorated)`);

console.log("\n2. Ben: a downgrade at the period end");
const ben = await subscribe("Ben", business.id, 5);
show(invoicesOf(ben.id)[0]!);
const down = billing.scheduleChange(ben.id, { atPeriodEnd: true, planId: team.id, quantity: 3 });
console.log(`  scheduled: Team with 3 seats from ${day(down.effectiveAt)} (on the renewal: nothing prorated)`);

console.log("\n3. Cleo: cancel at the period end");
const cleo = await subscribe("Cleo", team.id, 2);
show(invoicesOf(cleo.id)[0]!);
const end = billing.scheduleChange(cleo.id, { atPeriodEnd: true, cancel: true, reason: "moving to another tool" });
console.log(`  scheduled: cancel at ${day(end.effectiveAt)}`);

console.log("\n4. Dev: a scheduled change replaced by an immediate one");
const dev = await subscribe("Dev", team.id, 2);
show(invoicesOf(dev.id)[0]!);
const grow = billing.scheduleChange(dev.id, { atPeriodEnd: true, quantity: 6 });
console.log(`  scheduled: 6 seats from ${day(grow.effectiveAt)}`);

console.log("\nThe preview of each next invoice, before anything runs:");
for (const [name, s] of [["Anna", anna], ["Ben", ben], ["Dev", dev]] as const) {
  const p = billing.previewNextInvoice(s.id);
  console.log(`  ${name}: ${day(p.createdAt)}, total ${usd(p.total)} (${p.lines.map((l) => `${l.description}: ${usd(l.amount)}`).join("; ")})`);
}

clock.set("2025-04-10T09:00:00Z");
console.log(`\n${day(clock.now())}: Dev changes his mind and goes to 3 seats now`);
const now = await billing.changeSubscription(dev.id, { quantity: 3 });
show(now.invoice!);
console.log(`  the scheduled change to 6 seats: ${store.requireScheduledChange(grow.id).status} (${store.requireScheduledChange(grow.id).note})`);

clock.set("2025-04-16T09:00:00Z");
await billing.runDue();
console.log(`\n${day(clock.now())}: the billing run applies Anna's upgrade`);
console.log(`  Anna's change: ${store.requireScheduledChange(up.id).status}`);
show(invoicesOf(anna.id).at(-1)!);

clock.set("2025-05-01T09:00:00Z");
await billing.runDue();
console.log(`\n${day(clock.now())}: the billing run at the renewal`);
for (const [name, s] of [["Anna", anna], ["Ben", ben], ["Dev", dev]] as const) {
  console.log(` ${name}: ${store.requireSubscription(s.id).status}, ${store.requireSubscription(s.id).quantity} seats of ${store.requirePlan(store.requireSubscription(s.id).planId).name}`);
  show(invoicesOf(s.id).at(-1)!);
}
const cleoNow = store.requireSubscription(cleo.id);
console.log(` Cleo: ${cleoNow.status} at ${day(cleoNow.endedAt!)}, no new invoice (${invoicesOf(cleo.id).length} in total)`);

console.log("\nWhat each customer paid in April and May:");
for (const [name, s] of [["Anna", anna], ["Ben", ben], ["Cleo", cleo], ["Dev", dev]] as const) {
  const all = invoicesOf(s.id);
  console.log(`  ${name.padEnd(5)} ${all.map((i) => usd(i.total)).join(" + ")} = ${usd(all.reduce((n, i) => n + i.total, 0))}`);
}
store.close();
