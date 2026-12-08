/**
 * Slice 7, item 3: the integrity checker (src/billing/integrity.ts).
 *
 * A realistic history is built through the engine (renewals, credit, card and balance refunds, a void, a write-off,
 * dunning, a trial, a pause, a cancellation with credit, a deleted customer). On that clean database the checker finds
 * nothing. Then, for each of its 16 checks, one fresh copy of the history is damaged with direct SQL in exactly one
 * way, and the checker must report that check, on the right subject, and nothing else.
 *
 * Checks that can only fire when the database's own constraints are bypassed are listed in `CAVEATS` and in
 * docs/testing.md; BUG-41 (deleted customers are never checked) and BUG-24 (dashed prefixes) are the blind spots.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Finding, verifyIntegrity } from "../../src/billing/integrity.js";
import type { Invoice } from "../../src/core/invoice.js";
import type { Payment } from "../../src/core/payments.js";
import type { Subscription } from "../../src/core/subscription.js";
import { type TestBilling, expectBooksBalance, useBilling } from "../helpers/index.js";
import { liveCustomers, rows, setField, unchecked } from "./helpers.s7.js";

async function history() {
  const t = useBilling({ start: "2026-01-15T09:30:00Z" });
  const plan = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 1000 } });
  // A: pays, gets 300 back on the card and 200 as credit, which the renewal uses.
  const a = await t.subscribe({ plan });
  const aPayment = t.store.listPaymentsForInvoice(a.invoice!.id)[0] as Payment;
  t.advanceDays(2);
  await t.billing.refundPayment({ paymentId: aPayment.id, amount: 300 });
  await t.billing.refundPayment({ paymentId: aPayment.id, amount: 200, toBalance: true });
  // B: declined card, past due, retried by dunning.
  const bCustomer = t.customer();
  t.gateway.decline(bCustomer.id, "insufficient_funds");
  const b = await t.subscribe({ customer: bCustomer, plan });
  // C: a trial. D: paused. E: canceled now with credit, then deleted. F: goodwill credit. G: a void and a write-off.
  await t.subscribe({ plan, body: { trialDays: 30 } });
  const d = await t.subscribe({ plan });
  t.billing.pauseSubscription(d.subscription.id, {});
  const e = await t.subscribe({ plan });
  t.advanceDays(3);
  t.billing.cancelSubscription(e.subscription.id, { atPeriodEnd: false, creditUnused: true });
  t.billing.deleteCustomer(e.customer.id);
  const f = t.customer();
  const fSub = await t.subscribe({ customer: f, plan });
  t.billing.adjustBalance(f.id, 500, "goodwill");
  const gCustomer = t.customer();
  t.gateway.decline(gCustomer.id, "insufficient_funds");
  const g1 = await t.subscribe({ customer: gCustomer, plan });
  t.billing.voidInvoice(g1.invoice!.id);
  const g2 = await t.subscribe({ customer: gCustomer, plan: t.plan({ currency: "EUR", pricing: { model: "flat", amount: 2500 } }) });
  t.billing.markUncollectible(g2.invoice!.id);
  t.advanceDays(30);
  await t.run();
  return { t, a, b, d, e, f, fSub, aPayment, g1 };
}

type H = Awaited<ReturnType<typeof history>>;

const invoices = (t: TestBilling) => rows<Invoice>(t, "invoices");
const subs = (t: TestBilling) => rows<Subscription>(t, "subscriptions");
const byNumber = (t: TestBilling) => invoices(t).filter((i) => i.number !== null).sort((x, y) => (x.number as string).localeCompare(y.number as string));

interface Damage {
  readonly check: string;
  readonly severity: "error" | "warning";
  readonly how: string;
  /** Damages the database and returns the subject the finding must name. */
  readonly apply: (h: H) => string;
}

