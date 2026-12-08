/**
 * A webhook receiver for scheduled-change events, in plain Node (node:http and node:crypto, nothing from Billkeeper):
 * it checks the signature, refuses old or replayed requests, and reads each payload by its payloadVersion.
 * docs/guide-webhooks.md shows the part between the receiver:start and receiver:end markers.
 *
 * Run as a script, it starts the receiver, points a Billkeeper engine (in memory, manual clock) at it, schedules,
 * withdraws and applies changes, delivers the webhooks over real HTTP, and then sends one forged request. The output
 * is the same on every run (test/slice10/examples.test.ts pins it).
 *
 * Run it with: npm run example:webhooks
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";

// --- receiver:start
/** Check `billkeeper-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` against the endpoint secret. */
export function verifySignature(secret: string, rawBody: string, header: string | undefined, nowMs: number, toleranceMs = 5 * 60_000): boolean {
  if (!header) return false;
  const parts = new Map(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.get("t"));
  const v1 = parts.get("v1");
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(nowMs - t * 1000) > toleranceMs) return false; // too old (or from the future): a replay
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(v1, "hex"));
}

interface Delivery {
  readonly id: string;
  readonly type: string;
  readonly created: string;
  readonly subject: string;
  readonly customerId: string | null;
  readonly data: Record<string, unknown>;
}

/** What the receiver does with one event. Returns a line for the log. */
export function handle(event: Delivery): string {
  if (!event.type.startsWith("subscription.") || !("changeId" in event.data)) return `${event.type} (not a scheduled-change event: handled elsewhere)`;
  const version = event.data["payloadVersion"];
  if (version !== 1) {
    // A newer Billkeeper than this receiver knows. Keep the event and alert: answering 2xx stops the retries, and
    // nothing is lost. (No version at all would be a 0.2 pre-release payload, which no release ever sent.)
    return `${event.type}: payloadVersion ${String(version)} is unknown here; kept for later`;
  }
  const d = event.data as { status: string; effectiveAt: number; action: { type: string }; cause?: string; reason?: string | null; timing?: string };
  const when = new Date(d.effectiveAt).toISOString();
  switch (event.type) {
    case "subscription.change_scheduled":
      return `${event.type}: ${d.action.type} for ${when} is ${d.status}`;
    case "subscription.scheduled_change_applied":
      return `${event.type}: the ${d.action.type} for ${when} was applied (${d.timing})`;
    case "subscription.scheduled_change_skipped":
      return `${event.type}: the ${d.action.type} for ${when} was skipped: ${d.reason}`;
    case "subscription.scheduled_change_canceled":
      return `${event.type}: the ${d.action.type} for ${when} was canceled (cause ${d.cause})`;
    default:
      return `${event.type}: status ${d.status}`;
  }
}

/** The HTTP side: raw body, signature, de-duplication on the event id (deliveries are at least once). */
export function receiver(secret: string, now: () => number, log: (line: string) => void): Server {
  const seen = new Set<string>();
  return createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!verifySignature(secret, raw, req.headers["billkeeper-signature"] as string | undefined, now())) {
        log(`rejected a request with a bad signature (delivery ${String(req.headers["billkeeper-delivery"])})`);
        res.writeHead(400).end();
        return;
      }
      const event = JSON.parse(raw) as Delivery;
      if (!seen.has(event.id)) {
        seen.add(event.id);
        log(handle(event));
      }
      res.writeHead(204).end();
    });
  });
}
// --- receiver:end

/** The demonstration: run only when this file is executed, not when a test imports the functions above. */
async function main(): Promise<void> {
  const { Billing } = await import("../src/billing/engine.js");
  const { dispatchDue } = await import("../src/billing/dispatcher.js");
  const { FakeGateway } = await import("../src/gateway/fake.js");
  const { Store } = await import("../src/storage/store.js");
  const { ManualClock } = await import("../src/util/clock.js");

  const clock = new ManualClock("2025-04-01T09:00:00Z");
  const store = Store.open();
  const billing = new Billing(store, new FakeGateway(), clock);
  const secret = "whsec_example_0123456789abcdef";
  const lines: string[] = [];
  // The receiver's clock is the engine's here, so the example is reproducible; a real receiver uses Date.now.
  // Ids are random, so the log shows them as <id> to stay the same from run to run.
  const server = receiver(secret, () => clock.now(), (l) => lines.push(l.replace(/\b([a-z]+)_[0-9a-z]{16}\b/g, "$1_<id>")));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`;
  store.putWebhook({ id: "whk_example000000000", url, secret, events: ["subscription.*"], active: true, createdAt: clock.now() });

  const team = billing.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const retired = billing.createPlan({ name: "Retired", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const c = billing.createCustomer({ email: "hook@example.com", name: "Hook" });
  const sub = (await billing.createSubscription({ customerId: c.id, planId: team.id, quantity: 2 })).subscription;
  const seats = billing.scheduleChange(sub.id, { effectiveAt: "2025-04-10T09:00:00Z", quantity: 3 });
  billing.scheduleChange(sub.id, { effectiveAt: "2025-04-12T09:00:00Z", quantity: 4 });
  const withdrawn = billing.scheduleChange(sub.id, { effectiveAt: "2025-04-20T09:00:00Z", quantity: 9 });
  billing.cancelScheduledChange(sub.id, withdrawn.id);
  billing.scheduleChange(sub.id, { atPeriodEnd: true, planId: retired.id });
  billing.updatePlan(retired.id, { active: false }); // so the change at the renewal is skipped
  void seats;
  clock.set("2025-05-01T09:00:00Z");
  await billing.runDue();
  const sent = await dispatchDue(billing.ctx, { allowPrivateHosts: true, limit: 1000 });

  // A forged request: right shape, signed with the wrong secret.
  const body = JSON.stringify({ id: "evt_forged", type: "subscription.scheduled_change_applied", created: "", subject: sub.id, customerId: c.id, data: { payloadVersion: 1 } });
  const t = Math.floor(clock.now() / 1000);
  const forged = await fetch(url, { method: "POST", body, headers: { "billkeeper-delivery": "dlv_forged", "billkeeper-signature": `t=${t},v1=${createHmac("sha256", "whsec_wrong").update(`${t}.${body}`).digest("hex")}` } });
  server.close();
  store.close();

  console.log(`${sent.delivered} deliveries sent and accepted; the receiver logged:`);
  for (const l of lines) console.log(`  ${l}`);
  console.log(`the forged request was answered ${forged.status}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
