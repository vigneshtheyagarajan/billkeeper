import { performance } from "node:perf_hooks";
import { MIGRATIONS } from "../../../src/storage/migrations.js";
import { Store } from "../../../src/storage/store.js";

/**
 * Open (and so upgrade) a database in its own process, the way every command does, and report what happened:
 *   open.ts <db> [--slow <rows>] [--busy <ms>]
 * --slow makes the last migration also write and drop a table of <rows> rows inside the same transaction, so the
 * upgrade lasts long enough to be killed in the middle of it.
 * Prints "opening", then "done {report}" or "failed {error}".
 */
const [db, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? Number(rest[i + 1]) : undefined;
};
const slow = opt("slow");
const latest = Math.max(...MIGRATIONS.map((m) => m.version));
const migrations = slow === undefined ? MIGRATIONS : MIGRATIONS.map((m) => (m.version === latest ? {
  ...m,
  sql: `${m.sql}
    CREATE TABLE slow_upgrade AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${slow}) SELECT x, randomblob(100) AS b FROM c;
    DROP TABLE slow_upgrade;`,
} : m));
console.log("opening");
const started = performance.now();
try {
  const store = Store.open(db as string, { busyTimeoutMs: opt("busy") ?? 10_000, migrations });
  console.log(`done ${JSON.stringify({ report: store.db.migration, ms: performance.now() - started, maxRssKb: process.resourceUsage().maxRSS })}`);
  store.close();
} catch (e) {
  console.log(`failed ${JSON.stringify({ name: e instanceof Error ? e.name : "?", message: e instanceof Error ? e.message : String(e) })}`);
  process.exitCode = 1;
}
