import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prorate } from "../../src/core/proration.js";
import { money } from "../../src/core/money.js";
import { amounts, checkCalculations } from "./arithmetic.js";
import { ROOT, between, codeBlocks, prose, read } from "./kit.js";

/**
 * Item 5: docs/guide-scheduled-changes.md. Its output section is the pinned output of examples/scheduled-changes.ts
 * (test/slice10/examples.test.ts runs the example and compares), every amount in its text appears in that output,
 * and every calculation it writes out is right.
 */

const doc = read("docs/guide-scheduled-changes.md");
const output = readFileSync(join(ROOT, "test/slice10/expected/scheduled-changes.txt"), "utf8");

describe("the scheduled-changes guide", () => {
  it("shows the real output of the example", () => {
    const block = codeBlocks("docs/guide-scheduled-changes.md", between(doc, "<!-- output:scheduled-changes:start -->", "<!-- output:scheduled-changes:end -->"))[0]!;
    expect(block.lang).toBe("text");
    expect(`${block.content}\n`).toBe(output);
  });

  it("every amount in the text is one the example really produced", () => {
    const text = prose(doc.slice(0, doc.indexOf("<!-- output:scheduled-changes:start -->")));
    const produced = new Set(amounts(output));
    const written = amounts(text);
    expect(written.length).toBeGreaterThan(25);
    expect(written.filter((a) => !produced.has(a))).toEqual([]);
  });

  it("every calculation written out is right", () => {
    expect(checkCalculations(prose(doc), "guide-scheduled-changes.md")).toBeGreaterThanOrEqual(15);
  });

  it("the four cases are there, and proration is by the millisecond, rounded once per line, half up", () => {
    for (const h of ["## 1. An upgrade in the middle of the period", "## 2. A downgrade at the period end", "## 3. Cancelling at the period end", "## 4. A scheduled change that is replaced"]) expect(doc).toContain(h);
    const start = Date.UTC(2025, 3, 1, 9);
    const end = Date.UTC(2025, 4, 1, 9);
    const at = (h: number) => prorate({ oldAmount: money(6000, "USD"), newAmount: money(10000, "USD"), periodStart: start, periodEnd: end, at: Date.UTC(2025, 3, 16, h), behavior: "create_prorations" });
    expect([at(9).credit.amount, at(9).charge.amount]).toEqual([3000, 5000]);
    // 12 hours later: 14.5 of 30 days left. 6000 × 14.5/30 = 2900; 10000 × 14.5/30 = 4833.33 -> 4833.
    expect([at(21).credit.amount, at(21).charge.amount]).toEqual([2900, 4833]);
  });
});
