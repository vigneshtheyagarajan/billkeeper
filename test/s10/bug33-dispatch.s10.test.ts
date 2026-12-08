/**
 * Slice 10, item 6: BUG-33 and BUG-36 fixed, the in-process side (the two-process proof is bug36-dispatchers).
 * dispatchDue now serves each endpoint's queue on its own, side by side, and claims a queue's deliveries before
 * sending them: their next attempt moves to now + n × (timeout + 2 s name resolution) + 1 minute for the n-th one.
 */
import { describe, expect, it } from "vitest";
import { type Fetcher, dispatchDue } from "../../src/billing/dispatcher.js";
import { MINUTE, type TestBilling, useBilling, webhookFixture } from "../helpers/index.js";

function hooks(t: TestBilling, ...ids: string[]): void {
  t.store.tx(() => ids.forEach((id) => t.store.putWebhook(webhookFixture({ id, url: `https://${id}.example.com/h` }))));
}

/** A fetcher whose answers the test gives by hand; `reached(n)` resolves once it has been called n times. */
function manual(): { fetcher: Fetcher; pending: Array<{ url: string; answer: (status: number) => void }>; reached: (n: number) => Promise<void> } {
  const pending: Array<{ url: string; answer: (status: number) => void }> = [];
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  return {
    pending,
    reached: (n) => new Promise<void>((resolve) => (pending.length >= n ? resolve() : waiters.push({ n, resolve }))),
    fetcher: (url) =>
      new Promise((resolve) => {
        pending.push({ url, answer: (status) => resolve({ status }) });
        for (const w of waiters.filter((x) => pending.length >= x.n)) w.resolve();
      }),
  };
}

describe("endpoints side by side (BUG-33 fixed)", () => {
  it("sends the first delivery of every endpoint at once, and each endpoint's next one only after its previous answer", async () => {
    const t = useBilling();
    hooks(t, "whk_a", "whk_b", "whk_c");
    t.customer();
    t.customer();
    const calls: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    let bSecond: () => void = () => {};
    const bDone = new Promise<void>((r) => (bSecond = r));
    const fetcher: Fetcher = async (url) => {
      const id = /whk_(\w)/.exec(url)?.[1] as string;
      calls.push(id);
      if (id === "b" && calls.filter((c) => c === "b").length === 2) bSecond();
      if (id !== "b") await held; // a and c hang until released; b answers at once
      return { status: 200 };
    };
    const run = dispatchDue(t.ctx, { fetcher, resolver: async () => ["93.184.215.14"] });
    await bDone; // b's second delivery went out (before the fix it never would: a's first answer blocks the line)
    // b got both its deliveries while a and c were still waiting for the answer to their first
    expect([...calls].sort()).toEqual(["a", "b", "b", "c"]);
    release();
    expect(await run).toEqual({ attempted: 6, delivered: 6, retrying: 0, dead: 0 });
    expect(calls.filter((c) => c === "a")).toHaveLength(2);
  });

  it("counts only what it claimed: a second dispatch while the first is sending attempts nothing", async () => {
    const t = useBilling();
    hooks(t, "whk_a", "whk_b");
    t.customer();
    const { fetcher, pending, reached } = manual();
    const first = dispatchDue(t.ctx, { fetcher, resolver: async () => ["93.184.215.14"] });
    await reached(2); // both endpoints' deliveries are being sent
    expect(await dispatchDue(t.ctx, { fetcher, resolver: async () => ["93.184.215.14"] })).toEqual({ attempted: 0, delivered: 0, retrying: 0, dead: 0 });
    for (const p of pending) p.answer(500);
    expect(await first).toEqual({ attempted: 2, delivered: 0, retrying: 2, dead: 0 });
    // the retry schedule is untouched by the claim: next attempt one minute later
    for (const id of ["whk_a", "whk_b"]) expect(t.store.listDeliveries(id, 1)[0]).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: t.now() + MINUTE });
  });
});

describe("the claim (BUG-36 fixed)", () => {
  it("moves each claimed delivery's next attempt past its lease while it is being sent: n × (timeout + 2 s) + 1 minute", async () => {
    const t = useBilling();
    hooks(t, "whk_a");
    for (let i = 0; i < 3; i++) t.customer();
    let leases: number[] = [];
    const fetcher: Fetcher = async () => {
      if (leases.length === 0) leases = t.store.listDeliveries("whk_a", 10).map((d) => (d.nextAttemptAt as number) - t.now()).sort((x, y) => x - y);
      return { status: 204 };
    };
    expect(await dispatchDue(t.ctx, { fetcher, timeoutMs: 5000, resolver: async () => ["93.184.215.14"] })).toMatchObject({ attempted: 3, delivered: 3 });
    expect(leases).toEqual([1, 2, 3].map((n) => n * 7000 + MINUTE));
  });

  it("gives a delivery whose dispatcher died mid-send to the next dispatcher once the lease has run out, not before", async () => {
    const t = useBilling();
    hooks(t, "whk_a");
    t.customer();
    const dying = manual(); // never answers: stands for a process that died while sending
    const died = dispatchDue(t.ctx, { fetcher: dying.fetcher, timeoutMs: 1_000_000, resolver: async () => ["93.184.215.14"] });
    await dying.reached(1);
    expect(dying.pending).toHaveLength(1);
    const lease = 1_000_000 + 2000 + MINUTE;
    const ok: Fetcher = async () => ({ status: 200 });
    t.advance(lease - 1);
    expect(await dispatchDue(t.ctx, { fetcher: ok })).toMatchObject({ attempted: 0 });
    t.advance(1);
    expect(await dispatchDue(t.ctx, { fetcher: ok, resolver: async () => ["93.184.215.14"] })).toMatchObject({ attempted: 1, delivered: 1 });
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ status: "delivered", attempts: 1 });
    dying.pending[0]?.answer(200); // let the stand-in finish so nothing is left running
    await died;
  });
});