const DAMAGES: Damage[] = [
  {
    check: "balance-ledger", severity: "error", how: "a customer's stored balance differs from their ledger",
    apply: ({ t, f }) => {
      setField(t, "customers", f.id, "balance", 501);
      return f.id;
    },
  },
  {
    check: "ledger-running-total", severity: "error", how: "one ledger entry's balance_after is off",
    apply: ({ t, f }) => {
      t.store.db.run("UPDATE balance_entries SET balance_after = balance_after + 7 WHERE customer_id = ?", f.id);
      return f.id;
    },
  },
  {
    check: "ledger-negative", severity: "error", how: "a ledger that goes below zero, with CHECK constraints off (see CAVEATS)",
    apply: ({ t, f }) => {
      unchecked(t, () => {
        // f holds 500 of credit; taking 501 leaves the running total at exactly -1.
        t.store.db.run("INSERT INTO balance_entries (customer_id, amount, balance_after, reason, ref, created_at) VALUES (?, -501, -1, 'damage', NULL, 0)", f.id);
        setField(t, "customers", f.id, "balance", -1);
      });
      return f.id;
    },
  },
  {
    check: "invoice-arithmetic", severity: "error", how: "an invoice total one unit above its lines",
    apply: ({ t, fSub }) => {
      setField(t, "invoices", fSub.invoice!.id, "total", fSub.invoice!.total + 1);
      return fSub.invoice!.id;
    },
  },
  {
    check: "invoice-number-format", severity: "warning", how: "the newest invoice number in an unknown format",
    apply: ({ t }) => {
      const last = byNumber(t).at(-1) as Invoice;
      setField(t, "invoices", last.id, "number", "inv/2026/last");
      return last.id;
    },
  },
  {
    check: "invoice-number-gap", severity: "error", how: "the newest invoice renumbered from N to N + 1",
    apply: ({ t }) => {
      const last = byNumber(t).at(-1) as Invoice;
      const n = Number((last.number as string).slice(-6));
      setField(t, "invoices", last.id, "number", `INV-2026-${String(n + 1).padStart(6, "0")}`);
      return "2026";
    },
  },
  {
    check: "open-without-balance", severity: "error", how: "an open invoice whose amountPaid reaches amountDue",
    apply: ({ t, b }) => {
      setField(t, "invoices", b.invoice!.id, "amountPaid", b.invoice!.amountDue);
      return b.invoice!.id;
    },
  },
  {
    check: "paid-without-payments", severity: "warning", how: "the only payment of a paid invoice deleted",
    apply: ({ t, fSub }) => {
      t.store.db.run("DELETE FROM payments WHERE invoice_id = ?", fSub.invoice!.id);
      return fSub.invoice!.id;
    },
  },
  {
    check: "period-order", severity: "error", how: "a subscription period that ends where it starts",
    apply: ({ t, fSub }) => {
      setField(t, "subscriptions", fSub.subscription.id, "currentPeriodEnd", t.store.requireSubscription(fSub.subscription.id).currentPeriodStart);
      return fSub.subscription.id;
    },
  },
  {
    check: "canceled-without-end", severity: "error", how: "a canceled subscription without endedAt",
    apply: ({ t, e }) => {
      setField(t, "subscriptions", e.subscription.id, "endedAt", null);
      return e.subscription.id;
    },
  },
  {
    check: "ended-but-live", severity: "error", how: "an active subscription with endedAt set",
    apply: ({ t, fSub }) => {
      setField(t, "subscriptions", fSub.subscription.id, "endedAt", t.now());
      return fSub.subscription.id;
    },
  },
  {
    check: "missing-plan", severity: "error", how: "a subscription pointing at a plan that does not exist",
    apply: ({ t, fSub }) => {
      setField(t, "subscriptions", fSub.subscription.id, "planId", "plan_gone0000000000", "plan_id");
      return fSub.subscription.id;
    },
  },
  {
    check: "missing-customer", severity: "error", how: "a subscription whose customer row is gone, with foreign keys off (see CAVEATS)",
    apply: ({ t, d }) => {
      unchecked(t, () => {
        t.store.db.run("DELETE FROM customers WHERE id = ?", d.customer.id);
      });
      return d.subscription.id;
    },
  },
  {
    check: "duplicate-period-invoice", severity: "error", how: "a second open invoice for an invoiced period, with the unique index dropped (see CAVEATS)",
    apply: ({ t, fSub }) => {
      t.store.db.exec("DROP INDEX invoices_one_per_period");
      const src = t.store.requireInvoice(fSub.invoice!.id);
      t.store.putInvoice({ ...src, id: "in_duplicate00000000", number: null, status: "open", amountPaid: 0, paidAt: null });
      return fSub.subscription.id;
    },
  },
  {
    check: "refund-total", severity: "error", how: "a payment whose refunded amount disagrees with its refunds",
    apply: ({ t, aPayment }) => {
      setField(t, "payments", aPayment.id, "refunded", 501);
      return aPayment.id;
    },
  },
  {
    check: "over-refund", severity: "error", how: "a payment refunded beyond its amount, its refunds adding up to the same",
    apply: ({ t, aPayment }) => {
      const refund = t.store.db.get("SELECT id FROM refunds WHERE payment_id = ? ORDER BY created_at LIMIT 1", aPayment.id)?.["id"] as string;
      setField(t, "refunds", refund, "amount", 300 + 600); // 900 card + 200 balance = 1100 > 1000 paid
      setField(t, "payments", aPayment.id, "refunded", 1100);
      return aPayment.id;
    },
  },
];

