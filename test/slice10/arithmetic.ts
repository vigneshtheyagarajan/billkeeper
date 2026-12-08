import { expect } from "vitest";

/**
 * Calculations written in a guide inside backticks, like `4 × 15.00 × 15/30 = 30.00` or `60.00 + 20.00 = 80.00`:
 * evaluate the left side (×, ÷, /, +, − and parentheses on plain decimal numbers) and compare with the right side,
 * rounded to the cent. Returns how many were checked.
 */
export function checkCalculations(text: string, where: string): number {
  let n = 0;
  for (const [, expr] of text.matchAll(/`([^`]*=[^`]*)`/g)) {
    const [lhs, rhs] = (expr as string).split("=").map((s) => s.trim()) as [string, string];
    if (!/^[0-9.,\s×÷/+\-−()]+$/.test(lhs) || !/^[+\-−]?[0-9.,]+$/.test(rhs)) continue;
    const js = lhs.replace(/,/g, "").replace(/×/g, "*").replace(/÷/g, "/").replace(/−/g, "-");
    const value = Function(`"use strict"; return (${js});`)() as number;
    const want = Number(rhs.replace(/,/g, "").replace(/−/g, "-"));
    expect(Math.round(value * 100) / 100, `${where}: ${expr}`).toBeCloseTo(want, 2);
    n += 1;
  }
  return n;
}

/** The money amounts written in a text (12.50, 1,199.99, -21.00), without their sign. */
export function amounts(text: string): string[] {
  return [...text.matchAll(/(?<![\d.])(\d{1,3}(?:,\d{3})*|\d+)\.\d{2}(?![\d.])/g)].map((m) => m[0].replace(/,/g, ""));
}
