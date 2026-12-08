// Mutation check for the most important behaviors (docs/scheduled-changes.md, "Can the tests fail?"). For each
// mutation: change one place in src/, run only the test files that cover that behavior, record which tests went red,
// and put the source back byte for byte. Usage: node test/slice11/mutations.mjs [mutation id ...] > report.json
// (no ids: the 24 main mutations; e1 ... e4 are the extra probes)
// It refuses to start if a mutated file is not in its original state, and checks every file after restoring it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const P = "src/core/proration.ts";
const INV = "src/billing/invoicing.ts";
const SCH = "src/core/schedule.ts";
const TIME = "src/core/time.ts";
const PRICE = "src/core/pricing.ts";
const FC = "src/core/forecast.ts";
const STORE = "src/storage/store.ts";
const SCHED = "src/billing/scheduled.ts";
const DB = "src/storage/db.ts";

const PRORATION_TESTS = ["test/billing/proration-matrix.test.ts", "test/billing/proration-basis.test.ts"];
const SCHEDULE_TESTS = ["test/core/schedule.test.ts", "test/billing/scheduled-run.test.ts", "test/billing/interactions.test.ts"];
const FORECAST_TESTS = ["test/slice7/forecast-core.test.ts", "test/slice7/forecast-scenarios.test.ts", "test/slice7/forecast-vs-run.test.ts"];
const UPGRADE_TESTS = ["test/slice9/migration-steps.test.ts", "test/slice9/interrupted-upgrade.test.ts", "test/slice9/concurrent-upgrade.test.ts"];

