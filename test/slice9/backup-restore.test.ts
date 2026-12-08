import { copyFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { BusyError } from "../../src/util/errors.js";
import { ORIGINAL, cli, copyOf, rawRows, schemaOf, tempDir, versionsOf } from "./kit.js";

/**
 * Item 6: back up before the upgrade, upgrade, restore the backup, and check that the restored file is the old
 * database (old schema, same rows) and upgrades again to exactly the same result. All through the command line, as an
 * operator would do it (docs/upgrading.md).
 */

const tmp = tempDir();
afterAll(() => tmp.remove());

function restore(backup: string, db: string): void {
  // With every process on the database stopped: replace the file, and drop the WAL and shared-memory files beside it.
  for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
  copyFileSync(backup, db);
}

describe("backup, upgrade, restore, upgrade again", () => {
  it("the backup is taken as it is (it does not upgrade first), restores to the old schema and upgrades to the same result", async () => {
    const db = copyOf(ORIGINAL, tmp.path("live.db"));
    const backup = tmp.path("before-upgrade.db");
    const env = { BILLKEEPER_DB: db };
    const oldRows = rawRows(db);
    const oldSchema = schemaOf(db);

    const b = await cli(["backup", backup], env);
    expect(b).toMatchObject({ code: 0, out: `wrote ${backup}\n` });
    // Taking the backup upgraded nothing: neither the live file nor the copy.
    expect(versionsOf(db).map((v) => v.version)).toEqual([1, 2, 3]);
    expect(versionsOf(backup).map((v) => v.version)).toEqual([1, 2, 3]);
    expect(rawRows(backup)).toEqual(oldRows);

    const up = await cli(["migrate"], env);
    expect(up.code).toBe(0);
    expect(up.out).toMatch(/^upgraded from schema version 3 to 4: applied 4 \(scheduled subscription changes\) in \d+ ms\n$/);
    const firstUpgrade = { rows: rawRows(db), schema: schemaOf(db), versions: versionsOf(db) };

    restore(backup, db);
    const status = await cli(["migrate", "--status"], env);
    expect(status).toEqual({ code: 2, out: "schema version 3; this build knows up to 4\npending: 4 (scheduled subscription changes); run billkeeper migrate to apply (back up first: billkeeper backup <file>)\n", err: "" });
    expect(rawRows(db)).toEqual(oldRows);
    expect(schemaOf(db)).toEqual(oldSchema);
    const integrity = new DatabaseSync(db, { readOnly: true });
    expect(integrity.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    integrity.close();

    expect((await cli(["migrate"], env)).code).toBe(0);
    expect({ rows: rawRows(db), schema: schemaOf(db), versions: versionsOf(db) }).toEqual(firstUpgrade);
    // verify finds exactly the damage 0.1.0 left in this book (one charge recorded twice), nothing from the upgrade.
    const v = await cli(["verify", "--json"], env);
    expect(JSON.parse(v.out).findings.map((f: { check: string }) => f.check)).toEqual(["duplicate-payment"]);
  });

  it("a backup of an upgraded database restores to the upgraded schema", async () => {
    const db = copyOf(ORIGINAL, tmp.path("live2.db"));
    expect((await cli(["migrate"], { BILLKEEPER_DB: db })).code).toBe(0);
    const backup = tmp.path("after-upgrade.db");
    expect((await cli(["backup", backup], { BILLKEEPER_DB: db })).code).toBe(0);
    expect(versionsOf(backup).map((v) => v.version)).toEqual([1, 2, 3, 4]);
    expect(rawRows(backup)).toEqual(rawRows(db));
  });

  it("a restored backup opened while another process holds it: a clean busy error (it used to be a raw 'database is locked')", async () => {
    const db = copyOf(ORIGINAL, tmp.path("live3.db"));
    const backup = tmp.path("rollback-journal.db");
    expect((await cli(["backup", backup], { BILLKEEPER_DB: db })).code).toBe(0);
    // A backup is written in rollback-journal mode; the first open switches it to WAL, which needs the file to itself.
    const check = new DatabaseSync(backup, { readOnly: true });
    expect(check.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    check.close();
    const holder = new DatabaseSync(backup);
    holder.exec("BEGIN IMMEDIATE");
    try {
      let error: unknown;
      try {
        Store.open(backup, { busyTimeoutMs: 100 });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(BusyError);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    const store = Store.open(backup);
    expect(store.db.schemaVersion()).toBe(4);
    store.close();
  });

  it("backup and migrate refuse a path where there is no database, instead of creating an empty one", async () => {
    const missing = tmp.path("missing.db");
    for (const args of [["backup", tmp.path("x.db")], ["migrate"], ["migrate", "--status"]]) {
      const r = await cli(args, { BILLKEEPER_DB: missing });
      expect(r).toEqual({ code: 1, out: "", err: `error: there is no database at ${missing}\n` });
    }
  });
});
