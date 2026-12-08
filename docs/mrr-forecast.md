# MRR forecast

`GET /v1/reports/mrr-forecast` and `billkeeper forecast` answer one question: **what will the MRR report
(`GET /v1/reports/mrr`) say on the first of each of the coming months if nothing happens except what is already
known?** "Already known" means renewals, trial ends, resumes with a date, cancellations at period end, scheduled
changes and cancellations, and the dunning of invoices that are already failing.

For each month the forecast gives the MRR and the movements that lead to it: new, expansion, contraction and churn.
It is per currency and read-only. The code is in `src/core/forecast.ts` (pure) and `src/billing/forecast.ts`, which
loads the data.

## What counts as MRR

The forecast uses exactly the report's definition. The rule for one subscription is a single function,
`mrrContribution` in `src/core/forecast.ts`, and `mrrReport` now calls it too. Its output is unchanged: the recorded
golden responses of `/v1/reports/mrr`, `/v1/reports/overview` and `/metrics` still match byte for byte.

- **Counted statuses.** A subscription counts when it is `active` or `past_due`. `trialing`, `paused`, `unpaid` and
  `canceled` do not count.
  - A past-due subscription still counts while dunning runs. Its part is also shown separately as `atRisk`.
  - A subscription set to cancel at period end counts until that end.
- **Amount.** The plan's recurring price for the quantity (`chargeFor`): the list price.
  - Coupons and balance credit are not deducted. So a coupon that ends, or one a scheduled change adds, does not move
    MRR. This is the report's rule, and the forecast keeps it. A discounted figure would be a different report.
  - Exclusive tax is not included. Inclusive tax stays inside the price, as the plan states it.
  - Usage (metered) charges and one-off lines are not included.
- **Monthly equivalent.** `monthlyEquivalent`: month ÷ count; year ÷ (12 × count); week × 52 ÷ (12 × count);
  day × 365 ÷ (12 × count). Half-up rounding is done **once per subscription**, in exact integer arithmetic.
- **Per currency.** Amounts are never converted between currencies.

## The months

- **Points.** Row *i* is the MRR at 00:00 UTC on the first day of the *i*-th calendar month after the current one,
  labelled with that month (`"2027-02"` means "as of 1 February 2027, 00:00 UTC").
  - If the forecast is taken on 6 December, row 1 is 1 January. If it is taken at exactly 1 March 00:00, row 1 is
    1 April.
  - Everything the billing run does at exactly a point belongs to that row. A cancellation dated
    `2025-06-01T00:00:00Z` shows in the `2025-06` row.
- **Horizon.** `months` is 1 to 24, and 12 by default.
- **Opening.** Row 1 opens with the MRR now, which is exactly what the report says at `asOf`. Each later row opens
  with the previous row's closing.
- **The current instant.** Anything already due but not yet processed (the billing run is behind) is processed at
  `asOf`, so it lands in row 1.

## Movements

For each currency and row:

| Field | Meaning | Sign |
| --- | --- | --- |
| `new` | A subscription went from not counting (or counting 0) to more than 0. For example, a trial converting or a paused subscription resuming. | ≥ 0 |
| `expansion` | A subscription counted before and after, and went up (plan or quantity). | ≥ 0 |
| `contraction` | A subscription counted before and after, and went down but not to 0. | ≤ 0 |
| `churn` | A subscription went from more than 0 to not counting (or to 0). For example, canceled, paused, unpaid after dunning, or moved to a free plan. | ≤ 0 |
| `closing` | `opening + new + expansion + contraction + churn`. What the report will say at the point. | |
| `atRisk` | The part of `closing` from past-due subscriptions. | ≥ 0 |
| `subscriptions` | The number of subscriptions counted in `closing`. | |

- **Net moves only.** Movements compare each subscription between two consecutive points. A subscription that
  converts from trial and is canceled within the same month moves nothing. A plan going up and back down within a
  month also moves nothing. This is what makes every row bridge exactly.
- **Free plans count as no MRR.** Moving to a free plan is churn, not contraction. Moving from a free plan to a paid
  one is new. A subscription on a free plan is still counted in `subscriptions`.
