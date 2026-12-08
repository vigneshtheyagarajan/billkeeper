/**
 * src/storage/store.ts: every read and write the engine needs (docs/architecture.md "Layers": each entity is a JSON
 * document in `data`; the other columns exist to index, look up or make rows unique; money columns are integers).
 */
import { describe, expect, it, onTestFinished } from "vitest";
import { type Invoice, buildInvoice } from "../../src/core/invoice.js";
import { DEFAULT_DUNNING } from "../../src/core/dunning.js";
import { DEFAULT_TAX_CONFIG } from "../../src/core/tax.js";
import type { Subscription } from "../../src/core/subscription.js";
import { Store } from "../../src/storage/store.js";
import { ConflictError, NotFoundError, StateError } from "../../src/util/errors.js";
import {
  DAY,
  buildArgs,
  couponFixture,
  customerFixture,
  deliveryFixture,
  invoiceFixture,
  lineFixture,
  paymentFixture,
  planFixture,
  subscriptionIn,
  taxRate,
  usageRecord,
  utc,
  webhookFixture,
} from "../helpers/index.js";

function openStore(): Store {
  const s = Store.open();
  onTestFinished(() => s.close());
  return s;
}

/** A store with the customer the invoice and subscription fixtures point at. */
function seeded(): Store {
  const s = openStore();
  s.insertCustomer(customerFixture({ id: "cus_fixture", email: "fixture@example.test" }));
  return s;
}

/** Walks every page of a paged listing. */
function allPages<T extends { id: string }>(fetch: (after: string | null) => { items: T[]; next: string | null }): { ids: string[]; pages: number } {
  const ids: string[] = [];
  let after: string | null = null;
  let pages = 0;
  for (;;) {
    const page = fetch(after);
    pages += 1;
    ids.push(...page.items.map((i) => i.id));
    if (page.next === null) return { ids, pages };
    after = page.next;
  }
}

describe("customers", () => {
  it("stores, reads and updates a customer", () => {
    const s = openStore();
    const c = customerFixture({ id: "cus_a" });
    s.insertCustomer(c);
    expect(s.getCustomer("cus_a")).toEqual(c);
    expect(s.requireCustomer("cus_a")).toEqual(c);
    s.putCustomer({ ...c, name: "Renamed", balance: 500 });
    expect(s.requireCustomer("cus_a")).toMatchObject({ name: "Renamed", balance: 500 });
  });

  it("reports a missing customer as not found", () => {
    const s = openStore();
    expect(s.getCustomer("cus_missing")).toBeUndefined();
    expect(() => s.requireCustomer("cus_missing")).toThrow(NotFoundError);
  });

  it("keeps a deleted customer readable by id, but not findable, listable or required", () => {
    const s = openStore();
    const c = customerFixture({ id: "cus_a", email: "gone@example.test" });
    s.insertCustomer(c);
    s.putCustomer({ ...c, deletedAt: 5 });
    expect(s.getCustomer("cus_a")?.deletedAt).toBe(5);
    expect(() => s.requireCustomer("cus_a")).toThrow(NotFoundError);
    expect(s.findCustomerByEmail("gone@example.test")).toBeUndefined();
    expect(s.listCustomers(10, null).items).toEqual([]);
  });

  it("allows one live customer per email, ignoring case, and frees the email when the customer is deleted", () => {
    const s = openStore();
    const a = customerFixture({ id: "cus_a", email: "Anna@Example.test" });
    s.insertCustomer(a);
    expect(() => s.insertCustomer(customerFixture({ id: "cus_b", email: "anna@example.test" }))).toThrow(ConflictError);
    expect(s.findCustomerByEmail("ANNA@EXAMPLE.TEST")?.id).toBe("cus_a");
    s.putCustomer({ ...a, deletedAt: 1 });
    expect(() => s.insertCustomer(customerFixture({ id: "cus_b", email: "anna@example.test" }))).not.toThrow();
    expect(s.findCustomerByEmail("anna@example.test")?.id).toBe("cus_b");
  });

  it("moves the unique email with the customer when it changes", () => {
    const s = openStore();
    const a = customerFixture({ id: "cus_a", email: "old@example.test" });
    s.insertCustomer(a);
    s.insertCustomer({ ...a, email: "new@example.test" });
    expect(s.findCustomerByEmail("old@example.test")).toBeUndefined();
    expect(s.findCustomerByEmail("new@example.test")?.id).toBe("cus_a");
    expect(() => s.insertCustomer(customerFixture({ id: "cus_b", email: "old@example.test" }))).not.toThrow();
  });

  it("lists live customers by id, page by page, each exactly once", () => {
    const s = openStore();
    const ids = Array.from({ length: 23 }, (_, i) => `cus_${String(i).padStart(3, "0")}`).reverse();
    for (const id of ids) s.insertCustomer(customerFixture({ id }));
    const { ids: seen, pages } = allPages((after) => s.listCustomers(5, after));
    expect(seen).toEqual([...ids].sort());
    expect(pages).toBe(5);
    expect(s.listCustomers(23, null).next).toBeNull();
    expect(s.listCustomers(22, null).next).toBe("cus_021");
  });

  // BUG-16 (docs/testing.md): lone UTF-16 surrogates are valid in a JS string (and pass isEmail) but are replaced by
  // U+FFFD when written to the email_key column, so two different emails share one key: the second customer is refused
  // as a duplicate, and a lookup by one email can return the other customer. The JSON document keeps the original.
  it("BUG-16: keeps two emails that differ only in lone surrogates apart", () => {
    const s = openStore();
    s.insertCustomer(customerFixture({ id: "cus_a", email: "a\uD800@x.io" }));
    s.insertCustomer(customerFixture({ id: "cus_b", email: "a\uDC00@x.io" }));
    expect(s.findCustomerByEmail("a\uDC00@x.io")?.id).toBe("cus_b");
  });
});

