import { describe, expect, it } from "vitest";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import type { Webhook } from "../../src/core/webhooks.js";
import { at } from "../fixtures.js";
import { kit } from "./kit.js";

/**
 * Webhook deliveries of the scheduled-change events: queued in the same transaction as the change, one per endpoint
 * and event, only for endpoints whose filters match, and sent once even when two dispatchers run at the same time.
 */

function hook(t: ReturnType<typeof kit>, id: string, events: string[], active = true): Webhook {
  const h: Webhook = { id, url: `https://example.com/${id}`, secret: `whsec_${id}_secret_value`, events, active, createdAt: t.clock.now() };
  t.store.putWebhook(h);
  return h;
}

const deliveries = (t: ReturnType<typeof kit>, webhookId: string) => t.store.listDeliveries(webhookId, 1000).map((d) => t.store.getEvent(d.eventSeq)!.type).sort();

describe("queued with the change, filtered per endpoint", () => {
  it("each endpoint gets exactly the events its filters match; inactive ones get none", async () => {
    const t = kit();
    const sub = await t.subscribe();
    hook(t, "whk_exact00000000000", ["subscription.scheduled_change_applied"]);
    hook(t, "whk_family0000000000", ["subscription.*"]);
    hook(t, "whk_everything000000", ["*"]);
    hook(t, "whk_invoices00000000", ["invoice.*"]);
    hook(t, "whk_inactive00000000", ["*"], false);
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    const gone = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 4 });
    t.billing.cancelScheduledChange(sub, gone.id);
    await t.run(at(2025, 2, 14));
    const schedule = ["subscription.change_scheduled", "subscription.change_scheduled", "subscription.scheduled_change_canceled", "subscription.scheduled_change_applied"].sort();
    expect(deliveries(t, "whk_exact00000000000")).toEqual(["subscription.scheduled_change_applied"]);
    expect(deliveries(t, "whk_family0000000000")).toEqual([...schedule, "subscription.quantity_changed"].sort());
    expect(deliveries(t, "whk_everything000000")).toEqual(expect.arrayContaining([...schedule, "invoice.created"]));
    expect(deliveries(t, "whk_invoices00000000").every((x) => x.startsWith("invoice."))).toBe(true);
    expect(deliveries(t, "whk_inactive00000000")).toEqual([]);
    // One delivery per endpoint and event: the table's unique key, checked directly.
    const dup = t.store.db.get("SELECT COUNT(*) AS n FROM (SELECT webhook_id, event_seq FROM deliveries GROUP BY webhook_id, event_seq HAVING COUNT(*) > 1)");
    expect(Number(dup?.["n"])).toBe(0);
    expect(c.id).toMatch(/^sch_/);
  });

  it("in the same transaction: if queuing a delivery fails, the change and its event are rolled back with it", async () => {
    const t = kit();
    const sub = await t.subscribe();
    hook(t, "whk_first00000000000", ["*"]);
    hook(t, "whk_second0000000000", ["*"]);
    const insert = t.store.insertDelivery.bind(t.store);
    t.store.insertDelivery = (d) => {
      if (d.webhookId === "whk_second0000000000") throw new Error("disk full");
      return insert(d);
    };
    const events = t.store.lastEventSeq();
    const queued = t.store.db.get("SELECT COUNT(*) AS n FROM deliveries")?.["n"];
    expect(() => t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 })).toThrow("disk full");
    expect(t.store.listScheduledChanges(sub)).toEqual([]);
    expect(t.store.lastEventSeq()).toBe(events);
    expect(t.store.db.get("SELECT COUNT(*) AS n FROM deliveries")?.["n"]).toBe(queued);
  });
});

describe("delivered once per endpoint", () => {
  it("a second dispatch sends nothing again", async () => {
    const t = kit();
    const sub = await t.subscribe();
    hook(t, "whk_once000000000000", ["subscription.change_scheduled", "subscription.scheduled_change_applied"]);
    t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    await t.run(at(2025, 2, 14));
    const sent: string[] = [];
    const fetcher = async (_u: string, init: { headers: Record<string, string> }) => {
      sent.push(init.headers["billkeeper-delivery"] as string);
      return { status: 200 };
    };
    const first = await dispatchDue(t.billing.ctx, { fetcher });
    const second = await dispatchDue(t.billing.ctx, { fetcher });
    expect(first).toMatchObject({ attempted: 2, delivered: 2 });
    expect(second).toMatchObject({ attempted: 0, delivered: 0 });
    expect(new Set(sent).size).toBe(sent.length);
  });

  it("two dispatchers at the same time do not send the same delivery twice", async () => {
    const t = kit();
    const sub = await t.subscribe();
    hook(t, "whk_race000000000000", ["subscription.*"]);
    t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    await t.run(at(2025, 2, 14));
    const sent: string[] = [];
    const slow = async (_u: string, init: { headers: Record<string, string> }) => {
      sent.push(init.headers["billkeeper-delivery"] as string);
      await new Promise((r) => setTimeout(r, 15));
      return { status: 200 };
    };
    const [a, b] = await Promise.all([dispatchDue(t.billing.ctx, { fetcher: slow }), dispatchDue(t.billing.ctx, { fetcher: slow })]);
    expect(a.delivered + b.delivered).toBe(sent.length);
    expect(new Set(sent).size).toBe(sent.length);
    expect(t.store.listDeliveries("whk_race000000000000", 100).every((d) => d.status === "delivered")).toBe(true);
    expect(sent.length).toBe(t.store.listDeliveries("whk_race000000000000", 100).length);
  });

  it("a delivery claimed by a dispatcher that died is sent again once its lease runs out", async () => {
    const t = kit();
    const sub = await t.subscribe();
    hook(t, "whk_lease00000000000", ["subscription.change_scheduled"]);
    t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    const [d] = t.store.listDeliveries("whk_lease00000000000", 10);
    expect(t.store.claimDelivery(d!.id, d!.nextAttemptAt, t.clock.now() + 120_000)).toBe(true); // then "dies"
    const ok = async () => ({ status: 200 });
    expect(await dispatchDue(t.billing.ctx, { fetcher: ok })).toMatchObject({ attempted: 0 });
    t.clock.advance(121_000);
    expect(await dispatchDue(t.billing.ctx, { fetcher: ok })).toMatchObject({ attempted: 1, delivered: 1 });
  });
});
