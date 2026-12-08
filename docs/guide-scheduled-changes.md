# Scheduled changes: a user guide

A scheduled change is a plan, quantity or coupon change, or a cancellation, that you ask for now and that takes
effect on a date you choose. The billing run applies it once, on that date. This guide works through four common
cases with real numbers. [scheduled-changes.md](scheduled-changes.md) has the full rules: limits, pauses, trials, past
due, and what happens when a plan or coupon is no longer usable.

Every amount below comes from running `npm run example:scheduled-changes` ([examples/scheduled-changes.ts](../examples/scheduled-changes.ts)).
Its complete output is at the end. `test/slice10/guide-scheduled-changes.test.ts` checks two things: that each
amount written here appears in that output, and that each calculation written like `4 × 15.00 = 60.00` is right.

The examples use two plans, Team at 15.00 USD per seat a month and Business at 25.00 USD per seat a month. Every
subscription starts on 1 April 2025 at 09:00 UTC. April has 30 days, so the first period runs to 1 May 09:00.

## Two ways a change lands

- **On the renewal** (`"atPeriodEnd": true`, or an `effectiveAt` equal to the period end). The change takes effect when
  the next period starts, and the renewal invoice is simply on the new terms. Nothing is prorated.
- **In the middle of a period** (any other `effectiveAt`). The change is prorated exactly like an immediate change:
  the unused part of the old price is credited and the rest of the period is charged at the new price, on one
  invoice issued when the change applies.

Either way, the billing run applies the change when its time comes. Until then it is `pending`, and
`GET /v1/subscriptions/:id/upcoming-invoice` (or `billkeeper upcoming <subscription>`) shows the invoice the
subscription will get next, change included.

## 1. An upgrade in the middle of the period

Anna has 4 seats of Team: `4 × 15.00 = 60.00` a month, paid on 1 April. She moves to Business on 16 April at 09:00:

```bash
curl -X POST localhost:8080/v1/subscriptions/$SUB/scheduled-changes \
  -H "authorization: Bearer $BILLKEEPER_API_KEY" -H "content-type: application/json" \
  -d '{"effectiveAt": "2025-04-16T09:00:00Z", "planId": "'$BUSINESS'"}'
billkeeper schedule $SUB --at 2025-04-16T09:00:00Z --plan $BUSINESS   # the same from the command line
```

On 16 April the billing run applies it. Half of the period is left (15 of its 30 days), so the invoice that day has
two lines:

- a credit for the unused Team time: `4 × 15.00 × 15/30 = 30.00`;
- a charge for the rest of the period on Business: `4 × 25.00 × 15/30 = 50.00`.

The invoice comes to `50.00 − 30.00 = 20.00`. On 1 May she renews on Business: `4 × 25.00 = 100.00`. Over the two
months she pays `60.00 + 20.00 + 100.00 = 180.00`.

The proration is exact to the millisecond, not to the day: a change at 21:00 gets a different amount from one at
09:00. The share of the period is rounded once, on each line, half up.

## 2. A downgrade at the period end

Ben has 5 seats of Business, `5 × 25.00 = 125.00`, paid on 1 April. He wants 3 seats of Team from his next renewal:

```bash
billkeeper schedule $SUB --at-period-end --plan $TEAM --quantity 3
```

Nothing happens in April: he keeps what he paid for. On 1 May the renewal invoice is on the new terms,
`3 × 15.00 = 45.00`, with no credit and no proration, because nothing was left unused. He pays
`125.00 + 45.00 = 170.00` over the two months.

Scheduling a downgrade at the period end is usually what a customer means by "from next month". If you schedule it in
the middle of the period instead, the unused part of the dearer plan becomes credit on the customer's balance, and
later invoices use it up.

## 3. Cancelling at the period end

Cleo has 2 seats of Team, `2 × 15.00 = 30.00`, and wants to leave at the end of her period:

```bash
billkeeper schedule $SUB --at-period-end --cancel --reason "moving to another tool"
```

This does what `POST /v1/subscriptions/:id/cancel` with `{"atPeriodEnd": true}` does, but as a change you can list
and withdraw like the others. On 1 May the subscription ends (`canceled`, `endedAt` 1 May 09:00) and no invoice is
issued. She paid `30.00` in total.

To cancel on another date, give that date instead. In the middle of a period the subscription ends then;
`"creditUnused": true` also credits the unused time to her balance.

## 4. A scheduled change that is replaced

Dev has 2 seats of Team (`30.00`) and schedules 6 seats from his renewal:

```bash
billkeeper schedule $SUB --at-period-end --quantity 6
```

The preview now shows a renewal of `6 × 15.00 = 90.00`. On 10 April he changes his mind and goes to 3 seats at once:

```bash
billkeeper change $SUB $CHANGE          # look at the pending change
curl -X PATCH localhost:8080/v1/subscriptions/$SUB -H "authorization: Bearer $BILLKEEPER_API_KEY" \
  -H "content-type: application/json" -d '{"quantity": 3}'
```

Two things happen:

- **The immediate change is prorated.** 21 of the 30 days are left on 10 April at 09:00. The credit for 2 seats is
  `2 × 15.00 × 21/30 = 21.00` and the charge for 3 seats is `3 × 15.00 × 21/30 = 31.50`, so the invoice is
  `31.50 − 21.00 = 10.50`.
