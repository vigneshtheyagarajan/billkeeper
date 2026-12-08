# Reading the MRR forecast

The forecast answers one question: what will the MRR report say on the first of each of the next months, if nothing
happens except what is already known? "Already known" means renewals, trial ends, resumes, scheduled changes and
cancellations, and the dunning of invoices that are already failing. This guide reads one forecast line by line and
works every number out by hand. [mrr-forecast.md](mrr-forecast.md) has the definitions and the assumptions in full.

```bash
billkeeper forecast --months 4                                    # a table per currency
curl -H "authorization: Bearer $BILLKEEPER_API_KEY" "localhost:8080/v1/reports/mrr-forecast?months=4&currency=USD"
```

## How to read a row

- **The row's month names the instant it is true at:** 00:00 UTC on the 1st. The row `2025-06` is the MRR at
  `2025-06-01T00:00:00Z`. So something that happens during May, or at 09:00 on 1 May, shows in the `2025-06` row.
- **`opening`** is the previous row's `closing`. For the first row it is the MRR now, exactly what
  `GET /v1/reports/mrr` says.
- **`new`** is a subscription going from not counting to counting, such as a trial that converts or a subscription
  that resumes.
- **`expansion`** and **`contraction`** are a counted subscription going up or down.
- **`churn`** is a subscription leaving: canceled, unpaid after dunning, paused, or moved to a free plan.
- **The row adds up:** `opening + new + expansion + contraction + churn = closing`, always.
- **Movements are net between two rows.** A subscription that arrives and leaves in the same month moves nothing.
- **`at risk`** is the part of `closing` from past-due subscriptions. They still count, but dunning is working on them.
- **`subs`** is how many subscriptions make up `closing`.
- **MRR is the list price, as a monthly equivalent.** A yearly price is divided by 12, and each subscription is rounded
  once, half up. Coupons and tax are not in it.

## The example

`npm run example:forecast` ([examples/forecast.ts](../examples/forecast.ts)) builds this book and prints the
forecast on 25 April 2025 at 09:00 UTC:

- **Anna:** 4 seats of Team (15.00 USD per seat a month) since 1 March, moving to Business (25.00 per seat) at her
  renewal on 1 May, 09:00.
- **Ben:** the Annual plan (1,199.99 USD a year) since 1 March, cancelled for 15 June, 00:00.
- **Gus:** 1 seat of Team since 1 March. His card was declined at the 1 April renewal, and again at the retry on
  11 April. The dunning policy retries after 10 days and then 20 days, then marks the subscription unpaid, so his last
  retry is on 1 May at 09:00.
- **Cleo:** a 14-day trial with 2 seats of Team, started on 20 April. It converts on 4 May at 09:00.

<!-- output:forecast:start -->
```text
MRR report on 2025-04-25T09:00:00.000Z: {"USD":17500} from 3 subscriptions
  Annual     1 subscription(s)   10000
  Team       2 subscription(s)    7500

MRR forecast as of 2025-04-25T09:00:00.000Z, 4 months ahead (each row as of 00:00 UTC on the 1st)
assumes: new charges are paid, invoices already failing keep failing, nothing new is scheduled (docs/mrr-forecast.md)

USD: now 175.00 from 3 subscriptions
month    opening     new  expansion  contraction    churn  closing  at risk  subs
2025-05   175.00       0          0            0        0   175.00    15.00     3
2025-06   175.00  +30.00     +40.00            0   -15.00   230.00     0.00     3
2025-07   230.00       0          0            0  -100.00   130.00     0.00     2
2025-08   130.00       0          0            0        0   130.00     0.00     2
```
<!-- output:forecast:end -->

## The same numbers by hand

**Now (25 April, 09:00).** Three subscriptions count; Cleo is still trialing, so she does not.

- Anna: `4 × 15.00 = 60.00`.
- Ben: `1199.99 ÷ 12 = 100.00`, because 99.9992 rounds to 100.00.
- Gus: `1 × 15.00 = 15.00`. He is past due, and a past-due subscription still counts.

That makes `60.00 + 100.00 + 15.00 = 175.00`, from 3 subscriptions.

**Each row.** Each line below is one subscription's move between the previous row and this one. The test adds them
up per row and movement and compares the totals with the forecast.

| Row | Movement | Who | Why | Calculation | Amount |
| --- | --- | --- | --- | --- | --- |
| 2025-05 | none | everyone | nothing changes before 1 May 00:00; the renewals are at 09:00 | `175.00 = 175.00` | 0.00 |
| 2025-06 | new | Cleo | the trial converts on 4 May | `2 × 15.00 = 30.00` | 30.00 |
| 2025-06 | expansion | Anna | Team to Business at the 1 May renewal | `4 × 25.00 − 4 × 15.00 = 40.00` | 40.00 |
| 2025-06 | churn | Gus | the last retry fails on 1 May and dunning marks him unpaid | `0 − 15.00 = −15.00` | −15.00 |
| 2025-07 | churn | Ben | canceled on 15 June | `0 − 100.00 = −100.00` | −100.00 |
| 2025-08 | none | everyone | nothing is scheduled after June | `130.00 = 130.00` | 0.00 |

The closing MRR of each row:

- 2025-05: `175.00 + 0.00 = 175.00`, with at risk `15.00` (Gus, still past due at 00:00 on 1 May) and 3 subscriptions.
- 2025-06: `175.00 + 30.00 + 40.00 − 15.00 = 230.00`, with at risk 0.00 and 3 subscriptions (Anna, Ben, Cleo).
- 2025-07: `230.00 − 100.00 = 130.00`, with 2 subscriptions.
- 2025-08: `130.00 + 0.00 = 130.00`.

## What the example shows

- **The instant matters.** Anna's upgrade and Gus's last retry both happen on 1 May, but at 09:00. The `2025-05` row
  is taken at 00:00, so they show in `2025-06`.
- **At risk is a warning, not a movement.** Gus counted in full while past due, and showed as at risk. He only
  churned when dunning gave up. The forecast assumes invoices already failing keep failing; if he pays, the real MRR
  will be 15.00 higher from June.
- **Charges are assumed to succeed.** Anna's renewal invoice and Cleo's first invoice are assumed paid. The forecast
  does not guess at future declines.
- **Rounding happens once per subscription and is not spread over the months.** Ben's 1,199.99 a year is 100.00 in
  every row, so twelve rows add up to `12 × 100.00 = 1200.00`. That is what the MRR report says each month, and the forecast matches
  it, not the yearly price.