/** behavior, file, the exact text replaced (it must occur once), its replacement, and the tests that cover it. */
export const MUTATIONS = [
  // 1. Mid-period proration of an immediate change (list basis)
  { id: "1a", behavior: 1, file: P, what: "the credit is rounded down instead of half-up",
    find: 'const credit = mulRatio(input.oldAmount, remaining.num, remaining.den, "half_up");',
    replace: 'const credit = mulRatio(input.oldAmount, remaining.num, remaining.den, "down");', tests: PRORATION_TESTS },
  { id: "1b", behavior: 1, file: P, what: "the charge uses the time already used instead of the time left",
    find: 'const charge = mulRatio(input.newAmount, remaining.num, remaining.den, "half_up");',
    replace: 'const charge = mulRatio(input.newAmount, remaining.den - remaining.num, remaining.den, "half_up");', tests: PRORATION_TESTS },
  // 2. A scheduled change is prorated on what was paid
  { id: "2a", behavior: 2, file: INV, what: "the credit ignores the period's discount (credits the list price)",
    find: "const credit = c.behavior === \"none\" || !d.creditable ? 0 : exactShare(oldList, d.paid * rem, d.list * len);",
    replace: "const credit = c.behavior === \"none\" || !d.creditable ? 0 : exactShare(oldList, rem, len);", tests: PRORATION_TESTS },
  { id: "2b", behavior: 2, file: INV, what: "the charge ignores the period's discount (charges the list price)",
    find: "const charge = c.behavior === \"none\" ? 0 : exactShare(newList, d.paid * rem, d.list * len);",
    replace: "const charge = c.behavior === \"none\" ? 0 : exactShare(newList, rem, len);", tests: PRORATION_TESTS },
  // 3. A change on the renewal date is not prorated: the renewal bills the new terms
  { id: "3a", behavior: 3, file: SCH, what: "a change on the renewal date waits until after the renewal",
    find: 'if (effectiveAt > end) return "after_period";', replace: 'if (effectiveAt >= end) return "after_period";',
    tests: [...SCHEDULE_TESTS, "test/billing/proration-matrix.test.ts"] },
  { id: "3b", behavior: 3, file: SCH, what: "a change on the renewal date is treated as mid-period",
    find: 'if (effectiveAt === end) return { timing: "renewal", at: effectiveAt };', replace: 'if (effectiveAt === end) return { timing: "mid_period", at: effectiveAt };',
    tests: [...SCHEDULE_TESTS, "test/billing/proration-matrix.test.ts"] },
  // 4. Month-end billing dates come from the anchor (31 Jan -> 28/29 Feb -> 31 Mar)
  { id: "4a", behavior: 4, file: TIME, what: "the day is not clamped to the month's length (31 Feb rolls into March)",
    find: "const day = Math.min(anchorDay, daysInMonth(year, month0));", replace: "const day = anchorDay;",
    tests: ["test/core/schedule.test.ts", "test/billing/proration-matrix.test.ts", "test/slice8/dates.test.ts"] },
  { id: "4b", behavior: 4, file: TIME, what: "each period end is the previous end plus a month (31 Jan -> 28 Feb -> 28 Mar)",
    find: "return addMonthsClamped(anchor, k * interval.count, anchorDayOf(anchor));",
    replace: "return k === 0 ? anchor : addMonthsClamped(boundary(anchor, interval, k - 1), interval.count);",
    tests: ["test/core/schedule.test.ts", "test/billing/proration-matrix.test.ts", "test/slice8/dates.test.ts"] },
  // 5. One period may cost at most 10^15 minor units, checked when a change is scheduled
  { id: "5a", behavior: 5, file: PRICE, what: "the limit is ten times higher",
    find: "if (amount > MAX_PERIOD_CHARGE) {\n    throw new ValidationError(`${what}", replace: "if (amount > MAX_PERIOD_CHARGE * 10) {\n    throw new ValidationError(`${what}",
    tests: ["test/slice8/limits.test.ts", "test/slice8/overflow.test.ts"] },
  { id: "5b", behavior: 5, file: SCH, what: "scheduling does not check the price after the change",
    find: "function checkPrices(a: BuildScheduledChangeArgs, pending: readonly ScheduledChange[], change: ScheduledChange): void {\n",
    replace: "function checkPrices(a: BuildScheduledChangeArgs, pending: readonly ScheduledChange[], change: ScheduledChange): void {\n  if (a) return;\n",
    tests: ["test/slice8/limits.test.ts", "test/slice8/overflow.test.ts"] },
  // 6. MRR: the monthly equivalent of each subscription's price, rounded half-up once per subscription
  { id: "6a", behavior: 6, file: PRICE, what: "the monthly equivalent is rounded down",
    find: 'return Number(divRound(a * n, d, "half_up"));', replace: 'return Number(divRound(a * n, d, "down"));', tests: FORECAST_TESTS },
  { id: "6b", behavior: 6, file: PRICE, what: "a week counts as a quarter of a month (x 4 instead of x 52 / 12)",
    find: 'case "week": n = 52n; d = 12n * c; break;', replace: 'case "week": n = 4n; d = c; break;', tests: FORECAST_TESTS },
  // 7. Forecast movements: new, expansion, contraction and churn, so each month bridges
  { id: "7a", behavior: 7, file: FC, what: "expansion and contraction are swapped",
    find: "else if (a > b) m.expansion = exactSum(m.expansion, a - b);", replace: "else if (a < b) m.expansion = exactSum(m.expansion, a - b);", tests: FORECAST_TESTS },
  { id: "7b", behavior: 7, file: FC, what: "a subscription that stops counting is a contraction, not churn",
    find: "else if (a === 0) m.churn = exactSum(m.churn, -b);", replace: "else if (a === 0) m.contraction = exactSum(m.contraction, -b);", tests: FORECAST_TESTS },
  // 8. Each scheduled change is applied exactly once
  { id: "8a", behavior: 8, file: STORE, what: "settling does not check that the change is still pending",
    find: "WHERE id = ? AND status = 'pending' AND subscription_id = ? AND effective_at = ?", replace: "WHERE id = ? AND subscription_id = ? AND effective_at = ?",
    tests: ["test/storage/scheduled-changes.test.ts", "test/api/concurrency.test.ts", "test/billing/scheduled-run.test.ts"] },
  { id: "8b", behavior: 8, file: SCHED, what: "the run applies a change but leaves it pending",
    find: "for (const s of r.settled) ctx.store.settleScheduledChange(s.change);", replace: "for (const s of r.settled) void s;",
    tests: ["test/storage/scheduled-changes.test.ts", "test/api/concurrency.test.ts", "test/billing/scheduled-run.test.ts"] },
  // 9. The billing run finds due changes through the subscription's due_at
  { id: "9a", behavior: 9, file: SCH, what: "due_at ignores scheduled changes (only the lifecycle)",
    find: "const change = nextChangeAt(s, pending);", replace: "const change = nextChangeAt(s, pending) === null ? null : null;",
    tests: ["test/core/schedule.test.ts", "test/billing/scheduled-run.test.ts", "test/storage/scheduled-changes.test.ts"] },
  { id: "9b", behavior: 9, file: SCH, what: "due_at takes the later of the lifecycle step and the change",
    find: "return Math.min(lifecycle, change);", replace: "return Math.max(lifecycle, change);",
    tests: ["test/core/schedule.test.ts", "test/billing/scheduled-run.test.ts", "test/storage/scheduled-changes.test.ts"] },
  // 10. An immediate change cancels pending changes to the same field
  { id: "10a", behavior: 10, file: SCHED, what: "an immediate change cancels nothing",
    find: "if (!changed.plan && !changed.quantity) return;", replace: "if (changed) return;", tests: SCHEDULE_TESTS },
  { id: "10b", behavior: 10, file: SCHED, what: "an immediate quantity change does not cancel a scheduled quantity change",
    find: "(changed.quantity && c.action.quantity !== null)", replace: "(changed.quantity && false)", tests: SCHEDULE_TESTS },
  // 11. A plan or coupon that cannot be used on the date: the change is skipped with the reason
  { id: "11a", behavior: 11, file: SCH, what: "an archived plan is used anyway",
    find: "if (!plan.active) return `plan ${action.planId} is no longer active`;", replace: "", tests: SCHEDULE_TESTS },
  { id: "11b", behavior: 11, file: SCH, what: "a coupon that cannot be redeemed on the date is applied anyway",
    find: 'if (!ok.ok) return `coupon ${coupon.code}: ${ok.reason ?? "cannot be used"}`;', replace: "", tests: SCHEDULE_TESTS },
  // 12. An upgrade completes or leaves the database exactly as it was
  { id: "12a", behavior: 12, file: DB, what: "each migration commits on its own (no outer transaction)",
    find: "    this.tx(() => {\n      locked = performance.now();", replace: "    ((f: () => void) => f())(() => {\n      locked = performance.now();", tests: UPGRADE_TESTS },
  { id: "12b", behavior: 12, file: DB, what: "a failing migration step is skipped and the upgrade goes on",
    find: "throw new MigrationError(m.version, m.name, from, e);", replace: "continue;", tests: UPGRADE_TESTS },
];