describe("plans, coupons, redemptions and tax rates", () => {
  it("stores plans and lists them by creation time, optionally only the active ones", () => {
    const s = openStore();
    const older = planFixture({ id: "plan_z", createdAt: 1 });
    const newer = planFixture({ id: "plan_a", createdAt: 2 });
    const retired = planFixture({ id: "plan_m", createdAt: 3, active: false });
    for (const p of [retired, newer, older]) s.putPlan(p);
    expect(s.listPlans().map((p) => p.id)).toEqual(["plan_z", "plan_a", "plan_m"]);
    expect(s.listPlans(true).map((p) => p.id)).toEqual(["plan_z", "plan_a"]);
    s.putPlan({ ...retired, active: true });
    expect(s.listPlans(true).map((p) => p.id)).toEqual(["plan_z", "plan_a", "plan_m"]);
    expect(s.requirePlan("plan_a")).toEqual(newer);
    expect(() => s.requirePlan("plan_missing")).toThrow(NotFoundError);
  });

  it("stores coupons, finds them by code and refuses a second coupon with the same code", () => {
    const s = openStore();
    const c = couponFixture({ id: "cpn_a", code: "SAVE20", createdAt: 2 });
    s.putCoupon(c);
    s.putCoupon(couponFixture({ id: "cpn_b", code: "OTHER", createdAt: 1 }));
    expect(s.findCouponByCode("SAVE20")).toEqual(c);
    expect(s.findCouponByCode("save20")).toBeUndefined(); // codes are stored normalized; lookups must normalize first
    expect(() => s.putCoupon(couponFixture({ id: "cpn_c", code: "SAVE20" }))).toThrow(ConflictError);
    s.putCoupon({ ...c, redeemedCount: 3 });
    expect(s.requireCoupon("cpn_a").redeemedCount).toBe(3);
    expect(s.listCoupons().map((x) => x.id)).toEqual(["cpn_b", "cpn_a"]);
    expect(() => s.requireCoupon("cpn_missing")).toThrow(NotFoundError);
  });

  // BUG-15 (docs/testing.md): putCoupon updates only `data` on conflict, so the indexed `code` column keeps the old
  // code when a coupon is saved again with a new one: the old code finds it and the new code does not. No API changes
  // codes today, so this is a latent break of "the columns mirror the document".
  it("BUG-15: finds a coupon by its current code after the code changed", () => {
    const s = openStore();
    const c = couponFixture({ id: "cpn_a", code: "OLD1" });
    s.putCoupon(c);
    s.putCoupon({ ...c, code: "NEW1" });
    expect(s.findCouponByCode("NEW1")?.id).toBe("cpn_a");
    expect(s.findCouponByCode("OLD1")).toBeUndefined();
  });

  it("keeps one redemption per subscription, replaced on write and removable", () => {
    const s = openStore();
    s.putRedemption({ couponId: "cpn_a", subscriptionId: "sub_1", remaining: 3, appliedCount: 0, createdAt: 1 });
    s.putRedemption({ couponId: "cpn_b", subscriptionId: "sub_1", remaining: null, appliedCount: 1, createdAt: 2 });
    expect(s.getRedemption("sub_1")).toEqual({ couponId: "cpn_b", subscriptionId: "sub_1", remaining: null, appliedCount: 1, createdAt: 2 });
    s.deleteRedemption("sub_1");
    expect(s.getRedemption("sub_1")).toBeUndefined();
    expect(() => s.deleteRedemption("sub_1")).not.toThrow();
  });

  it("lists tax rates by id, active ones by default", () => {
    const s = openStore();
    s.putTaxRate(taxRate({ id: "tax_b" }));
    s.putTaxRate(taxRate({ id: "tax_a", active: false }));
    expect(s.listTaxRates().map((t) => t.id)).toEqual(["tax_b"]);
    expect(s.listTaxRates(false).map((t) => t.id)).toEqual(["tax_a", "tax_b"]);
    s.putTaxRate(taxRate({ id: "tax_a", active: true }));
    expect(s.listTaxRates().map((t) => t.id)).toEqual(["tax_a", "tax_b"]);
  });
});

