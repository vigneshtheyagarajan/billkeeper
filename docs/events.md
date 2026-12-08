# Events and webhooks

## The event log

Every change to billing state writes an event, in the same transaction as the change: the event exists if and only
if the change was committed. Events are never changed or deleted. Each event has:

| Field | Meaning |
| --- | --- |
| `id` | `evt_...`, unique |
| `seq` | position in the log, strictly increasing; the order of writes, also inside one transaction |
| `type` | the kind, below |
| `subject` | the id of the object it is about (a subscription, an invoice, a payment, ...) |
| `customerId` | the customer it concerns, or null |
| `createdAt` | UTC milliseconds |
| `data` | the payload, per kind (below) |

`GET /v1/events?after=<seq>` and `billkeeper events --after <seq>` read the log in order.

## Webhooks

An endpoint (`POST /v1/webhooks`) has a list of filters: an exact kind (`invoice.paid`), a family (`subscription.*`)
or `*`.
- **Queued with the change.** When an event is written, one delivery is queued for every **active** endpoint with a
  matching filter, in the same transaction as the event. If the change rolls back, so do its event and its
  deliveries. There is at most one delivery per endpoint and event (a unique key).
- **Inactive and deleted endpoints.** Inactive endpoints get nothing. Deleting an endpoint deletes its deliveries.
- **Sending.** Deliveries are sent in event order by `POST /v1/webhooks/dispatch`, `billkeeper run`, or the server's
  loop. Each is claimed before it is sent, so two dispatchers running at once (two processes, an overlapping tick)
  never send the same delivery twice. A dispatcher that dies mid-send leaves a claim that runs out after two minutes.
  The delivery is then sent again, so delivery is at least once. Deduplicate on the event `id` or the
  `billkeeper-delivery` header.
- **Retries.** A non-2xx answer or a timeout is retried with backoff (1 minute up to 24 hours), then the delivery is
  marked dead.
