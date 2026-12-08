/**
 * Delivery signatures as a receiver sees them (docs/api.md "Verifying a webhook"; architecture.md: signed with
 * t=<seconds>,v1=<hmac>). Requests are captured from the real dispatcher, then checked with an HMAC computed here and with
 * the shipped helper verifySignature.
 */
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { type Fetcher, dispatchDue } from "../../src/billing/dispatcher.js";
import { verifySignature } from "../../src/core/webhooks.js";
import { HOUR, MINUTE, type TestBilling, useBilling, webhookFixture } from "../helpers/index.js";

const SECRET_A = "whsec_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SECRET_B = "whsec_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

type Captured = { url: string; body: string; signature: string; delivery: string; at: number };

function capture(t: TestBilling, status: (n: number) => number = () => 200): { fetcher: Fetcher; got: Captured[] } {
  const got: Captured[] = [];
  const fetcher: Fetcher = async (url, init) => {
    got.push({ url, body: init.body, signature: init.headers["billkeeper-signature"] as string, delivery: init.headers["billkeeper-delivery"] as string, at: t.now() });
    return { status: status(got.length) };
  };
  return { fetcher, got };
}

function withHooks(t: TestBilling): void {
  t.store.tx(() => {
    t.store.putWebhook(webhookFixture({ id: "whk_a", url: "https://a.example.com/h", secret: SECRET_A }));
    t.store.putWebhook(webhookFixture({ id: "whk_b", url: "https://b.example.com/h", secret: SECRET_B }));
  });
}

describe("format", () => {
  it("is t=<unix seconds of the attempt>,v1=<hex HMAC-SHA256 of 't.body' with the endpoint's secret>", async () => {
    const t = useBilling({ start: "2026-03-01T12:34:56.789Z" });
    withHooks(t);
    t.customer();
    const { fetcher, got } = capture(t);
    await dispatchDue(t.ctx, { fetcher });
    expect(got).toHaveLength(2);
    for (const req of got) {
      const secret = req.url.includes("a.example") ? SECRET_A : SECRET_B;
      const seconds = Math.floor(t.now() / 1000);
      expect(req.signature).toBe(`t=${seconds},v1=${createHmac("sha256", secret).update(`${seconds}.${req.body}`).digest("hex")}`);
      expect(req.signature).not.toContain(secret);
    }
  });

  it("signs the exact bytes sent, so any change to the body breaks it", async () => {
    const t = useBilling();
    withHooks(t);
    t.customer();
    const { fetcher, got } = capture(t);
    await dispatchDue(t.ctx, { fetcher });
    const req = got.find((g) => g.url.includes("a.example")) as Captured;
    expect(verifySignature(SECRET_A, req.body, req.signature, t.now())).toBe(true);
    expect(verifySignature(SECRET_A, req.body.replace("customer.created", "customer.deleted"), req.signature, t.now())).toBe(false);
    expect(verifySignature(SECRET_A, JSON.stringify(JSON.parse(req.body), null, 2), req.signature, t.now())).toBe(false); // re-serialized
    expect(verifySignature(SECRET_B, req.body, req.signature, t.now())).toBe(false); // another endpoint's secret
  });
});

describe("timestamp tolerance", () => {
  it("accepts a delivery up to five minutes old (or early), and refuses it after that", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    withHooks(t);
    t.customer();
    const { fetcher, got } = capture(t);
    await dispatchDue(t.ctx, { fetcher });
    const req = got[0] as Captured;
    const sent = t.now();
    expect(verifySignature(SECRET_A, req.body, req.signature, sent + 5 * MINUTE) || verifySignature(SECRET_B, req.body, req.signature, sent + 5 * MINUTE)).toBe(true);
    const check = (at: number) => verifySignature(SECRET_A, req.body, req.signature, at) || verifySignature(SECRET_B, req.body, req.signature, at);
    expect(check(sent - 5 * MINUTE)).toBe(true);
    expect(check(sent + 5 * MINUTE + 1)).toBe(false);
    expect(check(sent - 5 * MINUTE - 1)).toBe(false);
    expect(verifySignature(SECRET_A, req.body, req.signature, sent + HOUR, 2 * HOUR) || verifySignature(SECRET_B, req.body, req.signature, sent + HOUR, 2 * HOUR)).toBe(true);
  });
});

describe("a replayed delivery", () => {
  it("a retry carries the same delivery id and the same body, with a fresh timestamp and signature", async () => {
    const t = useBilling();
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", secret: SECRET_A })));
    t.customer();
    const { fetcher, got } = capture(t, (n) => (n === 1 ? 500 : 200));
    await dispatchDue(t.ctx, { fetcher });
    t.advance(MINUTE);
    await dispatchDue(t.ctx, { fetcher });
    const [first, retry] = got as [Captured, Captured];
    expect(retry.delivery).toBe(first.delivery);
    expect(retry.body).toBe(first.body); // receivers de-duplicate on the delivery id or the event id in the body
    expect(retry.signature).not.toBe(first.signature);
    expect(verifySignature(SECRET_A, retry.body, retry.signature, retry.at)).toBe(true);
  });

  it("a captured request replayed later than five minutes is refused by the helper", async () => {
    const t = useBilling();
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", secret: SECRET_A })));
    t.customer();
    const { fetcher, got } = capture(t);
    await dispatchDue(t.ctx, { fetcher });
    const req = got[0] as Captured;
    expect(verifySignature(SECRET_A, req.body, req.signature, req.at + 2 * MINUTE)).toBe(true); // inside the window: the receiver must de-duplicate
    expect(verifySignature(SECRET_A, req.body, req.signature, req.at + 6 * MINUTE)).toBe(false);
  });
});

describe("the verifySignature helper, used as docs/api.md shows", () => {
  it("verifies a real HTTP delivery from the raw body and the header, at Date.now()", async () => {
    const results: boolean[] = [];
    const receiver = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        results.push(verifySignature(SECRET_A, raw, String(req.headers["billkeeper-signature"]), Date.now()));
        results.push(verifySignature("whsec_wrong", raw, String(req.headers["billkeeper-signature"]), Date.now()));
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => receiver.close(() => resolve())));
    const t = useBilling({ start: Date.now() }); // the receiver checks against its real clock
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_a", url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/h`, secret: SECRET_A })));
    t.customer();
    expect(await dispatchDue(t.ctx, { allowPrivateHosts: true, timeoutMs: 1000 })).toMatchObject({ delivered: 1 });
    expect(results).toEqual([true, false]);
  });
});
