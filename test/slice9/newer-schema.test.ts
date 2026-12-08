import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { SchemaTooNewError } from "../../src/util/errors.js";
import { ORIGINAL, cli, copyOf, rawRows, schemaOf, tempDir } from "./kit.js";

/**
 * Item 5: a database written by a newer Billkeeper (its schema has a migration this build does not know).
 *
 * Decision (docs/upgrading.md, "A database from a newer version"): this build refuses to open it, before writing
 * anything, with a message that says what was found, what this build knows, and what to do: run the newer version, or
 * restore the backup taken before it upgraded the database. It does not try to run against an unknown schema (it
 * could misread or damage what the newer version wrote), and it cannot undo the newer migrations. Two things still
 * work on such a file: `billkeeper backup` (a copy, as it is) and reading the version (`Store.open(path,
 * { migrate: false })`, which a library user can call to decide). `billkeeper migrate --status` reports it as an error.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());

/** An upgraded book, then "upgraded" by an imaginary version 5: a new table and its version row. */
function fromTheFuture(name: string): string {
  const path = copyOf(ORIGINAL, tmp.path(name));
  Store.open(path).close();
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE invoice_attachments (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (5, 'invoice attachments', ?)").run(Date.UTC(2027, 0, 1));
  db.close();
  return path;
}

const MESSAGE = "this database is at schema version 5, written by a newer Billkeeper; this build knows schema versions up to 4 and will not open it. Run the newer version, or restore the backup taken before it upgraded the database (docs/upgrading.md)";

describe("a database written by a newer version", () => {
  it("is refused when opened, with a message that says what to do, and nothing in it changes", () => {
    const path = fromTheFuture("newer.db");
    const rows = rawRows(path);
    const schema = schemaOf(path);
    let error: unknown;
    try {
      Store.open(path);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SchemaTooNewError);
    expect((error as SchemaTooNewError).message).toBe(MESSAGE);
    expect((error as SchemaTooNewError).code).toBe("schema_too_new");
    expect((error as SchemaTooNewError).details).toEqual({ found: 5, known: 4 });
    expect(rawRows(path)).toEqual(rows);
    expect(schemaOf(path)).toEqual(schema);
  });

  it("a tool can still read where it stands without opening it for work", () => {
    const path = fromTheFuture("status.db");
    const store = Store.open(path, { migrate: false });
    try {
      expect(store.db.migrationStatus()).toEqual({ current: 5, latest: 4, pending: [], newer: true });
      expect(store.db.migration).toBeNull();
    } finally {
      store.close();
    }
  });

  it("every command refuses it with that message (text or JSON) and exit code 1; backup still copies it as it is", async () => {
    const path = fromTheFuture("cli.db");
    for (const args of [["mrr"], ["run"], ["verify"], ["migrate"], ["migrate", "--status"], ["serve"]]) {
      const r = await cli(args, { BILLKEEPER_DB: path, BILLKEEPER_API_KEY: "newer-schema-key-0123456789" });
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toBe(`error: schema_too_new: ${MESSAGE}\n`);
    }
    const j = await cli(["mrr", "--json"], { BILLKEEPER_DB: path });
    expect(JSON.parse(j.err)).toEqual({ error: { code: "schema_too_new", message: MESSAGE } });
    const backup = tmp.path("newer-backup.db");
    const b = await cli(["backup", backup], { BILLKEEPER_DB: path });
    expect(b.code).toBe(0);
    expect(new DatabaseSync(backup, { readOnly: true }).prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: 5 });
  });
});
