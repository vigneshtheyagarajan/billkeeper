import { describe, expect, it } from "vitest";
import { createApp } from "../../src/api/server.js";
import { collectMetrics } from "../../src/billing/metrics.js";
import { at } from "../fixtures.js";
import { kit } from "./kit.js";

/** Counters of scheduled changes in /metrics (Prometheus text format). */

/** metric name{labels} -> value */
function parse(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const i = line.lastIndexOf(" ");
    out.set(line.slice(0, i), Number(line.slice(i + 1)));
  }
  return out;
}

describe("scheduled-change metrics", () => {
  it("are absent until there is something to count (like an unused labeled counter)", async () => {
    const t = kit();
    await t.subscribe();
    expect(collectMetrics(t.billing.ctx)).not.toContain("scheduled_changes");
  });

  it("count scheduled, applied, skipped and canceled (by cause), and the pending ones", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const other = await t.subscribe();
    t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 10), quantity: 3 }); // applied
    t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 12), planId: t.pro }); // skipped (archived below)
    const withdrawn = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 20), quantity: 4 }); // canceled: requested
    t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 5 }); // canceled: superseded
    t.billing.scheduleChange(other, { atPeriodEnd: true, quantity: 6 }); // still pending
    t.billing.updatePlan(t.pro, { active: false });
    t.billing.cancelScheduledChange(sub, withdrawn.id);
    await t.run(at(2025, 2, 15));
    await t.billing.changeSubscription(sub, { quantity: 7 });
    const m = parse(collectMetrics(t.billing.ctx));
    expect(m.get('billkeeper_scheduled_changes_total{event="scheduled"}')).toBe(5);
    expect(m.get('billkeeper_scheduled_changes_total{event="applied"}')).toBe(1);
    expect(m.get('billkeeper_scheduled_changes_total{event="skipped"}')).toBe(1);
    expect(m.get('billkeeper_scheduled_changes_total{event="canceled"}')).toBe(2);
    expect(m.get('billkeeper_scheduled_changes_canceled_total{cause="requested"}')).toBe(1);
    expect(m.get('billkeeper_scheduled_changes_canceled_total{cause="superseded"}')).toBe(1);
    expect(m.get("billkeeper_scheduled_changes_pending")).toBe(1);
    expect(collectMetrics(t.billing.ctx)).toContain("# TYPE billkeeper_scheduled_changes_total counter");
  });

  it("only go up, and agree with the event log after each step", async () => {
    const t = kit();
    const sub = await t.subscribe();
    let last = new Map<string, number>();
    for (const [i, day] of [3, 6, 9, 12].entries()) {
      const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, day + 1), quantity: 3 + i });
      if (i % 2 === 1) t.billing.cancelScheduledChange(sub, c.id);
      await t.run(at(2025, 2, day + 2));
      const now = parse(collectMetrics(t.billing.ctx));
      for (const [k, v] of last) if (k.includes("_total")) expect(now.get(k), k).toBeGreaterThanOrEqual(v);
      const count = (type: string) => t.events().filter((e) => e.type === type).length;
      expect(now.get('billkeeper_scheduled_changes_total{event="applied"}')).toBe(count("subscription.scheduled_change_applied"));
      expect(now.get('billkeeper_scheduled_changes_total{event="canceled"}')).toBe(count("subscription.scheduled_change_canceled"));
      last = now;
    }
  });

  it("are served by GET /metrics", async () => {
    const t = kit();
    const sub = await t.subscribe();
    t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    const { server } = createApp(t.billing, { apiKey: "metrics-test-key-0123456789", rateLimitPerMinute: 0 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: "Bearer metrics-test-key-0123456789" } });
      const m = parse(await res.text());
      expect(m.get('billkeeper_scheduled_changes_total{event="scheduled"}')).toBe(1);
      expect(m.get("billkeeper_scheduled_changes_pending")).toBe(1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
