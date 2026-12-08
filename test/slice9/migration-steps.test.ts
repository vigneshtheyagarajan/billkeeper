import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../../src/storage/migrations.js";
import { Store } from "../../src/storage/store.js";
import { MigrationError } from "../../src/util/errors.js";
import { ORIGINAL, copyOf, rawRows, schemaOf, tempDir } from "./kit.js";

/**
 * Item 7: every migration step is transactional. For each step, a database at the version before it is opened with a
 * copy of the migrations in which that step fails after doing its own work (its last statement touches a table that
 * does not exist). Nothing of the step may stay behind, nor of the steps after it, the rows are untouched, and the
 * error names the step. Then the real migrations upgrade the same file normally.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());

/** A database at schema version `v`: the book from the original code for 3, otherwise made by the first v steps. */
function atVersion(v: number, name: string): string {
  const path = tmp.path(name);
  if (v === 3) return copyOf(ORIGINAL, path);
  Store.open(path, { migrations: MIGRATIONS.slice(0, v) }).close();
  if (v >= 1) {
    // A row in a table of step 1, so "the rows are untouched" means something.
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO customers (id, email_key, deleted, created_at, data) VALUES ('cus_step000000000001', 'a@example.com', 0, 1, '{}')").run();
    db.close();
  }
  return path;
}

function broken(step: number) {
  return MIGRATIONS.map((m) => (m.version === step ? { ...m, sql: `${m.sql}\n; INSERT INTO no_such_table_in_step_${step} VALUES (1);` } : m));
}

function versionOf(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'schema_migrations'").get();
    return has ? Number((db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null }).v ?? 0) : 0;
  } finally {
    db.close();
  }
}

describe("each migration step rolls back whole when it fails", () => {
  for (const m of MIGRATIONS) {
    it(`step ${m.version} (${m.name}) fails: nothing of it, nor of any later step, stays; the error names it`, () => {
      const from = m.version - 1;
      const path = atVersion(from, `step-${m.version}.db`);
      const schema = schemaOf(path);
      const rows = from >= 1 ? rawRows(path, from >= 3 ? undefined : ["customers"]) : null;
      let error: unknown;
      try {
        Store.open(path, { migrations: broken(m.version) });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).message).toBe(
        `migration ${m.version} (${m.name}) failed: no such table: no_such_table_in_step_${m.version}. Nothing was changed: the database is still at schema version ${from}`,
      );
      expect((error as MigrationError).details).toEqual({ version: m.version, name: m.name, from });
      expect(versionOf(path)).toBe(from);
      expect(schemaOf(path)).toEqual(schema);
      if (rows) expect(rawRows(path, from >= 3 ? undefined : ["customers"])).toEqual(rows);
      // The real migrations then upgrade it fully.
      const store = Store.open(path);
      expect(store.db.schemaVersion()).toBe(MIGRATIONS.length);
      store.close();
    });
  }

  it("a step that fails for a real reason (a table in its way) names itself and leaves the database as it was", () => {
    const path = copyOf(ORIGINAL, tmp.path("in-the-way.db"));
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE scheduled_changes (note TEXT)");
    db.close();
    const schema = schemaOf(path);
    expect(() => Store.open(path)).toThrow("migration 4 (scheduled subscription changes) failed: table scheduled_changes already exists. Nothing was changed: the database is still at schema version 3");
    expect(schemaOf(path)).toEqual(schema);
    expect(versionOf(path)).toBe(3);
  });

  it("a failure in a later step also rolls back the earlier steps of the same upgrade (a new database stays empty)", () => {
    const path = tmp.path("fresh.db");
    expect(() => Store.open(path, { migrations: broken(3) })).toThrow(/^migration 3 \(events, webhooks and settings\) failed: .* still at schema version 0$/);
    expect(schemaOf(path)).toEqual([]);
  });
});
