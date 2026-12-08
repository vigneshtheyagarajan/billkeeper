import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { SchemaTooNewError } from "../../src/util/errors.js";

/**
 * Mutation e1 (docs/scheduled-changes.md, "Can the tests fail?"): removing the check that refuses a newer schema
 * before the write lock is taken left every test green, because the same check runs again under the lock. What differs
 * is what happens while the newer version is writing: the refusal must not wait for its lock, and must not come out as
 * "busy" (which says "try again", when trying again can never help).
 */

const dir = mkdtempSync(join(tmpdir(), "bk-slice11-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a database from a newer version, while that version is writing to it", () => {
  it("is refused at once as schema_too_new, without waiting for the newer version's write lock", () => {
    const path = join(dir, "newer-busy.db");
    Store.open(path).close();
    const newer = new DatabaseSync(path);
    newer.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'from the future', 0)").run();
    // The newer version is in the middle of a write.
    newer.exec("BEGIN IMMEDIATE");
    try {
      const started = performance.now();
      let error: unknown;
      try {
        Store.open(path, { busyTimeoutMs: 3000 }).close();
      } catch (e) {
        error = e;
      }
      const ms = performance.now() - started;
      expect(error).toBeInstanceOf(SchemaTooNewError);
      expect((error as SchemaTooNewError).details).toEqual({ found: 99, known: 4 });
      expect(ms).toBeLessThan(1500);
    } finally {
      newer.exec("ROLLBACK");
      newer.close();
    }
  });
});
