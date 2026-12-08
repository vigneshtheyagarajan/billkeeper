import { Ajv } from "ajv";
import { afterAll, describe, expect, it } from "vitest";
import { buildOpenApi } from "../../src/api/openapi.js";
import { buildRoutes } from "../../src/api/routes.js";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { collectMetrics } from "../../src/billing/metrics.js";
import { findReplayCredits, reverseReplayCredit } from "../../src/billing/remediation.js";
import { customerStatement } from "../../src/billing/statements.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { startServer } from "../api/server.js";
import { fromTables, rebuildFromEvents } from "../slice6/kit.js";
import { END } from "./fixtures/book.js";
import { ORIGINAL, copyOf, engineOn, rawRows, tempDir } from "./kit.js";

/**
 * Item 9: events written before the upgrade have neither payloadVersion nor cause (0.1.0 had no scheduled changes
 * and no versioned payloads). Listing them, the webhook dispatcher, replay-credits and rebuilding the change log from
 * the events all work on them, and deliveries made before the upgrade are never sent again.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());
const LATER = END + 40 * 86_400_000;

describe("events and deliveries from before the upgrade", () => {
  it("the old events have no payload version or cause, and GET /v1/events lists them in the documented shape", async () => {
    const e = engineOn(copyOf(ORIGINAL, tmp.path("list.db")), END);
    const old = e.store.listEvents(0, 100_000);
    expect(old.length).toBeGreaterThan(100);
    expect(old.filter((x) => "payloadVersion" in x.data || "cause" in x.data)).toEqual([]);
    const t = await startServer({ billing: e.billing });
    try {
      const doc = buildOpenApi(buildRoutes(e.billing, { apiKey: "x".repeat(16) }));
      const validate = new Ajv({ strict: false }).compile({ $ref: "#/components/schemas/Event", components: doc.components });
      let after = 0;
      let seen = 0;
      for (;;) {
        const page = await t.call("GET", `/v1/events?after=${after}&limit=50`);
        expect(page.status).toBe(200);
        for (const ev of page.body.items) expect(validate(ev), JSON.stringify(validate.errors)).toBe(true);
        seen += page.body.items.length;
        if (page.body.next === null || page.body.items.length === 0) break;
        after = page.body.next;
      }
      expect(seen).toBe(old.length);
      const customer = old.find((x) => x.customerId !== null)!.customerId!;
      const mine = await t.call("GET", `/v1/events?customerId=${customer}&type=invoice.paid`);
      expect(mine.body.items.length).toBeGreaterThan(0);
      expect(customerStatement(e.billing.ctx, customer, 0, LATER).lines.length).toBeGreaterThan(0);
      expect(collectMetrics(e.billing.ctx)).not.toMatch(/scheduled_changes/);
    } finally {
      await t.close();
    }
  });

  it("the dispatcher sends each delivery still pending once, never one delivered before the upgrade, and nothing the second time", async () => {
    const path = copyOf(ORIGINAL, tmp.path("dispatch.db"));
    const before = rawRows(path, ["deliveries"])["deliveries"] as Array<{ id: string; status: string; webhook_id: string }>;
    const delivered = new Set(before.filter((d) => d.status === "delivered").map((d) => d.id));
    const pending = before.filter((d) => d.status === "pending");
    expect(delivered.size).toBeGreaterThan(100);
    const e = engineOn(path, LATER);
    const sent: string[] = [];
    const fetcher = async (_url: string, init: { headers: Record<string, string> }) => {
      sent.push(init.headers["billkeeper-delivery"] as string);
      return { status: 200 };
    };
    try {
      await dispatchDue(e.billing.ctx, { fetcher, limit: 100_000 });
      // Pending deliveries to active endpoints go out once; those to the endpoint switched off before the upgrade die unsent.
      const toActive = pending.filter((d) => d.webhook_id !== "whk_bookinv000000000").map((d) => d.id).sort();
      expect([...sent].sort()).toEqual(toActive);
      expect(sent.filter((id) => delivered.has(id))).toEqual([]);
      const after = new Map((rawRows(path, ["deliveries"])["deliveries"] as Array<{ id: string; status: string }>).map((d) => [d.id, d.status]));
      for (const d of pending) expect(after.get(d.id)).toBe(d.webhook_id === "whk_bookinv000000000" ? "dead" : "delivered");
      await dispatchDue(e.billing.ctx, { fetcher, limit: 100_000 });
      expect(sent.length).toBe(toActive.length);
    } finally {
      e.store.close();
    }
  });

  it("replay-credits finds and reverses the 0.1.0 replay damage on the upgraded database", () => {
    const e = engineOn(copyOf(ORIGINAL, tmp.path("replay.db")), LATER);
    try {
      const found = findReplayCredits(e.billing.ctx);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ reversed: false, alreadyUsed: 0 });
      expect(found[0]!.credited).toBeGreaterThan(0);
      const r = reverseReplayCredit(e.billing.ctx, found[0]!.duplicatePaymentId, "cleanup after the upgrade");
      expect(r.recovered).toBe(found[0]!.credited);
      expect(findReplayCredits(e.billing.ctx)[0]!.reversed).toBe(true);
      expect(verifyIntegrity(e.billing.ctx).findings).toEqual([]);
    } finally {
      e.store.close();
    }
  });

  it("the change log rebuilt from the events equals the table, with the old events in the log and new changes after them", async () => {
    const e = engineOn(copyOf(ORIGINAL, tmp.path("changes.db")), END);
    try {
      expect(rebuildFromEvents(e.store.listEvents(0, 1_000_000))).toEqual(fromTables(e.store));
      expect(fromTables(e.store).size).toBe(0);
      // Changes made after the upgrade, applied by the run, next to the old events.
      const active = e.store.listSubscriptions("active", 100, null).items;
      for (const [i, s] of active.slice(1).entries()) e.billing.scheduleChange(s.id, { atPeriodEnd: true, quantity: 2 + i });
      e.billing.scheduleChange(active[0]!.id, { effectiveAt: END + 3 * 86_400_000, cancel: true, reason: "after the upgrade" });
      e.clock.set(LATER);
      expect((await e.billing.runDue()).errors).toEqual([]);
      const rebuilt = rebuildFromEvents(e.store.listEvents(0, 1_000_000));
      expect(rebuilt.size).toBe(active.length);
      expect(rebuilt).toEqual(fromTables(e.store));
      // The new events carry payloadVersion; the old ones are as they were.
      const events = e.store.listEvents(0, 1_000_000);
      const scheduleEvents = events.filter((x) => ["subscription.change_scheduled", "subscription.scheduled_change_applied", "subscription.scheduled_change_skipped", "subscription.scheduled_change_canceled"].includes(x.type));
      expect(scheduleEvents.length).toBeGreaterThan(active.length);
      expect(scheduleEvents.every((x) => x.data["payloadVersion"] === 1)).toBe(true);
      expect(collectMetrics(e.billing.ctx)).toMatch(/billkeeper_scheduled_changes_total/);
    } finally {
      e.store.close();
    }
  });
});