describe("subscriptions", () => {
  const sub = (id: string, status: Subscription["status"], overrides: Partial<Subscription> = {}) => subscriptionIn(status, { id, customerId: "cus_fixture", ...overrides });

  it("stores and reads a subscription; it must belong to an existing customer", () => {
    const s = seeded();
    const a = sub("sub_a", "active");
    s.putSubscription(a);
    expect(s.requireSubscription("sub_a")).toEqual(a);
    expect(() => s.requireSubscription("sub_missing")).toThrow(NotFoundError);
    expect(() => s.putSubscription(subscriptionIn("active", { id: "sub_x", customerId: "cus_nobody" }))).toThrow(/FOREIGN KEY/);
  });

  it("lists a customer's subscriptions by creation time, and all subscriptions by id with a status filter and pages", () => {
    const s = seeded();
    s.putSubscription(sub("sub_c", "active", { createdAt: 1 }));
    s.putSubscription(sub("sub_a", "canceled", { createdAt: 3 }));
    s.putSubscription(sub("sub_b", "active", { createdAt: 2 }));
    expect(s.listSubscriptionsForCustomer("cus_fixture").map((x) => x.id)).toEqual(["sub_c", "sub_b", "sub_a"]);
    expect(s.listSubscriptions(null, 10, null).items.map((x) => x.id)).toEqual(["sub_a", "sub_b", "sub_c"]);
    expect(s.listSubscriptions("active", 10, null).items.map((x) => x.id)).toEqual(["sub_b", "sub_c"]);
    expect(allPages((after) => s.listSubscriptions("active", 1, after)).ids).toEqual(["sub_b", "sub_c"]);
    expect(s.countSubscriptionsByStatus()).toEqual({ active: 2, canceled: 1 });
  });

  it("knows when each subscription is next due, by status", () => {
    const s = seeded();
    const t = utc("2026-06-01T00:00:00Z");
    s.putSubscription(sub("sub_trial", "trialing", { trialEnd: t - 3 }));
    s.putSubscription(sub("sub_active", "active", { currentPeriodEnd: t - 2 }));
    s.putSubscription(sub("sub_later", "active", { currentPeriodEnd: t + 1 }));
    s.putSubscription(sub("sub_resume", "paused", { resumesAt: t - 1 }));
    s.putSubscription(sub("sub_paused", "paused", { resumesAt: null }));
    s.putSubscription(sub("sub_pd", "past_due", { currentPeriodEnd: t - 10 })); // past due: not renewed
    s.putSubscription(sub("sub_pd_end", "past_due", { currentPeriodEnd: t - 5, cancelAtPeriodEnd: true })); // but ended
    s.putSubscription(sub("sub_unpaid", "unpaid", { currentPeriodEnd: t - 10 }));
    s.putSubscription(sub("sub_gone", "canceled", { currentPeriodEnd: t - 10 }));
    expect(s.dueSubscriptions(t, 100).map((x) => x.id)).toEqual(["sub_pd_end", "sub_trial", "sub_active", "sub_resume"]); // by due time
    expect(s.dueSubscriptions(t, 2).map((x) => x.id)).toEqual(["sub_pd_end", "sub_trial"]);
    expect(s.dueSubscriptions(t + 1, 100).map((x) => x.id)).toContain("sub_later");
  });

  it("re-computes the due time when a subscription changes", () => {
    const s = seeded();
    const a = sub("sub_a", "active", { currentPeriodEnd: 100 });
    s.putSubscription(a);
    s.putSubscription({ ...a, status: "canceled", endedAt: 50 });
    expect(s.dueSubscriptions(1e15, 10)).toEqual([]);
  });
});

describe("optimistic updates", () => {
  it("accepts a write built from the current version, one version up", () => {
    const s = seeded();
    const a = subscriptionIn("active", { id: "sub_a", customerId: "cus_fixture" });
    s.putSubscription(a);
    s.updateSubscription(a, { ...a, quantity: 2, version: a.version + 1 });
    expect(s.requireSubscription("sub_a")).toMatchObject({ quantity: 2, version: a.version + 1 });
  });

  it("refuses a write built from a stale copy, and keeps the newer data", () => {
    const s = seeded();
    const a = subscriptionIn("active", { id: "sub_a", customerId: "cus_fixture" });
    s.putSubscription(a);
    const copyOne = s.requireSubscription("sub_a");
    const copyTwo = s.requireSubscription("sub_a");
    s.updateSubscription(copyOne, { ...copyOne, quantity: 5, version: copyOne.version + 1 });
    expect(() => s.updateSubscription(copyTwo, { ...copyTwo, quantity: 9, version: copyTwo.version + 1 })).toThrow(ConflictError);
    expect(s.requireSubscription("sub_a").quantity).toBe(5);
  });

  it("refuses a write that does not raise the version by exactly one", () => {
    const s = seeded();
    const a = subscriptionIn("active", { id: "sub_a", customerId: "cus_fixture" });
    s.putSubscription(a);
    expect(() => s.updateSubscription(a, { ...a, quantity: 2 })).toThrow(StateError);
    expect(() => s.updateSubscription(a, { ...a, version: a.version + 2 })).toThrow(StateError);
    expect(s.requireSubscription("sub_a")).toEqual(a);
  });

  it("refuses to update a subscription that does not exist", () => {
    const s = seeded();
    const a = subscriptionIn("active", { id: "sub_a", customerId: "cus_fixture" });
    expect(() => s.updateSubscription(a, { ...a, version: a.version + 1 })).toThrow(NotFoundError);
  });
});

