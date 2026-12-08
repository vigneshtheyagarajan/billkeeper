import { Store } from "../../src/storage/store.js";
import { fileEngine } from "./kit.js";

/**
 * A small book of subscriptions whose scheduled changes all come due at one billing run (RUN_AT): changes on the
 * renewal date, mid-period changes (prorated), a scheduled cancellation, a coupon, a cancel at period end and a card
 * that declines. Built the same way for a given seed, so a run by two engines at once can be compared with a run by one.
 */

export const START = Date.UTC(2025, 0, 31, 9);
/** The renewal of every subscription started at START (31 January clamps to 28 February). */
export const RUN_AT = Date.UTC(2025, 1, 28, 9);

export async function buildScenario(path: string, seed: number, declined: (customerId: string) => void = () => {}, count = 4 + (seed % 4)): Promise<{ changes: number }> {
  const e = fileEngine(path, { start: START });
  const b = e.billing;
  const seats = b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const pro = b.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const yearly = b.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "per_unit", unitAmount: 10000 } });
  b.createCoupon({ code: "TENOFF", kind: "percent", percentOff: "10", duration: "forever" });
  let changes = 0;
  for (let i = 0; i < count; i++) {
    const c = b.createCustomer({ email: `c${i}@example.com`, name: `C${i}` });
    const sub = (await b.createSubscription({ customerId: c.id, planId: seats.id, quantity: 1 + ((seed + i) % 4) })).subscription;
    const kind = (seed + i) % 6;
    if (kind === 0) b.scheduleChange(sub.id, { atPeriodEnd: true, planId: pro.id });
    if (kind === 1) b.scheduleChange(sub.id, { effectiveAt: START + (5 + ((seed * 3 + i) % 20)) * 86_400_000, quantity: 5 });
    if (kind === 2) b.scheduleChange(sub.id, { effectiveAt: START + 10 * 86_400_000, cancel: true, creditUnused: true });
    if (kind === 3) {
      b.scheduleChange(sub.id, { effectiveAt: START + 7 * 86_400_000, planId: yearly.id });
      b.scheduleChange(sub.id, { effectiveAt: START + 20 * 86_400_000, couponCode: "TENOFF" });
      changes += 1;
    }
    if (kind === 4) {
      b.scheduleChange(sub.id, { atPeriodEnd: true, quantity: 6, couponCode: "TENOFF" });
      declined(c.id);
    }
    if (kind === 5) b.cancelSubscription(sub.id, { atPeriodEnd: true });
    else changes += 1;
  }
  e.store.close();
  return { changes };
}

/** What a run produced, without ids: to compare a run by two engines with a run by one. */
export function summary(path: string) {
  const store = Store.open(path);
  try {
    const email = new Map(store.db.all("SELECT id, data FROM customers").map((r) => [String(r["id"]), JSON.parse(String(r["data"])).email as string]));
    const invoices = store.db.all("SELECT data FROM invoices").map((r) => {
      const i = JSON.parse(String(r["data"]));
      return `${email.get(i.customerId)} ${i.periodStart} ${i.status} ${i.total} ${i.amountPaid} ${i.lines.map((l: any) => `${l.kind}:${l.amount}`).join(",")}`;
    }).sort();
    const events: Record<string, number> = {};
    for (const r of store.db.all("SELECT type, COUNT(*) AS n FROM events GROUP BY type")) events[String(r["type"])] = Number(r["n"]);
    const changes = store.db.all("SELECT status, COUNT(*) AS n FROM scheduled_changes GROUP BY status").map((r) => `${r["status"]}:${r["n"]}`).sort();
    const subs = store.db.all("SELECT data FROM subscriptions").map((r) => {
      const s = JSON.parse(String(r["data"]));
      return `${email.get(s.customerId)} ${s.status} ${s.quantity} ${s.currentPeriodStart} ${s.currentPeriodEnd} ${s.couponId !== null}`;
    }).sort();
    const payments = store.db.all("SELECT json_extract(data, '$.status') AS s, COUNT(*) AS n, SUM(json_extract(data, '$.amount')) AS a FROM payments GROUP BY s").map((r) => `${r["s"]}:${r["n"]}:${r["a"]}`).sort();
    return { invoices, events, changes, subs, payments };
  } finally {
    store.close();
  }
}
