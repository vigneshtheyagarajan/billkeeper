/**
 * Keep writing realistic billing data to `path` for `ms` milliseconds: customers, subscriptions with invoices paid
 * through a FakeGateway, balance adjustments. Prints {"customers": n} when done.
 */
import { Billing } from "../../../src/billing/engine.js";
import { FakeGateway } from "../../../src/gateway/fake.js";
import { openWithRetry } from "./open.js";
import { ManualClock } from "../../../src/util/clock.js";

const [path, ms, tag] = [process.argv[2] as string, Number(process.argv[3]), process.argv[4] ?? "w"];
const store = openWithRetry(path);
const billing = new Billing(store, new FakeGateway(), new ManualClock("2026-03-01T00:00:00Z"));
const plan = store.listPlans(true)[0] ?? billing.createPlan({ name: "Basic", currency: "USD", interval: { unit: "month" }, pricing: { model: "flat", amount: 1000 } });
const until = Date.now() + ms;
let n = 0;
while (Date.now() < until) {
  const c = billing.createCustomer({ email: `${tag}-${n}@example.test`, name: `W ${n}` });
  await billing.createSubscription({ customerId: c.id, planId: plan.id });
  billing.adjustBalance(c.id, 100, "goodwill");
  n += 1;
}
store.close();
process.stdout.write(JSON.stringify({ customers: n }));