describe("invoices", () => {
  const inv = (id: string, overrides: Partial<Invoice> = {}) => ({ ...invoiceFixture(1000), id, ...overrides });

  it("stores, reads and finds invoices by number and by subscription period", () => {
    const s = seeded();
    const a = inv("inv_a", { number: "INV-2026-000001", periodStart: 100 });
    s.putInvoice(a);
    expect(s.requireInvoice("inv_a")).toEqual(a);
    expect(s.findInvoiceByNumber("INV-2026-000001")?.id).toBe("inv_a");
    expect(s.findInvoiceForPeriod("sub_fixture", 100)?.id).toBe("inv_a");
    expect(s.findInvoiceForPeriod("sub_fixture", 101)).toBeUndefined();
    expect(() => s.requireInvoice("inv_missing")).toThrow(NotFoundError);
  });

  it("allows one invoice per subscription period, unless the earlier one was voided", () => {
    const s = seeded();
    s.putInvoice(inv("inv_a", { periodStart: 100 }));
    expect(() => s.putInvoice(inv("inv_b", { periodStart: 100 }))).toThrow(ConflictError);
    expect(() => s.putInvoice(inv("inv_c", { periodStart: 100, subscriptionId: "sub_other" }))).not.toThrow();
    expect(() => s.putInvoice(inv("inv_d", { periodStart: null }))).not.toThrow();
    expect(() => s.putInvoice(inv("inv_e", { periodStart: null }))).not.toThrow();
    s.putInvoice({ ...s.requireInvoice("inv_a"), status: "void" });
    expect(() => s.putInvoice(inv("inv_b", { periodStart: 100 }))).not.toThrow();
    expect(s.findInvoiceForPeriod("sub_fixture", 100)?.id).toBe("inv_b");
  });

  it("refuses two invoices with the same number", () => {
    const s = seeded();
    s.putInvoice(inv("inv_a", { number: "INV-2026-000001" }));
    expect(() => s.putInvoice(inv("inv_b", { number: "INV-2026-000001" }))).toThrow(/UNIQUE/);
  });

  it("lists a customer's and a subscription's invoices by creation time, with a status filter", () => {
    const s = seeded();
    s.putInvoice(inv("inv_b", { createdAt: 2, status: "paid" }));
    s.putInvoice(inv("inv_a", { createdAt: 3 }));
    s.putInvoice(inv("inv_c", { createdAt: 1, subscriptionId: "sub_other" }));
    expect(s.listInvoicesForCustomer("cus_fixture").map((i) => i.id)).toEqual(["inv_c", "inv_b", "inv_a"]);
    expect(s.listInvoicesForCustomer("cus_fixture", "open").map((i) => i.id)).toEqual(["inv_c", "inv_a"]);
    expect(s.listInvoicesForSubscription("sub_fixture").map((i) => i.id)).toEqual(["inv_b", "inv_a"]);
    expect(allPages((after) => s.listInvoices(null, 2, after)).ids).toEqual(["inv_a", "inv_b", "inv_c"]);
    expect(s.listInvoices("paid", 10, null).items.map((i) => i.id)).toEqual(["inv_b"]);
  });

  it("lists numbered invoices created in a half-open time range", () => {
    const s = seeded();
    s.putInvoice(inv("inv_1", { number: "N-1", createdAt: 10 }));
    s.putInvoice(inv("inv_2", { number: "N-2", createdAt: 20 }));
    s.putInvoice(inv("inv_3", { number: null, createdAt: 15 }));
    s.putInvoice(inv("inv_4", { number: "N-4", createdAt: 30 }));
    expect(s.listInvoicesBetween(10, 30).map((i) => i.id)).toEqual(["inv_1", "inv_2"]);
  });

  it("finds invoices waiting for a first charge and those whose retry time has come", () => {
    const s = seeded();
    s.putInvoice(inv("inv_new", { createdAt: 1 }));
    s.putInvoice(inv("inv_retry_late", { attemptCount: 1, nextAttemptAt: 300 }));
    s.putInvoice(inv("inv_retry_due", { attemptCount: 1, nextAttemptAt: 100 }));
    s.putInvoice(inv("inv_gave_up", { attemptCount: 4, nextAttemptAt: null, status: "uncollectible" }));
    s.putInvoice(inv("inv_errored", { attemptCount: 1, nextAttemptAt: null })); // open, tried, no retry planned
    s.putInvoice(inv("inv_paid", { status: "paid", amountPaid: 1000, createdAt: 2 }));
    expect(s.unattemptedInvoices(10).map((i) => i.id)).toEqual(["inv_new"]);
    expect(s.invoicesDueForRetry(200, 10).map((i) => i.id)).toEqual(["inv_retry_due"]);
    expect(s.invoicesDueForRetry(300, 10).map((i) => i.id)).toEqual(["inv_retry_due", "inv_retry_late"]);
    s.putInvoice({ ...s.requireInvoice("inv_retry_due"), status: "paid", amountPaid: 1000, nextAttemptAt: null });
    expect(s.invoicesDueForRetry(300, 10).map((i) => i.id)).toEqual(["inv_retry_late"]);
  });
});

