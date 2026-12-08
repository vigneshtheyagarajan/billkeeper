/**
 * The MRR forecast on a small book, as docs/guide-forecast.md works it out by hand: an upgrade at a renewal, a trial
 * that converts, a yearly plan cancelled on a date, and a card that keeps failing until dunning gives up. An in-memory
 * database, a fake gateway and a manual clock, so the output is the same on every run (test/slice10 pins it).
 *
 * Run it with: npm run example:forecast
 */
import { Billing } from "../src/billing/engine.js";
import { mrrForecast } from "../src/billing/forecast.js";
import { mrrReport } from "../src/billing/reports.js";
import { render } from "../src/cli/forecast.js";
import { FakeGateway } from "../src/gateway/fake.js";
import { Store } from "../src/storage/store.js";
import { ManualClock } from "../src/util/clock.js";

const clock = new ManualClock("2025-03-01T09:00:00Z");
const gateway = new FakeGateway();
const store = Store.open();
const billing = new Billing(store, gateway, clock);
billing.setDunningPolicy({ retryDays: [10, 20], finalAction: "mark_unpaid" });

const team = billing.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
const business = billing.createPlan({ name: "Business", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 2500 } });
const annual = billing.createPlan({ name: "Annual", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 119_999 } });
const customer = (name: string) => billing.createCustomer({ email: `${name.toLowerCase()}@example.com`, name });

// 1 March: Anna takes 4 seats of Team, Ben the annual plan, Gus 1 seat of Team.
const anna = (await billing.createSubscription({ customerId: customer("Anna").id, planId: team.id, quantity: 4 })).subscription;
const ben = (await billing.createSubscription({ customerId: customer("Ben").id, planId: annual.id })).subscription;
const gus = customer("Gus");
await billing.createSubscription({ customerId: gus.id, planId: team.id, quantity: 1 });

// 1 April: the renewals. Gus's card is declined: past due, retried on 11 April and 1 May, then marked unpaid.
gateway.decline(gus.id, "insufficient_funds");
clock.set("2025-04-01T09:00:00Z");
await billing.runDue();
clock.set("2025-04-11T09:00:00Z");
await billing.runDue();

// 20 April: Cleo starts a 14-day trial with 2 seats (it converts on 4 May).
clock.set("2025-04-20T09:00:00Z");
await billing.createSubscription({ customerId: customer("Cleo").id, planId: team.id, quantity: 2, trialDays: 14 });

// 25 April: Anna moves to Business at her next renewal (1 May); Ben cancels on 15 June.
clock.set("2025-04-25T09:00:00Z");
billing.scheduleChange(anna.id, { atPeriodEnd: true, planId: business.id });
billing.scheduleChange(ben.id, { effectiveAt: "2025-06-15T00:00:00Z", cancel: true, reason: "budget" });

const now = mrrReport(billing.ctx);
console.log(`MRR report on ${new Date(clock.now()).toISOString()}: ${JSON.stringify(now.mrr)} from ${now.subscriptions} subscriptions`);
for (const p of now.byPlan) console.log(`  ${p.name.padEnd(9)} ${String(p.subscriptions).padStart(2)} subscription(s) ${String(p.mrr).padStart(7)}`);
console.log("");
const forecast = mrrForecast(billing.ctx, { months: 4, currency: null });
console.log(render(forecast));
store.close();
