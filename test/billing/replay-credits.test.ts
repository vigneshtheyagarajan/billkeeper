import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { findReplayCredits, reverseReplayCredit } from "../../src/billing/remediation.js";
import { customerStatement } from "../../src/billing/statements.js";
import { main } from "../../src/cli/index.js";
import type { Payment } from "../../src/core/payments.js";
import { Store } from "../../src/storage/store.js";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { at } from "../fixtures.js";
import { type Engine, invoicesOf, newEngine, runAt } from "./helpers.js";

const MONTH = { unit: "month", count: 1 } as const;
const OLD_REASON = "payment received for an invoice that was closed meanwhile";

/**
 * Leave the exact trace 0.1.0 left when two engines recorded one gateway charge: a second payment row for the same
 * invoice, attempt and gateway reference, and (for a successful charge) a balance credit referencing that row.
 */
function damage(t: Engine, original: Payment, id: string): Payment {
  const dup: Payment = { ...original, id };
  t.store.putPayment(dup);
  if (dup.status === "succeeded") t.store.adjustBalance(dup.customerId, dup.amount, OLD_REASON, dup.id, t.clock.now());
  return dup;
}

async function setup() {
  const t = newEngine(at(2025, 1, 31));
  const plan = t.billing.createPlan({ name: "Basic", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
  const customer = t.billing.createCustomer({ email: "replay@example.com", name: "Replay" });
  const { subscription } = await t.billing.createSubscription({ customerId: customer.id, planId: plan.id });
  return { ...t, plan, customer, subscription };
}

describe("credit left by the 0.1.0 replay bug", () => {
  it("is listed with how much of it is still on the balance", async () => {
    const t = await setup();
    const [first] = invoicesOf(t, t.subscription.id);
    const original = t.store.listPaymentsForInvoice(first!.id)[0]!;
    damage(t, original, "pay_dup0000000000001");
    const found = findReplayCredits(t.billing.ctx);
    expect(found).toEqual([
      expect.objectContaining({ invoiceId: first!.id, originalPaymentId: original.id, duplicatePaymentId: "pay_dup0000000000001", credited: 3000, recoverable: 3000, alreadyUsed: 0, reversed: false }),
    ]);
    expect(verifyIntegrity(t.billing.ctx).findings.map((f) => f.check)).toEqual(["duplicate-payment"]);
  });

  it("reversing it takes the credit back, stops the duplicate counting anywhere, and cannot be done twice", async () => {
    const t = await setup();
    const [first] = invoicesOf(t, t.subscription.id);
    const original = t.store.listPaymentsForInvoice(first!.id)[0]!;
    damage(t, original, "pay_dup0000000000001");
    expect(customerStatement(t.billing.ctx, t.customer.id, 0, Number.MAX_SAFE_INTEGER).closingOwed).toBe(-3000); // paid twice, on paper

    const r = reverseReplayCredit(t.billing.ctx, "pay_dup0000000000001", "replay bug cleanup");
    expect(r).toMatchObject({ recovered: 3000, alreadyUsed: 0 });
    expect(t.store.requireCustomer(t.customer.id).balance).toBe(0);
    expect(t.store.listBalanceEntries(t.customer.id).map((e) => [e.amount, e.reason, e.ref])).toEqual([
      [3000, OLD_REASON, "pay_dup0000000000001"],
      [-3000, "reversal of a credit from a duplicate payment record: replay bug cleanup", "pay_dup0000000000001"],
    ]);
    expect(t.store.requirePayment("pay_dup0000000000001").status).toBe("duplicate");
    expect(t.store.db.get("SELECT status FROM payments WHERE id = ?", "pay_dup0000000000001")?.["status"]).toBe("duplicate"); // column and document agree
    expect(customerStatement(t.billing.ctx, t.customer.id, 0, Number.MAX_SAFE_INTEGER).closingOwed).toBe(0);
    expect(verifyIntegrity(t.billing.ctx).findings).toEqual([]);
    expect(findReplayCredits(t.billing.ctx)).toEqual([expect.objectContaining({ reversed: true, recoverable: 0 })]);
    expect(t.store.listEvents(0, 1000).map((e) => e.type)).toContain("payment.duplicate_reversed");
    expect(() => reverseReplayCredit(t.billing.ctx, "pay_dup0000000000001", "again")).toThrow(StateError);
    // The invoice itself is untouched.
    expect(t.store.requireInvoice(first!.id)).toEqual(first);
  });

  it("takes back only what is left when part of the credit already paid a later invoice, and reports the rest", async () => {
    const t = await setup();
    const [first] = invoicesOf(t, t.subscription.id);
    damage(t, t.store.listPaymentsForInvoice(first!.id)[0]!, "pay_dup0000000000001");
    t.billing.adjustBalance(t.customer.id, -1000, "operator correction"); // balance now 2000
    await runAt(t, at(2025, 2, 28)); // the renewal uses the 2000 of credit
    expect(invoicesOf(t, t.subscription.id).at(-1)!.creditApplied).toBe(2000);
    expect(findReplayCredits(t.billing.ctx)[0]).toMatchObject({ credited: 3000, recoverable: 0, alreadyUsed: 3000 });
    const r = reverseReplayCredit(t.billing.ctx, "pay_dup0000000000001", "cleanup");
    expect(r).toMatchObject({ recovered: 0, alreadyUsed: 3000 });
    expect(t.store.requireCustomer(t.customer.id).balance).toBe(0);
    expect(verifyIntegrity(t.billing.ctx).findings).toEqual([]);
  });

  it("marks a duplicated failed charge without touching the balance; refuses non-duplicates and refunded duplicates", async () => {
    const t = await setup();
    t.gateway.decline(t.customer.id, "insufficient_funds");
    await runAt(t, at(2025, 2, 28));
    const renewal = invoicesOf(t, t.subscription.id).at(-1)!;
    const failed = t.store.listPaymentsForInvoice(renewal.id)[0]!;
    damage(t, failed, "pay_dup0000000000002");
    expect(reverseReplayCredit(t.billing.ctx, "pay_dup0000000000002", "cleanup")).toMatchObject({ recovered: 0, alreadyUsed: 0 });
    expect(t.store.requireCustomer(t.customer.id).balance).toBe(0);
    expect(() => reverseReplayCredit(t.billing.ctx, failed.id, "not a duplicate")).toThrow(ValidationError);

    const [first] = invoicesOf(t, t.subscription.id);
    const dup = damage(t, t.store.listPaymentsForInvoice(first!.id)[0]!, "pay_dup0000000000003");
    t.store.putPayment({ ...dup, refunded: 500 });
    expect(() => reverseReplayCredit(t.billing.ctx, dup.id, "cleanup")).toThrow(/refunded/);
  });
});

describe("billkeeper replay-credits", () => {
  let dir = "";
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["BILLKEEPER_DB"];
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("lists what it found and reverses on request", async () => {
    dir = mkdtempSync(join(tmpdir(), "billkeeper-cli-"));
    const path = join(dir, "cli.db");
    const t = newEngine(at(2025, 1, 31));
    const file = Store.open(path);
    // Build the data in the file: reuse the engine's plan through a second engine on the file.
    const { Billing } = await import("../../src/billing/engine.js");
    const b = new Billing(file, t.gateway, t.clock);
    const plan = b.createPlan({ name: "Basic", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
    const customer = b.createCustomer({ email: "cli@example.com", name: "Cli" });
    const { invoice } = await b.createSubscription({ customerId: customer.id, planId: plan.id });
    const original = file.listPaymentsForInvoice(invoice!.id)[0]!;
    file.putPayment({ ...original, id: "pay_dup0000000000009" });
    file.adjustBalance(customer.id, 3000, OLD_REASON, "pay_dup0000000000009", t.clock.now());
    file.close();

    process.env["BILLKEEPER_DB"] = path;
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => void out.push(String(s)) as unknown as boolean);
    expect(await main(["replay-credits"])).toBe(0);
    expect(out.join("")).toContain("pay_dup0000000000009");
    expect(out.join("")).toContain("1 duplicate payment record(s); 30.00 USD can be taken back");
    out.length = 0;
    expect(await main(["replay-credits", "--reverse", "all", "--note", "cleanup"])).toBe(0);
    expect(out.join("")).toContain("reversed pay_dup0000000000009: took back 30.00 USD");
    const after = Store.open(path);
    expect(after.requireCustomer(customer.id).balance).toBe(0);
    after.close();
  });
});
