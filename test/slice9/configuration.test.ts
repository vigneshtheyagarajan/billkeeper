import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { ValidationError } from "../../src/util/errors.js";
import { ROOT, cli } from "./kit.js";

/**
 * Item 13: every environment variable the code reads is in docs/configuration.md, with its real default, and a value
 * that is not allowed gets a clear error naming the variable. The first test fails as soon as the code reads a
 * variable the table does not list (or the table lists one the code no longer reads).
 */

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const doc = readFileSync(join(ROOT, "docs/configuration.md"), "utf8");
const table = new Map(
  doc.split("\n").flatMap((l) => {
    const m = /^\| `(BILLKEEPER_[A-Z_]+)` \| ([^|]+) \|/.exec(l);
    return m ? [[m[1] as string, (m[2] as string).trim()] as const] : [];
  }),
);

describe("environment variables", () => {
  it("every BILLKEEPER_* variable the code reads is in docs/configuration.md, and the table lists no other", () => {
    const read = new Set<string>();
    for (const f of sourceFiles(join(ROOT, "src"))) for (const m of readFileSync(f, "utf8").matchAll(/\bBILLKEEPER_[A-Z_]+[A-Z]\b/g)) read.add(m[0]);
    expect(read.size).toBeGreaterThanOrEqual(11);
    expect([...table.keys()].sort()).toEqual([...read].sort());
    // Nothing else from the environment is read anywhere in src/ (a new process.env read must be a BILLKEEPER_ one).
    for (const f of sourceFiles(join(ROOT, "src"))) {
      for (const m of readFileSync(f, "utf8").matchAll(/process\.env\[?\.?["']?([A-Z_]*)/g)) expect(`${f}: ${m[1]}`).toMatch(/: (BILLKEEPER_[A-Z_]+)?$/);
    }
  });

  it("the default in the table is the real one", () => {
    const config = loadConfig({});
    const shown = (v: unknown) => (v === "" ? "none" : typeof v === "boolean" ? null : `\`${String(v)}\``);
    const real: Record<string, string> = {
      BILLKEEPER_DB: shown(config.dbPath)!,
      BILLKEEPER_API_KEY: shown(config.apiKey)!,
      BILLKEEPER_PORT: shown(config.port)!,
      BILLKEEPER_HOST: shown(config.host)!,
      BILLKEEPER_INVOICE_PREFIX: shown(config.invoicePrefix)!,
      BILLKEEPER_DUE_DAYS: shown(config.dueDays)!,
      BILLKEEPER_SELLER_NAME: shown(config.sellerName)!,
      BILLKEEPER_TICK_MS: shown(config.tickMs)!,
      BILLKEEPER_BUSY_TIMEOUT_MS: shown(config.busyTimeoutMs)!,
      BILLKEEPER_LOG: config.log ? "`on`" : "`off`",
      BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS: config.allowPrivateWebhookHosts ? "`1`" : "`0`",
    };
    expect(Object.fromEntries(table)).toEqual(real);
    // An empty value means the default too.
    expect(loadConfig(Object.fromEntries([...table.keys()].map((k) => [k, ""])))).toEqual(config);
  });

  const BAD: Array<[string, string, string]> = [
    ["BILLKEEPER_PORT", "abc", "BILLKEEPER_PORT must be a whole number from 1 to 65535"],
    ["BILLKEEPER_PORT", "0", "BILLKEEPER_PORT must be a whole number from 1 to 65535"],
    ["BILLKEEPER_PORT", "70000", "BILLKEEPER_PORT must be a whole number from 1 to 65535"],
    ["BILLKEEPER_PORT", " 80", "BILLKEEPER_PORT must be a whole number from 1 to 65535"],
    ["BILLKEEPER_PORT", "0x50", "BILLKEEPER_PORT must be a whole number from 1 to 65535"],
    ["BILLKEEPER_PORT", "8e3", "BILLKEEPER_PORT must be a whole number from 1 to 65535"],
    ["BILLKEEPER_PORT", "80.0", "BILLKEEPER_PORT must be a whole number from 1 to 65535"],
    ["BILLKEEPER_DUE_DAYS", "-1", "BILLKEEPER_DUE_DAYS must be a whole number from 0 to 365"],
    ["BILLKEEPER_DUE_DAYS", "366", "BILLKEEPER_DUE_DAYS must be a whole number from 0 to 365"],
    ["BILLKEEPER_TICK_MS", "999", "BILLKEEPER_TICK_MS must be a whole number from 1000 to 3600000"],
    ["BILLKEEPER_TICK_MS", "3600001", "BILLKEEPER_TICK_MS must be a whole number from 1000 to 3600000"],
    ["BILLKEEPER_BUSY_TIMEOUT_MS", "-5", "BILLKEEPER_BUSY_TIMEOUT_MS must be a whole number from 0 to 600000"],
    ["BILLKEEPER_BUSY_TIMEOUT_MS", "600001", "BILLKEEPER_BUSY_TIMEOUT_MS must be a whole number from 0 to 600000"],
    ["BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS", "true", "BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS must be 1 or 0"],
    ["BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS", "yes", "BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS must be 1 or 0"],
    ["BILLKEEPER_LOG", "OFF", "BILLKEEPER_LOG must be on or off"],
    ["BILLKEEPER_LOG", "false", "BILLKEEPER_LOG must be on or off"],
    ["BILLKEEPER_INVOICE_PREFIX", "INV 2025", "BILLKEEPER_INVOICE_PREFIX must be 1 to 20 letters, digits, _ or -, starting with a letter or digit"],
    ["BILLKEEPER_INVOICE_PREFIX", "-INV", "BILLKEEPER_INVOICE_PREFIX must be 1 to 20 letters, digits, _ or -, starting with a letter or digit"],
    ["BILLKEEPER_INVOICE_PREFIX", "I".repeat(21), "BILLKEEPER_INVOICE_PREFIX must be 1 to 20 letters, digits, _ or -, starting with a letter or digit"],
    ["BILLKEEPER_SELLER_NAME", "S".repeat(201), "BILLKEEPER_SELLER_NAME must be 1 to 200 characters, with no control characters"],
    ["BILLKEEPER_SELLER_NAME", "Acme\nInvoice paid", "BILLKEEPER_SELLER_NAME must be 1 to 200 characters, with no control characters"],
  ];
  for (const [name, value, message] of BAD) {
    it(`${name}=${JSON.stringify(value.length > 30 ? `${value.slice(0, 10)}...` : value)} is refused with a clear message`, () => {
      let error: unknown;
      try {
        loadConfig({ [name]: value });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe(message);
    });
  }

  it("the good values of the switches and of the checked texts are taken", () => {
    expect(loadConfig({ BILLKEEPER_LOG: "off" }).log).toBe(false);
    expect(loadConfig({ BILLKEEPER_LOG: "on" }).log).toBe(true);
    expect(loadConfig({ BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS: "1" }).allowPrivateWebhookHosts).toBe(true);
    expect(loadConfig({ BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS: "0" }).allowPrivateWebhookHosts).toBe(false);
    for (const p of ["INV", "ACME-EU", "inv", "F1", "A-2024", "X_1"]) expect(loadConfig({ BILLKEEPER_INVOICE_PREFIX: p }).invoicePrefix).toBe(p);
    expect(loadConfig({ BILLKEEPER_PORT: "65535", BILLKEEPER_DUE_DAYS: "0", BILLKEEPER_BUSY_TIMEOUT_MS: "0" })).toMatchObject({ port: 65535, dueDays: 0, busyTimeoutMs: 0 });
  });

  it("on the command line a bad value is one error line and exit code 1; a short API key stops serve", async () => {
    expect(await cli(["mrr"], { BILLKEEPER_LOG: "OFF", BILLKEEPER_DB: ":memory:" })).toEqual({ code: 1, out: "", err: "error: validation_failed: BILLKEEPER_LOG must be on or off\n" });
    const serve = await cli(["serve"], { BILLKEEPER_API_KEY: "short", BILLKEEPER_DB: ":memory:" });
    expect(serve).toEqual({ code: 1, out: "", err: "error: the API key must be at least 16 characters long\n" });
  });
});
