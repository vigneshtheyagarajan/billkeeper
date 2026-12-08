/**
 * Slice 8, item 7: the command line and the API report the same data.
 *
 * No CLI command has a JSON output: every command prints text (tables, "key: value" lines, or the invoice text). So
 * each text output is read back into data and compared with the matching API route's JSON, on the same database
 * file, at the same moment (the API's clock and the CLI's faked `Date` agree):
 *
 *   overview -> /v1/reports/overview      mrr -> /v1/reports/mrr            aging -> /v1/reports/aging
 *   revenue -> /v1/reports/revenue        invoices -> /v1/invoices          invoice -> /v1/invoices/:id/render
 *   customers -> /v1/customers            events -> /v1/events              verify -> /v1/reports/integrity
 *   migrate -> /metrics (billkeeper_schema_version)
 * `run`, `backup` and `serve` have no read counterpart. The known differences are not repeated here: BUG-52 (dates),
 * BUG-54 (the CLI stops at 200 rows).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { formatAmount } from "../../src/core/money.js";
import { makeBilling } from "../helpers/index.js";
import { type CliWorld, buildCliWorld, runCli } from "./cli.s8.js";
import { startApi } from "./http.s8.js";

vi.mock("../../src/util/ids.js", async (importOriginal) => (await import("../helpers/sequentialIds.js")).sequentialIds(await importOriginal()));

const NOW = "2026-03-31T12:00:00Z";
let dir: string;
let db: string;
let world: CliWorld;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "billkeeper-cli-api-"));
  db = join(dir, "world.db");
  world = await buildCliWorld(db);
  return () => rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

async function both(argv: string[], path: string) {
  const t = makeBilling({ dbPath: db, start: NOW });
  try {
    const api = await startApi(t);
    const reply = await api.req("GET", path);
    const json = reply.body;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(NOW) });
    const r = await runCli(argv, { BILLKEEPER_DB: db });
    vi.useRealTimers();
    expect(r.code).toBe(0);
    return { text: r.out, json, apiText: reply.text };
  } finally {
    t.close();
  }
}

/** A table printed by the CLI, as rows of cells (columns are separated by two or more spaces). */
const table = (text: string) => text.trimEnd().split("\n").map((l) => l.split(/ {2,}/));
/** "44.99 EUR, 10.00 USD" for { EUR: 4499, USD: 1000 }, "0" when empty: the CLI's way of printing money. */
const money = (m: Record<string, number>) => (Object.keys(m).length ? Object.entries(m).map(([c, v]) => `${formatAmount(v, c)} ${c}`).join(", ") : "0");

