import { Ajv } from "ajv";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenApi } from "../../src/api/openapi.js";
import { buildRoutes } from "../../src/api/routes.js";
import { Billing } from "../../src/billing/engine.js";
import { main } from "../../src/cli/index.js";
import { monthLabel, forecastPoints } from "../../src/core/forecast.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { SystemClock } from "../../src/util/clock.js";

/** `billkeeper forecast`, run in-process against a real database file, as the command line would. */

let dir = "";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "billkeeper-forecast-"));
  const db = join(dir, "cli.db");
  const b = new Billing(Store.open(db), new FakeGateway(), new SystemClock());
  const seats = b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const c = b.createCustomer({ email: "cli@example.com", name: "Cli" });
  const { subscription } = await b.createSubscription({ customerId: c.id, planId: seats.id, quantity: 2 });
  b.scheduleChange(subscription.id, { effectiveAt: Date.now() + 40 * 86_400_000, cancel: true });
  b.store.close();
  process.env["BILLKEEPER_DB"] = db;
  process.env["BILLKEEPER_LOG"] = "off";
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env["BILLKEEPER_DB"];
  delete process.env["BILLKEEPER_LOG"];
  rmSync(dir, { recursive: true, force: true });
});

async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const o = vi.spyOn(process.stdout, "write").mockImplementation((s) => void out.push(String(s)) as unknown as boolean);
  const e = vi.spyOn(process.stderr, "write").mockImplementation((s) => void err.push(String(s)) as unknown as boolean);
  try {
    const code = await main(args);
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

describe("billkeeper forecast", () => {
  it("prints a table per currency, one row per month", async () => {
    const r = await cli("forecast", "--months", "3");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const lines = r.out.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^MRR forecast as of \d{4}-\d\d-\d\dT.*Z, 3 months ahead \(each row as of 00:00 UTC on the 1st\)$/);
    expect(lines[1]).toMatch(/^assumes: /);
    expect(lines[3]).toBe("USD: now 20.00 from 1 subscription");
    expect(lines[4]).toMatch(/^month\s+opening\s+new\s+expansion\s+contraction\s+churn\s+closing\s+at risk\s+subs$/);
    const months = forecastPoints(Date.now(), 3).map(monthLabel);
    expect(lines.slice(5).map((l) => l.split(/\s+/)[0])).toEqual(months);
    // The cancellation 40 days from now shows as churn in exactly one row.
    expect(lines.slice(5).filter((l) => l.includes("-20.00"))).toHaveLength(1);
  });

  it("--json prints what the API returns", async () => {
    const r = await cli("forecast", "--json", "--currency", "usd", "--months", "2");
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out);
    expect(body.months).toBe(2);
    expect(body.currencies.map((c: any) => c.currency)).toEqual(["USD"]);
    const doc = buildOpenApi(buildRoutes(new Billing(Store.open(), new FakeGateway()), { apiKey: "x".repeat(16) }));
    const validate = new Ajv({ strict: false }).compile({ $ref: "#/components/schemas/MrrForecast", components: doc.components });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  });

  it("an empty database has nothing to forecast", async () => {
    const empty = join(dir, "empty.db");
    Store.open(empty).close();
    process.env["BILLKEEPER_DB"] = empty;
    const r = await cli("forecast");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/nothing is billed yet: no MRR to forecast/);
  });

  const bad: Array<[string[], RegExp]> = [
    [["--months", "0"], /months must be a whole number from 1 to 24/],
    [["--months", "25"], /months must be a whole number from 1 to 24/],
    [["--months", "abc"], /months must be a whole number/],
    [["--months"], /--months needs a value/],
    [["--months", "3", "--months", "4"], /months is given more than once/],
    [["--currency", "XYZ"], /currency must be the three-letter code/],
    [["--bogus"], /unknown option --bogus/],
    [["extra"], /unexpected argument extra/],
  ];
  for (const [args, message] of bad) {
    it(`refuses ${args.join(" ")} with exit code 1`, async () => {
      const r = await cli("forecast", ...args);
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toMatch(message);
      const j = await cli("forecast", "--json", ...args);
      expect(j.code).toBe(1);
      const e = JSON.parse(j.err);
      expect(["usage", "validation_failed"]).toContain(e.error.code);
      expect(e.error.message).toMatch(message);
    });
  }

  it("is in the help", async () => {
    const r = await cli("help");
    expect(r.out).toMatch(/forecast \[--months N\] \[--currency XXX\] \[--json\]/);
  });
});
