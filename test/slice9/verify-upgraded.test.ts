import { afterAll, describe, expect, it } from "vitest";
import { mrrForecast } from "../../src/billing/forecast.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { mrrReport, overview } from "../../src/billing/reports.js";
import { BookGateway, END } from "./fixtures/book.js";
import { ORIGINAL, ORIGINAL_PLAIN, cli, copyOf, engineOn, tempDir } from "./kit.js";

/**
 * Item 10: `verify`, the MRR report and the MRR forecast on upgraded databases. Old rows lack newer fields (no
 * scheduled changes, no payloadVersion, no scheduledChangeId on invoice lines, due times computed by 0.1.0); none of
 * the newer checks may complain about that. The only finding allowed is real damage 0.1.0 left (the replay bug).
 */

const tmp = tempDir();
afterAll(() => tmp.remove());

describe("verify, the MRR report and the forecast on an upgraded database", () => {
  it("verify finds nothing on the upgraded plain book, not even a warning (also with --strict)", async () => {
    const path = copyOf(ORIGINAL_PLAIN, tmp.path("plain.db"));
    const e = engineOn(path, END);
    try {
      const rep = verifyIntegrity(e.billing.ctx);
      expect(rep.findings).toEqual([]);
      expect(rep.checked).toEqual({ customers: 10, invoices: 15, subscriptions: 12, payments: 18 });
    } finally {
      e.store.close();
    }
    const strict = await cli(["verify", "--strict", "--json"], { BILLKEEPER_DB: path });
    expect(strict.code).toBe(0);
    expect(JSON.parse(strict.out)).toMatchObject({ ok: true, strict: true, findings: [] });
  });

  it("on the book with the 0.1.0 replay damage verify reports that damage and nothing else", () => {
    const e = engineOn(copyOf(ORIGINAL, tmp.path("damaged.db")), END);
    try {
      expect(verifyIntegrity(e.billing.ctx).findings.map((f) => [f.severity, f.check])).toEqual([["error", "duplicate-payment"]]);
    } finally {
      e.store.close();
    }
  });

  it("verify stays clean after the upgraded book has been billed, scheduled and dispatched for months", async () => {
    const path = copyOf(ORIGINAL_PLAIN, tmp.path("months.db"));
    const e = engineOn(path, END, new BookGateway());
    try {
      const subs = e.store.listSubscriptions("active", 100, null).items;
      e.billing.scheduleChange(subs[0]!.id, { atPeriodEnd: true, quantity: 9 });
      for (let m = 0; m < 5; m++) {
        e.clock.set(Date.UTC(2025, 2 + m, 28, 10));
        expect((await e.billing.runDue()).errors).toEqual([]);
        e.clock.set(Date.UTC(2025, 3 + m, 1, 10));
        expect((await e.billing.runDue()).errors).toEqual([]);
      }
      expect(verifyIntegrity(e.billing.ctx).findings).toEqual([]);
    } finally {
      e.store.close();
    }
  });

  for (const [name, fixture] of [["plain", ORIGINAL_PLAIN], ["damaged", ORIGINAL]] as const) {
    it(`the MRR report and the forecast work on the upgraded ${name} book and agree`, () => {
      const e = engineOn(copyOf(fixture, tmp.path(`mrr-${name}.db`)), END);
      try {
        const report = mrrReport(e.billing.ctx);
        expect(Object.keys(report.mrr).sort()).toEqual(["EUR", "USD"]);
        expect(overview(e.billing.ctx).mrr).toEqual(report.mrr);
        const f = mrrForecast(e.billing.ctx, { months: 12, currency: null });
        for (const c of f.currencies) {
          expect(c.opening).toBe(report.mrr[c.currency]);
          let opening = c.opening;
          for (const m of c.months) {
            expect(m.opening).toBe(opening);
            expect(m.opening + m.new + m.expansion + m.contraction + m.churn).toBe(m.closing);
            opening = m.closing;
          }
        }
        // The book's past-due subscription (its renewal failed on the book's last day) counts now and churns in the
        // first row, when dunning gives up on 14 March; the paused one comes back and the trial converts on 1 April.
        const eur = f.currencies.find((c) => c.currency === "EUR")!;
        expect(e.store.listSubscriptions("past_due", 10, null).items).toHaveLength(1);
        expect(eur.months[0]!.churn).toBeLessThan(0);
        expect(eur.months.slice(0, 2).reduce((n, m) => n + m.new, 0)).toBeGreaterThan(0);
      } finally {
        e.store.close();
      }
    });
  }
});