describe("usage records", () => {
  function withSub(): Store {
    const s = seeded();
    s.putSubscription(subscriptionIn("active", { id: "sub_1", customerId: "cus_fixture" }));
    s.putSubscription(subscriptionIn("active", { id: "sub_2", customerId: "cus_fixture" }));
    return s;
  }

  it("stores each idempotency key once per subscription", () => {
    const s = withSub();
    const r = usageRecord({ id: "use_1", subscriptionId: "sub_1", idempotencyKey: "batch-1", quantity: 5 });
    expect(s.insertUsage(r)).toBe(true);
    expect(s.insertUsage({ ...r, id: "use_2", quantity: 99 })).toBe(false);
    expect(s.getUsageByKey("sub_1", "batch-1")).toEqual(r);
    expect(s.insertUsage({ ...r, id: "use_3", subscriptionId: "sub_2" })).toBe(true);
    expect(s.getUsageByKey("sub_2", "batch-1")?.id).toBe("use_3");
    expect(s.getUsageByKey("sub_1", "nope")).toBeUndefined();
  });

  it("reads one meter's records in a half-open window, by time then id", () => {
    const s = withSub();
    const t = 1_000_000;
    const rows = [
      usageRecord({ id: "use_b", subscriptionId: "sub_1", timestamp: t, idempotencyKey: "k1" }),
      usageRecord({ id: "use_a", subscriptionId: "sub_1", timestamp: t, idempotencyKey: "k2" }),
      usageRecord({ id: "use_c", subscriptionId: "sub_1", timestamp: t - 1, idempotencyKey: "k3" }),
      usageRecord({ id: "use_d", subscriptionId: "sub_1", timestamp: t + 10, idempotencyKey: "k4" }),
      usageRecord({ id: "use_e", subscriptionId: "sub_1", timestamp: t + 1, idempotencyKey: "k5", meter: "storage" }),
      usageRecord({ id: "use_f", subscriptionId: "sub_2", timestamp: t + 1, idempotencyKey: "k6" }),
    ];
    for (const r of rows) s.insertUsage(r);
    expect(s.usageInWindow("sub_1", "api_calls", t, t + 10).map((r) => r.id)).toEqual(["use_a", "use_b"]);
  });

  it("needs an existing subscription", () => {
    const s = seeded();
    expect(() => s.insertUsage(usageRecord({ subscriptionId: "sub_missing" }))).toThrow(/FOREIGN KEY/);
  });
});

describe("payments, refunds and credit notes", () => {
  function withInvoice(): Store {
    const s = seeded();
    s.putInvoice({ ...invoiceFixture(1000), id: "inv_1" });
    return s;
  }

  it("stores payments per invoice, in order, and updates them", () => {
    const s = withInvoice();
    const p2 = paymentFixture("inv_1", "cus_fixture", { id: "pay_b", createdAt: 2, status: "failed" });
    const p1 = paymentFixture("inv_1", "cus_fixture", { id: "pay_a", createdAt: 1 });
    s.putPayment(p2);
    s.putPayment(p1);
    expect(s.listPaymentsForInvoice("inv_1").map((p) => p.id)).toEqual(["pay_a", "pay_b"]);
    s.putPayment({ ...p1, refunded: 300 });
    expect(s.requirePayment("pay_a").refunded).toBe(300);
    expect(() => s.requirePayment("pay_missing")).toThrow(NotFoundError);
    expect(() => s.putPayment(paymentFixture("inv_missing", "cus_fixture"))).toThrow(/FOREIGN KEY/);
  });

  it("stores refunds against a payment, and each refund only once", () => {
    const s = withInvoice();
    s.putPayment(paymentFixture("inv_1", "cus_fixture", { id: "pay_a" }));
    const r = { id: "re_1", paymentId: "pay_a", invoiceId: "inv_1", customerId: "cus_fixture", amount: 300, currency: "USD", reason: null, gatewayRef: "re_x", createdAt: 5 };
    s.putRefund(r);
    expect(s.listRefundsForInvoice("inv_1")).toEqual([r]);
    expect(() => s.putRefund(r)).toThrow(/UNIQUE/);
    expect(() => s.putRefund({ ...r, id: "re_2", paymentId: "pay_missing" })).toThrow(/FOREIGN KEY/);
  });

  it("stores credit notes per customer with unique numbers", () => {
    const s = withInvoice();
    const n = { id: "cn_1", number: "CN-2026-000001", invoiceId: "inv_1", customerId: "cus_fixture", amount: 300, currency: "USD", kind: "refund" as const, reason: null, createdAt: 5 };
    s.putCreditNote(n);
    expect(s.listCreditNotesForCustomer("cus_fixture")).toEqual([n]);
    expect(() => s.putCreditNote({ ...n, id: "cn_2" })).toThrow(/UNIQUE/);
  });
});