- **The request.** `POST` of `{"id", "type", "created", "subject", "customerId", "data"}` with headers
  `billkeeper-event`, `billkeeper-delivery` and `billkeeper-signature` (`t=<seconds>,v1=<hmac>`; see
  [api.md](api.md#verifying-a-webhook)).

## Scheduled-change events

| Kind | Emitted when |
| --- | --- |
| `subscription.change_scheduled` | a change is scheduled (API, CLI or library) |
| `subscription.scheduled_change_applied` | the billing run (or a resume, for changes held during a pause) applies it |
| `subscription.scheduled_change_skipped` | its plan or coupon could not be used on the date (the whole change is skipped) |
| `subscription.scheduled_change_canceled` | it is withdrawn or can no longer happen; `cause` says which (below) |

A change has one of these `cause` values when it is canceled:

| `cause` | When |
| --- | --- |
| `requested` | withdrawn through the API, the CLI or the library |
| `superseded` | an immediate change set the same field (plan or quantity) first |
| `subscription_ended` | the subscription was canceled (now, at the end of its term, after failed payments) or had ended (`billkeeper repair`) |
| `renewal_moved` | it was scheduled "at period end" and the schedule was re-anchored (an interval change, a resume), so that renewal is gone |

"Superseded" is a cause of cancellation, not an event kind of its own. A change ends in exactly one state
(applied, skipped or canceled), so a consumer that listens for the four scheduled-change kinds sees every change from start to end.

**Order.** All within one transaction, in `seq` order:
- **Scheduled:** `change_scheduled`.
- **Applied mid-period:** `scheduled_change_applied`, then `plan_changed`, `quantity_changed`, `coupon_applied` /
  `coupon_removed` (each carries `scheduledChangeId`), then the proration invoice's events (`invoice.created`,
  `invoice.finalized`, then `payment.succeeded` and `invoice.paid` when it is charged).
- **Applied on the renewal date:** the same, then `subscription.renewed` and the renewal invoice's events.
- **A cancellation applied:** `scheduled_change_applied`, then `subscription.cancel_scheduled` (on a renewal date)
  or `subscription.canceled` with the final usage invoice (mid-period).
- **Superseded:** the immediate change's own events (`plan_changed` / `quantity_changed`), then
  `scheduled_change_canceled`.
- **Subscription ended:** `subscription.canceled`, then a `scheduled_change_canceled` for each change left.
- **Renewal moved:** `scheduled_change_canceled`, then `subscription.cancel_scheduled` if it was a cancellation.

`test/slice6/events.test.ts` checks each of these orders and payloads.

## Scheduled-change payloads

Every scheduled-change event carries the change as it stands **after** the event. Replaying a subscription's
scheduled-change events in `seq` order, keeping the last one per `changeId`, gives exactly the rows of the
`scheduled_changes` table. `test/slice6/random-events.test.ts` checks that after every step of long random
sequences. The fields, in order:

| Field | Type | Meaning |
| --- | --- | --- |
| `payloadVersion` | integer | the format of this payload; `1` (see below) |
| `changeId` | string | `sch_...` |
| `subscriptionId` | string | the subscription (also the event's `subject`) |
| `effectiveAt` | integer | when it takes effect, UTC ms |
| `action` | object | `{type: "update", planId, quantity, coupon, prorationBehavior}` or `{type: "cancel", reason, creditUnused}` |
| `alignedToRenewal` | boolean | scheduled "at period end" (it belongs to that renewal) |
| `status` | string | after this event: `pending`, `applied`, `skipped` or `canceled` |
| `note` | string or null | why it was skipped or canceled |
| `createdAt` | integer | when it was scheduled |
| `settledAt` | integer or null | when it left `pending` (the run's time, not `effectiveAt`) |
| `timing` | string | `applied` only: `renewal`, `mid_period`, `trial`, `outside_period` or `resume` |
| `at` | integer | `applied` only: the instant it was applied at (what prorations use) |
| `reason` | string | `skipped` and `canceled` only: the same as `note` |
| `cause` | string | `canceled` only: `requested`, `superseded`, `subscription_ended` or `renewal_moved` |

**Versions.** `payloadVersion` goes up when a field changes meaning or is removed. Adding a field does not change it,
so consumers must ignore fields they do not know. Events written before `payloadVersion` existed (unreleased
development builds) have only `changeId`, `effectiveAt`, `action` and, per kind, `timing`, `at` and `reason`.

## Every event kind

What each kind is about, when it is written, its `data`, and a test that produces it and checks it.
`test/slice6/events-catalog.test.ts` produces every kind in one run through the engine and fails if a kind is
missing here.

| Kind | Subject | When | `data` | Covered by |
| --- | --- | --- | --- | --- |
| `customer.created` | customer | a customer is created | `email` | test/slice6/events-catalog.test.ts |
| `customer.updated` | customer | name, country, tax id or metadata changed | `fields` | test/slice6/events-catalog.test.ts |
| `customer.deleted` | customer | a customer with nothing live is deleted | (none) | test/slice6/events-catalog.test.ts |
| `customer.balance_adjusted` | customer | credit added or removed by hand, or a replay credit taken back | `amount`, `reason`, `paymentId`? | test/slice6/events-catalog.test.ts |
| `plan.created` | plan | a plan is created or imported | `name`, `imported`? | test/slice6/events-catalog.test.ts |
| `plan.updated` | plan | renamed, archived or restored | `fields` | test/slice6/events-catalog.test.ts |
| `coupon.created` | coupon | a coupon is created | `code` | test/slice6/events-catalog.test.ts |
| `coupon.deactivated` | coupon | a coupon is switched off | (none) | test/slice6/events-catalog.test.ts |
| `tax_rate.created` | tax rate | a tax rate is created | `name`, `country` | test/slice6/events-catalog.test.ts |
| `subscription.created` | subscription | a subscription starts | `planId`, `quantity`, `status` | test/slice6/events-catalog.test.ts |
| `subscription.trial_ended` | subscription | its trial ends and the first period is invoiced | (none) | test/slice6/events-catalog.test.ts |
| `subscription.renewed` | subscription | a new period starts and is invoiced | `periodStart` | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `subscription.plan_changed` | subscription | the plan changes (now, or by a scheduled change) | `from`, `to`, `scheduledChangeId`? | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `subscription.quantity_changed` | subscription | the quantity changes | `from`, `to`, `scheduledChangeId`? | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `subscription.paused` | subscription | paused (by request, or dunning's final action) | `resumesAt` or `reason` | test/slice6/events-catalog.test.ts |
| `subscription.resumed` | subscription | resumed (by request or on its date) | (none) | test/slice6/events-catalog.test.ts |
| `subscription.cancel_scheduled` | subscription | set to cancel at period end (by request, by a scheduled cancellation on a renewal, or a tied cancellation detached) | `at`, `scheduledChangeId`? | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `subscription.cancel_unscheduled` | subscription | cancel-at-period-end withdrawn | (none) | test/slice6/events-catalog.test.ts |
| `subscription.canceled` | subscription | it ends (now, at the end of its term, after failed payments, or by a scheduled cancellation) | `reason`, `credited`?, `scheduledChangeId`? | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `subscription.past_due` | subscription | a charge failed and will be retried | `invoiceId` | test/slice6/events-catalog.test.ts |
| `subscription.unpaid` | subscription | dunning gave up (final action "mark unpaid") | `invoiceId` | test/slice6/events-catalog.test.ts |
| `subscription.reactivated` | subscription | paid again after being past due or unpaid | `invoiceId` | test/slice6/events-catalog.test.ts |
| `subscription.coupon_applied` | subscription | a coupon is attached (at creation or by a scheduled change) | `couponId`, `code`, `scheduledChangeId`? | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `subscription.coupon_removed` | subscription | a scheduled change removes the coupon | `couponId`, `scheduledChangeId` | test/slice6/events-catalog.test.ts |
| `subscription.change_scheduled` | subscription | a change is scheduled | the scheduled-change payload | test/slice6/events.test.ts, test/slice6/webhooks.test.ts |
| `subscription.scheduled_change_applied` | subscription | a scheduled change is applied | the scheduled-change payload, `timing`, `at` | test/slice6/events.test.ts, test/slice6/webhooks.test.ts |
| `subscription.scheduled_change_skipped` | subscription | a scheduled change is skipped | the scheduled-change payload, `reason` | test/slice6/events.test.ts |
| `subscription.scheduled_change_canceled` | subscription | a scheduled change is canceled | the scheduled-change payload, `reason`, `cause` | test/slice6/events.test.ts, test/slice6/webhooks.test.ts |
| `invoice.created` | invoice | an invoice is issued | `number`, `total`, `currency` | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `invoice.finalized` | invoice | it gets its number (with `invoice.created`) | `number`, `amountDue` | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `invoice.paid` | invoice | fully paid (charge, by hand, or by credit) | `number`, `amount`, `manual`? or `settledBy` | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `invoice.payment_failed` | invoice | a charge failed | `attempt`, `nextAttemptAt`, `code`, `final`? | test/slice6/events-catalog.test.ts |
| `invoice.voided` | invoice | an open invoice is voided | `number` | test/slice6/events-catalog.test.ts |
| `invoice.uncollectible` | invoice | written off (dunning gave up, or by hand) | `reason` | test/slice6/events-catalog.test.ts |
| `payment.succeeded` | payment | money received (charge or by hand) | `invoiceId`, `amount`, `attempt`?, `manual`?, `creditedToBalance`? | test/slice6/events.test.ts, test/slice6/events-catalog.test.ts |
| `payment.failed` | payment | a charge was declined | `invoiceId`, `code`, `attempt` | test/slice6/events-catalog.test.ts |
| `payment.duplicate_reversed` | payment | a 0.1.0 replay credit is reversed (`billkeeper replay-credits --reverse`) | `invoiceId`, `originalPaymentId`, `credited`, `recovered`, `alreadyUsed`, `note` | test/slice6/events-catalog.test.ts |
| `refund.created` | refund | a payment is refunded (card or balance) | `paymentId`, `amount`, `toBalance` | test/slice6/events-catalog.test.ts |
| `credit_note.created` | credit note | with every refund | `number`, `amount` | test/slice6/events-catalog.test.ts |
| `usage.recorded` | usage record | metered usage is recorded | `subscriptionId`, `meter`, `quantity` | test/slice6/events-catalog.test.ts |

`?` marks a field present only in some cases. Events carry ids, amounts and dates. Two carry personal data: the
customer's email in `customer.created`, and the coupon code in `subscription.coupon_applied`. Treat the event log and
webhook endpoints accordingly.
