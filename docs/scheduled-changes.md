# Scheduled changes (design)

Status: built and available through the library (`Billing.scheduleChange`, `cancelScheduledChange`,
`listScheduledChanges`), the HTTP API (`/v1/subscriptions/:id/scheduled-changes`) and the command line (`billkeeper
schedule`, `changes`, `change`, `unschedule`, `upcoming`). See [API and command line](#api-and-command-line),
[Delivery plan](#delivery-plan) and [Revisions](#revisions).

A scheduled change is a future-dated edit to one subscription: a new plan, a new quantity, a new or removed coupon, or
a cancellation. The billing run applies each one exactly once, on its date. Today, a plan or quantity change
(`PATCH /v1/subscriptions/:id`) applies immediately, and a cancellation applies at period end or immediately. Those
behaviors stay as they are.

## What a change contains

```jsonc
{
  "id": "sch_…",
  "subscriptionId": "sub_…",
  "effectiveAt": 1740733200000,          // absolute UTC ms; never moves once stored
  "alignedToRenewal": true,              // scheduled "at period end": belongs to that renewal (see Interactions)
  "action": {                            // either an update …
    "type": "update",
    "planId": "plan_pro",                // null = keep whatever plan the subscription has on the day
    "quantity": 3,                       // null = keep
    "coupon": { "type": "set", "couponId": "cpn_…" },   // or { "type": "remove" }, or null = leave alone
    "prorationBehavior": "create_prorations"            // used only if it lands mid-period
  },
  // … or a cancellation: { "type": "cancel", "reason": "…", "creditUnused": false }
  "status": "pending",                   // pending -> applied | skipped | canceled, once
  "note": null,                          // why it was skipped or canceled
  "createdAt": 1738400000000,
  "settledAt": null                      // when it left pending (run time, not effectiveAt)
}
```

- **One change can do several things at once.** An update can set the plan, the quantity and the coupon together, and
  it applies all of them or none of them. A cancellation can't be combined with anything else.
- **Values are absolute targets, not deltas.** "Quantity 3" means 3 seats, not 3 more seats. A field left as `null`
  keeps whatever value the subscription has on the day, which may itself be the result of an earlier change.
- **The request says when, in one of two ways:**
  - `effectiveAt`: epoch milliseconds, or an ISO time with a zone.
  - `atPeriodEnd: true`: resolved once, at scheduling time, to `currentPeriodEnd`. For a subscription in a trial,
    that is the trial end.
- The code is in `src/core/schedule.ts`: `parseScheduleChange` checks the shape of the request, and
  `buildScheduledChange` checks it against the subscription's state.

## Renewal date versus mid-period

When a change is applied, the pure step `applyDueChanges` classifies where it lands relative to the subscription's
current period:

| Timing | When | What happens |
| --- | --- | --- |
| `renewal` | `effectiveAt` equals `currentPeriodEnd` (or the trial end) exactly | The change is applied **before** the renewal in the same transaction, so the new period is invoiced on the new plan, quantity and coupon. Nothing is prorated. |
| `mid_period` | inside a paid period | Handled like an immediate change at **`effectiveAt`** (not at the run's time): the unused old price is credited and the new price charged for the rest of the period, according to `prorationBehavior`. If the interval changes, a new period starts at `effectiveAt`, the old one is credited, and the new one is invoiced in full, exactly as `changeSubscription` does today. |
| `trial` | inside a free trial | The state changes and nothing is invoiced. |
| `outside_period` | the subscription isn't being billed (paused, unpaid, or past due after its period ended) | Only a cancellation gets here (see below). |
| `resume` | held while paused, applied when the subscription resumes | Applied just before the resume, whose new period and invoice are then on the new terms. Nothing is prorated. |

Rules that follow from this:

- **A change dated after the current period's end waits, even if the run is late.** The renewal at that boundary is
  invoiced first, and the change is applied in the next round of the same run. So a run that's three months late still
  produces change → renewal → change → renewal, in date order.
- **The boundary is an instant, not a day.** A subscription anchored at 09:00 renews at 09:00. A change at 00:00 on the
  renewal day is a mid-period change, nine hours before the renewal, and gets a tiny proration. `atPeriodEnd: true`
  always hits the boundary exactly. The API says whether a pending change lands on a renewal (`landsOnRenewal`).
- **A late run gives the same answer as a punctual one**, because prorations, the cancellation end time and the
  coupon expiry check all use `effectiveAt`. The one exception is the plan's and coupon's `active` flags: they have no
  history, so the run sees their values at the time it runs. `test/billing/scheduled-run.test.ts` compares a run
  that missed three dates with runs made on each date, and the invoices are identical.
- **Usage of the period that ends on a renewal-date plan change is priced on the old plan**, the one it was used
  under. The new plan applies from the new period.

## Month-end billing dates and proration

Periods always come from the anchor (`anchor + k × interval`, clamped to the length of the month). Scheduled changes
never compute a date by adding a month to another date. Here is a subscription anchored on **31 January 2025, 09:00**
(`test/core/schedule.test.ts` covers each case):

- **Renewal date.** The periods are 31 Jan → 28 Feb → 31 Mar → 30 Apr. `atPeriodEnd` scheduled in February resolves
  to 28 Feb 09:00. On that date the plan changes and the anchor stays on the 31st, so the renewal bills
  [28 Feb, 31 Mar) on the new plan and the next one [31 Mar, 30 Apr). The day of the month comes back after February.
- **Mid-period.** A basic (3000) → pro (6000) change on 14 Feb 09:00 leaves 14 of February's 28 days, so the credit
  is 1500 and the charge 3000. In March, 17 of 31 days remain on the 14th. Going from 3 seats to 5 seats at 1000 each
  gives a credit of 3000 × 17/31 = 1645 and a charge of 5000 × 17/31 = 2742. A day in February is worth more than a
  day in March. That is deliberate, and it matches how immediate changes are prorated (milliseconds of the actual period, half-up, each
  amount rounded once).
- **Interval change on a renewal date.** The subscription is re-anchored at the renewal instant. Monthly → yearly on
  28 Feb gives [28 Feb 2025, 28 Feb 2026). Same-interval changes never touch the anchor.
  - Known limitation: the day of the month becomes the renewal date's day, because the anchor's timestamp *is* the
    anchor day. Monthly on the 31st → quarterly on 28 Feb renews on the 28th from then on. Keeping the 31st would need
    a separate `anchorDay` field; that is left out of the first version.

## Interactions

Every way a scheduled change can meet something else that happens to its subscription. Each row is proven through the
real billing run in `test/billing/interactions.test.ts`. `test/billing/random-sequences.test.ts` also throws long random
sequences of all of them at a subscription (below).

**Attached to a renewal.** A change scheduled with `atPeriodEnd: true` remembers that it belongs to that renewal
(`alignedToRenewal`). Some events re-anchor the billing schedule, so that the renewal no longer exists: an immediate
interval change, a scheduled interval change mid-period, or a resume. When that happens:
- a plan, quantity or coupon change attached to that renewal is **canceled** with the note "the renewal it was
  scheduled for moved…" (and an event), instead of being applied mid-period and prorated, when it was meant for a
  renewal;
- a **cancellation** attached to that renewal becomes **cancel-at-period-end** on the new schedule. The customer
  still leaves at the end of the period they are in, which is what the existing cancel-at-period-end flag does.

A change with an explicit `effectiveAt` keeps its date in all cases.

| Event | What happens |
| --- | --- |
| Immediate plan or quantity change | Applied now, as before. Pending changes that set a field it actually changed are canceled ("superseded by an immediate change"). Changes to other fields stay, and because targets are absolute they combine: a scheduled plan change and an immediate seat change give the new plan with the new seats. |
| Immediate interval change | As above, plus the schedule is re-anchored: changes attached to the old renewal are detached (canceled, or a cancellation becomes cancel-at-period-end). Changes with their own date stay and are prorated in the new schedule when they come. |
| Cancel now | Every pending change is canceled ("the subscription was canceled"). Later runs bill nothing. Dunning's final "cancel" does the same. |
| Cancel at period end | A change before the end applies. A change on the end date is skipped ("the subscription ends on this date"). A change after it is canceled when the term ends. New changes on or after the end are refused. `undo-cancel` is a real undo: the change on the end date then applies. |
| Pause, with a resume date | Updates due during the pause are held and applied at the resume, before the resume invoice, with nothing prorated. Changes attached to the old renewal that falls after the resume are detached. Changes with their own later date apply then, prorated. A cancellation is never held. |
| Pause, without a resume date | As above, but the held updates wait for a manual resume. The subscription is not due in the meantime, so runs skip it. A cancellation still happens on its date. |
| A trial ends | Changes inside the trial change the state and bill nothing. A change at the trial end shapes the first invoice. A later change is prorated in the first paid period. A pause and resume during the trial re-anchors, so a change attached to the trial end is detached. |
| Past due, then paid | Updates are held while the period is unpaid and the subscription is not due for them. Once paid, they apply as of their own dates, prorated against the now-paid period. A change attached to the renewal applies at that renewal, before it is billed. |
| Two changes for the same date | One pending change per instant: a second one at the same instant is refused (`409`). Put both in one change. Two changes on the same day at different times both apply, in order. |
| A change dated in the past | Refused when scheduling (`effectiveAt must be in the future`). "At period end" is refused once that period has ended (a past-due subscription not yet renewed). A change that became past only because the run was late applies as of its own date. |
| A change after the cancellation date | Refused after a pending scheduled cancellation, and a cancellation before a pending change is refused. With cancel-at-period-end, see above. |
| A plan archived before the date | A change **to** it is skipped ("plan … is no longer active"), whole, coupon part included. If the plan is active again by the date it applies. A change **on** a plan that was archived (for example seats) is never blocked. |
| A coupon that can't be used on the date | A coupon's expiry is fixed when it is created, so an expiry before the date is known when scheduling and refused then. A late run still applies a coupon that was valid on the change's date. Deactivation, or reaching `maxRedemptions` through other customers, can only be known on the day: the whole change is skipped, plan part included. |
| Quantity going to zero | Refused, scheduled or immediate (`quantity must be between 1 and 1000000`). A subscription has at least one unit; to stop, cancel. |

### The randomized test

`test/billing/random-sequences.test.ts` plays long random sequences of all of the above: scheduling, withdrawing,
immediate changes of plan, seats and interval, cancel now and at period end, undo, pause and resume with and without
a date, usage, a card that starts and stops declining, manual payments, archiving plans, goodwill credit, and
subscribing again after a cancellation. The billing run runs between every two events, and time jumps include exact
renewal and change instants. It uses seven plans (monthly, quarterly and yearly; flat, per seat and metered), five
kinds of coupon, and a customer with or without tax under either rounding. After every step it checks three things:
1. `billkeeper verify` finds nothing, not even a warning.
2. The money adds up:
   - every balance entry is explained by an invoice, a cancellation credit or a goodwill adjustment;
   - each invoice's payments add up to what it was paid;
   - every successful gateway charge is recorded exactly once;
   - the customer statement ends at what the invoices still ask for.
3. The preview equals the invoice a real run produces on a copy of the database. The copy is run forward the way a
   scheduler running on time would.

By default it runs 16 seeds of 40 steps (about 15 s). `FIRST_SEED=… SEEDS=300 STEPS=60` runs a campaign. Two campaigns
of 300 seeds were run (see Revisions).

## When the plan or coupon can't be used on the date

Usability is checked twice, for the plan and the coupon:

- **When scheduling.** The plan must exist, be active and use the same currency. The coupon must be redeemable **on
  `effectiveAt`**, for the plan the subscription will be on that day. That plan accounts for earlier pending changes
  (`projectedPlanId`).
- **When applying.** Both checks run again.

If anything fails when applying, the **whole change is skipped**:

- Its status becomes `skipped`, with the reason in `note`, and an event is emitted.
- It is terminal. It is not retried, so reactivating a plan next week does not cause a surprise change.

It is all-or-nothing on purpose. "Upgrade to Pro with 20% off" must not become "upgrade to Pro at full price" because
the coupon expired.

Other cases:

- **Deactivated plan.** Deactivating a plan is treated as a newer instruction than the scheduled change, which is
  consistent with immediate changes refusing inactive plans.
- **Removing a coupon.** Always possible.
- **Redemption counting.** A coupon's redemption is counted when it is attached, on the date, not when the change is
  scheduled. That is why `maxRedemptions` can make it unusable by then.
- **Existing coupon vs. new plan.** The subscription's existing coupon is not re-checked against the new plan's
  `appliesToPlans`. This matches immediate changes today.

## How the billing run finds due changes

There is no new scan. The run still uses exactly one query, `subscriptions.due_at <= now`, on its partial index.
`due_at` is the earlier of the existing lifecycle step and `nextChangeAt(subscription, pendingChanges)`, computed by
`dueAtFor` in `src/storage/store.ts`:

- **Which changes count.** `nextChangeAt` counts only changes that can act in the subscription's current status. A
  paused, past-due or unpaid subscription counts only a cancellation. Held updates therefore never make a subscription
  "due" over and over, and can't crowd the 200-row batches.
- **Keeping `due_at` current.**
  - `Store.putSubscription` reads the subscription's pending changes through the `(subscription_id, effective_at)`
    pending index (at most 10 rows).
  - Inserting or settling a change refreshes that one subscription's `due_at`.
  - `due_at` stays derived data that only the store writes. It never goes in the JSON document, and the subscription's
    version doesn't change when a change is scheduled.
  - The integrity check (`billkeeper verify`) recomputes `due_at` for every subscription and reports any difference.
- **Order inside `advanceOne`,** one transaction per subscription:
  1. Load the pending changes.
  2. Run `applyDueChanges`. It applies what is due up to the current period's end and returns the subscription with
     **one** version bump, as `updateSubscription` requires.
  3. Write the subscription.
  4. Settle each change.
  5. For each change in date order: issue prorations, swap coupon redemptions and emit events. This is done in
     `src/billing/scheduled.ts`.
  6. Carry on with today's trial-end, renewal, end-of-term or resume step. `runDue` already loops rounds until nothing
     progresses, so a run that is months late catches up across several periods, one period per round.
- **Exactly once.**
  - `Store.settleScheduledChange` is a compare-and-set: `UPDATE … WHERE id = ? AND status = 'pending'`. It throws
    `ConflictError` if the row had already left pending.
  - The subscription write in the same transaction is guarded by the optimistic version check, and `tx` takes the
    write lock up front.
  - A retried run, a second engine on the same database, or a customer canceling the change at the same moment therefore
    either does all of it once or rolls back.

Mid-period changes are billed by `billPlanChange` and `billEarlyEnd` in `src/billing/invoicing.ts`, the same
functions the immediate `PATCH` and `cancel` use, with `at = effectiveAt` instead of now. Extracting these functions
did not change immediate changes. A scenario covering immediate same-interval and interval changes, `none`,
`always_invoice`, a trial change, cancel with credit, pause/resume, preview and metered usage produced byte-identical
invoices and events before and after.

Folding the changes into `due_at` and applying them had to ship together. With only the first, due changes would be
picked up by every run and never cleared, taking up slots in the batch and pushing real renewals out.

## Events

All of them have the subscription as subject and carry `changeId`:

| Event | When | Data |
| --- | --- | --- |
| `subscription.change_scheduled` | a change is stored | `effectiveAt`, `action` |
| `subscription.scheduled_change_applied` | the run (or a resume) applied it | `effectiveAt`, `timing`, `at`, `action` |
| `subscription.scheduled_change_skipped` | its plan or coupon was unusable on the date | `effectiveAt`, `reason` |
| `subscription.scheduled_change_canceled` | withdrawn, superseded by an immediate change, or the subscription ended | `effectiveAt`, `reason` |

An applied change also emits the same events as the equivalent immediate action, with `scheduledChangeId` in their
data:
- `subscription.plan_changed`, `subscription.quantity_changed`;
- `subscription.coupon_applied`, and the new `subscription.coupon_removed`;
- `subscription.cancel_scheduled` (a cancellation on a renewal date) or `subscription.canceled`;
- and the usual `invoice.*` events for prorations.

## Limits

| Limit | Value | Why |
| --- | --- | --- |
| Pending changes per subscription | 10 (`MAX_PENDING_CHANGES`) | "A small list". It keeps `due_at` maintenance and the per-run read trivially cheap. |
| Pending changes per instant | 1 (unique partial index) | No ordering ambiguity. Combine plan, quantity and coupon in one change. |
| How far ahead | 5 years (`MAX_SCHEDULE_AHEAD_MS`) | Long enough for `atPeriodEnd` on the longest allowed interval (5 years). |
| Earliest date | strictly after now | Past-dated changes would need backdated invoices. |
| Cancellations | at most one, and it must be the last pending change | Nothing can happen after the end. Cancel later changes before scheduling an earlier cancellation. |
| Subscription set to cancel at period end | nothing on or after that end | Undo the cancellation first. |
| Canceled subscriptions | no new changes | |
| Field sizes | quantity 1–1,000,000, `planId` ≤ 60, coupon code 3–32, reason ≤ 200 | Same as the existing endpoints. The full list is below. |
| Price of one period | 10^15 minor units (`MAX_PERIOD_CHARGE`) | Checked for this change and every later pending one, so the run can always bill the renewal. |

Settled rows are kept as history and are not capped. A purge job can come later if that ever matters.

### Limits of every field

The largest value each field accepts, and the error one over it. Each limit is tested one under, at and one over,
through the HTTP API (`test/slice8/limits.test.ts`, which also checks that this table matches it). Lengths are counted
in UTF-16 code units, as JavaScript counts them: a character outside the Basic Multilingual Plane, such as an emoji,
counts as 2, so a customer name can hold 100 emoji. Control characters and other odd text are stored as given; JSON
output escapes them, and the command line shows them as `\uXXXX` (see "Hostile input" below).

| Field | Largest accepted | Where | Error one over (status and message) |
| --- | --- | --- | --- |
| Customer email | 254 characters | POST /v1/customers | 400 `email must be at most 254 characters` |
| Customer name | 200 characters | customers | 400 `name must be at most 200 characters` |
| Customer tax id | 40 characters | customers | 400 `taxId must be at most 40 characters` |
| Customer region | 10 characters | customers | 400 `region must be at most 10 characters` |
| Metadata entries | 20 | customers, plans, subscriptions | 400 `metadata may have at most 20 entries` |
| Metadata key | 50 characters | customers, plans, subscriptions | 400 `metadata keys must be 1 to 50 characters` |
| Metadata value | 500 characters | customers, plans, subscriptions | 400 `metadata.k must be a string of at most 500 characters` |
| Plan name | 120 characters | POST /v1/plans | 400 `name must be at most 120 characters` |
| Usage meter name | 60 characters | plans | 400 `meter must be at most 60 characters` |
| Price (any amount in a plan) | 10000000000 minor units | plans: amount, unitAmount, tier amounts, packageAmount | 400 `unitAmount must be between 0 and 10000000000` |
| Tax rate name | 80 characters | POST /v1/tax-rates | 400 `name must be at most 80 characters` |
| Coupon code | 32 characters | POST /v1/coupons | 400 `a coupon code is 3 to 32 characters: letters, digits, _ and -` |
| Coupon name | 120 characters | coupons | 400 `name must be at most 120 characters` |
| Coupon amount off | 1000000000 minor units | coupons | 400 `amountOff must be between 1 and 1000000000` |
| Subscription quantity | 1000000 | POST /v1/subscriptions, PATCH, POST .../quantity | 400 `quantity must be between 1 and 1000000` |
| Price of one period (plan price x quantity) | 1000000000000000 minor units | creating or changing a subscription, now or scheduled | 400 `one period would cost more than 1000000000000000 minor units, the most one period may cost` |
| Scheduled change quantity | 1000000 | POST .../scheduled-changes | 400 `quantity must be between 1 and 1000000` |
| Scheduled change price after the change | 1000000000000000 minor units | POST .../scheduled-changes (every period after the change is checked) | 400 `after this change, one period would cost more than 1000000000000000 minor units, the most one period may cost` |
| Scheduled change reason | 200 characters | POST .../scheduled-changes | 400 `reason must be at most 200 characters` |
| Scheduled change plan id | 60 characters | POST .../scheduled-changes | 400 `planId must be at most 60 characters` |
| Scheduled change coupon code | 32 characters | POST .../scheduled-changes | 400 `a coupon code is 3 to 32 characters: letters, digits, _ and -` |
| Scheduled change date | 5 x 366 days ahead | POST .../scheduled-changes | 400 `effectiveAt may be at most five years ahead` |
| Cancellation reason | 200 characters | POST .../cancel | 400 `reason must be at most 200 characters` |
| Balance adjustment reason | 200 characters | POST /v1/customers/:id/balance | 400 `reason must be at most 200 characters` |
| Customer balance | 9007199254740991 minor units | balance adjustments, refunds to balance | 400 `the balance would be more than 9007199254740991 minor units` |
| Manual payment reference | 100 characters | POST /v1/invoices/:id/mark-paid | 400 `reference must be at most 100 characters` |
| Refund reason | 200 characters | POST /v1/refunds | 400 `reason must be at most 200 characters` |
| Usage idempotency key | 100 characters | POST .../usage | 400 `idempotencyKey must be at most 100 characters` |
| Webhook URL | 2000 characters | POST /v1/webhooks | 400 `url must be at most 2000 characters` |
| Idempotency-Key header | 100 characters (at least 8) | every write | 400 `idempotency-key must be 8 to 100 characters` |
| Request body | 262144 bytes | every write | 400 `request body is too large` |
| Usage of one period | 1000000000000000 minor units | POST .../usage (the period's usage, priced) | 400 `with this record the usage of the period would cost more than 1000000000000000 minor units, the most one period may cost` |
| Pending scheduled changes per subscription | 10 | POST .../scheduled-changes | 409 `a subscription can have at most 10 pending scheduled changes` |

Why 10^15 for one period: an invoice adds at most a proration credit, the usage and tax to the period's price, so
every sum on it stays far below 2^53, where whole numbers stop being exact in JavaScript. Before 0.2 a change that
went past it was accepted and then failed at every billing run; see the changelog.

## The upcoming-invoice preview

The preview runs the real billing step (`advanceOne`, the code the run uses) at the moment of the next invoice, inside
a transaction that is always rolled back (`src/billing/preview.ts`). Changes scheduled on or before the renewal date,
their prorations, the balance a mid-period downgrade leaves, coupons, tax, trials, resumes and the end of a term are
therefore exactly what the run will issue. `test/billing/preview.test.ts` takes a preview in 16 situations, lets the run
do the real thing at each date, and compares every money field and line. Seven of them disagreed with the preview
of slice 2, which re-derived the invoice by hand. See `docs/api.md` for what the preview is in each state.

## Left out of the first version

- Editing a pending change. Cancel it and schedule a new one.
- Moving a change to follow a re-anchored schedule ("at whatever renewal comes next", "after 3 renewals"). A change
  attached to a renewal that disappears is detached (see Interactions), never moved; explicit dates never move.
- Keeping a day-31 anchor through an interval change (needs an `anchorDay` field).
- Other things to schedule: pause and resume, trial extensions, metadata, price overrides, and multi-phase contract
  schedules with an end behavior.
- Bulk scheduling across many subscriptions (price migrations).
- Reserving coupon redemptions at scheduling time, and honoring a deactivated plan for changes already scheduled to it.
- Advance-notice events ("a change happens in 3 days"), and dates in the customer's time zone.
- Splitting metered usage at a mid-period plan change. Immediate changes don't do this either: the whole period's
  usage is billed at its end on the plan current then.

## Delivery plan

1. **Slice 1 (done)**
   - `src/core/schedule.ts`: types, `parseScheduleChange`, `buildScheduledChange`, limits, `applyDueChanges`,
     `nextChangeAt`, `cancelScheduledChange`.
   - Migration 4 (`scheduled_changes`, append-only, no backfill).
   - `Store` methods: insert, get, list, settle (exactly once) and cancel-all-pending.
2. **Slice 2 (done)**
   - `due_at` folding (`dueAtFor`).
   - `advanceOne` applies changes before the lifecycle step (`src/billing/scheduled.ts`).
   - Mid-period billing shared with immediate changes (`billPlanChange`, `billEarlyEnd`).
   - Coupon redemptions; usage of the ended period priced on its own plan.
   - Pending changes canceled on all three end paths: cancel now, end of term, and dunning's final cancel.
   - Immediate changes supersede pending changes to the same field.
   - Held updates released on resume (`releaseHeldChanges`).
   - Renewal-date changes shown in the `upcoming-invoice` preview.
   - Events (above).
   - Integrity checks: `due-at`, `pending-change-on-ended-subscription`, `too-many-pending-changes`.
   - `Billing.scheduleChange`, `cancelScheduledChange`, `listScheduledChanges`.
   - Tests in `test/billing/scheduled-run.test.ts`.
3. **Exact money (done)**
   - End-to-end proration proof (`test/billing/proration-matrix.test.ts`).
   - The preview runs the real billing step.
   - The three fixes above.
4. **The API and command line (done)**
   - The four scheduled-change routes, with strict input, filters and a cursor.
   - The five scheduled-change CLI commands, with `--json` and exit codes.
   - The OpenAPI document and the docs/api.md route reference generated from one route table, with schemas for
     every route.
   - Tests: route, concurrency, hostile-input, contract (every response against its schema), docs consistency and
     compatibility (every existing route answers as before, checked against responses recorded before the work).
   - Found and fixed on the way, for all routes: the error shape was nested one level too deep; concurrent requests
     with one `Idempotency-Key` could all run; requests Node refused before routing had no JSON body.

Rolling back needs one step first. Code from before slice 2 ignores the `scheduled_changes` table, but it would still
read a `due_at` taken from a pending change. It would select that subscription on every run, find nothing to do, and
leave it taking up a slot in the batch. **Before rolling back, cancel every pending change with this version**
(`Billing.cancelScheduledChange`). Settling a change recomputes `due_at` without it. After that, `billkeeper verify`
should report no `due-at` findings.

## API and command line

The routes are `POST/GET /v1/subscriptions/:id/scheduled-changes`, `GET .../:changeId` and `POST .../:changeId/cancel`.
Their fields, strict input rules, filters and cursor are described in [api.md](api.md#scheduled-changes). The command
line (`src/cli/changes.ts`) calls the same functions (`src/billing/change-api.ts`), so a request gives the same answer
either way. `--json` prints exactly the API's JSON.

Two choices differ from what this note planned:
- **Withdrawing a change is `POST .../cancel`, not `DELETE`.** The change is kept, with `status: "canceled"`, as a
  record of what was asked and withdrawn. This also matches `POST /v1/subscriptions/:id/cancel`.
- **The list has filters and a cursor.** It filters by status, kind (`plan`, `quantity`, `coupon`, `cancel`) and
  effective date, in (effectiveAt, id) order, with a cursor that marks a position so rows added while paging are
  never skipped or repeated.

Every change in the API includes `kinds` and `landsOnRenewal`. The latter is the answer to "will this be prorated?",
which the note promised.

### Walk-through

Run on a real database, against `billkeeper serve` (the billing loop set to hourly so the `run` below is explicit).
The setup used the HTTP API:

```bash
export BILLKEEPER_DB=billing.db BILLKEEPER_API_KEY=walkthrough-key-0123456789 BILLKEEPER_PORT=18080 BILLKEEPER_TICK_MS=3600000
billkeeper serve &
api() { curl -s -X "$1" "localhost:18080$2" -H "authorization: Bearer $BILLKEEPER_API_KEY" -H "content-type: application/json" ${3:+-d "$3"}; }
api POST /v1/plans '{"name":"Team","currency":"EUR","interval":{"unit":"month","count":1},"pricing":{"model":"per_unit","unitAmount":1500}}'
api POST /v1/plans '{"name":"Team Plus","currency":"EUR","interval":{"unit":"month","count":1},"pricing":{"model":"per_unit","unitAmount":2500}}'
api POST /v1/customers '{"email":"ops@example.com","name":"Ops Team"}'
api POST /v1/subscriptions '{"customerId":"cus_8ggdt3t44vk7tewb","planId":"plan_k2gw5xg4bmf69v3z","quantity":5}'
```

Then the command line. The first change is 20 seconds away (Team Plus with 8 seats). The second is on the renewal
(6 seats). The preview shows the renewal on both:

```text
$ billkeeper schedule sub_af6xk6pmy5x2gb9e --at +20s --plan plan_6qmn787f8aqa4vz4 --quantity 8
scheduled sch_30dtqj97xe2eg1kw for 2026-12-06T10:28:54.002Z: plan -> plan_6qmn787f8aqa4vz4, quantity -> 8
(exit 0)
$ billkeeper schedule sub_af6xk6pmy5x2gb9e --at-period-end --quantity 6
scheduled sch_jahsnf7am989v0v1 for 2027-01-06T10:28:31.774Z (on the renewal: nothing is prorated): quantity -> 6
(exit 0)
$ billkeeper changes sub_af6xk6pmy5x2gb9e
change                effective                 status   what                                          note
sch_30dtqj97xe2eg1kw  2026-12-06T10:28:54.002Z  pending  plan -> plan_6qmn787f8aqa4vz4, quantity -> 8
sch_jahsnf7am989v0v1  2027-01-06T10:28:31.774Z  pending  quantity -> 6
(exit 0)
$ billkeeper upcoming sub_af6xk6pmy5x2gb9e
upcoming invoice (a preview; nothing is stored), issued 2027-01-06T10:28:31.774Z, total 150.00 EUR, due now 150.00 EUR

Billkeeper
Invoice (draft)    status: open
Date: 6 Jan 2027    Due: 20 Jan 2027
Bill to: Ops Team <ops@example.com>
Period: 6 Jan 2027 to 6 Feb 2027

Description                                  Qty    Amount (EUR)
----------------------------------------------------------------
Team Plus x 6 (6 Jan 2027 to 6 Feb 2027)       6          150.00
----------------------------------------------------------------
Subtotal                                                  150.00
Total                                                     150.00
Amount due                                                150.00
(exit 0)
$ billkeeper schedule sub_af6xk6pmy5x2gb9e --at +20s --quantity 9
scheduled sch_8n5wq7gnmxhy4bgz for 2026-12-06T10:29:05.042Z: quantity -> 9
(exit 0)
```

The last change was scheduled by mistake. Twenty seconds later: a clash is refused (exit 4), the mistake is
withdrawn, the run applies the first change, and the invoices show its proration:

```text
$ billkeeper schedule sub_af6xk6pmy5x2gb9e --at 2027-01-06T10:28:31.774Z --quantity 7
error: conflict: another change is already scheduled for that instant; cancel it and schedule one change that does both
(exit 4)
$ billkeeper unschedule sub_af6xk6pmy5x2gb9e sch_8n5wq7gnmxhy4bgz
canceled sch_8n5wq7gnmxhy4bgz (it was for 2026-12-06T10:29:05.042Z: quantity -> 9)
(exit 0)
$ billkeeper run
processed 1 subscriptions, issued 1 invoices, 1 collection attempts
webhooks: 0 delivered, 0 to retry, 0 dead
(exit 0)
$ billkeeper change sub_af6xk6pmy5x2gb9e sch_30dtqj97xe2eg1kw
change                  sch_30dtqj97xe2eg1kw
subscription            sub_af6xk6pmy5x2gb9e
effective               2026-12-06T10:28:54.002Z
what                    plan -> plan_6qmn787f8aqa4vz4, quantity -> 8
status                  applied
scheduled at period end no
created                 2026-12-06T10:28:34.004Z
settled                 2026-12-06T10:29:24.895Z
(exit 0)
$ billkeeper changes sub_af6xk6pmy5x2gb9e
change                effective                 status    what                                          note
sch_30dtqj97xe2eg1kw  2026-12-06T10:28:54.002Z  applied   plan -> plan_6qmn787f8aqa4vz4, quantity -> 8
sch_8n5wq7gnmxhy4bgz  2026-12-06T10:29:05.042Z  canceled  quantity -> 9                                 canceled by request
sch_jahsnf7am989v0v1  2027-01-06T10:28:31.774Z  pending   quantity -> 6
(exit 0)
$ api GET /v1/subscriptions/sub_af6xk6pmy5x2gb9e/invoices   # shown as number, status, lines and total only
INV-2026-000001 paid Team x 5 (6 Dec 2026 to 6 Jan 2027) 7500 total 7500
INV-2026-000002 paid Unused time on Team after 6 Dec 2026 -7500 | Remaining time on Team Plus (6 Dec 2026 to 6 Jan 2027) 20000 total 12500
```

`billkeeper verify` on that database afterwards: `OK`.

## Events, webhooks, integrity and operations

- **Events.** Every schedule action writes one event, in the same transaction. The kinds are `change_scheduled`,
  `scheduled_change_applied`, `scheduled_change_skipped` and `scheduled_change_canceled`, and a cancellation has a
  `cause`: `requested`, `superseded`, `subscription_ended` or `renewal_moved`. "Superseded by an immediate change" is
  a cause, not a kind of its own: a change ends in exactly one state, and the existing consumers of
  `scheduled_change_canceled` keep working. Each payload carries the whole change after the action, with
  `payloadVersion: 1`, so the schedule can be rebuilt from the events alone. Kinds, order, fields and versioning
  are in [events.md](events.md).
- **Webhooks.** Deliveries are queued in the same transaction as the event, one per endpoint and event, only for
  active endpoints whose filters match. Dispatchers claim a delivery before sending it, so two at once never send it
  twice.
- **Invoices.** Invoices and lines a change caused or shaped carry `scheduledChangeId`: the proration lines, a
  re-anchored period, the renewal a change on the renewal date shaped, the resume invoice after held changes, and
  the final usage of a scheduled cancellation. The upcoming-invoice preview has it too, and `billkeeper upcoming`
  names the changes that shaped the preview.
- **The customer statement** has a zero-amount `scheduled_change` line when a change is scheduled and another when
  it is applied, skipped (with the reason) or canceled (with the reason). The invoices a change caused name it.
- **Integrity.** Seven `scheduled-change-*` checks, with what to do about each in [integrity.md](integrity.md):
  - `scheduled-change-orphan`, `-not-applied`, `-overdue`, `-same-instant`, `-after-end`, `-renewal-moved` and
    `-events`;
  - and the existing `pending-change-on-ended-subscription`, which has the one safe automatic repair:
    `billkeeper repair pending-change-on-ended-subscription --apply`.
- **Metrics.**
  - `billkeeper_scheduled_changes_total{event}` and `billkeeper_scheduled_changes_canceled_total{cause}` are
    counters taken from the event log.
  - `billkeeper_scheduled_changes_pending` is a gauge.
  - They appear once a scheduled change has existed, like a labeled counter that has never been used.
- **Logs.** One JSON line per applied change (`msg: "scheduled change applied"`), with the change, subscription,
  customer and invoice ids, the date, the timing and the kinds. It never includes the customer's email or name, a
  coupon code, the free-text reason, or a secret. The library is silent by default. The CLI logs to stderr
  (`BILLKEEPER_LOG=off` silences it).

## The MRR forecast

Scheduled changes and cancellations are the main thing the MRR forecast (`GET /v1/reports/mrr-forecast`,
`billkeeper forecast`) knows about the future. It replays them with the same `applyDueChanges`, in the same order as
the billing run. So a change on the renewal date shows in the month of that renewal, and a mid-period change shows in
the month of its date.

A change the run would skip is skipped in the forecast too: an archived plan, an expired coupon, or the last
redemption of a coupon taken by another subscription at the same instant. When a change is skipped, its plan or
quantity part does not show either. Updates held while a subscription is paused or past due show when it resumes or
is reactivated. A coupon change never moves MRR, because MRR is the list price. The forecast's definitions and
assumptions are in [mrr-forecast.md](mrr-forecast.md).

## Proration basis of scheduled changes

Scheduled changes are priced on what was paid (`basis: "paid"` in `billPlanChange`). Immediate changes keep the 0.1.0
rule (`"list"`), so every immediate-change invoice keeps the amount it has today. The two are identical unless the
period was discounted or an earlier change happened in it. Details, with worked numbers, are in
[money-and-time.md](money-and-time.md#proration).

## Hostile input, odd dates and two engines at once

The tests for this section are in `test/slice8/`: one file per topic, named in each part below.

### Hostile input

The scheduled-change routes refuse anything they do not understand (`hostile-input.test.ts`). Each refusal is a `400`
in the documented error shape, with nothing written, and the server keeps answering.

- **Size.** A body over 256 KiB is refused, whether it declares its length or is streamed, and the connection is
  closed.
- **Structure.**
  - Deep nesting (100 000 levels) is refused without a stack overflow. The parser and the repeated-key check are both
    iterative.
  - Repeated keys are refused, including one spelled with an escape (`"quan\u0074ity"`).
  - Keys named `__proto__`, `constructor` and `prototype` are unknown fields, and nothing reaches `Object.prototype`.
- **Types.**
  - Wrong types and numbers sent as strings are refused, with no coercion. `"3"`, `3.5`, `1e400` and `[3]` are not a
    quantity.
  - `"1767225600000"` is not a date. Epoch milliseconds must be a JSON number.
- **Text.**
  - Null bytes, other control characters and lone surrogates in a reason are stored exactly as given. JSON escapes
    them on the way out.
  - In an id or a coupon code they simply match nothing: `404`, or the coupon-code format error.
  - Bytes that are not UTF-8 become U+FFFD.
  - The command line prints control characters and bidirectional overrides as `\uXXXX`, so a stored reason cannot
    drive the operator's terminal.
- **Headers** (`headers.test.ts`).
  - An `Idempotency-Key` must be 8 to 100 characters, and any bytes are fine. It must be sent once: two are refused.
  - `Bearer` is matched in any case, with any whitespace, and anything else is `401`.
  - Content-Length mismatches, a duplicated length, and a length together with chunked encoding get `400` before
    routing.
  - A body cut short is refused and not logged as a server error.

### Dates

`effectiveAt` is an instant, not a local time (`dates.test.ts`).

- **Formats.** Epoch milliseconds, or ISO-8601 with `Z` or an offset. An offset names the same instant: `+05:30`,
  `-00:00` and `Z` can clash with each other.
- **Refused values.**
  - Offsets beyond ±14 hours, or with minutes over 59.
  - Dates that do not exist (`2027-02-29`, 24:00, a 60th second).
  - Anything without a zone.
  - Years 0 (in the past) and 9999 (more than five years ahead).
  - A second in the past, or exactly now.
- **Leap days.** A leap day is accepted in leap years only.
- **Daylight saving time.** The two days a year when a local clock changes do not exist for the engine. `02:30-05:00`
  and `02:30-04:00` are two real instants an hour apart.
- **The process time zone.** It changes nothing. The same book gives identical invoices, previews and forecasts under
  `TZ=UTC`, New York, Chatham (+12:45) and Kathmandu (+05:45).

### Two engines at once

Several engines may share one database file: two servers, a server and `billkeeper run` from cron, and so on. These
are the guarantees and the tests that check them.

- **Two billing runs at the same time** (`two-runs.test.ts`, 24 rounds with different head starts and gateway delays).
  - Every change is applied once, with one invoice and one set of events.
  - The books match what one engine alone would have produced.
  - This found a bug: the second run charged an invoice that the first had just failed, as if its retry were due, so
    dunning moved faster than its policy. The run now skips an invoice whose attempt count changed after it listed it.
- **20 requests at once** (`concurrent-api.test.ts`, two server processes).
  - Same date: exactly one `201`.
  - Withdrawals racing schedules: one withdrawal, and at most one new change.
  - Different dates: the cap of 10 holds exactly.
  - One `Idempotency-Key`: the work is done once. Everyone else gets the stored answer, or a retryable `409` and then
    that answer.
- **Run, dispatcher and API writers together** (`all-together.test.ts`).
  - `verify` is clean.
  - Event numbers have no gaps.
  - Every change is settled once.
  - Every webhook delivery is sent once.
- **A killed run** (`kill-restart.test.ts`: SIGKILL at eight fixed moments; twice more while the run is seen to be in
  the middle of applying changes and of collecting; and once between a gateway charge and its recording).
  - Each change is either still pending or applied completely.
  - After a restart the result equals an uninterrupted run.
  - A charge made just before the kill is recorded once, by its idempotency key.
- **A locked database** (`locked-db.test.ts`).
  - A write that cannot get the lock within `BILLKEEPER_BUSY_TIMEOUT_MS` (5 s by default) gets `503 busy`, with
    `Retry-After: 1` and `details.retryable: true`.
  - Nothing is written, and the same request succeeds later.
  - Reads and the forecast keep working.
  - The billing run reports the busy subscription as an error and goes on.
- **The forecast and the MRR report while others write** (`forecast-snapshot.test.ts`).
  - Each one reads in one read transaction, so it sees one consistent snapshot.
  - In WAL mode, writers are never blocked by it.

### The clock

The engine takes the time from its clock and nothing else (`clock.test.ts`).

- **A clock that jumps back.** The next run does nothing.
  - A change dated before the period the subscription is already in is prorated over that whole period, once.
  - Invoice numbers stay unique across the year boundary.
- **A run twice at the same instant.** The second run writes nothing.
- **A jump to 2100.** Every missed renewal is billed once, in order:
  - 52 monthly periods, from 29 February 2096 to 29 May 2100;
  - yearly periods that clamp to 28 February in 2100, which is not a leap year.

  Scheduling and the forecast then work as usual. A change dated 2100 from 2025 is refused (five years at most).

## Can the tests fail?

A test suite that passes proves little unless it fails when the code is wrong. So each of the twelve behaviors below
was broken on purpose, in two different ways, one at a time. Each time, only the tests that cover the behavior were
run, and at least one of them had to go red. The source was then put back byte for byte.
`test/slice11/mutations.mjs` does all of it: `node test/slice11/mutations.mjs` runs the 24 mutations and prints which
tests went red. `test/slice11/mutation-table.test.ts` checks that this table lists exactly its mutations, and that each
mutated line still exists in the code, so the mutations keep applying as the code changes.

The behaviors, money first:

1. Mid-period proration of an immediate change: the credit and the charge come from the exact fraction of the period
   left, each rounded half-up.
2. A scheduled change is prorated on what was paid: the period's discount carries over.
3. A change on the renewal date is not prorated: the renewal bills the new terms.
4. Month-end billing dates come from the anchor: 31 January, then 28 or 29 February, then 31 March.
5. One period may cost at most 10^15 minor units, and this is checked when a change is scheduled.
6. MRR is each subscription's monthly equivalent, rounded half-up once (the report and the forecast).
7. The forecast sorts each move as new, expansion, contraction or churn, so every month bridges.
8. Each scheduled change is applied exactly once.
9. The billing run finds due changes through the subscription's `due_at`.
10. An immediate change cancels pending changes to the same field.
11. When the plan or coupon cannot be used on the date, the change is skipped, with the reason.
12. An upgrade completes or leaves the database exactly as it was.

| Mutation | Behavior | Change made | Red tests (of those run) |
| --- | --- | --- | --- |
| 1a | 1 | the credit is rounded down instead of half-up (`src/core/proration.ts`) | 21 of 181: billing/proration-matrix (21) |
| 1b | 1 | the charge uses the time already used instead of the time left (`src/core/proration.ts`) | 48 of 181: billing/proration-matrix (48) |
| 2a | 2 | the credit ignores the period's discount (credits the list price) (`src/billing/invoicing.ts`) | 4 of 181: billing/proration-basis (4) |
| 2b | 2 | the charge ignores the period's discount (charges the list price) (`src/billing/invoicing.ts`) | 3 of 181: billing/proration-basis (3) |
| 3a | 3 | a change on the renewal date waits until after the renewal (`src/core/schedule.ts`) | 47 of 264: billing/interactions (4), billing/proration-matrix (28), billing/scheduled-run (8), core/schedule (7) |
| 3b | 3 | a change on the renewal date is treated as mid-period (`src/core/schedule.ts`) | 8 of 264: billing/scheduled-run (3), core/schedule (5) |
| 4a | 4 | the day is not clamped to the month's length (31 Feb rolls into March) (`src/core/time.ts`) | 182 of 230: billing/proration-matrix (168), core/schedule (13), slice8/dates (1) |
| 4b | 4 | each period end is the previous end plus a month (31 Jan -> 28 Feb -> 28 Mar) (`src/core/time.ts`) | 130 of 230: billing/proration-matrix (128), core/schedule (2) |
| 5a | 5 | the limit is ten times higher (`src/core/pricing.ts`) | 3 of 41: slice8/limits (2), slice8/overflow (1) |
| 5b | 5 | scheduling does not check the price after the change (`src/core/schedule.ts`) | 4 of 41: slice8/limits (1), slice8/overflow (3) |
| 6a | 6 | the monthly equivalent is rounded down (`src/core/pricing.ts`) | 8 of 39: slice7/forecast-core (8) |
| 6b | 6 | a week counts as a quarter of a month (x 4 instead of x 52 / 12) (`src/core/pricing.ts`) | 2 of 39: slice7/forecast-core (2) |
| 7a | 7 | expansion and contraction are swapped (`src/core/forecast.ts`) | 6 of 39: slice7/forecast-core (2), slice7/forecast-scenarios (4) |
| 7b | 7 | a subscription that stops counting is a contraction, not churn (`src/core/forecast.ts`) | 9 of 39: slice7/forecast-core (2), slice7/forecast-scenarios (6), slice7/forecast-vs-run (1) |
| 8a | 8 | settling does not check that the change is still pending (`src/storage/store.ts`) | 2 of 39: storage/scheduled-changes (2) |
| 8b | 8 | the run applies a change but leaves it pending (`src/billing/scheduled.ts`) | 11 of 39: api/concurrency (2), billing/scheduled-run (9) |
| 9a | 9 | due_at ignores scheduled changes (only the lifecycle) (`src/core/schedule.ts`) | 10 of 83: billing/scheduled-run (8), storage/scheduled-changes (2) |
| 9b | 9 | due_at takes the later of the lifecycle step and the change (`src/core/schedule.ts`) | 13 of 83: billing/scheduled-run (10), storage/scheduled-changes (3) |
| 10a | 10 | an immediate change cancels nothing (`src/billing/scheduled.ts`) | 2 of 91: billing/interactions (1), billing/scheduled-run (1) |
| 10b | 10 | an immediate quantity change does not cancel a scheduled quantity change (`src/billing/scheduled.ts`) | 1 of 91: billing/scheduled-run (1) |
| 11a | 11 | an archived plan is used anyway (`src/core/schedule.ts`) | 3 of 91: billing/interactions (1), billing/scheduled-run (1), core/schedule (1) |
| 11b | 11 | a coupon that cannot be redeemed on the date is applied anyway (`src/core/schedule.ts`) | 2 of 91: billing/interactions (1), core/schedule (1) |
| 12a | 12 | each migration commits on its own (no outer transaction) (`src/storage/db.ts`) | 4 of 28: slice9/concurrent-upgrade (2), slice9/migration-steps (2); how many concurrent-upgrade rounds catch it depends on timing (3 in an earlier run) |
| 12b | 12 | a failing migration step is skipped and the upgrade goes on (`src/storage/db.ts`) | 6 of 28: slice9/migration-steps (6) |

Every one of the 24 mutations turned at least one test red.

Four more probes went after guards inside the same behaviors:

| Mutation | Behavior | Change made | Red tests (of those run) |
| --- | --- | --- | --- |
| e1 | 12 | a newer schema is only refused after the write lock is taken (`src/storage/db.ts`) | none at first; now 1 of 12: slice11/newer-schema-locked (1) |
| e2 | 8 | settling a change that is no longer pending is silently ignored (`src/storage/store.ts`) | 2 of 39: storage/scheduled-changes (2) |
| e3 | 2 | the paid-basis time left is not clamped to the period (`src/billing/invoicing.ts`) | none |
| e4 | 7 | forecast points are at 01:00 UTC on the 1st instead of 00:00 (`src/core/forecast.ts`) | 19 of 39: slice7/forecast-core (3), slice7/forecast-scenarios (11), slice7/forecast-vs-run (5) |

- **e1** left every test green at first. The same check runs again once the write lock is held, so the database is
  still refused and nothing is written. What differed: while a newer version holds the write lock, the mutated
  code waited for the lock and then answered `busy`, which invites a retry that can never succeed.
  `test/slice11/newer-schema-locked.test.ts` now catches it.
- **e3** leaves every test green, and no behavior can differ. The "paid" basis is used only for scheduled changes
  applied mid-period. For those, the run has already placed the change inside the current period: the time is the
  later of `effectiveAt` and the period start, and it is before the period end. So the time left is already between
  0 and the period's length, and the clamp is only a guard.

## Revisions

Slice 2 refined these points from the slice 1 version of this note. No choice was reversed.

- **Supersede rule.** It applies when the immediate change *actually changed* the field, not merely when it was
  named in the request. The canceled changes appear as `subscription.scheduled_change_canceled` events with the
  cause `superseded`; the `PATCH` response itself is unchanged (it is an existing route), so list them with
  `GET .../scheduled-changes?status=canceled`.
- **Held updates at resume.** They are checked against the plan and coupon at the resume instant, and reported with
  the new timing `resume`.
- **Manual resume with a due cancellation.** The cancellation wins, and the resume returns the canceled subscription.
- **New event.** `subscription.coupon_removed`, because removing a coupon had no event.
- **Same coupon twice.** Setting the coupon the subscription already has is a no-op. It doesn't reset the
  redemption's remaining invoices.
- **Usage pricing.** The usage of the period ending at a renewal-date plan change is billed on the old plan.

Slice 3 (exact money) did not change any choice in this note. It fixed three bugs that scheduled changes shared with
immediate ones, listed in `CHANGELOG.md`:
- an interval change with `prorationBehavior: "none"` now invoices the new period;
- a net credit now gives its tax back under per-invoice rounding;
- a charge reported to two collectors is recorded once.

It also replaced the preview with a rolled-back run of the real billing step.

Slice 4 (safe next to everything else) changed these points:

- **Renewal-attached changes (new rule).** A change scheduled "at period end" belongs to that renewal. When the schedule
  is re-anchored before it, an update is canceled instead of being prorated mid-period, and a cancellation becomes
  cancel-at-period-end. This replaces "dates are absolute and a change that was on a renewal is now prorated" for
  `atPeriodEnd` changes. Changes with an explicit date are unchanged.
- **Proration basis.** Scheduled changes now credit what the period cost on its current terms and keep the period's
  discount, which fixes both limits for them. Immediate changes keep their 0.1.0 amounts.
- **The preview steps through due times** like an on-time scheduler. It ranks invoices by number. "Once paid" now pays
  the outstanding invoices. A subscription that ends (at the end of its term or by a scheduled cancellation) previews
  its final usage invoice.
- **Engine fixes the randomized test found.** Neither is specific to scheduled changes:
  - dunning giving up on a paused subscription crashed the billing run for everyone;
  - one invoice whose result could not be recorded stopped collection for every other customer.
- **Two-engine replay credit left by 0.1.0.** It can now be reviewed and reversed with `billkeeper replay-credits`.

The API slice changed:

- **Withdrawing a change.** `POST .../cancel` instead of `DELETE`, because the change is kept as canceled.
- **Input rules.** The routes and the parser refuse unknown fields and dates that do not exist (the library too,
  through `parseScheduleChange`). The API also refuses repeated keys and repeated query parameters.
- **New fields.** Every change in the API includes `kinds` and `landsOnRenewal`.

Slice 6 (events, webhooks, integrity) changed:

- **Payloads.** Every scheduled-change event now carries the whole change (`payloadVersion: 1`); the 0.2 fields keep
  their names. Cancellations say why, in `cause`.
- **Webhook dispatch.** A delivery is claimed before it is sent (a two-minute lease), so two dispatchers running at
  once no longer send it twice. `attempted` in the dispatch report counts what this dispatcher really sent.
- **Invoice lines and statements.** Invoice lines can carry `scheduledChangeId`, and statements have
  `scheduled_change` lines. Both are new optional fields, present only where a scheduled change is involved.
- **Integrity.** Seven new `scheduled-change-*` checks. The invoice-number check now accepts any prefix, so gaps are no longer
  missed when the prefix is not made of capital letters. `verify` has `--json` and `--strict`, and there is one
  repair command.

Slice 7 (MRR forecast) changed no rule in this note:

- **Where "when is it due" lives.** `dueAtFor` moved from `src/storage/store.ts` to `src/core/schedule.ts`, because
  the forecast needs it without the store. The store re-exports it, and the stored `due_at` values are unchanged.
- **One MRR rule.** The MRR of one subscription is now defined once (`mrrContribution`) and shared by the report and
  the forecast. The report's output is unchanged.
- **Engine fix found by the forecast's randomized test.** It is not specific to scheduled changes. Dunning's final
  action "pause" on a subscription that was already paused (or unpaid) failed on every run. Once the customer resumed,
  it paused the subscription again. Now it leaves the subscription as it is.

Slice 8 (limits, hostile input, two engines at once) changed these rules:

- **Price limit.** The price of one period (plan price × quantity) and the usage of one period may be at most 10^15
  minor units. This is checked when a change is scheduled, for every later pending change too, and again when the run
  applies it: a stored change past the limit is skipped with a note instead of failing at every run.
- **Busy database.** A write that cannot get the database lock gets `503 busy` (it used to be `500`).
- **Snapshot reads.** The forecast and the MRR report read from one snapshot.
- **Collection by the run.** The run skips an invoice that another collector charged after the run listed it.
- **Limits table.** Every field's limit and its error are now listed in one table ("Limits of every field").
