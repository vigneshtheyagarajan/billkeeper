import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { amounts, checkCalculations } from "./arithmetic.js";
import { ROOT, between, codeBlocks, prose, read } from "./kit.js";

/**
 * Item 6: docs/guide-forecast.md. Its forecast is the pinned output of examples/forecast.ts; the hand calculation,
 * added up per row and movement, gives exactly that forecast; every calculation written out is right.
 */

const doc = read("docs/guide-forecast.md");
const output = readFileSync(join(ROOT, "test/slice10/expected/forecast.txt"), "utf8");
const num = (cell: string) => (cell === "0" ? 0 : Math.round(Number(cell.replace(/[,+]/g, "").replace("−", "-")) * 100));

/** The forecast table of the output: month -> the eight numbers. */
function forecastRows(): Map<string, Record<string, number>> {
  const rows = new Map<string, Record<string, number>>();
  for (const l of output.split("\n")) {
    const m = /^(\d{4}-\d{2})\s+(.*)$/.exec(l);
    if (!m) continue;
    const [opening, n, expansion, contraction, churn, closing, atRisk, subs] = (m[2] as string).trim().split(/\s+/) as string[];
    rows.set(m[1] as string, { opening: num(opening!), new: num(n!), expansion: num(expansion!), contraction: num(contraction!), churn: num(churn!), closing: num(closing!), atRisk: num(atRisk!), subs: Number(subs) });
  }
  return rows;
}

describe("the forecast guide", () => {
  it("shows the real output of the example", () => {
    const block = codeBlocks("docs/guide-forecast.md", between(doc, "<!-- output:forecast:start -->", "<!-- output:forecast:end -->"))[0]!;
    expect(`${block.content}\n`).toBe(output);
  });

  it("the hand calculation, added up per row and movement, is exactly the forecast", () => {
    const forecast = forecastRows();
    expect([...forecast.keys()]).toEqual(["2025-05", "2025-06", "2025-07", "2025-08"]);
    const byHand = new Map<string, Record<string, number>>();
    for (const l of doc.split("\n")) {
      const cells = l.startsWith("| 20") ? l.slice(1, -1).split(" | ").map((c) => c.trim()) : null;
      if (!cells) continue;
      const [row, movement, , , , amount] = cells as [string, string, string, string, string, string];
      const sums = byHand.get(row) ?? { new: 0, expansion: 0, contraction: 0, churn: 0 };
      if (movement !== "none") sums[movement] = (sums[movement] ?? 0) + num(amount);
      byHand.set(row, sums);
    }
    expect([...byHand.keys()]).toEqual([...forecast.keys()]);
    let opening = 17500;
    for (const [month, f] of forecast) {
      const h = byHand.get(month)!;
      expect({ month, ...h }).toEqual({ month, new: f.new, expansion: f.expansion, contraction: f.contraction, churn: f.churn });
      expect(f.opening).toBe(opening);
      expect(f.closing).toBe(opening + h.new! + h.expansion! + h.contraction! + h.churn!);
      opening = f.closing!;
    }
    // The closing line written for each row says the forecast's closing.
    for (const [month, f] of forecast) {
      const line = doc.split("\n").find((l) => l.startsWith(`- ${month}: `))!;
      const written = /= ([0-9.,]+)`/.exec(line)![1]!;
      expect(num(written), month).toBe(f.closing);
    }
  });

  it("the opening MRR by hand is the report's, and every calculation written out is right", () => {
    expect(output.split("\n")[0]).toContain('{"USD":17500} from 3 subscriptions');
    expect(doc).toContain("`60.00 + 100.00 + 15.00 = 175.00`");
    expect(checkCalculations(prose(doc), "guide-forecast.md")).toBeGreaterThanOrEqual(14);
    // Every amount in the text is in the output or the result of a calculation checked above.
    const text = prose(doc.slice(0, doc.indexOf("<!-- output:forecast:start -->")) + doc.slice(doc.indexOf("<!-- output:forecast:end -->")));
    const known = new Set([...amounts(output), ...amounts([...text.matchAll(/`[^`]*=[^`]*`/g)].map((m) => m[0]).join(" ")), "1199.99", "99.9992"]);
    expect(amounts(text).filter((a) => !known.has(a))).toEqual([]);
  });
});
