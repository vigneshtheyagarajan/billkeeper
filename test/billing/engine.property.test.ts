/**
 * Long random sequences of engine calls, with the billing run between them. After every step:
 *   - verifyIntegrity is clean and the books balance (test/helpers/books.ts): every gateway charge and refund is
 *     recorded exactly once, payments add up to what invoices say was paid, every ledger entry is explained;
 *   - no call fails with anything but a deliberate BillingError (a refused operation is fine, a crash is not);
 *   - the billing run reports no errors.
 * A "preview" step moves the clock to a subscription's renewal, asks for previewNextInvoice, runs billing, and requires
 * the real renewal invoice to equal the preview line for line.
 *
 * Known bugs that would stop the sequence without telling anything new are steered around, with a comment where:
 *   BUG-23 (pausing a past-due subscription can stall the run) and BUG-28 (preview of a subscription set to cancel).
 * BUG-6, BUG-21/22/25/26/27/29/30 give wrong amounts but keep the books consistent, so they stay in.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { isBillingError } from "../../src/util/errors.js";
import { opArb, step, world } from "../helpers/engineOps.js";
import { expectBooksBalance } from "../helpers/index.js";


// Sequential ids, so that a fast-check seed replays exactly the same sequence (see test/helpers/sequentialIds.ts).
vi.mock("../../src/util/ids.js", async (importOriginal) => (await import("../helpers/sequentialIds.js")).sequentialIds(await importOriginal()));

/** Counts across all runs, to prove the generator reaches every kind of step. */
const stats: Record<string, { ok: number; refused: number }> = {};
let previewsCompared = 0;
const count = (name: string, ok: boolean) => {
  const s = (stats[name] ??= { ok: 0, refused: 0 });
  if (ok) s.ok += 1;
  else s.refused += 1;
};

const PARTS = [1, 2, 3, 4, 5, 6, 7, 8];
const RUNS_PER_PART = Number(process.env.FC_RUNS ?? 300) >= 1000 ? 75 : 25;

// The last test checks what the parts above reached, so the order stays fixed even in a shuffled run.
describe("random engine sequences", { shuffle: false }, () => {
  // Split into parts with their own seeds so that no single test takes more than about a second (slice 6 rule).
  for (const part of PARTS) {
    it(`keep the books balanced after every step, and previews match the real invoices (part ${part})`, async () => {
      const base = fc.readConfigureGlobal().seed;
      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { minLength: 10, maxLength: 60 }), async (ops) => {
          const { t, plans } = await world();
          try {
            for (const o of ops) {
              try {
                await step(t, plans, o, () => (previewsCompared += 1));
                count(o.op, true);
              } catch (e) {
                if (!isBillingError(e)) throw e; // a crash, not a refusal
                count(o.op, false);
              }
              expectBooksBalance(t);
            }
          } finally {
            t.close();
          }
        }),
        { numRuns: RUNS_PER_PART, ...(base === undefined ? {} : { seed: base + part }) },
      );
    });
  }

  it("reached every kind of step and compared previews", () => {
    if (process.env.ENGINE_STATS) console.log(JSON.stringify({ stats, previewsCompared }));
    for (const name of ["customer", "subscribe", "change", "cancel", "undoCancel", "pause", "resume", "usage", "advance", "card", "payManually", "refund", "credit", "void"]) {
      expect(stats[name]?.ok ?? 0, `successful "${name}" steps`).toBeGreaterThan(0);
    }
    expect(previewsCompared).toBeGreaterThan(10);
  });
});