/**
 * Extra probes of guards inside the same behaviors, looking for places the tests above might not reach. Run with
 * their ids (e1 ... e4); the table in docs/scheduled-changes.md reports them separately.
 */
export const EXTRA = [
  { id: "e1", behavior: 12, file: DB, what: "a newer schema is only refused after the write lock is taken",
    find: "    if (seen > latest) throw new SchemaTooNewError(seen, latest);\n", replace: "",
    tests: ["test/slice9/newer-schema.test.ts", "test/slice9/backup-restore.test.ts", "test/slice9/migrate-cli.test.ts", "test/slice11/newer-schema-locked.test.ts"] },
  { id: "e2", behavior: 8, file: STORE, what: "settling a change that is no longer pending is silently ignored",
    find: "if (r.changes !== 1) {", replace: "if (r.changes < 0) {",
    tests: ["test/storage/scheduled-changes.test.ts", "test/api/concurrency.test.ts", "test/billing/scheduled-run.test.ts"] },
  { id: "e3", behavior: 2, file: INV, what: "the paid-basis time left is not clamped to the period",
    find: "const rem = BigInt(Math.min(before.currentPeriodEnd - before.currentPeriodStart, Math.max(0, before.currentPeriodEnd - at)));",
    replace: "const rem = BigInt(before.currentPeriodEnd - at);", tests: PRORATION_TESTS },
  { id: "e4", behavior: 7, file: FC, what: "forecast points are at 01:00 UTC on the 1st instead of 00:00",
    find: "Date.UTC(y, m + i + 1, 1));", replace: "Date.UTC(y, m + i + 1, 1, 1));", tests: FORECAST_TESTS },
];

const sha = (s) => createHash("sha256").update(s).digest("hex");

function runTests(files) {
  const dir = mkdtempSync(join(tmpdir(), "bk-mut-"));
  const out = join(dir, "r.json");
  const started = Date.now();
  const r = spawnSync("node_modules/.bin/vitest", ["run", ...files, "--reporter=json", `--outputFile=${out}`], { encoding: "utf8", timeout: 600_000, env: { ...process.env, NO_COLOR: "1" } });
  let red = [];
  let total = 0;
  try {
    const j = JSON.parse(readFileSync(out, "utf8"));
    for (const f of j.testResults) {
      const file = f.name.replace(process.cwd() + "/", "");
      if (f.assertionResults.length === 0 && f.status === "failed") red.push(`${file} (the file failed to run: ${String(f.message).split("\n")[0]})`);
      for (const a of f.assertionResults) {
        total += 1;
        if (a.status === "failed") red.push(`${file} > ${a.fullName}`);
      }
    }
  } catch {
    red = [`(no report: exit ${r.status}${r.error ? `, ${r.error.message}` : ""})`];
  }
  rmSync(dir, { recursive: true, force: true });
  return { red, total, exit: r.status, seconds: Math.round((Date.now() - started) / 1000) };
}

if (process.argv[1] && process.argv[1].endsWith("mutations.mjs")) {
  const only = process.argv.slice(2);
  const results = [];
  const all = [...MUTATIONS, ...EXTRA];
  for (const m of only.length === 0 ? MUTATIONS : all.filter((x) => only.includes(x.id))) {
    const original = readFileSync(m.file, "utf8");
    const count = original.split(m.find).length - 1;
    if (count !== 1) throw new Error(`${m.id}: the text to replace occurs ${count} times in ${m.file}`);
    writeFileSync(m.file, original.replace(m.find, m.replace));
    let res;
    try {
      res = runTests(m.tests);
    } finally {
      writeFileSync(m.file, original);
    }
    if (sha(readFileSync(m.file, "utf8")) !== sha(original)) throw new Error(`${m.id}: ${m.file} was not restored`);
    results.push({ id: m.id, behavior: m.behavior, file: m.file, what: m.what, tests: m.tests, ...res });
    process.stderr.write(`${m.id}: ${res.red.length} red of ${res.total} (${res.seconds}s)\n`);
  }
  process.stdout.write(JSON.stringify(results, null, 2) + "\n");
}