- **Past due is not a movement.** Going from active to past due moves nothing, because both count. The
  subscription's amount shows in `atRisk` until dunning reactivates it or gives up (churn).

## Assumptions

The forecast assumes the billing run runs on time and that nothing happens but what is already decided:

1. **New charges succeed.** This covers every invoice the run will issue (renewals, trial ends, resumes, prorations)
   and open invoices that were never attempted.
2. **Invoices already in the retry schedule keep failing.** These are open invoices with a `nextAttemptAt`. Each
   retry fails as a soft failure at its time, following the current dunning policy. At the last retry, the policy's
   final action applies: cancel, mark unpaid or pause, exactly as the run does it. A failed retry marks an active
   subscription past due. When a past-due subscription's last open invoice is paid under assumption 1, it is
   reactivated, and whatever was held while it was past due then applies.
3. **Nothing new is scheduled.** No new subscriptions, no new scheduled changes, no manual payments, pauses, resumes
   or plan edits.
   - Plans and coupons stay as they are. Only coupon redemption counts move, as changes use them up. So a scheduled
     change with a capped coupon is skipped in the forecast when the run would skip it.
   - The expiry dates of plans and coupons are honoured.
4. **Paused subscriptions.** One with `resumesAt` comes back on that date. Updates held during the pause are applied
   first, as the run does. One without a resume date stays paused. A scheduled cancellation still ends it.
5. **Failures the run cannot record.** A subscription the run could not process (its step fails) stays as it is in
   the forecast. The run reports it as an error on every run.

Not forecast: sign-ups, upgrades nobody has scheduled, voluntary churn nobody has scheduled, failures of cards that
work today, recovery of invoices that are failing today, usage, and exchange rates.

## How it is computed

The forecast replays the billing run in memory, with the same core functions the run uses: `applyDueChanges`,
`endTrial`, `renew`, `resume`, `releaseHeldChanges`, `detachFromMovedRenewal`, `afterFailure`, `markPastDue`,
`markUnpaid`, `pause`, `cancelNow` and `dueAtFor`. They are called in the same order as the run:

- subscriptions by (due time, id), in rounds;
- then collection: invoices never attempted, then retries due;
- the run is repeated at the same instant while collection changed something. A reactivated subscription whose
  period already ended is renewed at once.

So the forecast and the run cannot disagree about what a change does, when a renewal is, or how a 31 January anchor
clamps.

There is one simplification. The run takes at most 200 subscriptions per round and collects at most 200 invoices per
run. With more than 200 due at the same instant, the real run spreads them over a few rounds or runs, seconds apart.
The forecast does them all at that instant. This only shows if more than 200 subscriptions due at the same instant
compete for the last redemptions of one coupon. Coupon redemption counts are shared across subscriptions in time order, so when two subscriptions take the
last redemption of a coupon at the same instant, the one with the smaller id gets it, as in the run.

**Steady subscriptions are not simulated.** A steady subscription is one that is active with no scheduled change, no
cancellation at period end and no open invoice, or one with nothing due at all. It counts the same at every point.
Simulated subscriptions drop out of the simulation once they become steady.

**Cost.** 5001 subscriptions over 24 months, 40% of them with 1 to 3 scheduled changes, 10% trialing, 5% paused,
5% past due with a failing invoice, and five intervals in two currencies. The forecast takes 240 ms to 1 s on the
test machine, depending on load and JIT warm-up (`test/slice7/forecast-speed.test.ts`, which prints it). The MRR
report on the same data takes 40 to 150 ms. The forecast reads the database once and holds no lock while it computes.

**Why not run the real billing run in a rolled-back transaction?** That is how the upcoming-invoice preview works,
and it is exact by construction. For a whole portfolio, though, it would mean issuing and rolling back thousands of
invoices, holding the write lock for seconds. The simulation calls the same core functions without the invoices.
`test/slice7/forecast-vs-run.test.ts` checks that it matches the real run (see "Tests").

## Rounding

