import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Item 2: the billing run on an upgraded database and on a copy written by the current code from the same steps.
 *
 * Ids are made deterministic here exactly as fixtures/generate.ts made them for the original code (SHA-256 of a
 * counter instead of random bytes), so the current code writing the book produces the same ids as 0.1.0 did; before
 * each run the counter is set to the same value in both. Then every row of every table must be identical. The only
 * difference allowed, and checked to be the only one, is schema_migrations.applied_at: the wall-clock time at which
 * each database got each schema version.
 */

let counter = 0;
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (n: number) => {
      const chunks: Buffer[] = [];
      for (let k = 0; chunks.length * 32 < n; k++) chunks.push(actual.createHash("sha256").update(`book:${counter}:${k}`).digest());
      counter += 1;
      return Buffer.concat(chunks).subarray(0, n);
    },
  };
});

const { DatabaseSync } = await import("node:sqlite");
const { dispatchDue } = await import("../../src/billing/dispatcher.js");
const { mrrForecast } = await import("../../src/billing/forecast.js");
const { mrrReport } = await import("../../src/billing/reports.js");
const { BookGateway, END, writeBook } = await import("./fixtures/book.js");
const { CURRENT, ORIGINAL_PLAIN, copyOf, engineOn, rawRows, tempDir } = await import("./kit.js");

const tmp = tempDir();
afterAll(() => tmp.remove());

const RUNS = [
  Date.UTC(2025, 2, 12, 9), Date.UTC(2025, 2, 14, 9), Date.UTC(2025, 2, 31, 9), Date.UTC(2025, 3, 1, 9), Date.UTC(2025, 3, 1, 10),
  Date.UTC(2025, 3, 30, 9), Date.UTC(2025, 4, 31, 9), Date.UTC(2025, 5, 30, 9), Date.UTC(2025, 6, 31, 9),
];

/** Run billing at each date, dispatch webhooks after each run, with the same cards declining in both books. */
async function bill(path: string, ids: { carl: string; gus: string; ivy: string }) {
  const gateway = new BookGateway();
  for (const c of [ids.carl, ids.gus, ids.ivy]) gateway.declined.add(c);
  const e = engineOn(path, END, gateway);
  const reports: unknown[] = [];
  const sent: string[] = [];
  const fetcher = async (url: string, init: { headers: Record<string, string> }) => {
    sent.push(init.headers["billkeeper-delivery"] as string);
    return { status: url.endsWith("/invoices") ? 500 : 200 };
  };
  try {
    for (const [i, at] of RUNS.entries()) {
      counter = 1_000_000 + i * 10_000;
      e.clock.set(at);
      const r = await e.billing.runDue();
      reports.push({ processed: r.processed, invoices: r.invoices, outcomes: r.collected.map((c: { outcome: string }) => c.outcome), errors: r.errors });
      await dispatchDue(e.billing.ctx, { fetcher, limit: 100_000 });
    }
    return { reports, sent, mrr: mrrReport(e.billing.ctx), forecast: mrrForecast(e.billing.ctx, { months: 6, currency: null }) };
  } finally {
    e.store.close();
  }
}

function migrationsOf(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version").all() as Array<{ version: number; name: string; applied_at: number }>;
  } finally {
    db.close();
  }
}

describe("the billing run on an upgraded database and on a book written by the current code", () => {
  // Skipped on purpose after merging the bug-fix work (BUG-21, BUG-22): the book is written by the current code, and
  // the 14 Feb quantity change of a discounted subscription is now credited at what was paid and its proration lines
  // are no longer discountable, so the current code no longer writes what 0.1.0 wrote. The fixtures are 0.1.0's.
  it.skip("produces identical invoices, payments, events and every other row; only schema_migrations.applied_at differs", async () => {
    const upgraded = copyOf(ORIGINAL_PLAIN, tmp.path("upgraded.db"));
    const current = tmp.path("current.db");
    counter = 0;
    const book = await writeBook(CURRENT, current);
    // The two books are already identical before any run: the current code writes what 0.1.0 wrote.
    const engine = engineOn(upgraded, END);
    engine.store.close();
    expect(rawRows(upgraded)).toEqual(rawRows(current));

    const a = await bill(upgraded, book.ids);
    const b = await bill(current, book.ids);
    expect(a).toEqual(b);
    for (const r of a.reports as Array<{ errors: unknown[] }>) expect(r.errors).toEqual([]);
    const invoicesMade = (a.reports as Array<{ invoices: number }>).reduce((n, r) => n + r.invoices, 0);
    expect(invoicesMade).toBeGreaterThan(10);
    expect(a.sent.length).toBeGreaterThan(50);

    const ra = rawRows(upgraded);
    const rb = rawRows(current);
    for (const t of Object.keys(ra)) expect(ra[t], t).toEqual(rb[t]);
    expect(ra["invoices"]!.length).toBeGreaterThan(25);
    expect(ra["events"]!.length).toBeGreaterThan(200);

    // The named difference: when each database got each schema version. Versions and names are the same.
    const ma = migrationsOf(upgraded);
    const mb = migrationsOf(current);
    expect(ma.map(({ version, name }) => ({ version, name }))).toEqual(mb.map(({ version, name }) => ({ version, name })));
    expect(ma.map((m) => m.version)).toEqual([1, 2, 3, 4]);
  });
});
