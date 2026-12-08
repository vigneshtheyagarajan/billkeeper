/**
 * A gateway wrapper that lets a test stop a charge "in flight": the engine has called charge(), the money has not come
 * back yet, and the test can change the database before letting the answer through. This is how the race described in
 * docs/architecture.md ("if the invoice changed while the call was in flight...") is reproduced without threads.
 */
import { FakeGateway } from "../../src/gateway/fake.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../src/gateway/gateway.js";

export interface HeldCharge {
  /** Resolves with the request once the engine has called charge() and is waiting for the answer. */
  readonly reached: Promise<ChargeRequest>;
  /** Let the charge go through to the wrapped FakeGateway. */
  release(): void;
  /** Make the charge throw (a network error) instead of answering. */
  fail(error?: Error): void;
}

export class ControlledGateway implements PaymentGateway {
  private readonly holds: Array<{ reached: (r: ChargeRequest) => void; gate: Promise<"go" | Error> }> = [];

  constructor(readonly fake: FakeGateway = new FakeGateway()) {}

  /** The next charge() call will wait until the returned handle is released or failed. Holds queue up in order. */
  holdNextCharge(): HeldCharge {
    let reached!: (r: ChargeRequest) => void;
    let open!: (v: "go" | Error) => void;
    const reachedP = new Promise<ChargeRequest>((res) => (reached = res));
    const gate = new Promise<"go" | Error>((res) => (open = res));
    this.holds.push({ reached, gate });
    return { reached: reachedP, release: () => open("go"), fail: (e = new Error("gateway timeout")) => open(e) };
  }

  async charge(req: ChargeRequest): Promise<ChargeResult> {
    const hold = this.holds.shift();
    if (hold) {
      hold.reached(req);
      const outcome = await hold.gate;
      if (outcome instanceof Error) throw outcome;
    }
    return this.fake.charge(req);
  }

  refund(req: RefundRequest): Promise<RefundResult> {
    return this.fake.refund(req);
  }
}

/**
 * A gateway that answers every call after `ms` milliseconds, like a real one over the network. Answers can arrive in
 * a different order from the calls when the delays differ.
 */
export class DelayedGateway implements PaymentGateway {
  constructor(readonly inner: PaymentGateway, private readonly ms: number | (() => number)) {}

  private wait(): Promise<void> {
    const ms = typeof this.ms === "number" ? this.ms : this.ms();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async charge(req: ChargeRequest): Promise<ChargeResult> {
    await this.wait();
    return this.inner.charge(req);
  }

  async refund(req: RefundRequest): Promise<RefundResult> {
    await this.wait();
    return this.inner.refund(req);
  }
}
