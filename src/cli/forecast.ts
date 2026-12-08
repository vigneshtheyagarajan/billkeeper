import { mrrForecast, parseForecastQuery } from "../billing/forecast.js";
import type { Billing } from "../billing/engine.js";
import type { MrrForecast } from "../core/forecast.js";
import { formatAmount } from "../core/money.js";
import { isBillingError } from "../util/errors.js";

/**
 * `billkeeper forecast [--months N] [--currency XXX] [--json]`: the MRR forecast (docs/mrr-forecast.md). It calls the
 * same function as GET /v1/reports/mrr-forecast; with --json it prints the same JSON. Read-only.
 * Exit codes: 0 done, 1 bad usage or invalid input, 5 anything else.
 */

export const FORECAST_HELP = `  forecast [--months N] [--currency XXX] [--json]
                              MRR on the first of each of the next N months (1-24, default 12), with the movements
`;

const FLAGS: Record<string, string> = { "--months": "months", "--currency": "currency" };

export function runForecastCommand(billing: Billing, args: readonly string[], out: (s: string) => void, err: (s: string) => void): number {
  const json = args.includes("--json");
  try {
    const values = new Map<string, string>();
    const names: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i] as string;
      if (a === "--json") continue;
      const name = FLAGS[a];
      if (name === undefined) throw new Usage(a.startsWith("--") ? `unknown option ${a}` : `unexpected argument ${a}`);
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Usage(`${a} needs a value`);
      names.push(name);
      values.set(name, v);
      i++;
    }
    const forecast = mrrForecast(billing.ctx, parseForecastQuery((n) => values.get(n) ?? null, names));
    out(json ? JSON.stringify(forecast, null, 2) : render(forecast));
    return 0;
  } catch (e) {
    if (e instanceof Usage) {
      err(json ? JSON.stringify({ error: { code: "usage", message: e.message } }) : `error: ${e.message}\nusage: billkeeper${FORECAST_HELP.trimEnd()}`);
      return 1;
    }
    if (isBillingError(e)) {
      const body = e.toJSON().error;
      err(json ? JSON.stringify({ error: body }) : `error: ${body.code}: ${body.message}`);
      return e.code === "validation_failed" ? 1 : 5;
    }
    err(json ? JSON.stringify({ error: { code: "internal_error", message: e instanceof Error ? e.message : String(e) } }) : `error: ${e instanceof Error ? e.message : String(e)}`);
    return 5;
  }
}

class Usage extends Error {}

function signed(v: number, currency: string): string {
  if (v === 0) return "0";
  return (v > 0 ? "+" : "-") + formatAmount(Math.abs(v), currency);
}

export function render(f: MrrForecast): string {
  const head = [
    `MRR forecast as of ${new Date(f.asOf).toISOString()}, ${f.months} month${f.months > 1 ? "s" : ""} ahead (each row as of 00:00 UTC on the 1st)`,
    "assumes: new charges are paid, invoices already failing keep failing, nothing new is scheduled (docs/mrr-forecast.md)",
  ];
  if (f.currencies.length === 0) return [...head, "", "nothing is billed yet: no MRR to forecast"].join("\n");
  const blocks = f.currencies.map((c) => {
    const money = (v: number): string => formatAmount(v, c.currency);
    const rows = [
      ["month", "opening", "new", "expansion", "contraction", "churn", "closing", "at risk", "subs"],
      ...c.months.map((m) => [m.month, money(m.opening), signed(m.new, c.currency), signed(m.expansion, c.currency), signed(m.contraction, c.currency), signed(m.churn, c.currency), money(m.closing), money(m.atRisk), String(m.subscriptions)]),
    ];
    return `${c.currency}: now ${money(c.opening)} from ${c.subscriptions} subscription${c.subscriptions === 1 ? "" : "s"}\n${table(rows)}`;
  });
  return [...head, "", blocks.join("\n\n")].join("\n");
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length))) ?? [];
  // Numbers right-aligned, the month left-aligned.
  return rows.map((r) => r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c] ?? 0) : cell.padStart(widths[c] ?? 0))).join("  ").trimEnd()).join("\n");
}
