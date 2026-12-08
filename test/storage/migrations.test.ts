/**
 * src/storage/migrations.ts with the real migration list: numbered, applied in order on open, once
 * (docs/architecture.md "Layers"; CONTRIBUTING.md: never edit an applied migration, add a new one).
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { Db } from "../../src/storage/db.js";
import { MIGRATIONS } from "../../src/storage/migrations.js";
import { useTempDir } from "../helpers/index.js";


/** Tests close some handles themselves; teardown must not fail on those. */
function closeQuietly(db: { close(): void }): void {
  try {
    db.close();
  } catch {
    /* already closed */
  }
}

const open = (path: string): Db => {
  const db = new Db(path);
  onTestFinished(() => closeQuietly(db));
  return db;
};
const tables = (db: Db) => db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => String(r["name"]));
const applied = (db: Db) => db.all("SELECT version, name, applied_at FROM schema_migrations ORDER BY version").map((r) => ({ version: Number(r["version"]), name: String(r["name"]), appliedAt: Number(r["applied_at"]) }));

/** A database file with only the first `n` real migrations applied, built without Db so nothing else runs. */
function databaseAt(path: string, n: number): void {
  const raw = new DatabaseSync(path);
  raw.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  for (const m of MIGRATIONS.slice(0, n)) {
    raw.exec(m.sql);
    raw.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, 1000 + m.version);
  }
  raw.close();
}

const ALL_TABLES = [
  "balance_entries", "coupons", "credit_notes", "customers", "deliveries", "events", "idempotency_keys", "invoices", "payments", "plans",
  "redemptions", "refunds", "scheduled_changes", "schema_migrations", "sequences", "settings", "subscriptions", "tax_rates", "usage_records", "webhooks",
];

describe("the migration list", () => {
  it("is numbered 1, 2, 3, 4 without gaps or duplicates, each with a name", () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual([1, 2, 3, 4]);
    for (const m of MIGRATIONS) expect(m.name.length).toBeGreaterThan(0);
  });
});

describe("applying migrations", () => {
  it("builds a fresh database with every table and index, recording each step", () => {
    const db = open(join(useTempDir(), "fresh.db"));
    expect(db.schemaVersion()).toBe(4);
    expect(tables(db)).toEqual(ALL_TABLES);
    expect(applied(db).map((m) => [m.version, m.name])).toEqual(MIGRATIONS.map((m) => [m.version, m.name]));
    const indexes = db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").map((r) => String(r["name"]));
    expect(indexes).toEqual(expect.arrayContaining(["customers_email_live", "invoices_one_per_period", "subscriptions_due", "deliveries_due", "usage_window"]));
  });

  it("does nothing the second time a database is opened", () => {
    const path = join(useTempDir(), "twice.db");
    const first = open(path);
    const before = applied(first);
    first.close();
    const second = new Db(path);
    onTestFinished(() => closeQuietly(second));
    expect(applied(second)).toEqual(before); // same rows, same applied_at
    expect(second.schemaVersion()).toBe(4);
  });

  it("brings a database that is one step behind up to date, keeping its data and its history", () => {
    const path = join(useTempDir(), "behind.db");
    databaseAt(path, 2);
    const raw = new DatabaseSync(path);
    raw.exec(`INSERT INTO customers (id, email_key, deleted, created_at, data) VALUES ('cus_old', 'old@example.test', 0, 1, '{"id":"cus_old"}')`);
    raw.close();
    const db = open(path);
    expect(db.schemaVersion()).toBe(4);
    expect(tables(db)).toEqual(ALL_TABLES);
    expect(applied(db)).toEqual([
      { version: 1, name: MIGRATIONS[0]?.name, appliedAt: 1001 },
      { version: 2, name: MIGRATIONS[1]?.name, appliedAt: 1002 },
      { version: 3, name: MIGRATIONS[2]?.name, appliedAt: expect.any(Number) },
      { version: 4, name: MIGRATIONS[3]?.name, appliedAt: expect.any(Number) },
    ]);
    expect(db.get("SELECT id FROM customers")).toEqual({ id: "cus_old" });
  });

  it("brings a database that is two steps behind up to date", () => {
    const path = join(useTempDir(), "behind2.db");
    databaseAt(path, 1);
    const db = open(path);
    expect(db.schemaVersion()).toBe(4);
    expect(tables(db)).toEqual(ALL_TABLES);
  });

  it("gives two handles opened one after the other the same schema", () => {
    const path = join(useTempDir(), "two.db");
    expect(tables(open(path))).toEqual(tables(open(path)));
  });
});
