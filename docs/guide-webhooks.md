# Scheduled-change webhooks: a guide

This guide is for whoever writes the service that receives Billkeeper's webhooks about scheduled changes. It shows
what arrives, how to check that it really comes from your Billkeeper, and how to read each payload, including its
version. [events.md](events.md) is the reference for every event kind; this guide shows real deliveries.

## Setting up an endpoint

```bash
curl -X POST localhost:8080/v1/webhooks -H "authorization: Bearer $BILLKEEPER_API_KEY" \
  -H "content-type: application/json" \
  -d '{"url": "https://hooks.example.com/billkeeper", "events": ["subscription.*"]}'
```

- **The secret.** The answer includes the endpoint's `secret` (`whsec_...`). It is shown in full only this once, so
  store it with the receiving service.
- **Filters.** `events` takes exact kinds (`subscription.scheduled_change_applied`), families (`subscription.*`) or
  `*`.
- **What to subscribe to.** The four scheduled-change kinds are all in `subscription.*`, together with the
  subscription events a change causes (`plan_changed`, `quantity_changed`, `coupon_applied`, `coupon_removed`,
  `cancel_scheduled`, `canceled`). Those carry `scheduledChangeId`.

## What arrives

Each delivery is an HTTPS `POST` with a JSON body `{"id", "type", "created", "subject", "customerId", "data"}` and
these headers:

| Header | Value |
| --- | --- |
| `billkeeper-event` | the event kind, as in `type` |
| `billkeeper-delivery` | this delivery's id (`dlv_...`); a retry of the same delivery keeps it |
| `billkeeper-signature` | `t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<raw body>", hex>` with the endpoint secret |

How to respond, and what to expect:

- **Answer 2xx, quickly.** Anything else, or no answer within 10 seconds, is retried after 1 minute, 5 minutes, 30
  minutes, 2 hours, 6 hours and 24 hours. After that the delivery is marked dead (see the [runbook](runbook.md)).
- **Deliveries are at least once.** A dispatcher that dies after sending, but before recording the 2xx, sends the
  delivery again. De-duplicate on the event `id`.
