# Money, rounding and time

## Money

- Amounts are integers in the currency's minor unit. JPY has no minor unit; KWD and BHD have three decimals.
- Division uses BigInt with an explicit rounding mode (`half_up` by default), so results never depend on float behavior.
- Splitting a total across lines uses the largest remainder method: shares add up to the total exactly.
- Percentages are stored in parts per million (`19%` is `190000`).

## Time

- All times are UTC milliseconds. Nothing depends on the server's time zone.
- A monthly subscription anchored on the 31st bills on the last day of shorter months and returns to the 31st afterwards:
  periods are computed from the anchor (`anchor + k months`), never by adding one month to the previous end.
- Proration is by milliseconds: credit = paid amount x remaining time / period length.
- A trial is its own period; the first paid period starts where the trial ends and the billing anchor is that moment.