Each subscription is rounded half-up once, and the rows add up these rounded amounts, exactly as the report does.
Three yearly subscriptions at 300.06 count 25.01 each, so 75.03 in total, not the 75.02 that the rounded sum would
give.

The rounding remainder is **not spread over the months.** A yearly plan at 299.99 is 25.00 (24.9992 rounded) in every
row, because that is what the report will say in every month. Twelve rows of 25.00 add up to 300.00, one unit more
than the price.

- The error per subscription is at most half a minor unit per month, 6 minor units per year.
- Other examples, from the tests: quarterly 79.99 gives 26.66; every two months 45.01 gives 22.51 (22.505);
  weekly 10.00 gives 43.33; daily 1.00 gives 30.42.

## Currencies

Each currency has its own rows, with no conversion.

- A currency is listed when some subscription counts in it at some point of the forecast, in alphabetical order.
- `currency=XXX` returns only that currency. It is listed even if nothing is billed in it (all zeros), so a
  dashboard can ask for a fixed set.

## API and command line

`GET /v1/reports/mrr-forecast?months=12&currency=EUR`. Both parameters are optional. The route is strict:

- **`months`.** Digits only, 1 to 24.
- **`currency`.** Three letters in any case, one of `GET /v1/currencies`.
- **Refused.** Unknown parameters, a parameter given twice, and any other value get `400 validation_failed` in the
  documented error shape. Echoed values are cut short, so a long hostile query gets a short error.

The response:

```json
{
  "asOf": 1796565977944,
  "months": 2,
  "currencies": [
    {
      "currency": "EUR", "opening": 7500, "subscriptions": 1,
      "months": [
        { "month": "2027-01", "at": 1798761600000, "opening": 7500, "new": 4500, "expansion": 0, "contraction": 0,
          "churn": 0, "closing": 12000, "atRisk": 0, "subscriptions": 2 },
        { "month": "2027-02", "at": 1801440000000, "opening": 12000, "new": 0, "expansion": 12500, "contraction": 0,
          "churn": 0, "closing": 24500, "atRisk": 0, "subscriptions": 2 }
      ]
    }
  ]
}
```

The schema is `MrrForecast` in `/openapi.json`. The existing report routes are unchanged.

`billkeeper forecast [--months N] [--currency XXX] [--json]` calls the same function.

- It prints one table per currency, or with `--json` exactly the API's JSON.
- Exit codes: 0 done, 1 bad usage or invalid input (the message goes to stderr, as JSON with `--json`), 5 anything
  else.

### Walk-through

This was run on a real database on 6 December 2026, against `billkeeper serve` with the billing loop set to hourly.
The setup used the HTTP API. The IDs below are the real ones from that run.

- **Ops Team.** Team (EUR 15.00 per seat per month), 5 seats.
- **Labs.** Team, 3 seats, on a 14-day trial.
- **Acme.** Annual (USD 1,199.99 a year).
- **Solo.** Starter (USD 29.99 a month), set to cancel at period end.

```text
$ billkeeper mrr
plan     subscriptions  MRR
Annual   1              100.00 USD
Team     1              75.00 EUR
Starter  1              29.99 USD
total MRR: 129.99 USD, 75.00 EUR   ARR: 1559.88 USD, 900.00 EUR
(exit 0)
$ billkeeper forecast --months 4
MRR forecast as of 2026-12-06T14:06:16.863Z, 4 months ahead (each row as of 00:00 UTC on the 1st)
assumes: new charges are paid, invoices already failing keep failing, nothing new is scheduled (docs/mrr-forecast.md)

EUR: now 75.00 from 1 subscription
month    opening     new  expansion  contraction  churn  closing  at risk  subs
2027-01    75.00  +45.00          0            0      0   120.00     0.00     2
2027-02   120.00       0          0            0      0   120.00     0.00     2
2027-03   120.00       0          0            0      0   120.00     0.00     2
2027-04   120.00       0          0            0      0   120.00     0.00     2

USD: now 129.99 from 2 subscriptions
month    opening  new  expansion  contraction   churn  closing  at risk  subs
2027-01   129.99    0          0            0       0   129.99     0.00     2
2027-02   129.99    0          0            0  -29.99   100.00     0.00     1
2027-03   100.00    0          0            0       0   100.00     0.00     1
2027-04   100.00    0          0            0       0   100.00     0.00     1
(exit 0)
```

