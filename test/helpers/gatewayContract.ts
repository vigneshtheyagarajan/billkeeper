/**
 * The payment gateway contract: what Billkeeper relies on from any PaymentGateway (src/gateway/gateway.ts). Run it
 * against an implementation by calling `paymentGatewayContract(name, setup)` inside a test file:
 *
 *   paymentGatewayContract("StripeGateway (test mode)", {
 *     make: () => new StripeGateway(process.env.STRIPE_TEST_KEY!),
 *     approvedCustomer: () => "cus_with_test_card_4242",
 *     declinedCustomer: () => ({ customerId: "cus_with_test_card_0002", code: "card_declined" }),
 *   });
 *
 * Everything goes through the two interface methods; nothing here knows about FakeGateway. Idempotency keys are
 * random per test, so the suite can run against a real sandbox repeatedly. See docs/testing.md "Plugging in a real
 * gateway".
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundResult } from "../../src/gateway/gateway.js";

export interface GatewayContractSetup<G extends PaymentGateway = PaymentGateway> {
  /** A fresh gateway for one test. */
  make(): G | Promise<G>;
  /** A customer whose charges the gateway approves. */
  approvedCustomer(gateway: G): string | Promise<string>;
  /** A customer whose charges the gateway declines, and the code it is expected to give (if known). Omit to skip decline tests. */
  declinedCustomer?(gateway: G): { customerId: string; code?: string } | Promise<{ customerId: string; code?: string }>;
  /** Currency and amount for test charges. Defaults: USD, 1000 minor units. */
  readonly currency?: string;
  readonly amount?: number;
  /** Contract tests this gateway is known to fail, mapped to a bug id; they run as it.fails so the suite stays green. */
  readonly knownFailures?: Readonly<Record<string, string>>;
  /** Per-test timeout; raise it for a real sandbox. Default 10 s. */
  readonly timeoutMs?: number;
}

/** The names of the contract's tests, for `knownFailures`. */
export const CONTRACT = {
  approves: "approves a charge and returns a reference",
  replay: "returns the first result again for a repeated charge key instead of charging twice",
  distinctKeys: "gives different charge keys different references",
  concurrentSameKey: "answers simultaneous calls with one key with a single charge",
  concurrentManyKeys: "handles many simultaneous charges with different keys",
  declines: "declines with a code and a message, and repeats the decline for the same key",
  refundFull: "refunds a charge in full",
  refundParts: "refunds in parts up to the charged amount, and refuses the part that would go over",
  refundTooLarge: "refuses a refund larger than the charge",
  refundReplay: "returns the first result again for a repeated refund key instead of refunding twice",
  refundUnknown: "refuses to refund a charge it does not know",
  refundDeclined: "refuses to refund a declined charge",
  chargeNonPositive: "refuses to charge zero or a negative amount",
  refundNonPositive: "refuses to refund zero or a negative amount",
  fractional: "refuses amounts that are not whole minor units",
} as const;

/** A result that is not a success: `ok: false`, or the call threw. Both count as "refused". */
async function refused(call: () => Promise<ChargeResult | RefundResult>): Promise<boolean> {
  try {
    return !(await call()).ok;
  } catch {
    return true;
  }
}