/**
 * Checks that fire only when something the database itself prevents is bypassed. They are still worth having (a
 * restored or hand-edited file can be in any state), but they cannot fire on a database written only by Billkeeper.
 */
const CAVEATS: Record<string, string> = {
  "ledger-negative": "balance_entries has CHECK (balance_after >= 0); with the CHECK in force a negative running total always fires ledger-running-total too",
  "missing-customer": "subscriptions.customer_id references customers, and customers are only ever soft-deleted",
  "duplicate-period-invoice": "the unique index invoices_one_per_period refuses the second invoice",
};

/** Every check name that src/billing/integrity.ts can report, read from the source so a new check cannot go untested. */
/**
 * The checks that came with scheduled changes and payment remediation; they have their own damage recipes in
 * test/slice6/integrity.test.ts. This file's recipes cover the original sixteen.
 */
const OTHER_SUITES = new Set([
  "due-at", "duplicate-payment", "pending-change-on-ended-subscription", "scheduled-change-after-end", "scheduled-change-events",
  "scheduled-change-not-applied", "scheduled-change-orphan", "scheduled-change-overdue", "scheduled-change-renewal-moved",
  "scheduled-change-same-instant", "tax-on-credit", "too-many-pending-changes",
]);

function checksInSource(): string[] {
  const src = readFileSync(new URL("../../src/billing/integrity.ts", import.meta.url), "utf8");
  return [...new Set([...src.matchAll(/bad\("([a-z-]+)"/g)].map((m) => m[1] as string))].filter((c) => !OTHER_SUITES.has(c)).sort();
}

// "due-at" also fires on a period that ends where it starts: it is covered by its own suite, so it is left out here.
const summary = (fs: Finding[]) => fs.filter((f) => !OTHER_SUITES.has(f.check)).map((f) => `${f.severity} ${f.check} ${f.subject}`).sort();

describe("on a clean database", () => {
  it("finds nothing in a full billing history, and counts what it checked", async () => {
    const { t } = await history();
    const report = verifyIntegrity(t.ctx);
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checked).toEqual({
      customers: rows<{ id: string }>(t, "customers").length, // the deleted customer too, since the BUG-41 fix
      invoices: invoices(t).length,
      subscriptions: subs(t).length,
      payments: rows<Payment>(t, "payments").length,
    });
    expect(report.checked.invoices).toBeGreaterThanOrEqual(9);
    expectBooksBalance(t);
  });

  it("does not count a voided invoice and its replacement for the same period as a duplicate", async () => {
    const { t, g1 } = await history();
    const voided = t.store.requireInvoice(g1.invoice!.id);
    expect(voided.status).toBe("void");
    // The engine never re-issues a voided period by itself, but the schema allows it; an operator's tool might.
    const number = t.store.tx(() => t.store.nextSequence("invoice:2026"));
    t.store.putInvoice({ ...voided, id: "in_replacement000000", number: `INV-2026-${String(number).padStart(6, "0")}`, status: "open", voidedAt: null });
    expect(verifyIntegrity(t.ctx).findings).toEqual([]);
  });

  it("finds nothing in an empty database", () => {
    const t = useBilling();
    expect(verifyIntegrity(t.ctx)).toEqual({ ok: true, checked: { customers: 0, invoices: 0, subscriptions: 0, payments: 0 }, findings: [] });
  });
});

