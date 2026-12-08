import { Billing } from "../../src/billing/engine.js";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";

/**
 * Real webhook deliveries of every scheduled-change event, for docs/guide-webhooks.md: a scenario on an in-memory
 * engine (manual clock), every delivery captured as sent, then one sample per event kind (and per cancellation
 * cause), with ids replaced by stable placeholders (sch_0000000000000001, ...) in order of appearance.
 */

export interface Sample {
  readonly title: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

export async function webhookSamples(): Promise<Sample[]> {
  const clock = new ManualClock("2025-04-01T09:00:00Z");
  const store = Store.open();
  const billing = new Billing(store, new FakeGateway(), clock);
  store.putWebhook({ id: "whk_0000000000000001", url: "https://hooks.example.com/billkeeper", secret: "whsec_example_0123456789abcdef", events: ["subscription.*"], active: true, createdAt: clock.now() });
  const team = billing.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const business = billing.createPlan({ name: "Business", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 2500 } });
  const retired = billing.createPlan({ name: "Retired", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
  const c = billing.createCustomer({ email: "hooks@example.com", name: "Hooks" });
  const sub = (await billing.createSubscription({ customerId: c.id, planId: team.id, quantity: 2 })).subscription;

  // Applied in the middle of the period: a plan and quantity change with a coupon.
  billing.scheduleChange(sub.id, { effectiveAt: "2025-04-16T09:00:00Z", planId: business.id, quantity: 3, couponCode: "SAVE20" });
  // Withdrawn (cause requested).
  const withdrawn = billing.scheduleChange(sub.id, { effectiveAt: "2025-04-20T09:00:00Z", quantity: 9 });
  billing.cancelScheduledChange(sub.id, withdrawn.id);
  // Superseded by an immediate change of the same field (cause superseded).
  billing.scheduleChange(sub.id, { effectiveAt: "2025-04-25T09:00:00Z", quantity: 5 });
  // Skipped at the renewal: its plan is archived before the date.
  billing.scheduleChange(sub.id, { atPeriodEnd: true, planId: retired.id, removeCoupon: true });
  billing.updatePlan(retired.id, { active: false });
  clock.set("2025-04-16T09:00:00Z");
  await billing.runDue();
  clock.set("2025-04-18T09:00:00Z");
  await billing.changeSubscription(sub.id, { quantity: 4 });
  clock.set("2025-05-01T09:00:00Z");
  await billing.runDue();
  // A cancellation on the next renewal (applied: it sets cancel at period end).
  billing.scheduleChange(sub.id, { atPeriodEnd: true, cancel: true, reason: "switching tools" });
  // A second subscription with a change still pending when it is canceled at once (cause subscription_ended).
  const other = (await billing.createSubscription({ customerId: c.id, planId: team.id, quantity: 1 })).subscription;
  billing.scheduleChange(other.id, { effectiveAt: "2025-05-25T09:00:00Z", quantity: 2 });
  clock.set("2025-05-10T09:00:00Z");
  billing.cancelSubscription(other.id, { atPeriodEnd: false, reason: "closed the account" });
  clock.set("2025-06-01T09:00:00Z");
  await billing.runDue();

  const sent: Array<{ headers: Record<string, string>; body: string }> = [];
  await dispatchDue(billing.ctx, {
    limit: 10_000,
    fetcher: async (_url, init) => {
      sent.push({ headers: init.headers, body: init.body });
      return { status: 204 };
    },
  });
  store.close();

  const wanted: Array<[string, (d: { type: string; data: Record<string, unknown> }) => boolean]> = [
    ["subscription.change_scheduled", (d) => d.type === "subscription.change_scheduled"],
    ["subscription.scheduled_change_applied (mid-period, with the changes it made)", (d) => d.type === "subscription.scheduled_change_applied" && d.data["timing"] === "mid_period"],
    ["subscription.plan_changed (caused by that change)", (d) => d.type === "subscription.plan_changed" && "scheduledChangeId" in d.data],
    ["subscription.quantity_changed (caused by that change)", (d) => d.type === "subscription.quantity_changed" && "scheduledChangeId" in d.data],
    ["subscription.coupon_applied (caused by that change)", (d) => d.type === "subscription.coupon_applied" && "scheduledChangeId" in d.data],
    ["subscription.scheduled_change_canceled (cause requested)", (d) => d.type === "subscription.scheduled_change_canceled" && d.data["cause"] === "requested"],
    ["subscription.scheduled_change_canceled (cause superseded)", (d) => d.type === "subscription.scheduled_change_canceled" && d.data["cause"] === "superseded"],
    ["subscription.scheduled_change_skipped", (d) => d.type === "subscription.scheduled_change_skipped"],
    ["subscription.scheduled_change_applied (a cancellation on the renewal)", (d) => d.type === "subscription.scheduled_change_applied" && (d.data["action"] as { type: string }).type === "cancel"],
    ["subscription.cancel_scheduled (caused by that change)", (d) => d.type === "subscription.cancel_scheduled" && "scheduledChangeId" in d.data],
    ["subscription.scheduled_change_canceled (cause subscription_ended)", (d) => d.type === "subscription.scheduled_change_canceled" && d.data["cause"] === "subscription_ended"],
  ];
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  const stable = (s: string) =>
    s.replace(/\b([a-z]+)_([0-9a-z]{16})\b/g, (id, kind: string) => {
      let n = names.get(id);
      if (!n) {
        const k = (counts.get(kind) ?? 0) + 1;
        counts.set(kind, k);
        n = `${kind}_${String(k).padStart(16, "0")}`;
        names.set(id, n);
      }
      return n;
    });
  // Name every id in delivery order, so a sample's ids do not depend on which samples are shown.
  for (const s of sent) stable(s.body), stable(JSON.stringify(s.headers));
  return wanted.map(([title, match]) => {
    const s = sent.find((x) => match(JSON.parse(x.body)));
    if (!s) throw new Error(`no delivery for ${title}`);
    const headers = JSON.parse(stable(JSON.stringify(s.headers))) as Record<string, string>;
    return { title, headers: { ...headers, "billkeeper-signature": headers["billkeeper-signature"]!.replace(/v1=[0-9a-f]+/, "v1=<64 hex digits>") }, body: JSON.parse(stable(s.body)) };
  });
}

/** The samples as they appear in the guide: one JSON block per delivery, headers then body. */
export async function renderSamples(): Promise<string> {
  const out: string[] = [];
  for (const s of await webhookSamples()) {
    out.push(`### ${s.title}`, "", "```http", ...Object.entries(s.headers).filter(([k]) => k.startsWith("billkeeper-") || k === "content-type").map(([k, v]) => `${k}: ${v}`), "", JSON.stringify(s.body, null, 2), "```", "");
  }
  return out.join("\n");
}
