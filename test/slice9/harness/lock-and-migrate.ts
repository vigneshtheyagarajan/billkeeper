import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../../../src/storage/migrations.js";

/**
 * Another process upgrading the database by hand, slowly: take the write lock, say "locked", wait <ms>, then apply
 * the last migration and record it, and commit. Used to open the same database while an upgrade is in progress.
 *   lock-and-migrate.ts <db> <ms>
 */
const [db, ms] = process.argv.slice(2);
const raw = new DatabaseSync(db as string);
raw.exec("PRAGMA busy_timeout = 10000");
raw.exec("BEGIN IMMEDIATE");
console.log("locked");
setTimeout(() => {
  const m = MIGRATIONS[MIGRATIONS.length - 1]!;
  raw.exec(m.sql);
  raw.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, Date.now());
  raw.exec("COMMIT");
  raw.close();
  console.log("committed");
}, Number(ms));
