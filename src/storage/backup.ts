import { StateError } from "../util/errors.js";
import type { Store } from "./store.js";

/** A consistent copy of the live database in one file (SQLite VACUUM INTO). Refuses to overwrite and to run in a transaction. */
export function backupTo(store: Store, path: string): void {
  if (store.db.inTransaction) throw new StateError("a backup cannot run inside a transaction");
  if (!/^[\w./\- ]+$/.test(path) || path.includes("..")) throw new StateError("the backup path contains unsupported characters");
  store.db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
}

export interface Snapshot {
  readonly version: number;
  readonly takenAt: number;
  readonly counts: Record<string, number>;
}

/** Every table except schema_migrations (the schema version is reported on its own). A test keeps this in step with the migrations. */
export const TABLES = [
  "customers", "plans", "coupons", "redemptions", "tax_rates", "subscriptions", "scheduled_changes", "invoices", "payments", "refunds",
  "credit_notes", "balance_entries", "usage_records", "events", "webhooks", "deliveries", "settings", "sequences", "idempotency_keys",
] as const;

/** Row counts per table: a cheap way to compare a database before and after a restore. */
export function snapshot(store: Store, now: number): Snapshot {
  const counts: Record<string, number> = {};
  for (const t of TABLES) counts[t] = Number(store.db.get(`SELECT COUNT(*) AS n FROM ${t}`)?.["n"] ?? 0);
  return { version: store.db.schemaVersion(), takenAt: now, counts };
}
