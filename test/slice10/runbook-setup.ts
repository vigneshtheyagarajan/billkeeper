/**
 * Makes the starting point of each incident in docs/runbook.md, in a real database file, with the library (real
 * clock): `npx tsx test/slice10/runbook-setup.ts <incident> <database file>`. The runbook's commands then run on that
 * file. Incidents: stuck, failing, backlog.
 */
import { DatabaseSync } from "node:sqlite";
import { Billing } from "../../src/billing/engine.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { backupTo } from "../../src/storage/backup.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock, SystemClock } from "../../src/util/clock.js";

const [incident, path, extra] = process.argv.slice(2);
if (!incident || !path) throw new Error("usage: runbook-setup.ts <stuck|failing|backlog> <database file> [webhook url]");
const DAY = 86_400_000;
const gateway = new FakeGateway();
const billing = new Billing(Store.open(path), gateway, new SystemClock());
const team = billing.createPlan({ name: "Team", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });

if (incident === "stuck") {
  // Three subscriptions that started 40 days ago, so their renewals are due; nobody has run billing since. Ada also
  // scheduled a change, back then, for two hours ago. The plan of the third was deleted by hand.
  billing.store.close();
  const start = Date.now() - 40 * DAY;
  const then = new Billing(Store.open(path), gateway, new ManualClock(start));
  const teamThen = then.store.requirePlan(team.id);
  for (const name of ["Ada", "Bea"]) {
    const c = then.createCustomer({ email: `${name.toLowerCase()}@example.com`, name });
    const s = (await then.createSubscription({ customerId: c.id, planId: teamThen.id, quantity: 2 })).subscription;
    if (name === "Ada") then.scheduleChange(s.id, { effectiveAt: Date.now() - 2 * 3_600_000, quantity: 3 });
  }
  const gone = then.createPlan({ name: "Legacy", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 4900 } });
  const c = then.createCustomer({ email: "cai@example.com", name: "Cai" });
  await then.createSubscription({ customerId: c.id, planId: gone.id });
  // The nightly backup was taken before the bad edit.
  backupTo(then.store, `${path.replace(/\.db$/, "")}-nightly.db`);
  then.store.close();
  const raw = new DatabaseSync(path);
  raw.prepare("DELETE FROM plans WHERE id = ?").run(gone.id);
  raw.close();
} else if (incident === "failing") {
  // A renewal whose charge keeps failing: the card was declined at the renewal and at the first retry.
  billing.setDunningPolicy({ retryDays: [1, 3, 5, 7], finalAction: "mark_unpaid" });
  const c = billing.createCustomer({ email: "dee@example.com", name: "Dee" });
  const s = (await billing.createSubscription({ customerId: c.id, planId: team.id, quantity: 4, startAt: Date.now() - 33 * DAY })).subscription;
  gateway.decline(c.id, "insufficient_funds");
  await billing.runDue(); // the renewal: declined, past due, retry in a day
  const inv = billing.store.listInvoicesForSubscription(s.id).find((i) => i.status === "open")!;
  await billing.collectInvoice(inv.id); // someone pressed "pay now": declined again
} else if (incident === "backlog") {
  // A webhook endpoint that takes everything, and a day of activity to deliver.
  if (!extra) throw new Error("backlog needs the webhook url");
  billing.store.putWebhook({ id: "whk_runbookbacklog01", url: extra, secret: "whsec_runbook_0123456789", events: ["*"], active: true, createdAt: Date.now() });
  for (let i = 0; i < 5; i++) {
    const c = billing.createCustomer({ email: `e${i}@example.com`, name: `E${i}` });
    await billing.createSubscription({ customerId: c.id, planId: team.id, quantity: 1 + i });
  }
} else throw new Error(`unknown incident ${incident}`);
if (incident !== "stuck") billing.store.close();
console.log(`${incident}: ${path}`);