describe("the credit balance ledger", () => {
  it("records every change with the balance after it, and keeps the customer's balance equal to the last entry", () => {
    const s = seeded();
    s.adjustBalance("cus_fixture", 1000, "goodwill", null, 1);
    s.adjustBalance("cus_fixture", -400, "applied to invoice", "inv_1", 2);
    const c = s.adjustBalance("cus_fixture", 50, "refund to balance", "re_1", 3);
    expect(c.balance).toBe(650);
    expect(s.requireCustomer("cus_fixture").balance).toBe(650);
    expect(s.listBalanceEntries("cus_fixture").map((e) => [e.amount, e.balanceAfter, e.reason, e.ref, e.createdAt])).toEqual([
      [1000, 1000, "goodwill", null, 1], [-400, 600, "applied to invoice", "inv_1", 2], [50, 650, "refund to balance", "re_1", 3],
    ]);
  });

  it("never goes below zero, and a refused change leaves no entry", () => {
    const s = seeded();
    s.adjustBalance("cus_fixture", 100, "x", null, 1);
    expect(() => s.adjustBalance("cus_fixture", -101, "too much", null, 2)).toThrow(StateError);
    expect(s.requireCustomer("cus_fixture").balance).toBe(100);
    expect(s.listBalanceEntries("cus_fixture")).toHaveLength(1);
    expect(s.adjustBalance("cus_fixture", -100, "all of it", null, 3).balance).toBe(0);
  });

  it("is enforced by the database as well: no ledger row can say the balance went negative", () => {
    const s = seeded();
    expect(() => s.db.run("INSERT INTO balance_entries (customer_id, amount, balance_after, reason, ref, created_at) VALUES ('cus_fixture', -1, -1, 'x', NULL, 0)")).toThrow(/CHECK/);
  });

  it("joins the caller's transaction: if the caller fails, the balance and the entry both disappear", () => {
    const s = seeded();
    expect(() => s.tx(() => {
      s.adjustBalance("cus_fixture", 500, "x", null, 1);
      throw new Error("later step failed");
    })).toThrow("later step failed");
    expect(s.requireCustomer("cus_fixture").balance).toBe(0);
    expect(s.listBalanceEntries("cus_fixture")).toEqual([]);
  });

  it("needs a live customer", () => {
    const s = seeded();
    expect(() => s.adjustBalance("cus_missing", 1, "x", null, 1)).toThrow(NotFoundError);
  });

  it("is atomic on its own: if the customer cannot be updated, no ledger entry is left behind", () => {
    const s = seeded();
    // Make the second of the two writes fail, after the ledger row has been inserted.
    s.db.exec("CREATE TRIGGER no_update BEFORE UPDATE ON customers BEGIN SELECT RAISE(ABORT, 'customer update failed'); END");
    expect(() => s.adjustBalance("cus_fixture", 500, "x", null, 1)).toThrow(/customer update failed/);
    expect(s.listBalanceEntries("cus_fixture")).toEqual([]);
    expect(s.requireCustomer("cus_fixture").balance).toBe(0);
  });
});

describe("events", () => {
  it("numbers events in strictly increasing order and reads them back", () => {
    const s = openStore();
    const a = s.appendEvent({ type: "customer.created", subject: "cus_1", customerId: "cus_1", data: { email: "a@b.co" }, createdAt: 1 });
    const b = s.appendEvent({ type: "plan.created", subject: "plan_1", customerId: null, data: {}, createdAt: 2 });
    expect(b.seq).toBeGreaterThan(a.seq);
    expect(s.getEvent(a.seq)).toEqual(a);
    expect(s.getEvent(b.seq)?.customerId).toBeNull();
    expect(s.getEvent(999)).toBeUndefined();
    expect(s.lastEventSeq()).toBe(b.seq);
    expect(a.id).toMatch(/^evt_/);
  });

  it("lists events after a position, filtered by type and customer, with a limit", () => {
    const s = openStore();
    for (let i = 0; i < 6; i++) {
      s.appendEvent({ type: i % 2 ? "invoice.paid" : "invoice.created", subject: `inv_${i}`, customerId: i < 3 ? "cus_a" : "cus_b", data: { i }, createdAt: i });
    }
    expect(s.listEvents(0, 100).map((e) => e.data["i"])).toEqual([0, 1, 2, 3, 4, 5]);
    expect(s.listEvents(2, 100).map((e) => e.data["i"])).toEqual([2, 3, 4, 5]);
    expect(s.listEvents(0, 2).map((e) => e.data["i"])).toEqual([0, 1]);
    expect(s.listEvents(0, 100, "invoice.paid").map((e) => e.data["i"])).toEqual([1, 3, 5]);
    expect(s.listEvents(0, 100, null, "cus_b").map((e) => e.data["i"])).toEqual([3, 4, 5]);
    expect(s.listEvents(0, 100, "invoice.paid", "cus_b").map((e) => e.data["i"])).toEqual([3, 5]);
  });

  it("keeps no event from a transaction that rolled back, and stays in order afterwards", () => {
    const s = openStore();
    const first = s.appendEvent({ type: "plan.created", subject: "p", customerId: null, data: {}, createdAt: 1 });
    expect(() => s.tx(() => {
      s.appendEvent({ type: "plan.created", subject: "q", customerId: null, data: {}, createdAt: 2 });
      throw new Error("abort");
    })).toThrow("abort");
    const next = s.appendEvent({ type: "plan.created", subject: "r", customerId: null, data: {}, createdAt: 3 });
    expect(s.listEvents(0, 10).map((e) => e.subject)).toEqual(["p", "r"]);
    expect(next.seq).toBeGreaterThan(first.seq);
  });

  it("starts at zero on an empty database", () => {
    expect(openStore().lastEventSeq()).toBe(0);
  });
});