describe("each CLI output carries the same data as its API route", () => {
  it("overview", async () => {
    const { text, json } = await both(["overview"], "/v1/reports/overview");
    const lines = text.trimEnd().split("\n");
    const rows = table(lines.slice(0, -2).join("\n")).slice(1);
    expect(Object.fromEntries(rows.map(([s, n]) => [s, Number(n)]))).toEqual(json.subscriptionsByStatus);
    expect(lines.at(-2)).toBe(`MRR: ${money(json.mrr)}`);
    expect(lines.at(-1)).toBe(`open invoices: ${json.openInvoices}`);
  });

  it("mrr", async () => {
    const { text, json } = await both(["mrr"], "/v1/reports/mrr");
    const lines = text.trimEnd().split("\n");
    const rows = table(lines.slice(0, -1).join("\n")).slice(1);
    expect(rows).toEqual(json.byPlan.map((p: { name: string; subscriptions: number; mrr: number; currency: string }) => [p.name, String(p.subscriptions), `${formatAmount(p.mrr, p.currency)} ${p.currency}`]));
    expect(lines.at(-1)).toBe(`total MRR: ${money(json.mrr)}   ARR: ${money(json.arr)}`);
  });

  it("aging", async () => {
    const { text, json } = await both(["aging"], "/v1/reports/aging");
    expect(table(text).slice(1)).toEqual(json.buckets.map((b: { label: string; invoices: number; amount: Record<string, number> }) => [b.label, String(b.invoices), money(b.amount)]));
  });

  it("revenue, for the same range", async () => {
    const { text, json } = await both(["revenue", "--from", "2026-03-01T00:00:00Z", "--to", "2026-04-01T00:00:00Z"], "/v1/reports/revenue?from=2026-03-01T00:00:00Z&to=2026-04-01T00:00:00Z");
    expect(text).toBe([`invoices: ${json.invoices}`, `invoiced: ${money(json.invoiced)}`, `collected: ${money(json.collected)}`, `refunded: ${money(json.refunded)}`, `tax: ${money(json.tax)}`, `discounts: ${money(json.discounts)}`, ""].join("\n"));
    expect(json.invoices).toBe(4);
  });

  it("revenue without dates, for the same default range (the last 31 days up to now)", async () => {
    const { text, json } = await both(["revenue"], "/v1/reports/revenue");
    expect(text.split("\n")[1]).toBe(`invoiced: ${money(json.invoiced)}`);
  });

  it("invoices, and invoices --status", async () => {
    for (const [argv, path] of [[["invoices"], "/v1/invoices?limit=200"], [["invoices", "--status", "open"], "/v1/invoices?status=open&limit=200"]] as const) {
      const { text, json } = await both([...argv], path);
      expect(table(text).slice(1)).toEqual(
        json.items.map((i: { number: string; status: string; customerId: string; total: number; currency: string; amountDue: number; amountPaid: number }) => [i.number, i.status, i.customerId, `${formatAmount(i.total, i.currency)} ${i.currency}`, formatAmount(i.amountDue - i.amountPaid, i.currency)]),
      );
    }
  });

  it("invoice <number>: the same text as /render?format=text", async () => {
    const t = makeBilling({ dbPath: db, start: NOW });
    let rendered: string;
    try {
      const api = await startApi(t);
      rendered = (await api.req("GET", `/v1/invoices/${world.openInvoice}/render?format=text`)).text;
    } finally {
      t.close();
    }
    expect((await runCli(["invoice", "INV-2026-000003"], { BILLKEEPER_DB: db })).out).toBe(`${rendered}\n`);
  });

  it("customers", async () => {
    const { text, json } = await both(["customers"], "/v1/customers?limit=200");
    expect(table(text).slice(1)).toEqual(json.items.map((c: { id: string; email: string; name: string; currency: string | null; balance: number }) => [c.id, c.email, c.name, c.currency ? formatAmount(c.balance, c.currency) : "-"]));
  });

  it("events, and events --after", async () => {
    for (const [argv, path] of [[["events"], "/v1/events?limit=200"], [["events", "--after", "25"], "/v1/events?after=25&limit=200"]] as const) {
      const { text, json } = await both([...argv], path);
      const lines = text.trimEnd().split("\n").map((l) => l.trim().split(/ {2,}/));
      expect(lines).toEqual(json.items.map((e: { seq: number; createdAt: number; type: string; subject: string }) => [String(e.seq), new Date(e.createdAt).toISOString(), e.type, e.subject]));
    }
  });

  it("verify", async () => {
    const { text, json } = await both(["verify"], "/v1/reports/integrity");
    const c = json.checked;
    expect(text).toBe(`checked ${c.customers} customers, ${c.invoices} invoices, ${c.subscriptions} subscriptions, ${c.payments} payments\n${json.ok ? "OK" : "PROBLEMS FOUND"}\n`);
    expect(json.findings).toEqual([]);
  });

  it("migrate and the schema version in /metrics", async () => {
    const { text, apiText } = await both(["migrate"], "/metrics");
    const version = /^billkeeper_schema_version (\d+)$/m.exec(apiText)?.[1];
    expect(text).toBe(`schema version ${version}: already up to date, nothing to do\n`);
  });
});