Some things to notice in this first forecast:

- Labs's trial ends on 20 December, which is new MRR in the January row.
- Solo ends at its period end on 6 January, which is churn in the February row.
- The annual plan is 1,199.99 ÷ 12 = 99.9992, which rounds to 100.00, the same as in the report.

Next, Ops Team moves to Team Plus with 8 seats at its renewal, Acme cancels on 15 March, and the forecast is taken
again:

```text
$ billkeeper schedule sub_9pgmgb98tk219nnn --at-period-end --plan plan_dj4sn65p8x633t6m --quantity 8
scheduled sch_xvphcqd1kaw75x4n for 2027-01-06T14:06:14.636Z (on the renewal: nothing is prorated): plan -> plan_dj4sn65p8x633t6m, quantity -> 8
(exit 0)
$ billkeeper schedule sub_3g2s4t7yyq40jpzg --at 2027-03-15T00:00:00Z --cancel --reason "moving to a competitor"
scheduled sch_n557y2411hx8r9rh for 2027-03-15T00:00:00.000Z: cancel (moving to a competitor)
(exit 0)
$ billkeeper forecast --months 4
MRR forecast as of 2026-12-06T14:06:17.669Z, 4 months ahead (each row as of 00:00 UTC on the 1st)
assumes: new charges are paid, invoices already failing keep failing, nothing new is scheduled (docs/mrr-forecast.md)

EUR: now 75.00 from 1 subscription
month    opening     new  expansion  contraction  churn  closing  at risk  subs
2027-01    75.00  +45.00          0            0      0   120.00     0.00     2
2027-02   120.00       0    +125.00            0      0   245.00     0.00     2
2027-03   245.00       0          0            0      0   245.00     0.00     2
2027-04   245.00       0          0            0      0   245.00     0.00     2

USD: now 129.99 from 2 subscriptions
month    opening  new  expansion  contraction    churn  closing  at risk  subs
2027-01   129.99    0          0            0        0   129.99     0.00     2
2027-02   129.99    0          0            0   -29.99   100.00     0.00     1
2027-03   100.00    0          0            0        0   100.00     0.00     1
2027-04   100.00    0          0            0  -100.00     0.00     0.00     0
(exit 0)
$ billkeeper forecast --currency eur --months 2 --json
(the JSON shown above under "API and command line")
(exit 0)
$ billkeeper forecast --months 30
error: validation_failed: months must be a whole number from 1 to 24
(exit 1)
$ curl -s "localhost:18081/v1/reports/mrr-forecast?months=3&months=4" -H "authorization: Bearer $BILLKEEPER_API_KEY"
{"error":{"code":"validation_failed","message":"months is given more than once","error":{"code":"validation_failed","message":"months is given more than once"}}}
$ billkeeper verify
checked 4 customers, 3 invoices, 4 subscriptions, 3 payments
OK
(exit 0)
```

## Tests

The tests are in `test/slice7/`.

- **`forecast-vs-run.test.ts`: the forecast against the real billing run.** Each sequence alternates two phases:
  - **Random actions.** Subscribe, a batch renewing together, schedule (including exactly on the 1st at 00:00),
    two subscriptions racing for a coupon's last redemption, a pause with a change held in it, a short pause that
    re-anchors, change, cancel, undo, resume, cards that decline or time out, void, manual pay, archive a plan, and a
    new dunning policy. The billing run runs in between.
  - **A forecast window.** Take a forecast of 1 to 4 months. Make the gateway behave exactly as the forecast assumes:
    the invoices in the retry schedule at that moment fail, and everything else is paid. Run the real billing run at
    every due time and retry time up to each point. Compare the row with the real state there: closing (which is also
    checked against `mrrReport`), subscriptions, at-risk, and every movement recomputed from the real subscriptions,
    per currency.
  - By default it runs 4 seeds × 5 windows. Set `FORECAST_SEEDS`, `FORECAST_FIRST_SEED` and `FORECAST_WINDOWS` to
    run more. Seeds 1–200 (5 windows each) and 201–400 (8 windows each) pass. Before the fix described below, seeds
    143 and 181 failed.
  - A last test checks that the default seeds reach every kind of movement, trial ends, resumes, applied changes,
    cancellations and dunning giving up.