describe("webhooks and deliveries", () => {
  function withEvents(): { s: Store; seqs: number[] } {
    const s = openStore();
    const seqs = [0, 1, 2].map((i) => s.appendEvent({ type: "invoice.paid", subject: `inv_${i}`, customerId: null, data: {}, createdAt: i }).seq);
    return { s, seqs };
  }

  it("stores endpoints and lists them by id, optionally only the active ones", () => {
    const s = openStore();
    s.putWebhook(webhookFixture({ id: "whk_b" }));
    s.putWebhook(webhookFixture({ id: "whk_a", active: false, events: [] }));
    expect(s.listWebhooks().map((w) => w.id)).toEqual(["whk_a", "whk_b"]);
    expect(s.listWebhooks(true).map((w) => w.id)).toEqual(["whk_b"]);
    expect(s.getWebhook("whk_a")?.events).toEqual([]);
  });

  it("creates one delivery per endpoint and event, however often it is asked", () => {
    const { s, seqs } = withEvents();
    s.putWebhook(webhookFixture({ id: "whk_a" }));
    const d = deliveryFixture("whk_a", seqs[0] as number, { id: "dlv_1" });
    expect(s.insertDelivery(d)).toBe(true);
    expect(s.insertDelivery({ ...d, id: "dlv_2" })).toBe(false);
    expect(s.getDelivery("dlv_1")).toEqual(d);
    expect(s.getDelivery("dlv_2")).toBeUndefined();
    expect(() => s.insertDelivery(deliveryFixture("whk_missing", seqs[0] as number))).toThrow(/FOREIGN KEY/);
    expect(() => s.insertDelivery(deliveryFixture("whk_a", 999))).toThrow(/FOREIGN KEY/);
  });

  it("hands out due pending deliveries in event order, and stops handing out finished ones", () => {
    const { s, seqs } = withEvents();
    s.putWebhook(webhookFixture({ id: "whk_a" }));
    const [e0, e1, e2] = seqs as [number, number, number];
    s.insertDelivery(deliveryFixture("whk_a", e2, { id: "dlv_c", nextAttemptAt: 0 }));
    s.insertDelivery(deliveryFixture("whk_a", e0, { id: "dlv_a", nextAttemptAt: 50 }));
    s.insertDelivery(deliveryFixture("whk_a", e1, { id: "dlv_b", nextAttemptAt: 500 }));
    expect(s.dueDeliveries(100, 10).map((d) => d.id)).toEqual(["dlv_a", "dlv_c"]);
    s.putDelivery({ ...(s.getDelivery("dlv_a") as NonNullable<ReturnType<Store["getDelivery"]>>), status: "delivered", nextAttemptAt: null });
    s.putDelivery({ ...(s.getDelivery("dlv_c") as NonNullable<ReturnType<Store["getDelivery"]>>), status: "dead", nextAttemptAt: null });
    expect(s.dueDeliveries(1000, 10).map((d) => d.id)).toEqual(["dlv_b"]);
    expect(s.listDeliveries("whk_a", 10).map((d) => d.id)).toHaveLength(3);
  });

  it("deletes an endpoint together with its deliveries", () => {
    const { s, seqs } = withEvents();
    s.putWebhook(webhookFixture({ id: "whk_a" }));
    s.insertDelivery(deliveryFixture("whk_a", seqs[0] as number, { id: "dlv_1" }));
    expect(s.deleteWebhook("whk_a")).toBe(true);
    expect(s.getWebhook("whk_a")).toBeUndefined();
    expect(s.getDelivery("dlv_1")).toBeUndefined();
    expect(s.deleteWebhook("whk_a")).toBe(false);
  });
});

