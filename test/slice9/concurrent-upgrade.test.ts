import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { ORIGINAL, copyOf, rawRows, runScript, tempDir } from "./kit.js";

/**
 * Item 4: two processes open (and so upgrade) the same original database at the same moment. Exactly one does the
 * upgrade; the other waits for the write lock or finds the work done, and opens normally. No migration runs twice
 * (schema_migrations has one row per version), and every row is intact.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());

interface Done {
  report: { from: number; to: number; applied: Array<{ version: number }>; lockMs: number };
  ms: number;
}

function doneOf(out: string): Done {
  const line = out.split("\n").find((l) => l.startsWith("done "));
  if (!line) throw new Error(`no result: ${out}`);
  return JSON.parse(line.slice(5)) as Done;
}

function versionRows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT version, COUNT(*) AS n FROM schema_migrations GROUP BY version ORDER BY version").all();
  } finally {
    db.close();
  }
}

describe("two processes upgrading the same file at once", () => {
  for (let round = 0; round < 8; round++) {
    const slowFirst = round % 2 === 1;
    it(`round ${round}${slowFirst ? " (the first upgrade holds the lock for about a second)" : ""}: one upgrades, the other opens without redoing it`, async () => {
      const path = copyOf(ORIGINAL, tmp.path(`race-${round}.db`));
      const before = rawRows(path);
      const a = runScript("open.ts", slowFirst ? [path, "--slow", "300000"] : [path]);
      const b = runScript("open.ts", [path]);
      const [ca, cb] = await Promise.all([a.exited, b.exited]);
      expect([ca, cb], `${a.out()}${a.err()}\n${b.out()}${b.err()}`).toEqual([0, 0]);
      const reports = [doneOf(a.out()), doneOf(b.out())];
      expect(reports.filter((r) => r.report.applied.length === 1)).toHaveLength(1);
      const idle = reports.find((r) => r.report.applied.length === 0)!;
      expect(idle.report.to).toBe(4);
      expect(versionRows(path)).toEqual([{ version: 1, n: 1 }, { version: 2, n: 1 }, { version: 3, n: 1 }, { version: 4, n: 1 }]);
      expect(rawRows(path)).toEqual(before);
    }, 20_000);
  }

  it("a process that opens the file while another holds it mid-upgrade waits, then finds nothing to do (it used to fail with 'table scheduled_changes already exists')", async () => {
    const path = copyOf(ORIGINAL, tmp.path("held.db"));
    const before = rawRows(path);
    const other = runScript("lock-and-migrate.ts", [path, "400"]);
    await other.waitFor("locked");
    // Read before the other commits (version 3, an upgrade is pending); the write lock is taken only after that.
    const started = Date.now();
    const store = Store.open(path, { busyTimeoutMs: 10_000 });
    try {
      expect(Date.now() - started).toBeGreaterThanOrEqual(200);
      expect(store.db.migration).toMatchObject({ from: 4, to: 4, applied: [] });
      expect(store.db.schemaVersion()).toBe(4);
    } finally {
      store.close();
    }
    await other.waitFor("committed");
    expect(await other.exited).toBe(0);
    expect(versionRows(path)).toEqual([{ version: 1, n: 1 }, { version: 2, n: 1 }, { version: 3, n: 1 }, { version: 4, n: 1 }]);
    expect(rawRows(path)).toEqual(before);
  }, 20_000);
});