- **`forecast-scenarios.test.ts`: hand-built situations with every row written out,** each also compared with the
  real run:
  - the 31 January anchor with a change on the renewal (28 Feb), one mid-period, a trial that converts, and a
    cancellation exactly at a point;
  - dunning with each final action;
  - a resume with a held change;
  - a resumed subscription going past due at its next retry;
  - the coupon race;
  - reactivation by paying the only open invoice, after which the held renewal change applies in the same run;
  - contraction, free-plan churn and two currencies;
  - a subscription starting and ending within one month;
  - paused without a date and unpaid.
- **`forecast-core.test.ts`: the pure parts.**
  - The points, including the year boundary, the exact 1st, and 24 months.
  - One subscription's rounding for every interval, including the half cases: 300.06 a year gives 25.01, 300.18 a
    year gives 25.02, 45.01 every two months gives 22.51, and 9.99 every two weeks gives 21.65.
  - That the per-subscription sum equals the report (75.03, not 75.02), and that the remainder is not spread.
  - Every movement case.
  - The bridge and sign rules on random portfolios.
  - The currency filter, and that the input is not changed.
- **`forecast-api.test.ts`: the route.** It checks the default, the schema, `months` and `currency`, and 22 hostile
  queries:
  - out of range, fractions, exponents, hex, full-width digits and leading spaces;
  - repeated and unknown parameters, `__proto__`, and very long values.
  - It also checks that the key is needed, that only GET is allowed, and that the route writes nothing (every table
    is compared before and after).
- **`forecast-cli.test.ts`: the command.** It checks the table, that `--json` matches the API schema, the empty
  database, each kind of bad input (exit 1, and JSON errors with `--json`), and the help text.
- **`forecast-speed.test.ts`: the cost.** 5001 subscriptions over 24 months, with a 2-second bound. The measured
  time is printed.

The randomized test found one engine bug, which is now fixed (`CHANGELOG.md`, "Fixed"). Dunning with the final
action "pause" failed on a subscription that was already paused. The run then paused the subscription again right
after the customer resumed it, where the forecast (correctly) had it back. `test/slice7/dunning-pause.test.ts` and a
scenario in `forecast-scenarios.test.ts` cover it.

The mutation check run while building this (not kept as a test) broke the simulation on purpose, one way at a time.
The tests caught:

- dropping a failed retry's past-due flag;
- dropping the dunning final action;
- dropping the release of held changes;
- dropping coupon redemption counts;
- treating cancel-at-period-end subscriptions as steady;
- not paying never-attempted invoices;
- taking a point before the events at exactly that instant;
- an off-by-one in the retry count;
- not repeating the run after a reactivation;
- retiring cancel-at-period-end subscriptions;
- not tracking moved subscriptions.

Four mutations survived, and none of them can change a number the forecast reports:

- Skipping the detach step on resume: `applyDueChanges` detaches the same changes at the next step.
- Keeping pending changes on a canceled subscription: a canceled subscription is never due again.
- Keeping them after dunning cancels it: same reason.
- Retiring a subscription that has an open invoice: its retries still run from their own queue.

## Left out

- **Discounted MRR.** Left out because the report does not count it. If it is wanted, it should be a second column
  computed the same way on the coupon's remaining invoices.
- **Usage and one-off charges.**
- **Currency conversion and a grand total.**
- **Per-plan rows in the forecast.** The report has them. They are easy to add, because movements are already per
  subscription.
- **Probabilities.** A recovery rate for failing invoices, or churn and sign-up trends. Every figure here follows from
  what is stored today under the stated assumptions.
- **A server-side cache.** At under a second for 5000 subscriptions, a dashboard can ask when it needs to.
