/**
 * The steps that write the "old book": a database with a bit of everything the original code (0.1.0, before any
 * scheduled-change work) could store. They use only what 0.1.0's engine offers, so the same steps run on the original
 * code (to make the fixture, see generate.ts) and on the current code (to compare with the upgraded fixture).
 *
 * Everything is deterministic: a manual clock, a gateway that answers by customer, fixed webhook secrets. The ids are
 * random unless the caller makes them deterministic (generate.ts does); the tests compare books with ids mapped to
 * their order of appearance.
 */

/** The parts of an engine the steps need, from whichever source tree. */
export interface Engine {
  Billing: new (store: any, gateway: any, clock: any, options?: any) => any;
  Store: { open(path: string): any };
  ManualClock: new (start: number | string) => any;
  dispatchDue: (ctx: any, options: any) => Promise<unknown>;
}

export const START = Date.UTC(2025, 0, 31, 9);
/** When the book ends: carl's renewal has just failed (past due), gus gave up (unpaid). */
export const END = Date.UTC(2025, 2, 11, 9);

/** A gateway that declines listed customers, answers the same key the same way, and can be slow. */
export class BookGateway {
  readonly declined = new Set<string>();
  readonly byKey = new Map<string, any>();
  delayMs = 0;
  private n = 0;
  async charge(req: { customerId: string; amount: number; idempotencyKey: string }): Promise<any> {
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const seen = this.byKey.get(req.idempotencyKey);
    if (seen) return seen;
    this.n += 1;
    const ref = `ch_book_${String(this.n).padStart(6, "0")}`;
    const result = this.declined.has(req.customerId) ? { ok: false, code: "insufficient_funds", message: "declined", ref } : { ok: true, ref };
    this.byKey.set(req.idempotencyKey, result);
    return result;
  }
  async refund(): Promise<any> {
    this.n += 1;
    return { ok: true, ref: `re_book_${String(this.n).padStart(6, "0")}` };
  }
}

export interface BookOptions {
  /**
   * Reproduce the 0.1.0 two-engine replay bug: two engines charge one invoice at the same moment and both record the
   * charge. Only the original code records it twice; leave it out when the book is to be compared across versions.
   */
  readonly replayRace?: boolean;
}

