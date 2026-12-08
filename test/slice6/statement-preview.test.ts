import { describe, expect, it } from "vitest";
import { customerStatement } from "../../src/billing/statements.js";
import { runChangeCommand } from "../../src/cli/changes.js";
import { at } from "../fixtures.js";
import { kit } from "./kit.js";

/** A scheduled change's effect in the customer statement and the upcoming-invoice view, in each of its states. */

const statement = (t: ReturnType<typeof kit>) => customerStatement(t.billing.ctx, t.customer.id, 0, at(2030, 1, 1));
const scheduleLines = (t: ReturnType<typeof kit>) => statement(t).lines.filter((l) => l.kind === "scheduled_change").map((l) => [l.description, l.amount, l.scheduledChangeId]);
const previewLines = (t: ReturnType<typeof kit>, sub: string) => t.billing.previewNextInvoice(sub).lines.map((l) => [l.description, l.amount, l.scheduledChangeId ?? null]);

describe("pending", () => {
  it("the statement lists it (amount 0, nothing owed changes); the preview shows its effect and names it", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const owedBefore = statement(t).closingOwed;
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, planId: t.pro, quantity: 3 });
    expect(scheduleLines(t)).toEqual([[`Scheduled for 2025-02-28 09:00 UTC: plan ${t.pro}, quantity 3`, 0, c.id]]);
    expect(statement(t).closingOwed).toBe(owedBefore);
    expect(previewLines(t, sub)).toEqual([["Pro x 3 (28 Feb 2025 to 31 Mar 2025)", 4500, c.id]]);
    const out: string[] = [];
    expect(await runChangeCommand(t.billing, "upcoming", [sub], (s) => void out.push(s), () => undefined)).toBe(0);
    expect(out.join("\n")).toContain(`shaped by scheduled change: ${c.id}`);
  });

  it("a mid-period change pending before the renewal: the preview is the renewal on the new terms", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 4 });
    // Its own proration invoice comes first; the preview is the next period invoice, the renewal on 4 seats.
    expect(previewLines(t, sub)).toEqual([["Basic x 4 (28 Feb 2025 to 31 Mar 2025)", 4000, null]]);
    expect(scheduleLines(t)).toEqual([["Scheduled for 2025-02-14 09:00 UTC: quantity 4", 0, c.id]]);
  });
});

describe("applied", () => {
  it("mid-period: the proration invoice in the statement says which change caused it; the preview no longer names it", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 4 });
    await t.run(at(2025, 2, 14));
    const s = statement(t);
    const proration = s.lines.find((l) => l.kind === "invoice" && l.scheduledChangeId === c.id)!;
    expect(proration.description).toMatch(new RegExp(`^Invoice INV-2025-000002 \\(scheduled change ${c.id}\\)$`));
    expect(proration.amount).toBe(1000); // 2 more seats for 14 of 28 days
    expect(scheduleLines(t)).toEqual([
      ["Scheduled for 2025-02-14 09:00 UTC: quantity 4", 0, c.id],
      ["Applied: quantity 4", 0, c.id],
    ]);
    expect(previewLines(t, sub)).toEqual([["Basic x 4 (28 Feb 2025 to 31 Mar 2025)", 4000, null]]);
  });

  it("on the renewal: the renewal invoice in the statement says which change shaped it", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, planId: t.pro });
    await t.run(at(2025, 2, 28));
    const renewal = statement(t).lines.filter((l) => l.kind === "invoice").at(-1)!;
    expect(renewal).toMatchObject({ description: `Invoice INV-2025-000002 (scheduled change ${c.id})`, amount: 3000, scheduledChangeId: c.id });
    expect(previewLines(t, sub)).toEqual([["Pro x 2 (31 Mar 2025 to 30 Apr 2025)", 3000, null]]);
  });
});

describe("an applied cancellation", () => {
  it("mid-period: its final usage invoice carries the change's id, and the statement names it", async () => {
    const t = kit();
    const metered = t.billing.createPlan({
      name: "Metered", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 500 },
      usage: { meter: "calls", aggregation: "sum", includedUnits: 0, pricing: { model: "per_unit", unitAmount: 2 } },
    }).id;
    const sub = await t.subscribe(metered);
    t.billing.recordUsage(sub, { meter: "calls", quantity: 30, idempotencyKey: "u" });
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), cancel: true, reason: "moving on" });
    await t.run(at(2025, 2, 14));
    const last = t.store.listInvoicesForSubscription(sub).at(-1)!;
    expect(last.lines.map((l) => [l.kind, l.amount, l.scheduledChangeId])).toEqual([["usage", 60, c.id]]);
    expect(statement(t).lines.find((l) => l.kind === "invoice" && l.reference === last.number)).toMatchObject({ scheduledChangeId: c.id, amount: 60 });
    expect(scheduleLines(t).at(-1)).toEqual(["Applied: cancel the subscription", 0, c.id]);
  });
});

describe("skipped and canceled", () => {
  it("skipped: the statement says why; the preview keeps the old terms", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), planId: t.pro });
    t.billing.updatePlan(t.pro, { active: false });
    await t.run(at(2025, 2, 14));
    expect(scheduleLines(t).at(-1)).toEqual([`Skipped: plan ${t.pro} (plan ${t.pro} is no longer active)`, 0, c.id]);
    expect(statement(t).lines.filter((l) => l.kind === "invoice").map((l) => l.scheduledChangeId)).toEqual([undefined]);
    expect(previewLines(t, sub)).toEqual([["Basic x 2 (28 Feb 2025 to 31 Mar 2025)", 2000, null]]);
  });

  it("canceled: the statement says by whom or why; the preview keeps the old terms", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 9 });
    expect(previewLines(t, sub)[0]![2]).toBe(c.id);
    t.clock.set(at(2025, 2, 3));
    t.billing.cancelScheduledChange(sub, c.id);
    expect(scheduleLines(t).at(-1)).toEqual(["Canceled: quantity 9 (canceled by request)", 0, c.id]);
    expect(previewLines(t, sub)).toEqual([["Basic x 2 (28 Feb 2025 to 31 Mar 2025)", 2000, null]]);
  });
});
