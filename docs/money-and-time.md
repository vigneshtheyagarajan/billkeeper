# Money, rounding and time

## Money

- Amounts are integers in the currency's minor unit. JPY has no minor unit; KWD and BHD have three decimals.
- Division uses BigInt with an explicit rounding mode (`half_up` by default), so results never depend on float behavior.
- Splitting a total across lines uses the largest remainder method: shares add up to the total exactly. This holds
  for negative totals too, such as tax given back on a credit. Each share keeps the sign of `total × line / sum`.
- Percentages are stored in parts per million (`19%` is `190000`). They are given with at most four decimals
  (`"12.5"`, `"8.875"`), from 0 to 100.
- "Half-up" everywhere below means ties away from zero: 0.025 becomes 0.03, and -0.025 becomes -0.03.

## Limits on amounts

Every amount is a whole number of minor units that JavaScript holds exactly: at most 2^53 - 1 = 9007199254740991.
Anything that could go past that is refused where it enters, with a message, instead of being stored rounded. The
limits are set well below it, so that the sums on an invoice (lines, discount, tax, credit) stay exact.

| Limit | Largest accepted | Where it is checked |
| --- | --- | --- |
| Any amount, sum or balance | 9007199254740991 minor units | every arithmetic step (`money`, `sum`, `mulRatio`: products are computed in BigInt, and a result past it is refused) |
| A price in a plan | 10000000000 minor units | plans: `amount`, `unitAmount`, tier amounts, `packageAmount` |
| The price of one period | 1000000000000000 minor units | plan price × quantity, when a subscription is created or changed, now or scheduled |
| The usage of one period | 1000000000000000 minor units | each usage record is refused if the period's usage charge would pass it |
| The quantity of one usage record | 1000000000000 | `POST .../usage` |
| A subscription's quantity | 1000000 | subscriptions and scheduled changes |
| A fixed coupon's amount off | 1000000000 minor units | coupons |
| A customer's balance | 9007199254740991 minor units | balance adjustments, refunds to the balance |
| An MRR or ARR total | 9007199254740991 minor units | the MRR report and the forecast answer `409` past it; the Prometheus gauge, a float, still shows it |

The full list of every field's limit, and the error one over it, is in
[scheduled-changes.md](scheduled-changes.md#limits-of-every-field).

## Rounding, rule by rule

Each amount is rounded once, from an exact fraction, at the place named here; nothing is rounded twice. Examples
are in EUR. `test/slice10/money-and-time.test.ts` recomputes every example with the code.

| What | Rule | Example | Code |
| --- | --- | --- | --- |
| Proration (immediate change) | credit = old price × (time left / period), charge = new price × (time left / period), from milliseconds, each rounded half-up | 10.00 with a third of the period left = 3.33 | `prorate` in `src/core/proration.ts` |
| Proration tie | as above | 0.05 with half the period left = 0.03 | `prorate` |
| Proration on what was paid (scheduled change) | price × paid ratio × time left as one fraction, rounded half-up once | 10.01 × 1/2 × 1/2 = 2.50 (rounding each step would give 2.51) | `exactShare` in `src/billing/invoicing.ts` |
| Percent coupon | discount = discountable subtotal × percent, rounded half-up once | 12.5% of 9.99 = 1.25 | `discountFor` in `src/core/discounts.ts` |
| Percent coupon, per line | the discount is split over the lines by largest remainder | 1.25 over three lines of 3.33 = 0.42 + 0.42 + 0.41 | `allocate` |
| Fixed coupon | amount off, at most the discountable subtotal | 5.00 off 3.00 = 3.00 | `discountFor` |
| Exclusive tax, `per_invoice` (the default) | each rate on the taxable total, rounded half-up, then split over the lines by largest remainder | 10% on two lines of 0.05 = 0.01 | `computeTax` in `src/core/tax.ts` |
| Exclusive tax, `per_line` | each rate on each line, rounded half-up | 10% on two lines of 0.05 = 0.02 | `computeTax` |
| Inclusive tax | tax = gross - gross / (1 + rate), the division rounded half-up; inclusive rates are combined first | 19% inside 1.00 = 0.16 | `inclusiveTax` |
| Tax on a net credit | the same rules on a negative amount, so tax is given back | 10% on -0.25 = -0.03 | `computeTax` |
| Package pricing | a started package costs a whole package | 11 units in packages of 10 at 5.00 = 10.00 | `chargeFor` in `src/core/pricing.ts` |
| MRR of a yearly plan | price / 12, rounded half-up per subscription | 100.00 a year = 8.33 | `monthlyEquivalent` |
| MRR of a weekly plan | price × 52 / 12, rounded half-up per subscription | 10.00 a week = 43.33 | `monthlyEquivalent` |
| MRR of a daily plan | price × 365 / 12, rounded half-up per subscription | 1.00 a day = 30.42 | `monthlyEquivalent` |
| MRR total | the sum of the rounded per-subscription amounts; the remainder is not spread | two yearly plans of 100.00 = 16.66 | `mrrContribution` in `src/core/forecast.ts` |
| Splitting a total | largest remainder, ties to the earlier line; a negative total is split by size and negated | 1.00 over three equal lines = 0.34 + 0.33 + 0.33 | `allocate` in `src/core/money.ts` |

Two displayed values are not amounts and are rounded for display only: an invoice line's `unitAmount` (the line's
`amount`, which is exact, divided by its quantity), and the average unit price of a tiered plan (`effectiveUnitAmount`).