describe("on a damaged database, every check fires", () => {
  it("has a damage recipe for every check in the source", () => {
    expect(DAMAGES.map((d) => d.check).sort()).toEqual(checksInSource());
    expect(checksInSource()).toHaveLength(16);
  });

  for (const damage of DAMAGES) {
    it(`${damage.check}: ${damage.how}`, async () => {
      const h = await history();
      expect(verifyIntegrity(h.t.ctx).findings).toEqual([]);
      const subject = damage.apply(h);
      const report = verifyIntegrity(h.t.ctx);
      expect(summary(report.findings)).toEqual([`${damage.severity} ${damage.check} ${subject}`]);
      expect(report.findings[0]?.message).toMatch(/\S/);
      // Warnings are reported but leave the database "ok"; errors do not.
      expect(report.ok).toBe(damage.severity === "warning");
    });
  }

  it("reports every finding when many things are broken at once, and each broken row once", async () => {
    const h = await history();
    // Damages that would overwrite each other are left out; the rest are applied last to first, so the duplicated
    // invoice is copied before another damage breaks its total.
    const picked = DAMAGES.filter((d) => !["ledger-negative", "over-refund", "invoice-number-format", "balance-ledger"].includes(d.check)).reverse();
    const expected = picked.map((d) => `${d.severity} ${d.check} ${d.apply(h)}`).sort();
    expect(summary(verifyIntegrity(h.t.ctx).findings)).toEqual(expected);
  });
});

describe("what the checker cannot see", () => {
  it("lists the checks that fire only with the database's own constraints bypassed", () => {
    expect(Object.keys(CAVEATS).every((c) => checksInSource().includes(c))).toBe(true);
    const t = useBilling();
    const c = t.customer();
    // The CHECK constraint itself stops the damage ledger-negative alone would need.
    expect(() => t.store.db.run("INSERT INTO balance_entries (customer_id, amount, balance_after, reason, ref, created_at) VALUES (?, -1, -1, 'x', NULL, 0)", c.id)).toThrow(/CHECK/);
  });

  it("BUG-41: a deleted customer's ledger is still checked", async () => {
    const { t, e } = await history();
    setField(t, "customers", e.customer.id, "balance", 999_999);
    expect(verifyIntegrity(t.ctx).findings.map((f) => f.check)).toContain("balance-ledger");
  });

  it("BUG-41 fixed: damage to a deleted customer's balance and ledger is reported like anyone else's", async () => {
    const { t, e } = await history();
    expect(t.store.getCustomer(e.customer.id)?.balance).toBeGreaterThan(0); // the cancel credit is still there
    setField(t, "customers", e.customer.id, "balance", 999_999);
    t.store.db.run("UPDATE balance_entries SET balance_after = balance_after + 7 WHERE customer_id = ?", e.customer.id);
    // Before the fix: no finding at all.
    expect(verifyIntegrity(t.ctx).findings.map((f) => `${f.check} ${f.subject}`).sort()).toEqual([`balance-ledger ${e.customer.id}`, `ledger-running-total ${e.customer.id}`]);
  });
});
