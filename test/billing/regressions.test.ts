import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../src/gateway/gateway.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { at } from "../fixtures.js";

const MONTH = { unit: "month", count: 1 } as const;
const YEAR = { unit: "year", count: 1 } as const;

function engine(gateway: PaymentGateway = new FakeGateway(), path = ":memory:", clock = new ManualClock(at(2025, 1, 31))) {
  const billing = new Billing(Store.open(path), gateway, clock);
  return { billing, store: billing.store, clock };
}

describe("an interval change with prorationBehavior 'none' bills the new period", () => {
  function setup(withUsage = false) {
    const t = engine();
    const usage = withUsage ? { usage: { meter: "calls", aggregation: "sum", includedUnits: 0, pricing: { model: "per_unit", unitAmount: 2 } } } : {};
    const monthly = t.billing.createPlan({ name: "Monthly", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 }, ...usage });
    const yearly = t.billing.createPlan({ name: "Yearly", currency: "USD", interval: YEAR, pricing: { model: "flat", amount: 30000 } });
    const customer = t.billing.createCustomer({ email: "none@example.com", name: "None" });
    return { ...t, monthly, yearly, customer };
  }

  it("immediately: the year is invoiced and charged in full, with no credit for the unused month", async () => {
    const t = setup();
    const { subscription } = await t.billing.createSubscription({ customerId: t.customer.id, planId: t.monthly.id });
    t.clock.set(at(2025, 2, 14));
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: t.yearly.id, prorationBehavior: "none" });
    expect(invoice).not.toBeNull();
    expect(invoice!.lines.map((l) => [l.kind, l.amount, l.periodStart, l.periodEnd])).toEqual([["subscription", 30000, at(2025, 2, 14), at(2026, 2, 14)]]);
    expect(invoice).toMatchObject({ total: 30000, status: "paid", periodStart: at(2025, 2, 14), periodEnd: at(2026, 2, 14) });
  });

  it("immediately: usage already recorded on the old plan is billed, not dropped", async () => {
    const t = setup(true);
    const { subscription } = await t.billing.createSubscription({ customerId: t.customer.id, planId: t.monthly.id });
    t.clock.set(at(2025, 2, 10));
    t.billing.recordUsage(subscription.id, { meter: "calls", quantity: 250, idempotencyKey: "k1" });
    t.clock.set(at(2025, 2, 14));
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: t.yearly.id, prorationBehavior: "none" });
    expect(invoice!.lines.map((l) => [l.kind, l.amount])).toEqual([["subscription", 30000], ["usage", 500]]);
  });

  it("scheduled: the run invoices the year at effectiveAt", async () => {
    const t = setup();
    const { subscription } = await t.billing.createSubscription({ customerId: t.customer.id, planId: t.monthly.id });
    t.billing.scheduleChange(subscription.id, { effectiveAt: at(2025, 2, 14), planId: t.yearly.id, prorationBehavior: "none" });
    t.clock.set(at(2025, 2, 14));
    const run = await t.billing.runDue();
    expect(run.invoices).toBe(1);
    const year = t.store.listInvoicesForSubscription(subscription.id).find((i) => i.periodStart === at(2025, 2, 14))!;
    expect(year.lines.map((l) => [l.kind, l.amount])).toEqual([["subscription", 30000]]);
  });
});

