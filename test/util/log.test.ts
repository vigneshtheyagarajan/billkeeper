/**
 * src/util/log.ts: one JSON object per line, secrets redacted (SECURITY.md: Billkeeper never stores card numbers;
 * secrets must never reach a log line).
 */
import { describe, expect, it } from "vitest";
import { jsonLogger, redact, silentLogger } from "../../src/util/log.js";
import { utc } from "../helpers/index.js";

describe("redact", () => {
  it("hides values under secret-looking keys, whatever their case or type", () => {
    expect(redact({
      secret: "s", webhookSecret: "s", token: "t", accessToken: "t", password: "p", Authorization: "Bearer x",
      apiKey: "k", api_key: "k", "api-key": "k", API_KEY: "k", card: "4242", cardNumber: "4242", nested: 1,
    })).toEqual({
      secret: "[redacted]", webhookSecret: "[redacted]", token: "[redacted]", accessToken: "[redacted]", password: "[redacted]",
      Authorization: "[redacted]", apiKey: "[redacted]", api_key: "[redacted]", "api-key": "[redacted]", API_KEY: "[redacted]",
      card: "[redacted]", cardNumber: "[redacted]", nested: 1,
    });
    expect(redact({ secret: { a: 1 } })).toEqual({ secret: "[redacted]" });
  });

  it("looks inside nested objects and arrays", () => {
    expect(redact({ a: { b: [{ token: "t", ok: "yes" }] } })).toEqual({ a: { b: [{ token: "[redacted]", ok: "yes" }] } });
  });

  it("leaves other values alone and does not change its input", () => {
    const input = { amount: 100, currency: "USD", when: null, list: [1, "two"], token: "t" };
    const copy = structuredClone(input);
    expect(redact(input)).toEqual({ ...copy, token: "[redacted]" });
    expect(input).toEqual(copy);
    expect(redact("plain")).toBe("plain");
    expect(redact(42)).toBe(42);
  });

  it("stops at depth 6, so cycles and very deep values cannot hang the logger", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic["self"] = cyclic;
    expect(() => JSON.stringify(redact(cyclic))).not.toThrow();
    let deep: unknown = "bottom";
    for (let i = 0; i < 10; i++) deep = { d: deep };
    expect(JSON.stringify(redact(deep))).toContain("[deep]");
    expect(JSON.stringify(redact(deep))).not.toContain("bottom");
  });
});

describe("jsonLogger", () => {
  const capture = (min?: "debug" | "info" | "warn" | "error") => {
    const lines: string[] = [];
    const log = jsonLogger((l) => lines.push(l), min, () => utc("2026-03-01T12:00:00Z"));
    return { lines, log };
  };

  it("writes one JSON object per line with time, level, message and redacted fields", () => {
    const { lines, log } = capture();
    log.info("invoice paid", { invoiceId: "inv_1", apiKey: "sk_live_123" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).not.toContain("sk_live_123");
    expect(JSON.parse(lines[0] as string)).toEqual({ t: "2026-03-01T12:00:00.000Z", level: "info", msg: "invoice paid", invoiceId: "inv_1", apiKey: "[redacted]" });
  });

  it("drops messages below the minimum level (info by default)", () => {
    const { lines, log } = capture();
    log.debug("noise");
    log.info("i");
    log.warn("w");
    log.error("e");
    expect(lines.map((l) => JSON.parse(l).level)).toEqual(["info", "warn", "error"]);
    const quiet = capture("error");
    quiet.log.warn("w");
    quiet.log.error("e");
    expect(quiet.lines).toHaveLength(1);
    const chatty = capture("debug");
    chatty.log.debug("d");
    expect(chatty.lines).toHaveLength(1);
  });

  it("keeps a message with a newline on one line", () => {
    const { lines, log } = capture();
    log.warn("line one\nline two");
    expect(lines[0]).not.toContain("\n");
    expect(JSON.parse(lines[0] as string).msg).toBe("line one\nline two");
  });

  it("has a logger that writes nothing", () => {
    expect(() => {
      silentLogger.debug("x");
      silentLogger.info("x", { token: "t" });
      silentLogger.warn("x");
      silentLogger.error("x");
    }).not.toThrow();
  });
});