- **The scheduled change is canceled.** An immediate change that sets the quantity cancels every pending change that
  would set the quantity later, so the customer's new choice is not silently undone at the renewal. The change is
  kept with status `canceled` and note `superseded by an immediate change`, and a
  `subscription.scheduled_change_canceled` event with cause `superseded` is sent.

On 1 May he renews with 3 seats: `3 × 15.00 = 45.00`. He pays `30.00 + 10.50 + 45.00 = 85.50` in total.

To replace a scheduled change with another scheduled change, withdraw it and schedule the new one. Only one change
can be pending at any one instant, so the new one is refused until the old one is withdrawn:

```bash
billkeeper unschedule $SUB $CHANGE
billkeeper schedule $SUB --at-period-end --quantity 4
```

## Checking what is scheduled

| To see | API | Command line |
| --- | --- | --- |
| a subscription's changes, by date | `GET /v1/subscriptions/:id/scheduled-changes?status=pending` | `billkeeper changes <subscription> --status pending` |
| one change | `GET /v1/subscriptions/:id/scheduled-changes/:changeId` | `billkeeper change <subscription> <change>` |
| the next invoice, changes included | `GET /v1/subscriptions/:id/upcoming-invoice` | `billkeeper upcoming <subscription>` |
| to withdraw a change | `POST /v1/subscriptions/:id/scheduled-changes/:changeId/cancel` | `billkeeper unschedule <subscription> <change>` |

A change ends in one of three states:

- `applied`;
- `skipped`, when its plan or coupon could not be used on the date; the note says why;
- `canceled`, when it was withdrawn, superseded, or its subscription ended.

Each state change is also a webhook event; see [guide-webhooks.md](guide-webhooks.md).

## The complete output

<!-- output:scheduled-changes:start -->
```text
Plans: Team 15.00 USD per seat a month, Business 25.00 USD per seat a month. Today: 2025-04-01 09:00 UTC.

1. Anna: an upgrade in the middle of the period
  invoice of 2025-04-01 09:00: total 60.00 USD
    Team x 4 (1 Apr 2025 to 1 May 2025)                             60.00 USD
  scheduled: Business from 2025-04-16 09:00 (mid-period: prorated)

2. Ben: a downgrade at the period end
  invoice of 2025-04-01 09:00: total 125.00 USD
    Business x 5 (1 Apr 2025 to 1 May 2025)                        125.00 USD
  scheduled: Team with 3 seats from 2025-05-01 09:00 (on the renewal: nothing prorated)

3. Cleo: cancel at the period end
  invoice of 2025-04-01 09:00: total 30.00 USD
    Team x 2 (1 Apr 2025 to 1 May 2025)                             30.00 USD
  scheduled: cancel at 2025-05-01 09:00

4. Dev: a scheduled change replaced by an immediate one
  invoice of 2025-04-01 09:00: total 30.00 USD
    Team x 2 (1 Apr 2025 to 1 May 2025)                             30.00 USD
  scheduled: 6 seats from 2025-05-01 09:00

The preview of each next invoice, before anything runs:
  Anna: 2025-05-01 09:00, total 100.00 USD (Business x 4 (1 May 2025 to 1 Jun 2025): 100.00 USD)
  Ben: 2025-05-01 09:00, total 45.00 USD (Team x 3 (1 May 2025 to 1 Jun 2025): 45.00 USD)
  Dev: 2025-05-01 09:00, total 90.00 USD (Team x 6 (1 May 2025 to 1 Jun 2025): 90.00 USD)

2025-04-10 09:00: Dev changes his mind and goes to 3 seats now
  invoice of 2025-04-10 09:00: total 10.50 USD
    Unused time on Team after 10 Apr 2025                          -21.00 USD
    Remaining time on Team (10 Apr 2025 to 1 May 2025)              31.50 USD
  the scheduled change to 6 seats: canceled (superseded by an immediate change)

2025-04-16 09:00: the billing run applies Anna's upgrade
  Anna's change: applied
  invoice of 2025-04-16 09:00: total 20.00 USD
    Unused time on Team after 16 Apr 2025                          -30.00 USD
    Remaining time on Business (16 Apr 2025 to 1 May 2025)          50.00 USD

2025-05-01 09:00: the billing run at the renewal
 Anna: active, 4 seats of Business
  invoice of 2025-05-01 09:00: total 100.00 USD
    Business x 4 (1 May 2025 to 1 Jun 2025)                        100.00 USD
 Ben: active, 3 seats of Team
  invoice of 2025-05-01 09:00: total 45.00 USD
    Team x 3 (1 May 2025 to 1 Jun 2025)                             45.00 USD
 Dev: active, 3 seats of Team
  invoice of 2025-05-01 09:00: total 45.00 USD
    Team x 3 (1 May 2025 to 1 Jun 2025)                             45.00 USD
 Cleo: canceled at 2025-05-01 09:00, no new invoice (1 in total)

What each customer paid in April and May:
  Anna  60.00 USD + 20.00 USD + 100.00 USD = 180.00 USD
  Ben   125.00 USD + 45.00 USD = 170.00 USD
  Cleo  30.00 USD = 30.00 USD
  Dev   30.00 USD + 10.50 USD + 45.00 USD = 85.50 USD
```
<!-- output:scheduled-changes:end -->
