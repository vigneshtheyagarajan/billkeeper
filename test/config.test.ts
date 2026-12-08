/**
 * src/config.ts: configuration from the environment, with the defaults in docs/configuration.md.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { ValidationError } from "../src/util/errors.js";

describe("loadConfig", () => {
  it("uses the documented defaults for an empty environment", () => {
    expect(loadConfig({})).toEqual({
      dbPath: "billkeeper.db",
      port: 8080,
      host: "127.0.0.1",
      apiKey: "",
      invoicePrefix: "INV",
      dueDays: 14,
      sellerName: "Billkeeper",
      tickMs: 30_000,
      allowPrivateWebhookHosts: false,
      busyTimeoutMs: 5000,
      log: true,
    });
  });

  it("reads every variable", () => {
    expect(loadConfig({
      BILLKEEPER_DB: "/var/lib/billing.db",
      BILLKEEPER_API_KEY: "k".repeat(24),
      BILLKEEPER_PORT: "9000",
      BILLKEEPER_HOST: "0.0.0.0",
      BILLKEEPER_INVOICE_PREFIX: "ACME",
      BILLKEEPER_DUE_DAYS: "30",
      BILLKEEPER_SELLER_NAME: "Acme Ltd",
      BILLKEEPER_TICK_MS: "5000",
      BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS: "1",
    })).toEqual({
      dbPath: "/var/lib/billing.db", apiKey: "k".repeat(24), port: 9000, host: "0.0.0.0", invoicePrefix: "ACME", dueDays: 30,
      sellerName: "Acme Ltd", tickMs: 5000, allowPrivateWebhookHosts: true, busyTimeoutMs: 5000, log: true,
    });
  });

  it("treats empty strings as unset", () => {
    const c = loadConfig({ BILLKEEPER_DB: "", BILLKEEPER_PORT: "", BILLKEEPER_HOST: "", BILLKEEPER_INVOICE_PREFIX: "", BILLKEEPER_DUE_DAYS: "", BILLKEEPER_SELLER_NAME: "", BILLKEEPER_TICK_MS: "" });
    expect(c).toMatchObject({ dbPath: "billkeeper.db", port: 8080, host: "127.0.0.1", invoicePrefix: "INV", dueDays: 14, sellerName: "Billkeeper", tickMs: 30_000 });
  });

  it("has no default API key (the server refuses to start without one)", () => {
    expect(loadConfig({}).apiKey).toBe("");
  });

  it("accepts the bounds of each number", () => {
    expect(loadConfig({ BILLKEEPER_PORT: "1" }).port).toBe(1);
    expect(loadConfig({ BILLKEEPER_PORT: "65535" }).port).toBe(65535);
    expect(loadConfig({ BILLKEEPER_DUE_DAYS: "0" }).dueDays).toBe(0);
    expect(loadConfig({ BILLKEEPER_DUE_DAYS: "365" }).dueDays).toBe(365);
    expect(loadConfig({ BILLKEEPER_TICK_MS: "1000" }).tickMs).toBe(1000);
    expect(loadConfig({ BILLKEEPER_TICK_MS: "3600000" }).tickMs).toBe(3_600_000);
  });

  it.each([
    ["BILLKEEPER_PORT", "0"], ["BILLKEEPER_PORT", "65536"], ["BILLKEEPER_PORT", "http"], ["BILLKEEPER_PORT", "80.5"],
    ["BILLKEEPER_DUE_DAYS", "-1"], ["BILLKEEPER_DUE_DAYS", "366"], ["BILLKEEPER_DUE_DAYS", "two"],
    ["BILLKEEPER_TICK_MS", "999"], ["BILLKEEPER_TICK_MS", "3600001"],
  ])("refuses %s=%s, naming the variable", (key, value) => {
    expect(() => loadConfig({ [key]: value })).toThrow(ValidationError);
    expect(() => loadConfig({ [key]: value })).toThrow(new RegExp(key));
  });

  it.each(["true", "yes", "on", "TRUE", " 1"])("allows private webhook hosts only for exactly \"1\" (and refuses %j as a mistake)", (v) => {
    expect(() => loadConfig({ BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS: v })).toThrow(/must be 1 or 0/);
  });

  it("\"0\" keeps private webhook hosts refused", () => {
    expect(loadConfig({ BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS: "0" }).allowPrivateWebhookHosts).toBe(false);
  });

  it("reads process.env when no environment is passed", () => {
    const before = process.env.BILLKEEPER_SELLER_NAME;
    process.env.BILLKEEPER_SELLER_NAME = "From process.env";
    try {
      expect(loadConfig().sellerName).toBe("From process.env");
    } finally {
      if (before === undefined) delete process.env.BILLKEEPER_SELLER_NAME;
      else process.env.BILLKEEPER_SELLER_NAME = before;
    }
  });
});
