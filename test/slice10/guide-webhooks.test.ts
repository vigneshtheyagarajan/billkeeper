import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DELIVERY_BACKOFF_MS, signPayload, verifySignature as libraryVerify } from "../../src/core/webhooks.js";
import { handle, verifySignature } from "../../examples/webhook-receiver.js";
import { ROOT, between, codeBlocks, read } from "./kit.js";
import { renderSamples } from "./webhook-samples.js";

/**
 * Item 7: docs/guide-webhooks.md. The receiver code shown is the example's code; the sample deliveries are what a
 * real run sends (regenerated here); the example's output is the pinned one (test/slice10/examples.test.ts runs it);
 * and the receiver's functions accept real signatures and refuse forged, altered and old ones.
 */

const doc = read("docs/guide-webhooks.md");

describe("the scheduled-change webhooks guide", () => {
  it("shows exactly the receiver code of examples/webhook-receiver.ts", () => {
    const file = readFileSync(join(ROOT, "examples/webhook-receiver.ts"), "utf8");
    const code = file.slice(file.indexOf("// --- receiver:start\n") + "// --- receiver:start\n".length, file.indexOf("// --- receiver:end"));
    const block = codeBlocks("docs/guide-webhooks.md", between(doc, "<!-- code:receiver:start -->", "<!-- code:receiver:end -->"))[0]!;
    expect(block.lang).toBe("ts");
    expect(`${block.content}\n`).toBe(code);
  });

  it("the sample deliveries are what a real run sends, for every scheduled-change event kind and cancellation cause", async () => {
    const samples = between(doc, "<!-- samples:start -->\n", "\n<!-- samples:end -->");
    expect(samples).toBe((await renderSamples()).trimEnd());
    for (const kind of ["change_scheduled", "scheduled_change_applied", "scheduled_change_skipped", "scheduled_change_canceled"]) expect(samples).toContain(`"type": "subscription.${kind}"`);
    for (const cause of ["requested", "superseded", "subscription_ended"]) expect(samples).toContain(`"cause": "${cause}"`);
  });

  it("shows the example's pinned output", () => {
    const block = codeBlocks("docs/guide-webhooks.md", between(doc, "<!-- output:webhooks:start -->", "<!-- output:webhooks:end -->"))[0]!;
    expect(`${block.content}\n`).toBe(readFileSync(join(ROOT, "test/slice10/expected/webhook-receiver.txt"), "utf8"));
  });

  it("the receiver accepts what Billkeeper signs and refuses a wrong secret, an altered body and an old timestamp", () => {
    const secret = "whsec_test_0123456789";
    const body = JSON.stringify({ id: "evt_1", type: "subscription.change_scheduled", data: { payloadVersion: 1 } });
    const now = Date.UTC(2025, 3, 1, 9);
    const header = signPayload(secret, body, now);
    expect(verifySignature(secret, body, header, now)).toBe(true);
    expect(libraryVerify(secret, body, header, now)).toBe(true);
    expect(verifySignature("whsec_other", body, header, now)).toBe(false);
    expect(verifySignature(secret, body.replace("1", "2"), header, now)).toBe(false);
    expect(verifySignature(secret, body, header, now + 5 * 60_000 + 1000)).toBe(false);
    expect(verifySignature(secret, body, undefined, now)).toBe(false);
    expect(verifySignature(secret, body, "t=abc,v1=zz", now)).toBe(false);
  });

  it("handles payloadVersion as the guide says: 1 is read, anything else is kept for later, other kinds are passed on", () => {
    const data = { payloadVersion: 1, changeId: "sch_1", status: "applied", effectiveAt: Date.UTC(2025, 4, 1, 9), action: { type: "update" }, timing: "renewal" };
    const ev = (type: string, d: Record<string, unknown>) => ({ id: "evt_1", type, created: "", subject: "sub_1", customerId: null, data: d });
    expect(handle(ev("subscription.scheduled_change_applied", data))).toBe("subscription.scheduled_change_applied: the update for 2025-05-01T09:00:00.000Z was applied (renewal)");
    expect(handle(ev("subscription.scheduled_change_applied", { ...data, payloadVersion: 2 }))).toBe("subscription.scheduled_change_applied: payloadVersion 2 is unknown here; kept for later");
    expect(handle(ev("invoice.paid", { number: "INV-1" }))).toBe("invoice.paid (not a scheduled-change event: handled elsewhere)");
  });

  it("the retry schedule and the answer timeout in the guide are the ones the dispatcher uses", () => {
    expect(DELIVERY_BACKOFF_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 86_400_000]);
    const flat = doc.replace(/\s+/g, " ");
    expect(flat).toContain("retried after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 24 hours");
    expect(readFileSync(join(ROOT, "src/billing/dispatcher.ts"), "utf8")).toContain("options.timeoutMs ?? 10_000");
    expect(flat).toContain("no answer within 10 seconds");
  });
});
