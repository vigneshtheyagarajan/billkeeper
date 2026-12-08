import { describe, expect, it } from "vitest";
import { jsonLogger } from "../../src/util/log.js";
import { at } from "../fixtures.js";
import { kit } from "./kit.js";

/** One log line per applied scheduled change: ids and dates only, never a secret or personal data. */

const SECRETS = {
  email: "very.private.person@example.com",
  name: "Private Person",
  couponCode: "SECRETCOUPON90",
  reason: "moving to a competitor, card 4242",
  webhookSecret: "whsec_0123456789abcdefTOPSECRET",
  apiKey: "api-key-that-must-never-be-logged",
};

describe("the applied-change log line", () => {
  it("is written once per applied change, through every path, with the ids and nothing else", async () => {
    const lines: string[] = [];
    const t = kit({ logger: jsonLogger((l) => void lines.push(l), "debug", () => at(2025, 1, 1)) });
    t.store.putWebhook({ id: "whk_logtest000000000", url: "https://example.com/h", secret: SECRETS.webhookSecret, events: ["*"], active: true, createdAt: t.clock.now() });
    t.billing.createCoupon({ code: SECRETS.couponCode, kind: "percent", percentOff: "90", duration: "forever" });
    const person = t.billing.createCustomer({ email: SECRETS.email, name: SECRETS.name });
    const metered = t.billing.createPlan({
      name: "Metered", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 500 },
      usage: { meter: "calls", aggregation: "sum", includedUnits: 0, pricing: { model: "per_unit", unitAmount: 1 } },
    });
    const a = (await t.billing.createSubscription({ customerId: person.id, planId: t.basic })).subscription.id;
    const b = (await t.billing.createSubscription({ customerId: person.id, planId: metered.id })).subscription.id;
    const c = (await t.billing.createSubscription({ customerId: person.id, planId: t.basic })).subscription.id;
    t.billing.recordUsage(b, { meter: "calls", quantity: 40, idempotencyKey: "u1" });
    const mid = t.billing.scheduleChange(a, { effectiveAt: at(2025, 2, 10), planId: t.pro, couponCode: SECRETS.couponCode });
    const renewal = t.billing.scheduleChange(a, { atPeriodEnd: true, quantity: 4 });
    const leave = t.billing.scheduleChange(b, { effectiveAt: at(2025, 2, 12), cancel: true, reason: SECRETS.reason });
    const held = t.billing.scheduleChange(c, { effectiveAt: at(2025, 2, 14), quantity: 5 });
    const skipped = t.billing.scheduleChange(c, { effectiveAt: at(2025, 2, 20), planId: t.yearly });
    t.billing.cancelScheduledChange(a, t.billing.scheduleChange(a, { effectiveAt: at(2025, 2, 11), quantity: 9 }).id);
    t.clock.set(at(2025, 2, 5));
    t.billing.pauseSubscription(c, { resumesAt: "2025-02-16T09:00:00Z" });
    t.billing.previewNextInvoice(a); // a simulation: must not log
    t.billing.updatePlan(t.yearly, { active: false });
    for (const d of [10, 12, 16, 20, 28]) await t.run(at(2025, 2, d));

    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed.map((p) => p.changeId)).toEqual([mid.id, leave.id, held.id, renewal.id]); // not the skipped or withdrawn ones
    expect(parsed.every((p) => p.msg === "scheduled change applied" && p.level === "info")).toBe(true);
    for (const p of parsed) {
      expect(Object.keys(p).sort()).toEqual(["changeId", "customerId", "effectiveAt", "invoiceIds", "kinds", "level", "msg", "subscriptionId", "t", "timing"]);
      expect(p.customerId).toBe(person.id);
      expect(p.subscriptionId).toMatch(/^sub_[0-9a-z]{16}$/);
      for (const id of p.invoiceIds) expect(id).toMatch(/^inv_[0-9a-z]{16}$/);
    }
    expect(parsed[0]).toMatchObject({ subscriptionId: a, timing: "mid_period", kinds: ["plan", "coupon"], effectiveAt: "2025-02-10T09:00:00.000Z", invoiceIds: [expect.any(String)] });
    expect(parsed[1]).toMatchObject({ subscriptionId: b, timing: "mid_period", kinds: ["cancel"], invoiceIds: [expect.any(String)] }); // its final usage
    expect(parsed[2]).toMatchObject({ subscriptionId: c, timing: "resume", kinds: ["quantity"], invoiceIds: [] });
    expect(parsed[3]).toMatchObject({ subscriptionId: a, timing: "renewal", kinds: ["quantity"] });
    const all = lines.join("\n");
    for (const [what, secret] of Object.entries(SECRETS)) expect(all.includes(secret), `${what} must not be logged`).toBe(false);
    expect(t.store.requireScheduledChange(skipped.id).status).toBe("skipped");
  });

  it("is silent by default (the library's default logger), so embedding code and the demo see nothing", async () => {
    const t = kit();
    const writes: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((s: string) => {
      writes.push(String(s));
      return true;
    }) as typeof process.stderr.write;
    try {
      const sub = await t.subscribe();
      t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 10), quantity: 3 });
      await t.run(at(2025, 2, 10));
    } finally {
      process.stderr.write = original;
    }
    expect(writes.join("")).not.toContain("scheduled change applied");
  });
});