describe("two engines collecting the same invoice at once", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  /** Two engines on one database file and one gateway (idempotent by key, as the PaymentGateway contract requires). */
  async function twoEngines(gateway: PaymentGateway) {
    dir = mkdtempSync(join(tmpdir(), "billkeeper-twin-"));
    const path = join(dir, "shared.db");
    const clock = new ManualClock(at(2025, 1, 31));
    const a = engine(gateway, path, clock);
    const b = engine(gateway, path, clock);
    const plan = a.billing.createPlan({ name: "P", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
    const customer = a.billing.createCustomer({ email: "twin@example.com", name: "Twin" });
    const { subscription } = await a.billing.createSubscription({ customerId: customer.id, planId: plan.id });
    clock.set(at(2025, 2, 28));
    return { a, b, customer, subscription, clock };
  }

  it("records the one charge once and creates no credit the customer never paid for", async () => {
    const gateway = new FakeGateway();
    const t = await twoEngines(gateway);
    const [ra, rb] = await Promise.all([t.a.billing.runDue(), t.b.billing.runDue()]);
    const renewal = t.a.store.listInvoicesForSubscription(t.subscription.id).find((i) => i.periodStart === at(2025, 2, 28))!;
    expect(gateway.charges.filter((c) => c.idempotencyKey.startsWith(renewal.id))).toHaveLength(1);
    expect(t.a.store.listPaymentsForInvoice(renewal.id)).toHaveLength(1);
    expect(t.a.store.requireInvoice(renewal.id)).toMatchObject({ status: "paid", amountPaid: 3000 });
    expect(t.a.store.requireCustomer(t.customer.id).balance).toBe(0);
    expect(t.a.store.listBalanceEntries(t.customer.id)).toEqual([]);
    expect([...ra.collected, ...rb.collected].map((c) => c.outcome).sort()).toEqual(["paid", "skipped"]);
    expect(verifyIntegrity(t.a.billing.ctx).ok).toBe(true);
    t.a.store.close();
    t.b.store.close();
  });

  it("records a declined charge once and schedules one retry", async () => {
    const gateway = new FakeGateway();
    const t = await twoEngines(gateway);
    gateway.decline(t.customer.id, "insufficient_funds");
    await Promise.all([t.a.billing.runDue(), t.b.billing.runDue()]);
    const renewal = t.a.store.listInvoicesForSubscription(t.subscription.id).find((i) => i.periodStart === at(2025, 2, 28))!;
    expect(t.a.store.listPaymentsForInvoice(renewal.id).map((p) => [p.status, p.attempt])).toEqual([["failed", 1]]);
    expect(t.a.store.requireInvoice(renewal.id)).toMatchObject({ status: "open", attemptCount: 1 });
    t.a.store.close();
    t.b.store.close();
  });

  it("the integrity check reports a charge recorded twice (the trace the old behavior left behind)", async () => {
    const t = await twoEngines(new FakeGateway());
    await t.a.billing.runDue();
    const renewal = t.a.store.listInvoicesForSubscription(t.subscription.id).find((i) => i.periodStart === at(2025, 2, 28))!;
    const [payment] = t.a.store.listPaymentsForInvoice(renewal.id);
    t.a.store.putPayment({ ...payment!, id: "pay_duplicate00000000" });
    const report = verifyIntegrity(t.a.billing.ctx);
    const found = report.findings.filter((f) => f.check === "duplicate-payment");
    expect(found.map((f) => f.subject)).toEqual([renewal.id]);
    expect(found[0]!.message).toContain("pay_duplicate00000000");
    expect(found[0]!.message).toContain(payment!.id);
    t.a.store.close();
    t.b.store.close();
  });

  it("still keeps real money as credit when the invoice is voided while its charge is in flight", async () => {
    // A gateway that takes the money, but the invoice is voided by someone else before the result is recorded.
    const inner = new FakeGateway();
    let onCharge: (() => void) | null = null;
    const gateway: PaymentGateway = {
      async charge(req: ChargeRequest): Promise<ChargeResult> {
        const r = await inner.charge(req);
        onCharge?.();
        return r;
      },
      refund: (req: RefundRequest): Promise<RefundResult> => inner.refund(req),
    };
    const t = await twoEngines(gateway);
    onCharge = () => {
      onCharge = null;
      const open = t.b.store.listInvoicesForSubscription(t.subscription.id).find((i) => i.status === "open")!;
      t.b.billing.voidInvoice(open.id);
    };
    await t.a.billing.runDue();
    expect(t.a.store.requireCustomer(t.customer.id).balance).toBe(3000);
    expect(t.a.store.listBalanceEntries(t.customer.id).map((e) => e.reason)).toEqual(["payment received for an invoice that was closed meanwhile"]);
    t.a.store.close();
    t.b.store.close();
  });
});

describe("tax on a net credit (per-invoice rounding, the default)", () => {
  it("a mid-period downgrade gives the tax back, and verify flags invoices the old rounding got wrong", async () => {
    const t = engine(new FakeGateway(), ":memory:", new ManualClock(at(2024, 1, 31)));
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    const pro = t.billing.createPlan({ name: "Pro", currency: "EUR", interval: MONTH, pricing: { model: "flat", amount: 4999 } });
    const basic = t.billing.createPlan({ name: "Basic", currency: "EUR", interval: MONTH, pricing: { model: "flat", amount: 2999 } });
    const customer = t.billing.createCustomer({ email: "vat@example.com", name: "VAT", country: "DE" });
    const { subscription } = await t.billing.createSubscription({ customerId: customer.id, planId: pro.id });
    t.clock.set(at(2024, 2, 14));
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: basic.id });
    // 15 of 29 days: credit 4999 x 15/29 = 2585.69 -> 2586, charge 2999 x 15/29 = 1551.21 -> 1551; net -1035; tax -196.65 -> -197.
    expect(invoice).toMatchObject({ subtotal: -1035, taxExclusive: -197, total: 0, balanceCredited: 1232 });
    expect(t.store.requireCustomer(customer.id).balance).toBe(1232);
    expect(verifyIntegrity(t.billing.ctx).findings.filter((f) => f.check === "tax-on-credit")).toEqual([]);
    // What the old allocation stored for the same invoice: +197 of tax on a -1035 credit.
    const lines = invoice!.lines.map((l, i) => ({ ...l, taxAmount: i === 0 ? 492 : -295 }));
    t.store.putInvoice({ ...invoice!, lines, taxExclusive: 197, balanceCredited: 838 });
    expect(verifyIntegrity(t.billing.ctx).findings).toContainEqual(expect.objectContaining({ check: "tax-on-credit", subject: invoice!.id, severity: "warning" }));
  });
});

