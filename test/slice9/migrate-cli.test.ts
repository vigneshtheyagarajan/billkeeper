import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { ORIGINAL, cli, copyOf, rawRows, tempDir, versionsOf } from "./kit.js";

/**
 * Item 12: the upgrade run twice in a row, through the library and through `billkeeper migrate`. The second run does
 * nothing and says so. `billkeeper migrate --status` tells what an upgrade would apply without applying it (before
 * this slice the only way to see the schema version was `billkeeper migrate`, which upgraded the database first).
 */

const tmp = tempDir();
afterAll(() => tmp.remove());

function appliedAt(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  } finally {
    db.close();
  }
}

describe("upgrading twice", () => {
  it("through the library: the second open finds nothing to do, takes no write lock and changes nothing", () => {
    const path = copyOf(ORIGINAL, tmp.path("twice.db"));
    const first = Store.open(path);
    expect(first.db.migration).toMatchObject({ from: 3, to: 4, applied: [{ version: 4 }] });
    first.close();
    const rows = rawRows(path);
    const versions = appliedAt(path);
    const second = Store.open(path);
    expect(second.db.migration).toEqual({ from: 4, to: 4, applied: [], lockMs: 0 });
    second.close();
    expect(rawRows(path)).toEqual(rows);
    expect(appliedAt(path)).toEqual(versions);
  });

  it("through billkeeper migrate: --status first, then the upgrade, then a second run that does nothing", async () => {
    const path = copyOf(ORIGINAL, tmp.path("cli.db"));
    const env = { BILLKEEPER_DB: path };
    const status = await cli(["migrate", "--status"], env);
    expect(status).toEqual({
      code: 2,
      out: "schema version 3; this build knows up to 4\npending: 4 (scheduled subscription changes); run billkeeper migrate to apply (back up first: billkeeper backup <file>)\n",
      err: "",
    });
    const statusJson = await cli(["migrate", "--status", "--json"], env);
    expect(JSON.parse(statusJson.out)).toEqual({ current: 3, latest: 4, pending: [{ version: 4, name: "scheduled subscription changes" }], newer: false });
    expect(versionsOf(path).map((v) => v.version)).toEqual([1, 2, 3]);

    const first = await cli(["migrate"], env);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/^upgraded from schema version 3 to 4: applied 4 \(scheduled subscription changes\) in \d+ ms\n$/);
    const versions = appliedAt(path);

    const second = await cli(["migrate"], env);
    expect(second).toEqual({ code: 0, out: "schema version 4: already up to date, nothing to do\n", err: "" });
    expect(JSON.parse((await cli(["migrate", "--json"], env)).out)).toEqual({ from: 4, to: 4, applied: [], lockMs: 0 });
    expect(await cli(["migrate", "--status"], env)).toEqual({ code: 0, out: "schema version 4; this build knows up to 4\nup to date: nothing to apply\n", err: "" });
    expect(appliedAt(path)).toEqual(versions);
  });

  it("any other command that opens an older database upgrades it and says so on stderr, leaving its output as it was", async () => {
    const path = copyOf(ORIGINAL, tmp.path("note.db"));
    const r = await cli(["overview"], { BILLKEEPER_DB: path });
    expect(r.code).toBe(0);
    expect(r.err).toBe("note: upgraded the database from schema version 3 to 4 (4 scheduled subscription changes)\n");
    expect(r.out).toMatch(/^status +count\n/);
    const again = await cli(["overview"], { BILLKEEPER_DB: path });
    expect(again.err).toBe("");
    expect(again.out).toBe(r.out);
  });

  it("a wrong option is refused and applies nothing", async () => {
    const path = copyOf(ORIGINAL, tmp.path("wrong.db"));
    const r = await cli(["migrate", "--dry-run"], { BILLKEEPER_DB: path });
    expect(r).toEqual({ code: 1, out: "", err: "error: usage: billkeeper migrate [--status] [--json] (unknown: --dry-run)\n" });
    expect(versionsOf(path).map((v) => v.version)).toEqual([1, 2, 3]);
  });
});