export function paymentGatewayContract<G extends PaymentGateway>(name: string, setup: GatewayContractSetup<G>): void {
  const currency = setup.currency ?? "USD";
  const amount = setup.amount ?? 1000;
  const timeout = setup.timeoutMs ?? 10_000;
  const key = (label: string) => `contract-${label}-${randomUUID()}`;
  const charge = (g: G, customerId: string, k: string, amt = amount): Promise<ChargeResult> =>
    g.charge({ customerId, amount: amt, currency, description: "Billkeeper gateway contract", idempotencyKey: k } satisfies ChargeRequest);
  const refund = (g: G, chargeRef: string, amt: number, k = key("refund")): Promise<RefundResult> => g.refund({ chargeRef, amount: amt, currency, idempotencyKey: k });
  const approvedCharge = async (g: G) => {
    const r = await charge(g, await setup.approvedCustomer(g), key("charge"));
    if (!r.ok) throw new Error(`the approved customer was declined: ${r.code}`);
    return r;
  };

  const test = (title: string, fn: () => Promise<void>) => {
    const bug = setup.knownFailures?.[title];
    if (bug) it.fails(`${bug}: ${title}`, fn, timeout);
    else it(title, fn, timeout);
  };

  describe(`PaymentGateway contract: ${name}`, () => {
    test(CONTRACT.approves, async () => {
      const g = await setup.make();
      const r = await charge(g, await setup.approvedCustomer(g), key("approve"));
      expect(r.ok).toBe(true);
      expect(typeof r.ref).toBe("string");
      expect(r.ref.length).toBeGreaterThan(0);
    });

    test(CONTRACT.replay, async () => {
      const g = await setup.make();
      const customer = await setup.approvedCustomer(g);
      const k = key("replay");
      const first = await charge(g, customer, k);
      const again = await charge(g, customer, k);
      expect(again).toEqual(first);
    });

    test(CONTRACT.distinctKeys, async () => {
      const g = await setup.make();
      const customer = await setup.approvedCustomer(g);
      const a = await charge(g, customer, key("a"));
      const b = await charge(g, customer, key("b"));
      expect(a.ref).not.toBe(b.ref);
    });

    test(CONTRACT.concurrentSameKey, async () => {
      const g = await setup.make();
      const customer = await setup.approvedCustomer(g);
      const k = key("same");
      const results = await Promise.all(Array.from({ length: 5 }, () => charge(g, customer, k)));
      for (const r of results) expect(r).toEqual(results[0]);
    });

    test(CONTRACT.concurrentManyKeys, async () => {
      const g = await setup.make();
      const customer = await setup.approvedCustomer(g);
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => charge(g, customer, key(`many-${i}`))));
      expect(results.every((r) => r.ok)).toBe(true);
      expect(new Set(results.map((r) => r.ref)).size).toBe(10);
    });

    if (setup.declinedCustomer) {
      const declined = setup.declinedCustomer;
      test(CONTRACT.declines, async () => {
        const g = await setup.make();
        const { customerId, code } = await declined(g);
        const k = key("decline");
        const r = await charge(g, customerId, k);
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.code.length).toBeGreaterThan(0);
        expect(r.message.length).toBeGreaterThan(0);
        if (code) expect(r.code).toBe(code);
        expect(await charge(g, customerId, k)).toEqual(r);
      });

      test(CONTRACT.refundDeclined, async () => {
        const g = await setup.make();
        const r = await charge(g, (await declined(g)).customerId, key("declined"));
        expect(r.ok).toBe(false);
        expect(await refused(() => refund(g, r.ref, 1))).toBe(true);
      });
    }

    test(CONTRACT.refundFull, async () => {
      const g = await setup.make();
      const c = await approvedCharge(g);
      const r = await refund(g, c.ref, amount);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.ref.length).toBeGreaterThan(0);
    });

    test(CONTRACT.refundParts, async () => {
      const g = await setup.make();
      const c = await approvedCharge(g);
      const third = Math.floor(amount / 3);
      expect((await refund(g, c.ref, third)).ok).toBe(true);
      expect((await refund(g, c.ref, third)).ok).toBe(true);
      expect(await refused(() => refund(g, c.ref, amount - 2 * third + 1))).toBe(true);
      expect((await refund(g, c.ref, amount - 2 * third)).ok).toBe(true);
      expect(await refused(() => refund(g, c.ref, 1))).toBe(true);
    });

    test(CONTRACT.refundTooLarge, async () => {
      const g = await setup.make();
      const c = await approvedCharge(g);
      expect(await refused(() => refund(g, c.ref, amount + 1))).toBe(true);
      expect((await refund(g, c.ref, amount)).ok).toBe(true); // the refused attempt did not use anything up
    });

    test(CONTRACT.refundReplay, async () => {
      const g = await setup.make();
      const c = await approvedCharge(g);
      const half = Math.floor(amount / 2);
      const k = key("refund-replay");
      const first = await refund(g, c.ref, half, k);
      expect(first.ok).toBe(true);
      expect(await refund(g, c.ref, half, k)).toEqual(first);
      expect((await refund(g, c.ref, amount - half)).ok).toBe(true); // the replay did not refund a second half
      expect(await refused(() => refund(g, c.ref, 1))).toBe(true);
    });

    test(CONTRACT.refundUnknown, async () => {
      const g = await setup.make();
      expect(await refused(() => refund(g, `no-such-charge-${randomUUID()}`, 1))).toBe(true);
    });

    test(CONTRACT.chargeNonPositive, async () => {
      const g = await setup.make();
      const customer = await setup.approvedCustomer(g);
      expect(await refused(() => charge(g, customer, key("zero"), 0))).toBe(true);
      expect(await refused(() => charge(g, customer, key("negative"), -amount))).toBe(true);
    });

    test(CONTRACT.refundNonPositive, async () => {
      const g = await setup.make();
      const c = await approvedCharge(g);
      expect(await refused(() => refund(g, c.ref, 0))).toBe(true);
      expect(await refused(() => refund(g, c.ref, -amount))).toBe(true);
      // Whatever was answered, the charge can still be refunded exactly once in full, and no more.
      expect((await refund(g, c.ref, amount)).ok).toBe(true);
      expect(await refused(() => refund(g, c.ref, 1))).toBe(true);
    });

    test(CONTRACT.fractional, async () => {
      const g = await setup.make();
      const customer = await setup.approvedCustomer(g);
      expect(await refused(() => charge(g, customer, key("fraction"), 10.5))).toBe(true);
      const c = await approvedCharge(g);
      expect(await refused(() => refund(g, c.ref, 0.5))).toBe(true);
    });
  });
}
