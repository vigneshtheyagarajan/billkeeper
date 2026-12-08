/**
 * Upgrading a database written by Billkeeper 0.1.0, the way docs/upgrading.md says: look first, back up, upgrade,
 * verify, and see that a second upgrade does nothing. It works on a copy of test/slice9/fixtures/original-0.1.0-plain.db
 * (a database the 0.1.0 code wrote; see test/slice9/fixtures/generate.ts) in a temporary folder, so nothing in the
 * repository changes. The output is the same on every run (test/slice10/examples.test.ts pins it).
 *
 * Run it with: npm run example:upgrade
 */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Billing } from "../src/billing/engine.js";
import { verifyIntegrity } from "../src/billing/integrity.js";
import { mrrReport } from "../src/billing/reports.js";
import { FakeGateway } from "../src/gateway/fake.js";
import { backupTo } from "../src/storage/backup.js";
import { Store } from "../src/storage/store.js";
import { ManualClock } from "../src/util/clock.js";

const dir = mkdtempSync(join(tmpdir(), "billkeeper-upgrade-example-"));
const live = join(dir, "billing.db");
const backup = join(dir, "before-upgrade.db");
copyFileSync(new URL("../test/slice9/fixtures/original-0.1.0-plain.db", import.meta.url), live);

try {
  // 1. Look before touching anything: open without upgrading.
  const look = Store.open(live, { migrate: false });
  const status = look.db.migrationStatus();
  console.log(`1. schema version ${status.current}; this build knows up to ${status.latest}; pending: ${status.pending.map((p) => `${p.version} (${p.name})`).join(", ")}`);

  // 2. Back up, as it is (a backup never upgrades).
  backupTo(look, backup);
  look.close();
  const copy = Store.open(backup, { migrate: false });
  console.log(`2. backup written at schema version ${copy.db.schemaVersion()}`);
  copy.close();

  // 3. Upgrade: opening it normally applies the pending migrations, all in one transaction.
  const store = Store.open(live);
  const r = store.db.migration!;
  console.log(`3. upgraded from ${r.from} to ${r.to}: applied ${r.applied.map((a) => `${a.version} (${a.name})`).join(", ")}`);

  // 4. Verify, and look at the books: the same customers, invoices and MRR as before.
  const billing = new Billing(store, new FakeGateway(), new ManualClock("2025-03-11T09:00:00Z"));
  const report = verifyIntegrity(billing.ctx);
  console.log(`4. verify: ${report.findings.length === 0 ? "OK" : `${report.findings.length} finding(s)`}; checked ${JSON.stringify(report.checked)}`);
  console.log(`   MRR ${JSON.stringify(mrrReport(billing.ctx).mrr)}; ${store.countSubscriptionsByStatus()["active"]} active subscriptions`);

  // 5. Scheduled changes work on the upgraded database.
  const sub = store.listSubscriptions("active", 1, null).items[0]!;
  const change = billing.scheduleChange(sub.id, { effectiveAt: "2025-04-15T00:00:00Z", quantity: 9 });
  console.log(`5. scheduled a change for ${new Date(change.effectiveAt).toISOString()}: ${change.status}`);
  store.close();

  // 6. A second upgrade finds nothing to do.
  const again = Store.open(live);
  console.log(`6. opened again: applied ${again.db.migration!.applied.length} migration(s), schema version ${again.db.schemaVersion()}`);
  again.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