## Time

- All times are UTC milliseconds. Nothing depends on the server's time zone.
- A monthly subscription anchored on the 31st bills on the last day of shorter months and returns to the 31st afterwards:
  periods are computed from the anchor (`anchor + k months`), never by adding one month to the previous end.
- A trial is its own period; the first paid period starts where the trial ends and the billing anchor is that moment.

## Proration

A plan or quantity change at instant X in the paid period [S, E). Immediate changes use X = now; scheduled changes
use their `effectiveAt`, whenever the run gets to them. The fraction is `(E - X) / (E - S)` in milliseconds, so a
day in February is worth more than a day in March.

- **Same billing interval.** The period continues.
  - credit = old recurring price × fraction, and charge = new recurring price × fraction.
  - Each is rounded half-up once, and they go on their own invoice as a `proration_credit` and a
    `proration_charge` line.
  - The "recurring price" is the plan's price for the quantity (`chargeFor`), before any coupon. That invoice gets
    no coupon.
  - With `prorationBehavior: "none"` nothing is invoiced, and the new price starts at the next renewal.
  - At X = E (on the renewal date) there is nothing to prorate, and the renewal bills the new terms.
- **Different billing interval.** The subscription is re-anchored at X: a new period starts there and is invoiced in
  full.
  - credit = what was paid for the old period's subscription line (after discount) × fraction.
  - The old plan's usage so far is billed on the same invoice.
  - With `prorationBehavior: "none"` the credit is left out, but the new period is still invoiced. In 0.1.0 it was
    not invoiced at all, which gave the new period away.
  - On the renewal date of a scheduled change, the renewal itself starts the new interval, with nothing credited.
- **Totals.** Tax is computed on the net of the lines, so a net credit carries negative tax: the tax is given back.
  An invoice's total is floored at zero. A shortfall, tax included, goes to the customer's balance and is applied
  to their next invoices.

`test/billing/proration-matrix.test.ts` proves all of this end to end. It covers the 31 January and 30 January
anchors in 2024 (February has 29 days) and 2025, and a 31 March anchor (renews on 30 April). Plan, quantity,
monthly → yearly and yearly → monthly changes each run on the renewal date, the day before it and mid-period,
both scheduled and immediate. Every date in it is written out by hand, and every amount comes from a separate BigInt
implementation of these rules.

**Scheduled changes are priced on what was paid** (`basis: "paid"`). Immediate changes are priced as above
(`basis: "list"`) and keep the amounts they had in 0.1.0. Let `r` be the ratio, for the invoice that started the
current period, of its subscription line after discount to its list price (1 without a coupon). Then:
- credit = current terms' list price × `r` × fraction. Nothing is credited if that invoice was voided or written off.
- A same-interval change charges new list price × `r` × fraction: the period's discount carries over to the rest of
  it. When `r` < 1 the lines say "at this period's discount".
- An interval change's new period is invoiced with the coupon, like a renewal, and uses up one of its invoices.
- Each amount is one exact fraction, rounded half-up once.
- With `r` = 1 and one change in the period, "paid" and "list" give the same lines to the unit, descriptions included.

Worked example: 20% off a 30.00 plan, so 24.00 paid, upgraded to 60.00 halfway through.
- Scheduled: credit 12.00, charge 24.00.
- Immediate (0.1.0 rule): credit 15.00, charge 30.00.

Known limits of the immediate-change rule. They are fixed for scheduled changes and kept for immediate changes, so
that existing immediate changes bill the same amounts:
- **Coupons.** A same-interval proration credits and charges list prices. A customer whose period was discounted
  is credited more than they paid, and is charged the undiscounted price for the rest of the period. The new period
  of an interval change gets no coupon.
- **Two changes in one period.** An interval change credits the period invoice's subscription line. It ignores an
  earlier mid-period change in the same period. Example: 3 seats, +2 on 7 Feb, to yearly on 21 Feb. Immediate
  credits 7.50 (for 3 seats); scheduled credits 12.50 (for the 5 the customer has).

These are proven in `test/billing/proration-basis.test.ts`. Those tests failed before the "paid" basis existed.

Other known limits:
- **Yearly → monthly on a clamped renewal.** A yearly subscription anchored on 29 February renews on 28 February.
  Switched to monthly there, it renews on the 28th from then on.
- **Exactly simultaneous changes.** An immediate interval change at the same millisecond a period started is refused
  (`409`, "already invoiced"), because both would invoice the same period. A millisecond later it works.
  Scheduled changes cannot hit this.
- **Pause and resume in the millisecond a period began.** For example, paused at the instant of a renewal and resumed at
  once: the resume would invoice the period that was just invoiced. It is refused (`409`), and the upcoming-invoice
  preview of such a subscription says the same. Found by the randomized test; a millisecond later it works.