describe("settings and idempotency keys", () => {
  it("falls back to defaults and stores JSON settings", () => {
    const s = openStore();
    expect(s.taxConfig()).toEqual(DEFAULT_TAX_CONFIG);
    expect(s.dunningPolicy()).toEqual(DEFAULT_DUNNING);
    expect(s.getSetting("missing", { a: 1 })).toEqual({ a: 1 });
    s.setSetting("tax_config", { sellerCountry: "DE", reverseChargeCountries: [], rounding: "per_line" });
    s.setSetting("tax_config", { sellerCountry: "FR", reverseChargeCountries: ["FR"], rounding: "per_line" });
    expect(s.taxConfig()).toEqual({ sellerCountry: "FR", reverseChargeCountries: ["FR"], rounding: "per_line" });
    s.setSetting("flag", false);
    expect(s.getSetting("flag", true)).toBe(false);
  });

  it("stores the first answer for an idempotency key and never overwrites it", () => {
    const s = openStore();
    expect(s.getIdempotent("key-1")).toBeUndefined();
    s.putIdempotent("key-1", "hash-a", '{"id":"cus_1"}', 201, 100);
    s.putIdempotent("key-1", "hash-b", '{"id":"cus_2"}', 200, 200);
    expect(s.getIdempotent("key-1")).toEqual({ requestHash: "hash-a", response: '{"id":"cus_1"}', status: 201 });
  });

  it("purges keys older than a cut-off and keeps the rest", () => {
    const s = openStore();
    s.putIdempotent("old", "h", "null", 200, 100);
    s.putIdempotent("new", "h", "null", 200, 300);
    expect(s.purgeIdempotent(200)).toBe(1);
    expect(s.getIdempotent("old")).toBeUndefined();
    expect(s.getIdempotent("new")).toBeDefined();
  });
});

describe("JSON round trips with unusual values", () => {
  it("keeps unicode of every kind, quotes, control characters and lone surrogates in documents", () => {
    const s = openStore();
    const metadata = {
      emoji: "👩‍💻🇩🇪", rtl: "مرحبا بالعالم", combining: "e\u0301", cjk: "請求書", nul: "a\u0000b", controls: "\t\r\n\u001b",
      quotes: `"'\\\``, lone: "\uD800x\uDC00", bom: "\uFEFFstart", zeroWidth: "a\u200Bb", "key with spaces and ünïcödé": "v",
    };
    const c = customerFixture({ id: "cus_u", name: "Zoë Ñúñez 山田 太郎", metadata });
    s.insertCustomer(c);
    expect(s.requireCustomer("cus_u")).toEqual(c);
  });

  it("keeps very long text", () => {
    const s = seeded();
    const description = "Line item ".repeat(100_000); // 1,000,000 characters
    const invoice = buildInvoice(buildArgs({ id: "inv_long", lines: [lineFixture({ description, amount: 1 })] }));
    s.putInvoice(invoice);
    expect(s.requireInvoice("inv_long").lines[0]?.description).toBe(description);
  });

  it("keeps empty arrays, empty objects, nulls and false", () => {
    const s = seeded();
    const invoice = invoiceFixture(0);
    expect(invoice.taxBreakdown).toEqual([]);
    s.putInvoice({ ...invoice, id: "inv_empty" });
    const back = s.requireInvoice("inv_empty");
    expect(back.taxBreakdown).toEqual([]);
    expect(back.periodStart).toBeNull();
    expect(back.reverseCharge).toBe(false);
    s.putWebhook(webhookFixture({ id: "whk_e", events: [] }));
    expect(s.getWebhook("whk_e")?.events).toEqual([]);
    s.insertCustomer(customerFixture({ id: "cus_e", metadata: {} }));
    expect(s.requireCustomer("cus_e").metadata).toEqual({});
  });

  it("keeps numbers up to the edges of the safe integer range, in documents and in integer columns", () => {
    const s = seeded();
    const big = Number.MAX_SAFE_INTEGER;
    const invoice = buildInvoice(buildArgs({ id: "inv_big", lines: [lineFixture({ amount: big, unitAmount: big })], now: big - 14 * DAY, dueInMs: 14 * DAY }));
    s.putInvoice(invoice);
    expect(s.requireInvoice("inv_big")).toEqual(invoice);
    expect(s.db.get("SELECT created_at FROM invoices WHERE id = 'inv_big'")?.["created_at"]).toBe(big - 14 * DAY);
    s.putSubscription(subscriptionIn("active", { id: "sub_big", customerId: "cus_fixture" }));
    s.insertUsage(usageRecord({ id: "use_big", subscriptionId: "sub_big", quantity: big, timestamp: big, createdAt: Number.MIN_SAFE_INTEGER }));
    expect(s.getUsageByKey("sub_big", s.usageInWindow("sub_big", "api_calls", 0, big + 1)[0]?.idempotencyKey ?? "")).toMatchObject({ quantity: big, timestamp: big, createdAt: Number.MIN_SAFE_INTEGER });
    s.appendEvent({ type: "usage.recorded", subject: "use_big", customerId: null, data: { quantity: big, negative: -big, fraction: 0.1 }, createdAt: big });
    expect(s.listEvents(0, 1)[0]).toMatchObject({ data: { quantity: big, negative: -big, fraction: 0.1 }, createdAt: big });
  });
});
