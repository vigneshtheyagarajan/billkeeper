/**
 * Slice 8, item 12: many requests at once through the real API.
 *   - 50 clients at once, each creating a customer and then a subscription (the gateway answers after a random
 *     0-15 ms, so charges overlap). Every card is declined, leaving 50 open invoices.
 *   - Then 50 requests at once that pay those invoices: 25 through the card (POST /pay), 25 by hand (POST /mark-paid).
 * After each wave the books balance (test/helpers/books.ts: every gateway charge recorded once, payments add up,
 * numbers gap-free, every ledger entry explained) and verifyIntegrity reports nothing.
 */
import { describe, expect, it } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { DelayedGateway, expectBooksBalance, useBilling } from "../helpers/index.js";
import { startApi } from "./http.s8.js";

describe("50 at once, then 50 payments at once", () => {
  it("keeps the books balanced and the integrity checker silent", async () => {
    const fake = new FakeGateway();
    const t = useBilling({ gateway: new DelayedGateway(fake, () => Math.floor(Math.random() * 16)) });
    const api = await startApi(t);
    const plan = t.plan({ currency: "EUR", pricing: { model: "per_unit", unitAmount: 1250 } });

    // Wave 1: 50 clients, each: POST /v1/customers, then POST /v1/subscriptions.
    const flows = await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const c = await api.req("POST", "/v1/customers", { body: { email: `wave-${i}@example.test`, name: `Wave ${i}` } });
        expect(c.status).toBe(201);
        fake.decline(c.body.id, "insufficient_funds");
        const s = await api.req("POST", "/v1/subscriptions", { body: { customerId: c.body.id, planId: plan.id, quantity: 1 + (i % 3) } });
        expect(s.status).toBe(201);
        return { customer: c.body.id as string, invoice: s.body.invoice.id as string, amount: s.body.invoice.total as number };
      }),
    );
    expect(new Set(flows.map((f) => f.customer)).size).toBe(50);
    expect(t.store.listInvoices("open", 100, null).items).toHaveLength(50);
    expect(t.store.countSubscriptionsByStatus()).toEqual({ past_due: 50 });
    expectBooksBalance(t);
    expect(verifyIntegrity(t.ctx).findings).toEqual([]);

    // Wave 2: 50 payments at once, half by card, half by hand.
    for (const f of flows) fake.accept(f.customer);
    const paid = await Promise.all(
      flows.map((f, i) =>
        i % 2 === 0 ? api.req("POST", `/v1/invoices/${f.invoice}/pay`) : api.req("POST", `/v1/invoices/${f.invoice}/mark-paid`, { body: { reference: `wire-${i}` } }),
      ),
    );
    expect(paid.map((r) => r.status)).toEqual(Array(50).fill(200));
    expect(t.store.listInvoices("paid", 100, null).items).toHaveLength(50);
    expect(t.store.countSubscriptionsByStatus()).toEqual({ active: 50 });
    const cardTotal = flows.filter((_, i) => i % 2 === 0).reduce((s, f) => s + f.amount, 0);
    expect(fake.charges.filter((c) => c.result.ok).reduce((s, c) => s + c.amount, 0)).toBe(cardTotal);
    expectBooksBalance(t);
    expect(verifyIntegrity(t.ctx)).toMatchObject({ ok: true, findings: [], checked: { customers: 50, invoices: 50, subscriptions: 50 } });
  }, 30_000);
});