- **Order.** Deliveries are sent in event order (`seq`), but a retry can arrive after later events. Use each
  scheduled-change payload's `status`, and keep the last one per `changeId` by event `seq` order, as described in
  [events.md](events.md#scheduled-change-payloads). The payload is the whole change as it stands after the event, so
  you never need to merge two payloads.

## Checking the signature

Check the signature before anything else, on the raw body exactly as received, not on a re-serialized object. A
timestamp too far from your clock (5 minutes here) is refused, so a captured request cannot be replayed later. This is
the receiver from [examples/webhook-receiver.ts](../examples/webhook-receiver.ts), which uses only `node:crypto` and
`node:http`:

<!-- code:receiver:start -->
```ts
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
```
<!-- code:receiver:end -->

If your receiver is in Node and can depend on Billkeeper, `verifySignature` in `src/core/webhooks.ts` does the same
check.

## payloadVersion

Every scheduled-change payload starts with `payloadVersion`.

- **`1`** is the current format. Its fields are in the samples below and in
  [events.md](events.md#scheduled-change-payloads).
- **A new field does not change the version.** Ignore fields you do not know.
- **The version goes up** only when a field changes meaning or is removed. Then both versions are described in
  events.md, and a receiver that only knows version 1 should not guess. Answer 2xx (so the delivery is not retried
  for days), keep the event, and alert someone, as `handle()` above does. Answering 5xx would only make Billkeeper
  retry something your code cannot read yet.
- **Events without `payloadVersion`** are the other kinds (`invoice.paid`, `subscription.renewed`, ...). Their
  payloads are listed in [events.md](events.md#every-event-kind). Events written by 0.1.0 are of those kinds too:
  0.1.0 had no scheduled changes.

## Every scheduled-change delivery

These deliveries were captured from a real run: `test/slice10/webhook-samples.ts` schedules, applies, skips and
withdraws changes, and supersedes and ends others. Ids are replaced by placeholders in order of appearance, and the
signature's hex digits are left out. `test/slice10/guide-webhooks.test.ts` runs the scenario again and fails if any of
them changes. Times are UTC milliseconds; `created` is ISO-8601.

<!-- samples:start -->
### subscription.change_scheduled

```http
content-type: application/json
billkeeper-event: subscription.change_scheduled
billkeeper-delivery: dlv_0000000000000002
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000002",
  "type": "subscription.change_scheduled",
  "created": "2025-04-01T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "payloadVersion": 1,
    "changeId": "sch_0000000000000001",
    "subscriptionId": "sub_0000000000000001",
    "effectiveAt": 1744794000000,
    "action": {
      "type": "update",
      "planId": "plan_0000000000000002",
      "quantity": 3,
      "coupon": {
        "type": "set",
        "couponId": "cpn_0000000000000001"
      },
      "prorationBehavior": "create_prorations"
    },
    "alignedToRenewal": false,
    "status": "pending",
    "note": null,
    "createdAt": 1743498000000,
    "settledAt": null
  }
}
```

### subscription.scheduled_change_applied (mid-period, with the changes it made)

```http
content-type: application/json
billkeeper-event: subscription.scheduled_change_applied
billkeeper-delivery: dlv_0000000000000007
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000007",
  "type": "subscription.scheduled_change_applied",
  "created": "2025-04-16T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "payloadVersion": 1,
    "changeId": "sch_0000000000000001",
    "subscriptionId": "sub_0000000000000001",
    "effectiveAt": 1744794000000,
    "action": {
      "type": "update",
      "planId": "plan_0000000000000002",
      "quantity": 3,
      "coupon": {
        "type": "set",
        "couponId": "cpn_0000000000000001"
      },
      "prorationBehavior": "create_prorations"
    },
    "alignedToRenewal": false,
    "status": "applied",
    "note": null,
    "createdAt": 1743498000000,
    "settledAt": 1744794000000,
    "timing": "mid_period",
    "at": 1744794000000
  }
}
```

### subscription.plan_changed (caused by that change)

```http
content-type: application/json
billkeeper-event: subscription.plan_changed
billkeeper-delivery: dlv_0000000000000008
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000008",
  "type": "subscription.plan_changed",
  "created": "2025-04-16T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "from": "plan_0000000000000001",
    "to": "plan_0000000000000002",
    "scheduledChangeId": "sch_0000000000000001"
  }
}
```

### subscription.quantity_changed (caused by that change)

```http
content-type: application/json
billkeeper-event: subscription.quantity_changed
billkeeper-delivery: dlv_0000000000000009
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000009",
  "type": "subscription.quantity_changed",
  "created": "2025-04-16T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "from": 2,
    "to": 3,
    "scheduledChangeId": "sch_0000000000000001"
  }
}
```

### subscription.coupon_applied (caused by that change)

```http
content-type: application/json
billkeeper-event: subscription.coupon_applied
billkeeper-delivery: dlv_0000000000000010
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000010",
  "type": "subscription.coupon_applied",
  "created": "2025-04-16T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "couponId": "cpn_0000000000000001",
    "code": "SAVE20",
    "scheduledChangeId": "sch_0000000000000001"
  }
}
```

### subscription.scheduled_change_canceled (cause requested)

```http
content-type: application/json
billkeeper-event: subscription.scheduled_change_canceled
billkeeper-delivery: dlv_0000000000000004
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000004",
  "type": "subscription.scheduled_change_canceled",
  "created": "2025-04-01T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "payloadVersion": 1,
    "changeId": "sch_0000000000000002",
    "subscriptionId": "sub_0000000000000001",
    "effectiveAt": 1745139600000,
    "action": {
      "type": "update",
      "planId": null,
      "quantity": 9,
      "coupon": null,
      "prorationBehavior": "create_prorations"
    },
    "alignedToRenewal": false,
    "status": "canceled",
    "note": "canceled by request",
    "createdAt": 1743498000000,
    "settledAt": 1743498000000,
    "reason": "canceled by request",
    "cause": "requested"
  }
}
```

### subscription.scheduled_change_canceled (cause superseded)

```http
content-type: application/json
billkeeper-event: subscription.scheduled_change_canceled
billkeeper-delivery: dlv_0000000000000012
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000012",
  "type": "subscription.scheduled_change_canceled",
  "created": "2025-04-18T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "payloadVersion": 1,
    "changeId": "sch_0000000000000003",
    "subscriptionId": "sub_0000000000000001",
    "effectiveAt": 1745571600000,
    "action": {
      "type": "update",
      "planId": null,
      "quantity": 5,
      "coupon": null,
      "prorationBehavior": "create_prorations"
    },
    "alignedToRenewal": false,
    "status": "canceled",
    "note": "superseded by an immediate change",
    "createdAt": 1743498000000,
    "settledAt": 1744966800000,
    "reason": "superseded by an immediate change",
    "cause": "superseded"
  }
}
```

### subscription.scheduled_change_skipped

```http
content-type: application/json
billkeeper-event: subscription.scheduled_change_skipped
billkeeper-delivery: dlv_0000000000000013
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000013",
  "type": "subscription.scheduled_change_skipped",
  "created": "2025-05-01T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "payloadVersion": 1,
    "changeId": "sch_0000000000000004",
    "subscriptionId": "sub_0000000000000001",
    "effectiveAt": 1746090000000,
    "action": {
      "type": "update",
      "planId": "plan_0000000000000003",
      "quantity": null,
      "coupon": {
        "type": "remove"
      },
      "prorationBehavior": "create_prorations"
    },
    "alignedToRenewal": true,
    "status": "skipped",
    "note": "plan plan_0000000000000003 is no longer active",
    "createdAt": 1743498000000,
    "settledAt": 1746090000000,
    "reason": "plan plan_0000000000000003 is no longer active"
  }
}
```

### subscription.scheduled_change_applied (a cancellation on the renewal)

```http
content-type: application/json
billkeeper-event: subscription.scheduled_change_applied
billkeeper-delivery: dlv_0000000000000020
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000020",
  "type": "subscription.scheduled_change_applied",
  "created": "2025-06-01T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "payloadVersion": 1,
    "changeId": "sch_0000000000000005",
    "subscriptionId": "sub_0000000000000001",
    "effectiveAt": 1748768400000,
    "action": {
      "type": "cancel",
      "reason": "switching tools",
      "creditUnused": false
    },
    "alignedToRenewal": true,
    "status": "applied",
    "note": null,
    "createdAt": 1746090000000,
    "settledAt": 1748768400000,
    "timing": "renewal",
    "at": 1748768400000
  }
}
```

### subscription.cancel_scheduled (caused by that change)

```http
content-type: application/json
billkeeper-event: subscription.cancel_scheduled
billkeeper-delivery: dlv_0000000000000021
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000021",
  "type": "subscription.cancel_scheduled",
  "created": "2025-06-01T09:00:00.000Z",
  "subject": "sub_0000000000000001",
  "customerId": "cus_0000000000000001",
  "data": {
    "at": 1748768400000,
    "scheduledChangeId": "sch_0000000000000005"
  }
}
```

### subscription.scheduled_change_canceled (cause subscription_ended)

```http
content-type: application/json
billkeeper-event: subscription.scheduled_change_canceled
billkeeper-delivery: dlv_0000000000000019
billkeeper-signature: t=1748768400,v1=<64 hex digits>

{
  "id": "evt_0000000000000019",
  "type": "subscription.scheduled_change_canceled",
  "created": "2025-05-10T09:00:00.000Z",
  "subject": "sub_0000000000000002",
  "customerId": "cus_0000000000000001",
  "data": {
    "payloadVersion": 1,
    "changeId": "sch_0000000000000006",
    "subscriptionId": "sub_0000000000000002",
    "effectiveAt": 1748163600000,
    "action": {
      "type": "update",
      "planId": null,
      "quantity": 2,
      "coupon": null,
      "prorationBehavior": "create_prorations"
    },
    "alignedToRenewal": false,
    "status": "canceled",
    "note": "the subscription was canceled",
    "createdAt": 1746090000000,
    "settledAt": 1746867600000,
    "reason": "the subscription was canceled",
    "cause": "subscription_ended"
  }
}
```
<!-- samples:end -->

## Running the example receiver

`npm run example:webhooks` starts the receiver and points a Billkeeper engine at it. The engine is in memory, with a
manual clock, so the receiver uses the engine's clock to check timestamps. It schedules, withdraws and applies changes
(one is skipped, because its plan was archived), and delivers the webhooks over real HTTP. Then it sends a request
signed with the wrong secret. The output, pinned by `test/slice10/examples.test.ts`:

<!-- output:webhooks:start -->
```text
12 deliveries sent and accepted; the receiver logged:
  subscription.created (not a scheduled-change event: handled elsewhere)
  subscription.change_scheduled: update for 2025-04-10T09:00:00.000Z is pending
  subscription.change_scheduled: update for 2025-04-12T09:00:00.000Z is pending
  subscription.change_scheduled: update for 2025-04-20T09:00:00.000Z is pending
  subscription.scheduled_change_canceled: the update for 2025-04-20T09:00:00.000Z was canceled (cause requested)
  subscription.change_scheduled: update for 2025-05-01T09:00:00.000Z is pending
  subscription.scheduled_change_applied: the update for 2025-04-10T09:00:00.000Z was applied (mid_period)
  subscription.quantity_changed (not a scheduled-change event: handled elsewhere)
  subscription.scheduled_change_applied: the update for 2025-04-12T09:00:00.000Z was applied (mid_period)
  subscription.quantity_changed (not a scheduled-change event: handled elsewhere)
  subscription.scheduled_change_skipped: the update for 2025-05-01T09:00:00.000Z was skipped: plan plan_<id> is no longer active
  subscription.renewed (not a scheduled-change event: handled elsewhere)
  rejected a request with a bad signature (delivery dlv_forged)
the forged request was answered 400
```
<!-- output:webhooks:end -->