/** Write the book into a new database file at `path`. Returns the gateway (for later charges) and ids of interest. */
export async function writeBook(e: Engine, path: string, options: BookOptions = {}) {
  const clock = new e.ManualClock(START);
  const gateway = new BookGateway();
  const store = e.Store.open(path);
  const b = new e.Billing(store, gateway, clock);
  const month = { unit: "month", count: 1 };

  // Catalog, tax and policies.
  const basic = b.createPlan({ name: "Basic", currency: "EUR", interval: month, pricing: { model: "flat", amount: 2999 } });
  const seats = b.createPlan({ name: "Seats", currency: "EUR", interval: month, pricing: { model: "per_unit", unitAmount: 1000 }, metadata: { tier: "team" } });
  const yearly = b.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "tiered_graduated", tiers: [{ upTo: 5, unitAmount: 10000 }, { upTo: null, unitAmount: 8000, flatAmount: 500 }] } });
  const metered = b.createPlan({
    name: "Metered", currency: "EUR", interval: month, pricing: { model: "flat", amount: 500 },
    usage: { meter: "calls", aggregation: "sum", includedUnits: 10, pricing: { model: "per_unit", unitAmount: 2 } },
  });
  const trialPlan = b.createPlan({ name: "Trial", currency: "EUR", interval: month, pricing: { model: "flat", amount: 1500 }, trialDays: 14 });
  b.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
  const old = b.createCoupon({ code: "OLDONE", kind: "fixed", amountOff: 100, currency: "EUR", duration: "once" });
  b.deactivateCoupon(old.id);
  b.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  b.setTaxConfig({ sellerCountry: "FR", reverseChargeCountries: [], rounding: "per_invoice" });
  b.setDunningPolicy({ retryDays: [1, 3], finalAction: "mark_unpaid" });

  // Webhook endpoints: one for everything, one for invoices (switched off later), one for nothing that happens.
  store.putWebhook({ id: "whk_bookall000000000", url: "https://hooks.example.com/all", secret: "whsec_book_all_0000000000", events: ["*"], active: true, createdAt: clock.now() });
  store.putWebhook({ id: "whk_bookinv000000000", url: "https://hooks.example.com/invoices", secret: "whsec_book_inv_0000000000", events: ["invoice.*"], active: true, createdAt: clock.now() });
  store.putWebhook({ id: "whk_bookquiet0000000", url: "https://hooks.example.com/quiet", secret: "whsec_book_quiet000000000", events: ["coupon.deactivated"], active: true, createdAt: clock.now() });

  const customer = (email: string, name: string, extra: Record<string, unknown> = {}) => b.createCustomer({ email, name, ...extra });
  const anna = customer("anna@example.com", "Anna", { country: "DE", metadata: { crm: "42" } });
  const bob = customer("bob@example.com", "Bob");
  const carl = customer("carl@example.com", "Carl");
  const dora = customer("dora@example.com", "Dora");
  const eve = customer("eve@example.com", "Eve");
  const finn = customer("finn@example.com", "Finn");
  const gus = customer("gus@example.com", "Gus");
  const hal = customer("hal@example.com", "Hal", { country: "US" });
  const ivy = customer("ivy@example.com", "Ivy");
  const jo = customer("jo@example.com", "Jo");

  // Subscriptions in every status by the end.
  const active = (await b.createSubscription({ customerId: anna.id, planId: seats.id, quantity: 2, couponCode: "SAVE20" })).subscription;
  const ending = (await b.createSubscription({ customerId: bob.id, planId: basic.id })).subscription;
  const trialing = (await b.createSubscription({ customerId: dora.id, planId: trialPlan.id, trialDays: 60 })).subscription;
  const paused = (await b.createSubscription({ customerId: eve.id, planId: basic.id })).subscription;
  const canceled = (await b.createSubscription({ customerId: finn.id, planId: seats.id, quantity: 4 })).subscription;
  gateway.declined.add(gus.id);
  const unpaidInvoice = (await b.createSubscription({ customerId: gus.id, planId: basic.id })).invoice;
  const usage = (await b.createSubscription({ customerId: hal.id, planId: metered.id })).subscription;
  const yearlySub = (await b.createSubscription({ customerId: jo.id, planId: yearly.id, quantity: 7 })).subscription;
  b.recordUsage(usage.id, { meter: "calls", quantity: 40, idempotencyKey: "batch-1" });
  b.recordUsage(usage.id, { meter: "calls", quantity: 40, idempotencyKey: "batch-1" });
  b.recordUsage(usage.id, { meter: "calls", quantity: 7, idempotencyKey: "batch-2" });

  // Mid-period: an upgrade for a taxed customer, a cancel at period end, a pause with a resume date, a cancel now.
  clock.set(Date.UTC(2025, 1, 10, 9));
  const carlSub = (await b.createSubscription({ customerId: carl.id, planId: seats.id, quantity: 3 })).subscription;
  clock.set(Date.UTC(2025, 1, 14, 9));
  await b.changeSubscription(active.id, { quantity: 3 });
  b.cancelSubscription(ending.id, { atPeriodEnd: true, reason: "too expensive" });
  b.pauseSubscription(paused.id, { resumesAt: Date.UTC(2025, 3, 1, 9) });
  b.cancelSubscription(canceled.id, { atPeriodEnd: false, reason: "switching", creditUnused: true });
  b.adjustBalance(anna.id, 250, "goodwill");

  // Money moving the other way: a partial refund to the card and one to the balance, each with its credit note.
  const annaFirst = store.listInvoicesForSubscription(active.id).find((i: any) => i.periodStart === active.currentPeriodStart);
  const annaPayment = store.listPaymentsForInvoice(annaFirst.id).find((p: any) => p.status === "succeeded");
  await b.refundPayment({ paymentId: annaPayment.id, amount: 300, reason: "goodwill" });
  await b.refundPayment({ paymentId: annaPayment.id, amount: 200, reason: "service credit", toBalance: true });

  // Three invoices that end up paid by hand, void and uncollectible.
  gateway.declined.add(ivy.id);
  const i1 = (await b.createSubscription({ customerId: ivy.id, planId: basic.id })).invoice;
  const ivySub = store.requireSubscription(i1.subscriptionId);
  b.payManually(i1.id, "wire-42");
  b.cancelSubscription(ivySub.id, { atPeriodEnd: false });
  const i2 = (await b.createSubscription({ customerId: ivy.id, planId: basic.id })).invoice;
  b.voidInvoice(i2.id);
  b.cancelSubscription(i2.subscriptionId, { atPeriodEnd: false });
  const i3 = (await b.createSubscription({ customerId: ivy.id, planId: basic.id })).invoice;
  b.markUncollectible(i3.id);
  b.cancelSubscription(i3.subscriptionId, { atPeriodEnd: false });

  // A stored API answer for an idempotency key, as the server keeps it.
  store.putIdempotent("book-key-00000001", "0".repeat(64), JSON.stringify({ id: anna.id }), 201, clock.now());

  // Webhooks: most deliveries succeed; the invoice endpoint answers 500 for a while (retries pending), then is
  // switched off; deliveries made here must never be sent again after an upgrade.
  const sent: string[] = [];
  const fetcher = async (url: string, init: { headers: Record<string, string> }) => {
    sent.push(init.headers["billkeeper-delivery"] as string);
    return { status: url.endsWith("/invoices") ? 500 : 200 };
  };
  await e.dispatchDue(b.ctx, { fetcher, limit: 100_000 });

  // The billing run through renewals, failed retries and dunning.
  for (const at of [Date.UTC(2025, 1, 28, 9), Date.UTC(2025, 2, 1, 9), Date.UTC(2025, 2, 4, 9)]) {
    clock.set(at);
    await b.runDue();
  }
  await e.dispatchDue(b.ctx, { fetcher, limit: 100_000 });
  store.putWebhook({ ...store.getWebhook("whk_bookinv000000000"), active: false });
  gateway.declined.add(carl.id);
  clock.set(END);
  await b.runDue();

  if (options.replayRace) {
    // Two engines on this file charge one new invoice at the same moment (a slow gateway makes them overlap).
    gateway.declined.delete(ivy.id);
    const extra = (await b.createSubscription({ customerId: ivy.id, planId: seats.id, quantity: 1 })).subscription;
    gateway.declined.add(ivy.id);
    const inv = store.listInvoicesForSubscription(extra.id).find((i: any) => i.status === "paid");
    void inv;
    const open = (await b.changeSubscription(extra.id, { quantity: 5, prorationBehavior: "create_prorations" })).invoice;
    gateway.declined.delete(ivy.id);
    gateway.delayMs = 30;
    const other = new e.Billing(e.Store.open(path), gateway, clock);
    await Promise.all([b.collectInvoice(open.id), other.collectInvoice(open.id)]);
    gateway.delayMs = 0;
    other.store.close();
  }

  store.close();
  return {
    ids: { anna: anna.id, bob: bob.id, carl: carl.id, dora: dora.id, eve: eve.id, finn: finn.id, gus: gus.id, hal: hal.id, ivy: ivy.id, jo: jo.id },
    subscriptions: { active: active.id, ending: ending.id, trialing: trialing.id, paused: paused.id, canceled: canceled.id, pastDue: carlSub.id, usage: usage.id, yearly: yearlySub.id },
    unpaidInvoice: unpaidInvoice.id,
    sent,
  };
}
