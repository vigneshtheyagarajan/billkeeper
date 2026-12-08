# Testing Billkeeper

This is the plan for Billkeeper's regression suite and the record of what it has found. The suite pins the rules in
the README, `docs/*.md` and the doc comments in `src/`, so a change that breaks one of them fails CI.

```bash
npm test                                  # the whole suite (also run by CI after `npm run typecheck`)
npx vitest run test/core/money.test.ts    # one file
FC_SEED=random FC_RUNS=5000 npm test      # explore new random cases (do this before a release, or after touching src/core)
FC_SEED=1234567 npx vitest run <file>     # replay a property failure with the seed fast-check printed
BILLKEEPER_TEST_TZ=America/St_Johns npm test   # run in another time zone (UTC is refused on purpose)
npm run test -- --coverage                # V8 coverage of src/ (a text table; code in child processes is not counted)
```

## Status

| Slice | Scope | State |
| --- | --- | --- |
| 1 | Harness, helpers, `core/money`, `core/time`, `core/pricing` (examples and properties) | done |
| 2a | `core/proration`, `core/discounts`, `core/tax`, `core/usage`, `core/customer`, `core/dunning` | done |
| 2b | `core/currencies`, `core/plans`, `core/invoice`, `core/subscription`, `core/events`, `core/webhooks`, `core/render`, `core/payments`, plus `src/util` (clock, errors, ids, log, validate) and `src/config.ts` | done |
| 3 | `src/storage`, `src/gateway`, the reusable gateway contract suite, idempotency keys over HTTP (the API half of it) | done |
| 4 | `src/billing` engine flows: lifecycle, invoicing, collection, dunning, refunds, races, events; S1-S4 settled; a randomized engine test | done |
| 4b | Collection and webhooks: collection, two runners, refunds, credit, webhook endpoints over the API, the dispatcher, the private-address check, signatures, dead deliveries, secrets, the randomized test with collection and delivery. Files end in `.s6.test.ts` (the sixth request). | done |
| 5 | `src/billing` read side: reports, report ranges, integrity, statements, search, catalog, metrics, webhooks against reports, Q1-Q3 settled, a randomized read-side test. Files are `test/s7/*.s7.test.ts` (the seventh request). Churn, per-month, tax-by-rate and usage reports do not exist in `src`. | done (154 tests, BUG-37 to BUG-47) |
| 6 | `src/api` (every route eight ways, idempotency, error shapes, lists, OpenAPI, webhooks, metrics, hostile input, 50 at once), `src/cli` (every command, and against the API), the demo (twice, and every number against its database). Files are `test/s8/*.s8.test.ts` (the eighth request). A check of `src/index.ts` exports is still to do (coverage: request 12). | done (829 tests, BUG-48 to BUG-58) |
| 7 | Bug fixes (request 9, the first to change `src/`): BUG-6, 14, 19, 20, 32, 37 to 43, 48. Tests in `test/s9/*.s9.test.ts`; every fixed bug's `it.fails` is now a normal test. | done |
| 8 | Bug fixes (request 10): 41 bugs, every one left from requests 1-8 except BUG-44 to BUG-47 and part of BUG-51. Tests in `test/s10/*.s10.test.ts` (175); 59 `it.fails` markers (81 at run time) are now normal tests. | done (deferred: see below) |
| 9 | Final checks, part 1 (request 11): three hand mutations, the calendar facts end to end, no real DNS (stubbed in `test/setup.ts`), waits turned into events, `expect.hasAssertions()` for every test, a shuffled run. Tests in `test/s11/`. | done |
| 10 | Final run (request 12): `npm install`, `typecheck`, `build`, `npm test` (110 files, 3033 tests, 63 s), coverage (`@vitest/coverage-v8` added): 98.5% of statements, 96.1% of branches. | done |

## Layout and conventions

```text
test/
  setup.ts                     fast-check, the time-zone guard, the DNS stub, expect.hasAssertions() for every test
  harness.test.ts              tests of the helpers themselves
  helpers/
    engine.ts                  useBilling()/makeBilling(): a ready-to-use engine
    gateway.ts                 ControlledGateway (hold a charge "in flight"), DelayedGateway (network latency)
    gatewayContract.ts         paymentGatewayContract(): the reusable PaymentGateway contract suite
    books.ts                   expectBooksBalance(): an accountant's reconciliation run after every engine flow
    engineOps.ts               the random engine steps shared by both randomized engine tests
    sequentialIds.ts           sequential ids for the randomized tests (a seed then replays exactly)
    api.ts                     serveApi(): a real API server on a loopback port, and a client
    fixtures.ts                utc(), ymd(), builders for every stored entity
    arbitraries.ts             fast-check generators
    oracles.ts                 independent reference implementations
    files.ts                   useTempDir(): a temporary directory removed when the test ends
    processes.ts               runWorker()/runJsonWorker(): run a TypeScript worker in its own Node process
    workers/                   the worker scripts (sequence numbers, racing writers, billing writer, open churn)
  s7/                          request 7 (the read side): *.s7.test.ts, and helpers.s7.ts (recounts from raw rows)
  s8/                          request 8 (API, CLI, demo): *.s8.test.ts, helpers *.s8.ts, demo.expected.txt
  s9/  s10/                    requests 9 and 10 (bug fixes): *.s9/*.s10.test.ts, process helpers and workers/
  s11/                         request 11 (final checks): *.s11.test.ts
  core/  util/  storage/  gateway/  billing/  api/  cli/   mirrors src/
```

- `<module>.test.ts` holds worked examples: one `it` per documented rule, with the numbers written out so a reviewer can
  check them by hand. `<module>.property.test.ts` holds the randomized version of the same rules.
- Tests import from `src/` directly, by relative path, the way the source files import each other.
- Assertions check error classes and `code`s (`ValidationError`, `validation_failed`), not message wording, except where
  the text is the product (invoice rendering, descriptions, CSV, CLI output).
- Every test builds its own state. Nothing is shared between tests except immutable fixtures.
- Test names state the rule ("bills a 31st anchor on the last day of shorter months"), not the function call.

## How the tests are set up

### Clock

- Engine tests use `ManualClock` through `useBilling()`. The default start is `2026-01-15T09:30:00Z`, mid-month and
  mid-morning, so month ends and midnights appear only when a test puts them there. `t.at(iso)`, `t.advance(ms)` and
  `t.advanceDays(n)` move it. Nothing in the suite sleeps or waits on real time.
- `utc("…Z")` and `ymd(y, m, d)` build instants. Both refuse impossible dates and zone-less strings, so a typo in a test
  cannot silently shift a date.
- The suite runs in `Pacific/Chatham` (UTC+12:45/+13:45, with daylight saving). At 20:00 UTC on 31 January it is already
  1 February there, so any `getDate()` where `getUTCDate()` was meant shows up as a wrong day. `test/setup.ts` refuses to
  start in UTC. `BILLKEEPER_TEST_TZ` picks another zone.
- Pure time functions are also run under two different fake system times (`vi.useFakeTimers`) to prove they never
  read the system clock. Slice 4 does the same for `Billing` methods: with a `ManualClock`, their results must not
  change when the system time does.

### Gateway

- `FakeGateway` (shipped in `src/gateway/fake.ts`) is the default. It is scripted per customer (`decline`,
  `failNext`, `throwNext`, `accept`) and idempotent by key. Its `charges` and `refunds` arrays are the audit trail
  tests assert on, e.g. "exactly one charge for this invoice".
- `ControlledGateway` (test helper) wraps a `FakeGateway`. `holdNextCharge()` returns a handle: `await held.reached`
  to know the engine is mid-charge, change the database, then `held.release()` or `held.fail()`. This reproduces the
  "invoice changed while the charge was in flight" and "process died after the gateway answered" cases from
  `docs/architecture.md` deterministically, without threads or timers.
- `DelayedGateway` (test helper) answers every call after a fixed or random delay, like a gateway over a network.
- `paymentGatewayContract(name, setup)` (test helper) is the contract every `PaymentGateway` must meet. It runs against
  `FakeGateway`, `FakeGateway` behind random latency, and `ControlledGateway`; see "Plugging in a real gateway" below.
- No test ever reaches a real payment provider or the network.

### Database

- Every engine test gets its own in-memory SQLite database (`Store.open(":memory:")`), all migrations applied, closed
  when the test ends (`onTestFinished`). Tests never share one, so they run in any order and in parallel files.
- File-backed databases (reopening, migrations on a file, `VACUUM INTO` backups, contention) live under a fresh
  `useTempDir()` directory, removed afterwards.
- `node:sqlite` is synchronous, so two handles in one process only take turns. Real contention needs processes:
  `runJsonWorker(script, args)` runs `node --import tsx test/helpers/workers/<script>` and parses its JSON (gap-free
  numbering, racing writers, backups and opening under load); requests 9 and 10 add runners, servers, dispatchers and
  refunds in `test/s9/workers/` and `test/s10/workers/`.
- The integrity checker and corruption paths get broken rows through `store.db.run(...)`, the only place tests bypass
  the engine.

### Shared helpers

- `useBilling(opts)` returns `{ billing, store, gateway, clock, ctx }` plus shortcuts: `plan(body)` and `customer(body)`
  go through the real validators with defaults (USD, monthly, flat 10.00; unique emails); `subscribe({ customer, plan,
  body })` creates what is missing; `run()` fails the test if any subscription errored; `events(type)`,
  `eventTypes()`; `expectHealthy()` fails on any `verifyIntegrity()` finding. Engine scenarios end with it.
- `fixtures.ts` builds plain values for pure tests; prices go through `validatePricing`, so a fixture is never
  something the engine would refuse.
- Property tests use fast-check. Generators (`arbitraries.ts`) over-sample where bugs live: `.5` ties, zero and equal
  weights, month ends and leap days, 1901-2399 (the century rules), both ends of the safe-integer range. Oracles
  (`oracles.ts`) are written a different way from the code: rational comparisons instead of remainders, a calendar
  that flips months one at a time without `Date`. The oracle is tested too (`civilToMs` vs `Date.UTC`).
- fast-check runs 300 cases per property with a fixed seed, so a red build is red everywhere. `FC_SEED=random` and
  `FC_RUNS` widen the search (part of finishing each slice: in slice 2a it found BUG-8 and a wrong test), and a
  failure prints its seed and shrunk counterexample. Use `FC_RUNS` of 1000 or more with a random seed: below that,
  the read-side randomized test runs 6 sequences per part, too few for its coverage check on most seeds.

### Checking that tests can fail

A test that cannot fail is worse than none. For every slice, each new file is run against deliberate mutations of the
code it pins (flip a rounding tie, drop a clamp, make a bound exclusive, read local time instead of UTC), and at least
one test must turn red for each mutation. The mutations are applied by hand and reverted. For slice 1:

| Module | Mutations tried | Caught |
| --- | --- | --- |
| `core/money.ts` | half-even parity flipped; allocation ties to the later index; half-up ties toward zero; wrong zero padding in `formatAmount`; allocation drops a unit | 5 / 5 |
| `core/time.ts` | no month-end clamp; anchor day ignored; no 400-year leap rule; `startOfUtcDay` wrong before 1970; period end inclusive; remaining fraction not clamped; `completedMonths` off by one; `getDate()` instead of `getUTCDate()` | 8 / 8 |
| `core/pricing.ts` | graduated drops band flat fee; graduated limit exclusive; volume limit exclusive; volume flat fee at zero units; package rounds down; allowance ignored; weeks-per-month wrong; average truncated | 8 / 8 |
| `core/proration.ts` | credit truncated instead of half-up; net sign flipped; the wrong behaviour zeroed; local dates in descriptions | 4 / 4 |
| `core/discounts.ts` | credit lines eligible; minimum subtotal exclusive; still valid at the expiry instant; consume past exhaustion; code not upper-cased; one redemption over the limit | 6 / 6 |
| `core/tax.ts` | reverse charge inside one country; region does not override; per_line ignored; inclusive rates not combined; exempt lines taxed; inclusive tax taken as a percent of gross | 6 / 6 |
| `core/usage.ts` | window end inclusive; `last` tie-break reversed; unsafe sums allowed | 3 / 3 |
| `core/customer.ts` | email case kept; spaces kept in tax ids; balance patchable | 3 / 3 |
| `core/dunning.ts` | delay index off by one; stolen card retried; sub-minute delays allowed; hard failures retried | 4 / 4 |
| `core/currencies.ts` | list unsorted; case-sensitive lookup | 2 / 2 |
| `core/plans.ts` | equal tier limits allowed; closed last tier allowed; package size limit raised; price patchable | 4 / 4 |
| `core/invoice.ts` | proration credits discountable by default; negative credit applied; `amountDue` unchecked; shortfall unchecked; void with payments; overdue on the due date; renumbering; credit-settled invoice left open; inclusive tax added on top | 9 / 9 (see note) |
| `core/subscription.ts` | unpaid may pause; renewal counted from the previous end (drift); payment does not reactivate unpaid; trial end ignores a scheduled cancel; resume keeps the old anchor; past-due renewed; resume allowed at the pause instant; trial re-anchored on plan change; version jumps by 2; immediate cancel by default | 10 / 10 |
| `core/events.ts` | family pattern without the dot | 1 / 1 |
| `core/webhooks.ts` | tolerance exclusive; future timestamps accepted; milliseconds signed instead of seconds; no length check before `timingSafeEqual`; user name allowed in URLs; any `x.*` family accepted; backoff off by one; secret over-revealed | 8 / 8 |
| `core/render.ts` | `'` not escaped; customer name unescaped; `@` formulas allowed; quotes not doubled; text ignores payments | 5 / 5 |
| `core/payments.ts` | failed payment refundable; one unit of over-refund | 2 / 2 |
| `util/ids.ts` | half the alphabet; any length accepted | 2 / 2 |
| `util/validate.ts` | blank strings accepted; integer bound exclusive; 21 metadata entries; zone optional; unsafe epoch ms; email without a dot | 6 / 6 |
| `util/clock.ts` | going backwards allowed; default start from the system clock | 2 / 2 |
| `util/errors.ts` | StateError status 400; undefined details serialized | 2 / 2 |
| `util/log.ts` | depth limit raised; card numbers logged; minimum level dropped; one level below the minimum leaks | 4 / 4 (see note) |
| `config.ts` | port 0 allowed; any value allows private webhook hosts; a default API key | 3 / 3 |
| `storage/db.ts` | inner failure not rolled back; outer failure committed; deferred `BEGIN`; no busy timeout; migration step outside a transaction; last migration re-run; foreign keys pragma removed | 6 / 7 (see note) |
| `storage/store.ts` | customer index columns frozen; email case kept in the key; deleted customers returned by `require`; extra empty page; cursor one row early; stale writes accepted; past-due subscriptions due; invoice status column frozen; void invoice found for a period; retried invoices look unattempted; usage window end inclusive; balance below zero; balance change not atomic; deliveries out of event order; webhook delete keeps deliveries; idempotent answer overwritten; drafts in the period listing; sequences allowed outside a transaction | 18 / 18 (see note) |
| `storage/backup.ts` | allowed inside a transaction; only `../` refused; snapshot misses a table | 3 / 3 |
| `gateway/fake.ts` | charges not idempotent; refunds not idempotent; refunds not cumulative; refused refunds counted; declined charges refundable; decline before scripted failures; accept keeps queued failures; throws forever; declines counted as charged | 9 / 9 |
| contract suite alone (only `contract.test.ts` run) | charges not idempotent; refunds not idempotent; refunds not cumulative; declined charges refundable; one reference for every charge | 5 / 5 |
| `billing/invoicing.ts` | credit used without a ledger entry; coupon never used up; numbering never restarts | 3 / 3 |
| `billing/engine.ts` | renewal forgets usage; run never collects; cancel credit not booked; `always_invoice` not collected; preview ignores most usage; late usage accepted | 6 / 6 |
| `billing/collect.ts` | never past due; no reactivation; one key for every attempt; stale payment lost; final actions swapped; reactivated with invoices still open | 6 / 6 (see note) |
| randomized engine test alone | credit used without a ledger entry; preview ignores most usage; successful payments not recorded; refund to balance not booked; cancel credit not booked | 5 / 5 (see note) |
| `billing/dispatcher.ts` (slice 4b) | 3xx counted as delivered; redirects followed; backoff one step ahead; sends to disabled endpoints; private check skipped; stale signature timestamp; timeout never fires | 7 / 7 |
| `storage/store.ts`, `billing/context.ts` (slice 4b) | deliveries by id instead of event order; deliveries queued for disabled endpoints | 2 / 2 |
| `billing/collect.ts`, `api/routes.ts` (slice 4b) | retries before new invoices; a timeout counted as an attempt; secrets listed in full | 3 / 3 |
| `billing/reports.ts` (slice 5 / request 7) | MRR drops past due; ARR off by one; by-plan order reversed; uncollectible left out instead of void; inclusive tax dropped; credit counted as collected; aging limit exclusive; aging rounds days up; aging by total instead of amount due; MRR reads only the first page | 10 / 10 |
| `storage/store.ts` `listInvoicesBetween` | `to` inclusive | 1 / 1 |
| `billing/statements.ts` | void kept; credit used dropped; failed payments shown; same-instant order reversed; `from` exclusive; `to` inclusive; credit balance 0; invoice time shifted | 8 / 8 |
| `billing/search.ts` | `from` exclusive; `maxTotal` exclusive; overdue at the due instant; uncollectible counted overdue; tie order reversed; status ignored with a customer; tax id as substring; 1-character text; no trim; name case-sensitive | 10 / 10 |
| `billing/catalog.ts` | same name imported; redemption count kept; no transaction; no plan events; export drops retired rates; import reactivates rates | 6 / 6 (see note) |
| `billing/metrics.ts` | empty family omitted; newline not escaped; no final newline; retry due 1 ms early; counter typed gauge; awaiting shows retries; deliveries due 1 ms late; subscriptions due 1 ms late | 8 / 8 (see note) |
| `billing/integrity.ts` | negative check off by one; format warning as error; a gap of one allowed; void counted as duplicate; warnings make `ok` false; over-refund slack; failed payments not counted | 7 / 7 (see note) |
| read-side randomized test alone; dispatch test alone | (random) MRR drops past due; credit used dropped; credit counted as collected; tie order; aging by total; retry due 1 ms early; subscriptions due 1 ms late; (dispatch) MRR drops past due; uncollectible left out; `created` time shifted | 7 / 10 (see note) |
| `api/server.ts`, `api/http.ts` (slice 6 / request 8) | 405 turned into 404; idempotency hash without the path; replay header renamed; content type not checked; content type required without a body; declared and streamed body limits exclusive; bearer case-sensitive; one over the maximum limit accepted | 9 / 9 (see note) |
| `api/routes.ts`, `api/openapi.ts` | webhook list unmasked; no Idempotency-Key parameter; BUG-20 fixed (68 shape tests flip, as they must) | 3 / 3 |
| `cli/index.ts` | no command exits 0; table spacing; `verify` exits 1; `revenue` defaults to 30 days | 4 / 4 |
| the 13 fixes (request 9), each undone on its own | BUG-6: 26 red; BUG-14: 10; BUG-19: 3; BUG-20: 78; BUG-32: 2; BUG-37: 19; BUG-38: 4; BUG-39: 9; BUG-40: 6; BUG-41: 6; BUG-42: 3; BUG-43: 20; BUG-48: 42 | 13 / 13 |
| the 41 fixes (request 10), each undone on its own | BUG-1: 4; BUG-2: 6; BUG-3: 32; BUG-4: 20; BUG-5: 3; BUG-7: 3; BUG-8: 2; BUG-9: 6; BUG-10: 5; BUG-11: 3; BUG-12: 4; BUG-13: 4; BUG-15: 2; BUG-16: 4; BUG-17: 20; BUG-18: 4; BUG-21: 3; BUG-22: 5; BUG-23: 5; BUG-24: 6; BUG-25: 2; BUG-26: 4; BUG-27: 2; BUG-28: 3; BUG-29: 2; BUG-30: 4; BUG-31: 4; BUG-33: 3; BUG-34: 7; BUG-35: 13; BUG-36: 6; BUG-49: 4; BUG-50: 3; BUG-51: 11; BUG-52: 5; BUG-53: 5; BUG-54: 3; BUG-55: 4; BUG-56: 3; BUG-57: 5; BUG-58: 2 | 41 / 41 |
| request 11, asked for | `divRound` half-up ties toward zero: 10 red; `boundary` months from the previous end instead of the anchor: 9 red (one engine test in `billing-dates.s11`); `Db.tx` without its rollbacks: 5 red | 3 / 3 |

Notes (survivors, and what was added to catch them):
- 2b: positive proration credits joined the invoice property; a log mutation equivalent on levels 10-40 was replaced.
- 3: removing `PRAGMA foreign_keys = ON` is equivalent (`node:sqlite` turns them on); a trigger now makes a customer
  update fail after its ledger row, to catch a non-atomic balance change.
- 4: a failed renewal plus an unpaid proration invoice now catches early reactivation; `expectBooksBalance` checks
  causes both ways. "Void keeps granted credit" cannot happen (such an invoice has total 0 and is paid).
- 4b: a coverage assertion keeps the randomized test reaching deliveries and collections; ids are sequential (D34).
- 5: a redeemed coupon, a retired rate, minimal damages (-1, N -> N + 1), a voided period with a replacement, and a
  paying customer per currency were added. The read-side randomized test alone misses "aging by total" and the two
  "1 ms" mutants; worked examples (one at the exact instant) catch them.
- 6: the idempotency test sends the very same bytes to another route. Storing only 2xx answers is equivalent (handlers
  return only 200 and 201; errors are thrown).

The other direction is checked too: before request 9, the suggested fixes for BUG-6, BUG-4 and BUG-5 turned exactly
their `it.fails` red on a scratch copy. In requests 9 and 10 every real fix was checked both ways (markers flip; undo =
red).

## Rules to pin, module by module

"Pin" means a test fails if the rule stops holding. Sources are the README, `docs/`, and doc comments in `src/`.

### src/core (pure; no I/O, no clock; slices 1, 2a and 2b, all done)

**money.ts**: 37 currencies with ISO 4217 exponents (JPY, KRW, CLP... 0 decimals; KWD, BHD, OMR, JOD, TND 3), codes
case-sensitive. `divRound` implements all seven modes for any BigInt (divisor > 0). `Money` is a safe integer in a
supported currency; currencies never mix; results outside the safe range throw; `negate` never yields `-0`;
`sum`/`sumAmounts` are exact even past the limit on the way. `mulRatio`/`percentOf` round once (half-up, ties away
from zero); percentages are ppm ("19%" = 190000), at most 4 decimals, 0 to 100; float noise is refused. `allocate`
(largest remainder): exact parts, each its quota rounded down or up, extra units to the largest remainders (earlier
index first), zero weights get 0, negative totals mirror, heavier never gets less, common factors change nothing.
`formatAmount`/`parseAmount` round-trip every safe amount in every currency. `shareOf` (mixed signs: BUG-1, fixed).

**time.ts**: UTC only, never the system clock. Intervals: day 1-365, week 1-52, month 1-36, year 1-5, whole numbers.
Gregorian leap years. The month-end rule: boundary k = anchor + k × interval, the anchor day clamped to the month and
the time of day kept (a 31st anchor gives Feb 28/29, then Mar 31; a Feb 29 yearly anchor gives Feb 28 in common
years; never "previous end + 1 month"). Periods are half-open, strictly increasing, and tile time. `remainingFraction`
is in milliseconds, clamped to `[0, whole]`; `completedMonths` is the largest m with from + m months ≤ to (D4).

**pricing.ts**: flat ignores quantity (D1); per_unit is linear; graduated is the unit-by-unit sum with each band's flat
fee once, limits inclusive, never cheaper for more; volume prices every unit at the whole quantity's band plus its flat
fee, 0 units cost 0, and may be cheaper for more (D3); package rounds up. Steps add up to the amount, never with a zero
quantity; unsafe totals throw. Usage bills units above `includedUnits`, tiers counted from the allowance's end (D2).
`monthlyEquivalent`: month /count, year /12, week ×52/12, day ×365/12, each rounded half-up once.

**currencies.ts**: exactly the 37 codes, sorted, matching exponents; names and symbols fall back to the code;
`currencyInfo` is case-insensitive and undefined for unknown codes.

**plans.ts**: 1 to 50 tiers with strictly increasing whole limits and an open last tier; amounts 0 to 1e10; package
size 1 to 1e6; usage prices cannot be flat; meters match `^[a-z][a-z0-9_.-]{0,59}$`; aggregation defaults to `sum`;
included units 0 to 1e9; currency three supported upper-case letters; interval count defaults to 1; `trialDays` 0 to
365; `parsePlanPatch` accepts only `name`, `active`, `metadata`. Property: well-formed tier lists pass, closed ones fail.

**proration.ts**: credit and charge each rounded once (half-up) from the millisecond fraction; `none` gives zeros;
`net = charge - credit`; everything credited at or before the start, nothing at or after the end; the same plan nets to
0; `unusedCredit` matches; `shortDate` is UTC "12 Mar 2026".

**discounts.ts**: codes trimmed, upper-cased, 3 to 32 of `A-Z 0-9 _ -`; percent above 0 and at most 100; fixed 1 to
1e9 in a supported currency; repeating 1 to 120 invoices. `checkRedeemable` names the reason (inactive, expired at
`now >= expiresAt`, max redemptions, plan, currency). Redemptions: once 1, repeating N, forever null; `consume` stops.
`discountFor`: only positive discountable lines count; the minimum subtotal applies; percent rounded once over the
base; fixed capped at the base; per-line shares add up exactly and never exceed a line.

**tax.ts**: a country is two letters or `*`, a region needs a country. Reverse charge needs a business buyer, a tax id,
another country and both countries listed. `selectRates`: active only; country beats `*`, region beats country-wide
for the same name; sorted and independent of input order two rates with one name and place: the newest wins (BUG-7, fixed).
`computeTax`: exempt and zero lines get 0; `per_invoice` rounds each rate once and splits with `allocateSigned`,
`per_line` rounds each line, and they differ by at most ⌊(n+1)/2⌋ per rate; negative totals get negative tax (both
roundings since the BUG-6 fix); inclusive rates are combined before extraction; line taxes add up to the totals.
`allocateSigned`: exact with negative weights, also for a negative sum (BUG-6, fixed), each part ⌊quota⌋ or +1. `inclusiveTax`:
gross = net + tax, within one unit of net × rate.

**invoice.ts**: `buildInvoice` follows the five steps of `docs/architecture.md` and satisfies `assertInvariants` for
any generated input (property); each broken identity is rejected. Reverse charge means no tax; credit applied is at
most the total; a negative raw total becomes `balanceCredited`; fully settled means `paid` at creation; `couponId`
only with a discount. Payments are positive, never above the amount due, `paid` only when fully paid; void invoices
cannot be paid; only open or draft invoices without payments can be voided. `isOverdue` is strict; numbers are
`PREFIX-YYYY-000001`; `finalize` is idempotent. Only subscription and usage lines are discounted by default
(BUG-11, fixed). Properties: any single changed total is detected; any sequence of partial payments ends `paid`.

**subscription.ts**: all 36 transition pairs against `ALLOWED`; quantity 1 to 1e6; inactive plans refused. A trial is
`trialing` anchored at its end with no invoice; otherwise `active`, anchored now, first period invoiced. `dueAt` per
status; renewal on the anchor; cancel at period end ends exactly there; `markPastDue` idempotent; pause refuses a past
`resumesAt`; resume re-anchors and gives no trial time back; (un)scheduling a cancellation is idempotent; `cancelNow`
clears `resumesAt`. Plan changes keep the period on the same interval, re-anchor on another, never for a trial, and
refuse a currency change. `atPeriodEnd` defaults to true; `creditUnused` only for immediate cancellation. All 12 × 6
function-by-status outcomes are listed; `reactivate` matches its comment since the BUG-13 fix. Property: random walks make
only allowed transitions, one version step per change, and renewal chains stay on the anchor's schedule.

**usage.ts**: a key of `A-Za-z0-9._:-` is required; quantity 0 to 1e12; half-open windows; exact `sum` that throws
when unsafe; `max` is the peak; `last` is the latest, ties by createdAt then id (property); `summarize` by meter.
**dunning.ts**: retries after 1, 3, 5 and 7 days, then mark unpaid; at most 12 retries of 1 minute to 90 days,
fractional days allowed; hard codes give up at once; soft failures retry at `failedAt + delay[attempt - 1]`;
`scheduleFrom` is cumulative. **payments.ts**: only succeeded payments are refundable; refunds are positive and never
above what is left (property); credit notes are `CN-YYYY-000001`; `toBalance` must be a boolean (BUG-9, fixed).
**customer.ts**: email trimmed, lower-cased, validated; country two letters, region upper-cased; spaces stripped from
tax ids; patches take only allowed keys and `null` clears. **events.ts**: the type list; `matchesPattern` for `*`,
exact types and `family.*` (`invoice.*` matches neither `invoices.x` nor `invoice`).

**webhooks.ts**: http(s) URLs without credentials; events default to `["*"]`, de-duplicated, unknown ones refused.
Signatures round-trip; a tampered body, secret, time or signature fails; ±5 minutes; malformed headers return false
and never throw; checked against an independent HMAC (properties). Backoff 1m, 5m, 30m, 2h, 6h, 24h, then dead (7
attempts). `maskSecret` shows at most 10 characters.

**render.ts**: the text invoice shows seller, number, status, UTC dates, customer and tax id, period, lines and
discounts, subtotal, discount, each tax line (`ppmToPercent`, "(included)"), the reverse-charge note, total, credit
applied, credit to the balance and amount due, right-aligned. HTML shows the same totals but not the reverse-charge
note, the tax id and the balance credit (BUG-10, fixed), and escapes every value (property against an independent escaper).
CSV: a header, a row per line, every field quoted and quotes doubled, `= + - @ TAB CR` prefixed with `'` (which breaks
negative amounts, BUG-5), and a round trip through an independent RFC 4180 parser.

### src/util (slice 2b, done)

- **clock.ts**: `ManualClock` defaults to 2026-01-01, parses ISO strings, refuses invalid times, `advance` refuses
  negative or non-finite values, and `set` may move backwards; it never moves on its own; the constants. Zone-less
  strings are read as UTC (BUG-12, fixed).
- **errors.ts**: each class has its code and HTTP status, `name` is the class name, and `toJSON` omits `details` when
  they are undefined; `isBillingError`.
- **ids.ts**: ids are `prefix_` plus 16 Crockford characters; `isIdOf` checks the prefix, length and alphabet; no collisions
  in a large sample.
- **log.ts**: `redact` hides `secret`, `token`, `password`, `authorization`, `api key` and `card` keys at any depth up to 6,
  inside arrays too; `jsonLogger` filters by level and writes one JSON object per line with an ISO time; `silentLogger`.
- **validate.ts**: an accept/reject table for every reader, and error messages that name the field.
  - `parseTimestamp` requires a zone and refuses impossible dates (BUG-4, fixed; pinned at the source by four examples
    and a property).
  - Property: every real date and time from 1970 to 2399, in UTC and at any offset from -14:00 to +14:00, is read
    correctly.
  - Metadata limits. `isEmail`.

### src/storage

Slice 3 is done; everything below is pinned unless a bug is named.

- **db.ts** (`db.test.ts`):
  - In memory and on disk: every migration applied, foreign keys on, WAL on disk. A file keeps its data across handles;
    every memory database is private. Integers are exact up to the safe limit; a statement is reused for the same SQL.
  - `tx` commits and returns the callback's value, or rolls back everything and rethrows; it takes the write lock up
    front. Nested calls are savepoints: an inner failure rolls back alone, an outer failure rolls back finished inner
    steps, deep nesting unwinds only the failing levels, and savepoint names never clash across 50 transactions.
  - Two handles on one file: the second writer waits for the 5 s busy timeout, fails with "database is locked", and
    works once the first commits. A reader sees only committed data. An async callback is refused (BUG-18, fixed).
- **migrations** (`migrations.test.ts` with the real list; `migrations.mocked.test.ts` with a scripted list through
  `vi.mock`): the list is numbered 1, 2, 3; a fresh database gets every table and index, and each step is recorded;
  opening twice changes nothing, not even `applied_at`; a database one or two steps behind is brought up to date with
  its data and history; steps run in order; a step that fails halfway rolls back completely (its first statement
  too), the steps before it stay, and a corrected step is applied on the next open. Unique live email, one invoice per
  period unless void, and `balance_after >= 0` are enforced by the database. A newer database opens silently (Q4).
- **concurrency** (`concurrency.test.ts`, `sequences.test.ts`, worker processes): two handles racing on a subscription
  (the slower write is refused, a fresh read succeeds); four processes racing 480 optimistic updates (successes plus
  conflicts equal attempts, no update lost); four processes taking 600 invoice numbers (unique, gap-free); opening
  while other processes open and close no longer fails (BUG-19, fixed).
- **store.ts** (`store.test.ts`, `store.property.test.ts`):
  - Every entity round-trips unchanged: unicode of every kind (emoji, RTL, combining marks, NUL, lone surrogates,
    BOM), 1,000,000-character text, empty arrays and objects, integers at both safe limits. Properties: any JSON-shaped
    metadata, names and event data come back exactly; indexed columns agree with the document after any writes.
  - A changed coupon code moves its index (BUG-15, fixed), and lone-surrogate emails are kept apart (BUG-16, fixed). A duplicate
    email or coupon code raises `ConflictError`; email lookup is case-insensitive.
  - Pagination never skips or repeats, for customers (deleted ones skipped), invoices and subscriptions, with and
    without a status filter (property). Orders: customers, subscriptions, invoices, tax rates and webhooks by id;
    plans, coupons and a customer's invoices by creation time; due subscriptions by due time; due deliveries by event;
    usage by time, then id.
  - `updateSubscription` needs the version to go up by exactly one (stale writes raise `ConflictError`); `due_at` for
    each status (past_due only when a cancellation is scheduled); invoicing a period twice raises `ConflictError` and
    voiding frees the period; `unattemptedInvoices`, `invoicesDueForRetry`; usage idempotent by key, windows half-open.
  - The balance ledger never goes negative, the balance equals the last entry, a failed transaction leaves no entry,
    and balance changes are atomic alone and inside a caller's transaction. Event `seq` strictly increases. One
    delivery per (webhook, event), due deliveries in event order, deleting a webhook removes its deliveries. Settings
    have defaults.
  - `nextSequence` works only inside a transaction and stays gap-free when a transaction or only the inner step rolls
    back (property); numbers are per name; invoice numbers restart each UTC year, stay gap-free when `issue` fails
    after taking a number, and continue the year's count when the prefix changes (D19).
  - Idempotency keys are insert-or-ignore; `purgeIdempotent` removes old ones, but nothing calls it.
- **idempotency keys over HTTP** (`test/api/idempotency.test.ts`): the first answer to a write is replayed with
  `Idempotent-Replay: true`, even after the data changed, without doing the work again; the same key with another body
  or path is a 409; keys are 8 to 100 characters and reads ignore them; refused requests (D16) and 500s are not stored;
  one key space for the whole account (D17); a second request while the first runs gets 409 (BUG-14 fixed, D58).
- **backup.ts** (`backup.test.ts`): restore = copy the backup and open it (D20). A restored full history matches the
  original (schema version, row counts, invoice numbers, statuses and totals, balances and ledgers, event position,
  sequences, settings), passes `verifyIntegrity` and numbers on where the original stopped. A backup holds only
  committed data, also while another process writes (each consistent, never shrinking). A memory database backs up to
  a file. A non-empty target is refused and left alone; an empty file is filled (D18); nothing runs inside a
  transaction. Paths with `..`, quotes, `file:`, semicolons, or empty are refused. `snapshot` counts every table.

### src/gateway

Slice 3 is done.

- **fake.ts** (`fake.test.ts`): approved by default, references numbered across customers, every answered request
  recorded, `totalCharged` counts successes. `decline(code)` lasts until `accept` (eight codes come back as given);
  `failNext` fails in order, can be appended to, and comes before a standing decline; `throwNext(n)` throws n times
  without recording, before scripted failures. A replayed key returns its first result, whatever was scripted since,
  even while a throw is scripted or for another amount. Refunds: full and partial up to the charge; over-refunds,
  unknown and declined charges refused (and recorded); a repeated refund key is answered once; zero, negative and
  fractional amounts are refused (BUG-17, fixed). 20 simultaneous calls with one key make one charge; racing refunds let through
  only what was charged; a retry that overtakes a slow call gets the same charge; a slow call that fails leaves
  nothing; answers come back in completion order.
- **gateway.ts** (`contract.test.ts` running `test/helpers/gatewayContract.ts`), 15 rules listed in `CONTRACT`:
  approval with a reference; a repeated key gets the first result with no second charge; distinct keys get distinct
  references; simultaneous calls with one key charge once, with many keys all succeed; a decline has a code and a
  message, and repeats; full and partial refunds up to the charge, nothing larger; a repeated refund key refunds once;
  unknown and declined charges cannot be refunded; zero, negative and fractional amounts are refused (the fake since
  the BUG-17 fix).

#### Plugging in a real gateway

A real gateway (Stripe, Adyen, ...) implements `PaymentGateway` (`src/gateway/gateway.ts`): `charge` and `refund`,
both idempotent by `idempotencyKey`. Before the engine uses it, run the contract against it:

```ts
// test/gateway/stripe.contract.test.ts
import { paymentGatewayContract } from "../helpers/index.js";
import { StripeGateway } from "../../src/gateway/stripe.js";

const key = process.env.STRIPE_TEST_KEY;
if (key) {
  paymentGatewayContract("StripeGateway (test mode)", {
    make: () => new StripeGateway(key),
    approvedCustomer: () => "cus_TEST_with_card_4242",                  // a sandbox customer whose card is approved
    declinedCustomer: () => ({ customerId: "cus_TEST_with_card_0002", code: "card_declined" }),
    timeoutMs: 30_000,                                                   // real network calls
  });
}
```

- Use sandbox credentials only and skip the file without them, so CI without secrets stays green. Each run makes a
  few dozen small charges and refunds with fresh UUID keys.
- `approvedCustomer`/`declinedCustomer` get the gateway instance and may create what they need. Leave out
  `declinedCustomer` if the sandbox cannot decline on demand; those two tests are skipped.
- A refusal may be `{ ok: false }` or a thrown error; a success where a refusal is due always fails.
- A rule the gateway legitimately breaks, or a known bug, goes in `knownFailures` with a bug id and runs as
  `it.fails`, as `FakeGateway` did for BUG-17 until its fix. Then `makeBilling({ gateway: new StripeGateway(key) })`
  runs every engine helper against it.

### src/billing (the engine: slices 4 and 4b; the read side: slice 5, written in request 7)

Every engine flow ends with `expectBooksBalance(t)` (`test/helpers/books.ts`), which is stricter than `verifyIntegrity`:
the integrity check finds nothing; invoice and credit-note numbers are gap-free per year; every successful gateway
charge and refund is recorded exactly once, and vice versa; payments add up to what the invoices say was paid, plus
payments parked on the balance; every ledger entry has its cause (invoice, refund, payment, cancellation) and every
cause has its entry.

- **create** (`create.test.ts`): a paid start activates, invoices, charges and numbers; credit can settle the first
  invoice; a declined first charge leaves it past due with a retry; a silent gateway leaves the invoice for the next
  run. A trial gets no invoice (the request can override the plan's trial). Every anchor day 1-31 for 13 months,
  29 February in leap and common years. Back-dated starts catch up; future starts are refused. Coupons once,
  repeating and forever, kept through a trial, and each refusal leaving nothing behind. Exclusive VAT, inclusive GST,
  reverse charge, regional rates. Usage in arrears. Two currencies with shared numbering; a customer keeps one currency.
- **change** (`change.test.ts`, changed half-way through March): upgrade, downgrade, more and fewer seats ×
  `create_prorations` / `always_invoice` / `none` × per-line / per-invoice VAT (per-invoice downgrades were BUG-6, fixed);
  when each is collected; descriptions and events; coupons (BUG-22, fixed; a forever coupon survives a same-interval change);
  an unpaid period (BUG-26, fixed); interval changes re-anchor, credit the paid time and bill the old usage (BUG-21 in
  `suspects.test.ts`, BUG-25 for `none`, both fixed); trials switch without an invoice. The €100 → €20 downgrade with 19% VAT:
  47.60 to the balance under either rounding since the BUG-6 fix (32.40 per invoice before).
- **cancel** (`cancel.test.ts`): at period end, active until then, ended exactly there with the final usage invoice
  collected in that run; undo, idempotent; a trial ends unbilled. Now: usage so far invoiced and collected next run;
  the optional credit is after discount, with the tax paid (BUG-29), and only for paid time (BUG-26); usage stamped up to
  5 minutes ahead is billed (BUG-30; all three fixed); trials and paused subscriptions get nothing; refusals; deleting the customer afterwards.
- **pause** (`pause.test.ts`): without a date nothing renews or meters until resumed, then a new anchored period is
  charged at once (Q5); with a date the run resumes it, or the customer resumes earlier; past dates refused; a paused
  trial is not given back; usage before the pause is billed on resume (BUG-27, fixed).
- **usage** (`usage.test.ts`): windows to the last millisecond; late records accepted until the period is invoiced;
  5 minutes of skew; a replayed key is one record, one event, billed once, per subscription; trial usage is never
  billed (D22); graduated, volume and package prices above an allowance; `sum`, `max`, `last`; discounts and VAT (D24).
- **run** (`run.test.ts`): renewals with the next number, charged in the same run; a second run does nothing;
  catch-up; one broken subscription does not stop the others. Collection keys are `<invoice>:<attempt>`; a silent
  gateway is retried once; a crash after the gateway answered is not charged twice; a charge landing on an invoice
  voided meanwhile goes to the balance. Default dunning step by step, 1 ms early and on time (+1, +3, +5, +7 days,
  then uncollectible and unpaid), each final action, hard declines. Recovery mid-dunning; reactivation waits for the
  last open invoice; paying an unpaid subscription back-bills the months without access (Q6); voiding stops retries.
  `previewNextInvoice` equals the real invoice over three months (31st anchor, usage, coupon, VAT, credit) and after
  a trial, stores nothing, refuses a canceled subscription; a subscription set to cancel previews only its final usage (BUG-28, fixed).
- **refunds** (`refunds.test.ts`): partial and full card refunds with credit notes per year; refusals without a
  gateway call; a gateway refusal records nothing; refunds to the balance are used by the next invoice; identical
  overlapping refunds are answered once, a different one waits its turn (BUG-31, fixed).
- **events** (`events.test.ts`): for every action, the exact event kinds in order, payloads, subjects, customers and
  times; deliveries exactly for the matching active webhooks, in event order; a failing action writes nothing.
- **randomized** (`engine.property.test.ts`): 200 sequences (600 with `FC_RUNS>=1000`) of 10-60 random steps
  (customers, subscribes, changes, cancels, undo, pause, resume, usage, clock and runs, card behaviour, manual
  payments, refunds, credit, voids). After every step the books balance and a refusal must be a `BillingError`;
  previews equal the real renewal. Steered around BUG-23 and BUG-28 until their fixes, and proves every step kind was reached.
- **collection** (4b, `collect.s6.test.ts`): approved, six soft and six hard declines; a timeout retries with the same
  key; a late gateway answer is got back once; keys per attempt; closed invoices skipped; a custom policy's timing and
  final action; run order (new invoices oldest first, then retries by due time); one failure does not stop others;
  200 new invoices per run (D28); two runners at once record a charge once (BUG-32, fixed).
- **refunds and credit** (4b, `refunds.s6.test.ts`, `credit.s6.test.ts`): full, partial and mixed refunds never above
  the payment (D29); two at once never exceed it in the books (and at the gateway since the BUG-31 fix); after deletion card
  refunds work and balance refunds are refused (D27); credit notes; the balance settles invoices fully or partly,
  after coupon and tax, is returned on void and kept on write-off; manual adjustments are bounded.
- **webhooks over the API, dispatcher, private hosts, signatures, secrets** (4b, `webhooks.s6`, `dispatcher.s6`,
  `private-hosts.s6`, `signature.s6`, `secrets.s6`): creation shows the secret once, listing masks it; filters;
  Q8; 2xx delivered with one signed POST; the retry schedule 1 min, 5 min, 30 min, 2 h, 6 h, 24 h (7 attempts) 1 ms
  early and on time; 4xx like 5xx (D30); order per endpoint (D31); timeouts; redirects never followed (D32); private
  addresses never contacted (34 forms blocked, plus the BUG-3 gaps and BUG-34 names since their fixes); dead deliveries stay listed (Q9);
  endpoints side by side (BUG-33) and claimed deliveries (BUG-36), both fixed; `t=<seconds>,v1=<HMAC>` checked independently, ±5 minutes; no secret, API key or card data in
  gateway texts leaks anywhere (BUG-35, fixed).

The read side (slice 5, written in request 7 as `test/s7/*.s7.test.ts`; helpers in `test/s7/helpers.s7.ts` recompute
every number from the raw rows with their own pricing and rounding):
- **reports.ts** (`reports.s7`): MRR by hand for 11 paying subscriptions in EUR, USD, JPY and KWD, every interval
  unit and price model (half-up once per subscription, D38); trialing, paused, canceled and unpaid left out, past due
  and canceling-at-period-end counted; by-plan rows and order (D37); list price (D38); ARR (BUG-38, fixed: D59). Revenue by hand
  for January and February: VAT on top, TVA included, reverse charge, a 50% coupon, a void, card and balance refunds
  (D39; BUG-39 fixed: D60); months add up; UTC months, not local (an invoice at 23:59:59.999Z on 31 January is January although
  Chatham is in February); the year end; JPY and KWD exact; uncollectible invoiced, not collected; usage in revenue
  but not MRR. Aging by hand in two currencies with credit, each boundary to the millisecond (D40), paid, void and
  written-off left out. Overview. 1,201 rows read past the 500-row pages. The endpoints serve the same numbers.
  Not available in `src`: churn, a per-month breakdown, tax by rate, usage totals (see "What the suite leaves out").
- **ranges** (`ranges.s7`): revenue, statements, invoice search and the CSV export over empty ranges (D41), ranges
  ending mid-day (1 ms before `to` in, at `to` out), across the year end (numbering restarts, an unpaid December
  invoice opens January's statement); over HTTP, times without a zone, dates only, epoch numbers and a raw `+` are
  400s naming the parameter; `%2B13:45` offsets are the same instant; reversed ranges (BUG-40, fixed: 400); 30 February (BUG-4);
  the defaults (31 days for revenue and CSV, everything for statements).
- **integrity.ts** (`integrity.s7`): a full history (renewals, credit, card and balance refunds, void, write-off,
  dunning, trial, pause, cancel with credit, a deleted customer) is clean; then each of the 28 checks fires on its own
  minimal damage, on the right subject, with nothing else reported; warnings leave `ok` true; many damages at once
  are each reported once; the test reads the check names from the source, so a new check without a damage fails it.
  Checks that need the database's own constraints bypassed: `ledger-negative` (CHECK on `balance_after`; with the
  CHECK on it always comes with `ledger-running-total`), `missing-customer` (foreign key, soft deletes) and
  `duplicate-period-invoice` (unique index). Dashed prefixes are checked since the BUG-24 fix; deleted customers are checked since the BUG-41 fix.
- **statements.ts** (`statements.s7`): every customer state: new (no currency), trialing, active and renewed, past
  due, with credit used, paused and resumed, canceled with credit, unpaid (D42), void invoices, deleted (404, D42),
  unknown. Same-instant ordering, opening balances carried across ranges, the HTTP route. The convention for credits
  and refunds (D36), which the code follows since the BUG-37 fix (Q2).
- **search.ts** (`search.s7`): invoices by each status, customer, time (from inclusive, to exclusive), totals
  (inclusive), overdue (open and strictly past due), all combined; newest first with ties by id; the limit after
  sorting; the newest 1000 of 1,201; HTTP filters (non-numeric totals refused since the BUG-42 fix). Customers: substring of name or
  email ignoring case, trimmed, exact stored tax id, deleted left out, accents lower-cased (D43), text that looks like
  SQL, regex, wildcards, NUL or emoji taken literally, 1,000,000 characters answered fast, id order and the limit
  across pages, the route's limits.
- **catalog.ts** (`catalog.s7`): the export's content; a round trip of every plan model, coupon kind and tax rate
  (retired ones too) into an empty database keeps every field but ids, times and counts, and prices the same; names
  and codes that exist are skipped and listed; D44; a failed import (bad plan, a database refusal, over HTTP) leaves
  no plan, coupon, rate, event or delivery; 13 kinds of bad input refused with the field named. BUG-44 to BUG-46 (BUG-43 fixed).
- **metrics.ts** (`metrics.s7`): a strict exposition-format reader (one HELP and TYPE per family before its samples,
  valid names, only the three escapes, numeric values, no repeated series, final newline); the eight families in order
  (D45); escaping with a hand-written status; content type and auth over HTTP; every gauge and the counter against a
  recount after each step of a scenario that fills them all; the engine's clock, not the system's; BUG-47.
- **dispatch and reports** (`dispatch-reports.s7`): a receiver that sees only delivered webhooks rebuilds invoiced,
  collected and refunded per currency and UTC month, the open amount and MRR; after every dispatch these equal the
  reports, each body equals its stored event, and `events_total` counts them; a second endpoint that was down gets
  the same bodies later and the due gauge counts its backlog. Tax and discounts are in no event payload.
- **randomized** (`reports.property.s7`): engine sequences in EUR, USD and JPY plus clock ticks without a run,
  write-offs and dispatches; after every step MRR, revenue (and its months), aging, overview, every statement, the
  metrics and search by status equal a recount from the rows, and integrity is clean.

### src/api, src/cli, the demo (slice 6, written in request 8 as `test/s8/*.s8.test.ts`)

Helpers in `test/s8/`: `http.s8.ts` (a server on port 0; `req` sends any method, header or body, `raw` sends bytes
as written; `fingerprint` digests every table), `routes.s8.ts` (the catalogue of all 69 routes with a fresh target per
call; a test proves it equals the live route table), `cli.s8.ts` (`main(argv)` in process with captured output, a
child process for `serve` and crashes, and a deterministic world with sequential ids). Earlier: `test/api` (BUG-14,
BUG-20, webhooks, secrets).
- **every route** (`routes.s8`, 512 cases): right method, wrong method (405), no key and wrong key (401), no body,
  malformed JSON, an unknown field, a body of the wrong type (array and string); status and error code each time.
  Reads never read a body. Unknown fields are refused by every route that reads a body (BUG-48 fixed, D57).
- **idempotency** (`idempotency.s8`, all 29 writes): a replay is byte-identical with `idempotent-replay: true` and
  changes no row; another body, even the same JSON spaced differently (D47), or another route with the very same
  bytes is a 409 that changes nothing; 20 at once run once with 19 replays. With a gateway that takes 250 ms, the 4
  endpoints that wait on it now run once too (BUG-14 fixed; the others get 409 "still in progress" or a replay).
- **error shapes** (`error-shapes.s8`): for every route, its 401, 405, and where it can, 400, 404 and 409 (including
  the idempotency 409); 429 on every route; a 500. Since the BUG-20 fix every failure has the documented shape (D56;
  400, 401, 404 and 409 used to be nested). Voiding or writing off a closed invoice is a 409 (BUG-57, fixed).
- **lists** (`lists.s8`): limits 0, 1, max, max + 1, negative, text, decimal and empty on the seven limited lists
  (D48 for `1e2`, `0x10`); the unpaged lists ignore `limit` (D49); cursors empty, unknown, text; walks while rows are
  added between pages (every earlier row once, new rows only after the cursor; a status filter while rows change);
  events (D50; BUG-50 fixed); deliveries of an unknown endpoint are a 404 (BUG-56, fixed).
- **openapi** (`openapi.s8`): every route documented and every documented operation served; six of the seven
  differences fixed (BUG-51), response bodies deferred.
- **CLI** (`cli.s8`, `cli-api.s8`): help (three spellings, and no command: D51), unknown commands, every command's
  output pinned character for character (`Date` faked where it reads the clock), `verify` exit 2, `backup`, `run`
  (and its webhooks with `BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS`), prefix and due days, `serve` in a child process
  (listens, answers, stops on SIGTERM and SIGINT with exit 0), bad input (BUG-52 to BUG-54 and BUG-58, fixed). No command has a
  JSON output; each text output is read back and equals its API route's JSON.
- **demo** (`demo.s8`, `demo-db.s8`): two runs print the same bytes, in four time zones, equal to
  `test/s8/demo.expected.txt` (the baseline's output); imported in process with `Store.open` and `console.log` spied,
  every printed number is checked against the rows as they were when it was printed.
- **webhooks over the API** (`webhooks-api.s8`): the whole life of an endpoint; no secret in the answer of any route but
  its creation, masked in a replay (BUG-49, fixed); private targets at creation and delivery (D33, BUG-3).
- **metrics over HTTP** (`metrics-api.s8`): bearer forms, content type, 405 for HEAD/POST, 25 scrapes change no row,
  due work stays due, the rate limit counts scrapes (D52).
- **hostile input** (`hostile.s8`): 256 KiB exactly and one byte over (declared and streamed), 100,000 nested arrays,
  NUL in strings, paths and headers (refused in emails since the BUG-55 fix), lone surrogates and broken UTF-8 (D53), 20 KB headers, 3,000
  headers, duplicate headers (D54), smuggling-shaped framing, content types (D55), a client that hangs up; after each,
  nothing half-written and the server still works.
- **50 at once** (`concurrency.s8`): 50 clients create customers and subscriptions at once, then 50 payments at once
  (card and by hand); the books balance and the integrity check is clean after each wave.
- **config.ts** (slice 2b): defaults, bounds, empty means default, private webhooks only with `"1"`.

## Telling a real bug from a wrong test

When a test fails, I assume the test is wrong until I have shown otherwise:

1. **Reproduce it small.** A property's shrunk counterexample becomes a plain example; a bug shows on a 3-line input.
2. **Re-derive the expected value by hand**, with the arithmetic written in the test (`// 10 x 1.00 + 1 x 0.80`), and
   check oracles against an independent source (`Date.UTC`, hand-computed percentages).
3. **Find the rule's source**: README and `docs/*.md`, then the function's doc comment, then how the rest of the code
   uses it, then the outside standard the code claims (ISO 4217, RFC 4180, Gregorian rules). If none says what the
   test asserts, the test is wrong or pins a choice, which is logged under **Decisions** and named in the test.
4. **Rule out the harness**: time zones, leftover fake timers, a shared database, a clock not advanced, `Date.now()`.
5. **Check reachability and impact** (API, CLI, library; money lost, created or misreported). This sets severity,
   not whether it is a bug.

The code is wrong when it contradicts a documented rule, or breaks an invariant the product depends on: money is
neither created nor lost, totals add up, the same input gives the same output. Docs silent and behaviour plausible: a
decision. Docs silent and money or security at stake: a bug, with a question for the owner.

## When a bug is found

- **Production code is not changed in the test slices.** The fix belongs in its own change, with the failing test as
  its proof. (A bug that blocks the harness itself would be flagged, and work would stop.)
- **The bug is pinned with the correct behaviour**, as `it.fails("BUG-n: …")` with a comment giving the repro and the
  impact. It passes while the bug exists, so CI stays green, and turns red when the bug is fixed, which forces the
  fixer to make it an `it` and update the tables. A "current behaviour" test often pins what happens meanwhile.
- **It is added to the bug table** with its repro, impact and suggested fix, and reported in that slice's reply.
  Findings outside the current slice are confirmed with a probe script and pinned when their slice is written.
- **In a fix slice** (requests 9 and 10) the fix flips its markers to `it`; a test that pinned the old behaviour is
  rewritten to the fixed behaviour only when the fix requires it, and is listed in that slice's reply.

## Deferred bugs

Every bug found in requests 1-8 is fixed except these. Each keeps its `it.fails` marker (and its current-behaviour
test), so a fix still turns it red.

| Id | Where | What happens | Why it is deferred | Test |
| --- | --- | --- | --- | --- |
| BUG-44 | `billing/catalog.ts` `importCatalog` | Plans are always imported active, and every coupon's `appliesToPlans` is reset to null. **Money**: a coupon for one plan discounts every plan; a retired plan can be sold again. | Not in request 10's list. The fix needs a rule for matching the dump's plan ids to imported plans (by name?), which is a product decision. | `catalog.s7.test.ts` (two `it.fails`) |
| BUG-45 | `billing/catalog.ts` `importCatalog` (was Q3) | The dump's `taxConfig` and `dunning` are never imported, and the result does not say so. **Money**: default tax settings after a migration. | Not in request 10's list; importing settings over a live system's needs a decision (overwrite, or report as skipped). | `catalog.s7.test.ts` (`it.fails`) |
| BUG-46 | `billing/catalog.ts` `importCatalog` | Tax rates are barely checked: 500% is imported and charged; no `country` fails inside SQLite with a 500. | Not in request 10's list; it belongs with BUG-44/45 in one catalog change. | `catalog.s7.test.ts` (`it.fails`) |
| BUG-47 | `billing/metrics.ts` `collectMetrics` | Gauges count by loading up to 100,000 rows, so they stop there. | Not in request 10's list; operations only. | `metrics.s7.test.ts` (`it.fails`) |
| BUG-51 (rest) | `api/openapi.ts` | No JSON success answer describes its body. | The route table has no types to generate schemas from; 64 hand-written schemas are a documentation project of their own, and would drift without a generator. Everything the table can say is fixed (D74). | `openapi.s8.test.ts`: one `it.fails`; the current state in "BUG-51 deferred (2)" |

## Fixed bugs

Fixed in slice 7 (request 9, the first allowed to change `src/`) and slice 8 (request 10). Each fix turned its
`it.fails` markers into normal tests, has new tests (`test/s9/`, `test/s10/`), and was checked by undoing just that fix:
the listed number of tests went red (old and new tests together). Where the bug table said more (repro, impact), the
test comments keep it.

| Id | What was wrong | The fix | Proof (new tests; red when the fix is undone) |
| --- | --- | --- | --- |
| BUG-6 | `allocateSigned` flipped the sign twice when the weights summed below zero: a credit-heavy invoice charged VAT instead of refunding it (per-invoice rounding, the default). | Quotas are `total x w / sum(w)` with one sign flip; the rest is handed out from `total`. | `bug6-tax.s9` (17: hand cases in EUR, JPY, KWD, USD, a property, engine downgrades); 26 red |
| BUG-14 | The idempotency key was stored only after the handler finished: a retry during a slow charge ran again (a second subscription and charge). | The key is reserved (pending) before the handler runs; a request meeting a pending key gets 409 "still in progress", also from another process; a reservation older than 5 minutes is taken over (D58). | `bug14-idempotency.s9` (6: 20 at once on create and pay with the 250 ms gateway, two servers on one file, failures, orphans); 10 red |
| BUG-19 | `busy_timeout` was set after `journal_mode = WAL`: opening while another process held a lock failed at once. | The busy timeout is set first. | `bug19-busy.s9` (2: another process holds the lock 800 ms; opening waits, then works; past 5 s it still fails); 3 red |
| BUG-20 | Deliberate errors were wrapped twice, `{error: {error: {...}}}`. | `errorResponse` uses `toJSON()` as is; one shape everywhere (D56). | `bug20-errors.s9` (8); 78 red |
| BUG-32 | Two runners collecting one invoice at once both recorded the one gateway charge; the second copy went to the balance. | A charge already recorded for the same attempt and gateway reference is not recorded again. | `bug32-runners.s9` (two processes on one file, a shared HTTP gateway that holds each charge until both runners asked: 20 forced races); 2 red |
| BUG-37 | Statements added refunds to what is owed and left credit notes out; a charge credited to the balance counted as a payment. | Credit notes appear as `credit` lines, refunds net to 0, payments credited to the balance are left out (D36). | `bug37-statements.s9` (3: paid, card and balance refund, renewal on credit, 80.00 still owed); 19 red |
| BUG-38 | ARR was 12 x the rounded MRR (a 10.00 yearly plan showed 9.96). | ARR makes each price yearly and rounds once per subscription (D59). | `reports.s9` (every interval unit, four currencies); 4 red |
| BUG-39 | `refunded` counted refunds to the balance, which pay nothing back. | Only refunds to the card count (D60). | `reports.s9`; 9 red |
| BUG-40 | A reversed range gave an empty revenue report or statement with 200. | `from > to` is refused (400), also by the CSV export and `billkeeper revenue`; `from = to` stays allowed (D41). | `reports.s9`; 6 red |
| BUG-41 | The integrity check skipped deleted customers. | It reads every customer (`Store.listAllCustomers`). | `read-side.s9` (also over HTTP and `billkeeper verify`); 6 red |
| BUG-42 | A non-numeric `minTotal`/`maxTotal` silently dropped the filter. | Totals must be whole numbers (D61), or the request is a 400 naming the parameter. | `read-side.s9`; 3 red |
| BUG-43 | Imported coupons were stored as given (negative amounts, 200%, unknown kinds). | Each coupon goes through `parseCouponInput`; a bad one refuses the import, naming entry and field. | `read-side.s9` (14 kinds of bad coupon, a round trip); 20 red |
| BUG-48 | Unknown fields were dropped silently (`amout` refunded everything). | Every route that reads a body refuses unknown fields, nested ones too (D57). | `unknown-fields.s9` (one test per write route, 29, plus nested and library); 42 red |

Fixed in slice 8 (request 10):

| Id | What was wrong | The fix | Proof (new tests; red when the fix is undone) |
| --- | --- | --- | --- |
| BUG-1 | `shareOf` gave credit entries the sign of the total. | Mixed signs go through `allocateSigned`; one-sign entries split as before. | `money-tax.s10` (4, hand cases and a property); 4 red |
| BUG-2 | `exponentOf` read `"toString"` and the like from `Object.prototype`. | Checks `isSupportedCurrency` first. | `money-tax.s10` (6); 6 red |
| BUG-3 | The private-host check missed mapped, compatible and unspecified IPv6, most of `fe80::/10`, `fec0::/10`, `100.64/10` and a trailing dot, and refused `fdic.gov`. | Parsed with `net.isIP`; IPv6 by groups; names only by reserved suffix. | `webhooks-security.s10` (24); 32 red |
| BUG-4 | Impossible dates and hour 24 rolled over. | Year, month, day, hour, minute, second and offset are checked before `Date.parse`. | `input.s10` (23, with every route that reads a time); 20 red |
| BUG-5 | Negative CSV amounts got the formula prefix. | Amount columns are written as plain numbers. | `render-store.s10` (2); 3 red |
| BUG-7 | Duplicate rates (one name, one place) resolved by id order. | The newest wins, ties by the larger id (D64). | `money-tax.s10` (4, with a VAT change on a renewal); 3 red |
| BUG-8 | `allocateSigned` could return unsafe integers. | Each part is checked; `ValidationError` otherwise. | `money-tax.s10` (3); 2 red |
| BUG-9 | `toBalance: "true"` meant a card refund. | Read with `optBool`. | `collection.s10` (7); 6 red |
| BUG-10 | The HTML invoice left out the reverse-charge note, the tax id and the balance credit. | Same rows as the text invoice. | `render-store.s10` (3); 5 red |
| BUG-11 | Proration charges and adjustments took the coupon. | Only subscription and usage lines by default (D65, Q7). | `invoices.s10` (2); 3 red |
| BUG-12 | `ManualClock` read zone-less strings in local time. | ISO without a zone is UTC; other text is refused (D71). | `input.s10` (6); 4 red |
| BUG-13 | `reactivate` changed only unpaid subscriptions. | Past-due and unpaid become active; a scheduled cancel is taken back. | `collection.s10` (4); 4 red |
| BUG-15 | A changed coupon code kept its old index. | `ON CONFLICT` updates `code` too. | `render-store.s10` (1); 2 red |
| BUG-16 | Lone-surrogate emails shared one key. | `isEmail` refuses them; the store keys such an email by its UTF-16 units (D73). | `render-store.s10` (3, shared with BUG-55); 4 red |
| BUG-17 | The fake gateway accepted zero, negative and fractional amounts. | `invalid_amount`, idempotent like any answer (D75). | `render-store.s10` (10); the contract suite's three amount rules; 20 red |
| BUG-18 | `tx` committed an async callback at its first `await`. | Async functions are refused before they run; a returned promise rolls back (D76). | `db-integrity.s10` (4); 4 red |
| BUG-21 | The new period after an interval change skipped the coupon. | That invoice carries the coupon; proration lines stay undiscounted. | `invoices.s10` (1: 760.00); 3 red |
| BUG-22 | Same-interval changes credited the list price. | Credit = list price x what was paid / what was listed (D66). | `invoices.s10` (2: 40.00 credit); 5 red |
| BUG-23 | A paused subscription made `mark_unpaid` throw, stalling every run. | It stays paused; `collectDue` isolates each invoice (D67). | `collection.s10` (2); 5 red |
| BUG-24 | Dashed invoice prefixes hid numbering gaps. | Year and number are read from the right. | `db-integrity.s10` (6); 6 red |
| BUG-25 | `none` on an interval change invoiced nothing. | The new period is invoiced without credit, with the old usage. | `invoices.s10` (1); 2 red |
| BUG-26 | Unpaid periods were credited. | Credit only for a paid period invoice (D66). | `lifecycle.s10` (3); 4 red |
| BUG-27 | Usage before a pause was never billed. | Billed on resume, unless paused in the trial. | `lifecycle.s10` (1); 2 red |
| BUG-28 | The preview of an ending subscription showed a renewal. | Only the final usage, or 409 with `endsAt`. | `lifecycle.s10` (3); 3 red |
| BUG-29 | The cancel-now credit left out the tax paid. | The exclusive tax share is credited too. | `lifecycle.s10` (2: 59.50); 2 red |
| BUG-30 | Usage at the end of a subscription was lost. | Cancel-now bills records up to 5 minutes ahead; a scheduled end refuses later records. | `lifecycle.s10` (2); 4 red |
| BUG-31 | Overlapping refunds both reached the gateway; one went unrecorded. | One refund per payment at a time: a lock in the database (D62). | `collection.s10` (4, one across two processes); 4 red |
| BUG-33 | One slow endpoint delayed all deliveries. | Endpoints are served side by side, in order within each (D68). | `bug33-dispatch.s10` (2); 3 red |
| BUG-34 | Names were never resolved. | Resolved at delivery; any private address refuses; the real transport connects to the checked address (D63). | `webhooks-security.s10` (6); 7 red |
| BUG-35 | Card numbers in gateway texts were stored, returned and logged. | `redactCardData` before storing, returning or logging (D69). | `webhooks-security.s10` (14); 13 red |
| BUG-36 | Two dispatchers sent every delivery twice. | An endpoint's deliveries are claimed in a transaction before sending, with a lease (D68). | `bug36-dispatchers.s10` (2, two processes on one file), `bug33-dispatch.s10` (2); 6 red |
| BUG-49 | A replayed webhook creation showed the full secret, stored in the idempotency table. | The replay body is masked, and only it is stored. | `webhooks-security.s10` (1); 4 red |
| BUG-50 | A bad events cursor blamed a field `v`. | It names `after`. | `api-cli.s10` (1); 3 red |
| BUG-51 (part) | The OpenAPI document said nothing beyond paths. | Query parameters, success status, content types, body use, errors, tags and the two served paths come from the route table (D74). | `api-cli.s10` (3); six `openapi.s8` tests rewritten; 11 red |
| BUG-52 | CLI dates used `Date.parse`; `--after abc` printed nothing. | `parseTimestamp`; `--after` must be a whole number (D70). | `input.s10` (2); 5 red |
| BUG-53 | Bad configuration escaped `main` as a stack trace. | Read inside the `try`: one error line, exit 1. | `api-cli.s10` (3); 5 red |
| BUG-54 | CLI lists stopped at 200 rows. | `customers`, `invoices` and `events` page through everything. | `api-cli.s10` (1); 3 red |
| BUG-55 | Control characters passed `isEmail`. | C0, DEL and C1 are refused. | `render-store.s10` (the same 3); 4 red |
| BUG-56 | Deliveries of an unknown endpoint were an empty list. | 404. | `api-cli.s10` (1); 3 red |
| BUG-57 | Void or write-off of a closed invoice was a 400. | `StateError`, 409 (D72). | `api-cli.s10` (2); 5 red |
| BUG-58 | `serve` claimed to listen before binding and crashed on a busy port. | `listen()` returns `ready`; the CLI waits for it (D77). | `api-cli.s10` (2); 2 red |

## Money at a glance

Every bug that changed or misstated amounts is fixed except the catalog import's: BUG-44 (coupon restrictions and
retired plans lost), BUG-45 (tax and dunning settings not imported) and BUG-46 (500% tax imported). They are pinned
with `it.fails`. Everything else that moves money is pinned by passing tests: creation, renewal, plan and quantity
changes (what was paid is credited, D66), cancel-now credit with its tax, usage at pause and at the end, coupons
(D65), tax (newest rate, per-line and per-invoice rounding), dunning that never stalls, collection, one refund at a time
(D62) to the card or the balance, the books check after every flow and every random step, and every report,
statement and gauge against a recount.

## Open questions (docs and code disagree, or the intent is unclear)

| Id | Question | What the suite does meanwhile |
| --- | --- | --- |
| Q1 | `docs/api.md` says every endpoint except `/healthz` needs a key, but `/openapi.json` is served without one. | **Settled (D46): the docs are wrong**, the code is right. `questions.s7.test.ts` pins it as "Q1, current behaviour". |
| Q2 | `customerStatement` adds every refund, including refunds to the balance, as an increase of what is owed. The docstring says only a refund to the card does. | **Settled: the code was wrong**, BUG-37, fixed in slice 7 (request 9) to follow D36. |
| Q3 | `importCatalog` ignores the exported tax config and dunning policy, and stores coupons without re-validating them, unlike plans. | **Settled: the code is wrong**, BUG-45 and BUG-43 (BUG-43 fixed in request 9; BUG-44, BUG-45, BUG-46 open). |
| Q4 | `Db` opens a database whose `schema_migrations` says it comes from a newer build (probe: version 99) without complaint, and applies nothing. Old code then runs against a schema it does not know. Should it refuse? | Not pinned. A test would only freeze the current silence. |
| Q5 | Pausing and resuming forfeits the unused part of the period the customer already paid for: resume invoices a full new period from the resume date and credits nothing (probe: paused on 5 March, resumed on 7 March, March charged twice). The code comment only says that trial time is not given back. Intended? | `pause.test.ts` pins the documented re-anchoring and names Q5. |
| Q6 | After dunning marks a subscription unpaid (no access), paying the last invoice makes the next run bill every period it spent unpaid (probe: 3 months back-billed). Should those periods be skipped? | `run.test.ts` pins the current behaviour, named "Q6, current behaviour", pending a decision. |
| Q7 | Should a prorated charge carry the subscription's coupon? Today proration invoices are issued without it, while the documented credit rule ("paid amount") implies the discounted price. | **Settled (D65)**: proration charges carry no coupon, and the credit is what was paid (BUG-11, BUG-22 fixed). |
| Q8 | Disabling an endpoint kills its queued deliveries at the next dispatch (dead, without an attempt), and re-enabling does not bring them back. Events that happen while it is disabled are never queued. With no redelivery (Q9), a temporarily disabled endpoint loses those events for good. Intended, or should disabling pause deliveries instead? | `webhooks.s6.test.ts` pins the current behaviour, named "Q8, current behaviour". |
| Q9 | There is no way to redeliver a dead delivery: no function, no API route. Should there be one (e.g. `POST /v1/webhooks/:id/deliveries/:delivery/retry`)? | Dead deliveries are shown to stay listed with their history; redelivery itself cannot be tested. |
| Q10 | No CLI command has a JSON output, so scripts must parse tables (they list every row since the BUG-54 fix). Should the CLI offer `--json`, matching the API routes? | `cli-api.s8.test.ts` reads each text output back and compares it with the API's JSON. |

## Suspects (settled)

S1 to S4 were noted while reading in slice 2b and settled in slice 4 with a probe script and a test
(`test/billing/suspects.test.ts`). All four were confirmed: S1 → BUG-21, S2 → BUG-22, S3 → BUG-23, S4 → BUG-24.

## Decisions (where the docs are silent, the suite pins this reading)

- **D1**: A `flat` price ignores the quantity; per-seat pricing is `per_unit`. Quantity 0 is not pinned for flat.
- **D2**: Usage tiers count from the end of the allowance: with 100 included units, unit 101 is the first unit of
  band 1.
- **D3**: A volume price may charge less for more units across a band boundary. That is the model, not a bug.
- **D4**: `completedMonths(Jan 31, Feb 28)` is 1. A month clamped to its last day counts as complete.
- **D5**: Time functions are specified for years 1901-2399, because `Date.UTC` maps years 0-99 to the 1900s. Behaviour
  outside that range is not pinned.
- **D6**: `mulRatio` with a negative numerator is outside its documented contract. The current (consistent) result is
  not pinned either way. `shareOf` with all-zero entries and a non-zero total is inconsistent input and is not pinned.
- **D7**: Property tests use a fixed seed by default for reproducible CI; random seeds are opt-in.
- **D8**: `--passWithNoTests` was removed from `npm test`, so a broken test glob fails instead of passing silently.
- **D9**: A customer created with an empty `region` or `taxId` keeps `""`, while a patch with an empty value stores
  `null`. Neither is pinned; both behave the same for tax, since `""` is falsy and matches no regional rate.
- **D10**: `allocate` and `allocateSigned` round negative totals differently (largest magnitude first vs floor then
  +1). Each is pinned as its own doc comment describes.
- **D11**: With an inclusive and an exclusive rate on the same line, the exclusive rate is computed on the gross amount
  (tax on tax). The docs are silent, and the combination is rare; not pinned.
- **D12**: A coupon without a name takes the code as typed, not the normalized code. Not pinned (tests use upper-case
  codes).
- **D13**: `markUnpaid` on an unpaid subscription returns a new version with the same status (a `from === to` move). This
  is pinned as "stays unpaid"; `markPastDue` and `markPaid` return the very same object when nothing changes.
- **D14**: Config integers are read with `Number()`, so `" 80 "`, `"1e3"` and `"0x10"` are accepted. Not pinned either
  way.
- **D15**: `jsonLogger` spreads caller fields after `t`, `level` and `msg`, so a field named `msg` replaces the message.
  Not pinned; worth a look if logs are used for auditing.
- **D16**: Idempotency: a request that ends in a thrown error (400, 404, 409, 500) is not stored, so the same key can
  be used again. Only answers the handler returns (2xx) are replayed. docs/api.md says "returns the first response";
  for errors, the suite pins "runs again".
- **D17**: Idempotency keys are one key space for the whole database, not per customer: the table has a global primary
  key, and the API has a single API key. The suite pins that a key used for one customer's request is refused (409)
  for another's, and never replays the first customer's answer.
- **D18**: `backupTo` fills an existing empty file (SQLite treats it as a new database). Nothing is lost, so this is
  pinned as acceptable; non-empty files are refused.
- **D19**: Invoice numbers come from one sequence per UTC year (`invoice:<year>`), whatever the prefix. Changing
  `BILLKEEPER_INVOICE_PREFIX` mid-year continues the count (`ACME-2026-000002` after `INV-2026-000001`).
- **D20**: There is no restore command. "Restore" in the tests means copying the backup file to the target path and
  opening it with `Store.open`, which applies any missing migrations and switches the file to WAL.
- **D21**: `backupTo` refuses any path containing `..`, including harmless names like `backup..db`. Pinned, because
  refusing too much is the safe side.
- **D22**: Usage recorded during a trial is accepted and never billed; the trial is free, usage included.
- **D23**: `create_prorations` issues the proration invoice at once, but collects it in the next billing run;
  `always_invoice` collects it immediately.
- **D24**: Coupons discount usage lines like the recurring line (both are discountable by default).
- **D25**: Rows created at the same instant (invoices of one catch-up run; a failed charge and a manual payment in the
  same millisecond) are listed in random-id order. Tests sort or look up by content, never by list position.
- **D26**: A subscription paused and resumed in the very millisecond its period started cannot be resumed: the new
  period would start where the invoiced one did (`ConflictError`). Not pinned; tests move the clock between steps.
- **D27**: After a customer is deleted, a refund to the card still works; a refund to the balance is refused
  (`NotFoundError`), and records nothing.
- **D28**: One billing run collects at most 200 new invoices and 200 due retries; the rest wait for the next run.
- **D29**: `Billing.refundPayment` throws synchronously for invalid input, where the other async engine methods reject.
  Tests accept either form.
- **D30**: Every non-2xx answer is retried on the same schedule, 4xx (even 410 Gone) as much as 5xx.
- **D31**: A failed delivery does not hold later deliveries to the same endpoint back, so receivers can get events
  out of order after a failure. Within one dispatch, deliveries go out in event order.
- **D32**: Redirects are never followed (`redirect: "manual"`); a 3xx counts as a failure. This is deliberate SSRF
  protection, and is pinned.
- **D33**: Creating a webhook pre-checks only `localhost`, `127.*`, `10.*` and `192.168.*`. Everything else is left
  to the delivery-time check, which keeps retrying a private target until the delivery dies after 7 attempts rather
  than failing at once.
- **D34**: The randomized engine tests replace `src/util/ids.js` with sequential ids (same shape), so a seed replays
  exactly. Everything else in those tests is the real code.
- **D35**: IPv6 zone ids (`[fe80::1%25eth0]`) are refused by the URL parser, so a webhook can never have one.
- **D36**: Statement convention (settles Q2): an invoice adds its total at finalization; payments and credit used
  subtract; every refund appears twice, as its credit note (−amount, `credit`, the note's number) and as the money
  returned (+amount, `refund`), so a refund never changes what is owed; money credited to the balance instead of
  paying an invoice is not a payment of it; after the last activity the closing balance equals what is owed on open
  and uncollectible invoices, and `creditBalance` the account credit. The code breaks the refund and stale-charge
  rules (BUG-37, fixed).
- **D37**: MRR's `byPlan` is sorted by minor units whatever the currency (15.208 KWD above 87.00 EUR). Pinned as is.
- **D38**: MRR uses the list price at the current quantity: coupons, even forever ones, are ignored; each
  subscription is rounded half-up on its own, so three weekly 0.01 plans make 0.12, not 0.13.
- **D39**: Revenue is by invoice cohort: `collected` and `refunded` belong to the month the invoice was issued,
  whenever the money moved, so January's refunded total grows when a January invoice is refunded in February.
- **D40**: Aging counts whole days past due: less than 24 hours late is "current", while `overdue=true` search lists
  the invoice from the first millisecond. Uncollectible invoices are not aged.
- **D41**: An empty range (`from == to`) gives an empty report and a statement with no lines; invoice search refuses
  it. Over HTTP a `+` offset must be sent as `%2B`; a raw `+` arrives as a space and is a 400.
- **D42**: Uncollectible invoices stay owed on statements. A deleted customer's statement is refused (404), although
  card refunds to them still work (D27).
- **D43**: Search: an unknown status or crossed total bounds find nothing rather than being refused; a tax id must be
  typed in its stored compact form (`DE123456789`, not `de 123 456 789`); text is not Unicode-normalized; there is no
  cursor, only a limit; `searchCustomers` called directly with limit 0 returns one match (only the route checks).
- **D44**: Catalog import does not match tax rates, so a second import adds them again (tax is unchanged, as one rate
  per name and place applies); it emits `plan.created` (marked `imported`) per plan and no coupon or tax-rate event;
  redemption counts restart at 0, as documented.
- **D45**: A labelled metric family with nothing to report prints one unlabelled `name 0` sample.
- **D46**: Q1 is settled for the code: `/openapi.json` stays public like `/healthz` (routes only, no data, any method);
  `docs/api.md` is the part that is wrong and should say "except `/healthz` and `/openapi.json`".
- **D47**: An idempotency key guards the raw request bytes (method, path, body): the same JSON spaced differently is a
  different request (409).
- **D48**: `limit` is read with `Number()`, so `1e2`, `0x10`, `+3` and `" 5"` are accepted (like D14 for config).
- **D49**: Plans, coupons, tax rates, currencies and the lists under one customer, subscription or invoice are not
  paged; `limit` there is ignored, even when invalid.
- **D50**: A cursor (`after`) is a position, not an id that must exist: empty starts at the beginning, any text
  continues after it. The events route's `next` is the last seq of every non-empty page, even the final one; only an
  empty page answers `null`. Deliveries and search have no cursor.
- **D51**: The CLI prints the help on stdout and exits 1 without a command (0 for `help`, `--help`, `-h`); it ignores
  unknown flags, extra arguments and a flag without a value; any command creates the database file if it is missing.
- **D52**: `/metrics` answers GET only (HEAD is 405) and counts against the rate limit like any request.
- **D53**: Request bodies that are not valid UTF-8 are decoded with U+FFFD in place of the bad bytes, silently; an
  escaped lone surrogate (`\ud800`) is kept as it is.
- **D54**: Duplicate headers follow Node: the first Authorization or Content-Type counts; two Idempotency-Key headers
  become one key, "a, b"; two different Content-Length headers, or Content-Length with Transfer-Encoding, are Node's 400.
- **D55**: A body is accepted as JSON when its content type contains "json" in any case (`text/json`, even
  `multipart/form-data; boundary=json`).
- **D56**: The error shape is `{"error": {"code", "message", "details"?}}` for every status, as docs/api.md says
  (BUG-20 fixed). `details` appears only when there are some.
- **D57**: Every route that reads a body refuses a field it does not know, nested objects included, with a 400 naming
  it and the fields it takes (BUG-48 fixed); the library's parsers do the same. The 9 endpoints that take no body ignore
  one. A catalog import accepts the export's own fields (`id`, `active`, `createdAt`, `redeemedCount`, `percentPpm`).
- **D58**: An idempotency key is reserved before its request runs. A second request with the same key and body while
  the first still runs gets 409 `conflict` "still in progress" with `details.retryable`, in this process or another;
  afterwards it gets the replay. A reservation older than 5 minutes is treated as left by a dead process and taken over.
- **D59**: ARR is each price made yearly (month x 12/count, year /count, week x 52/count, day x 365/count), rounded
  half-up once per subscription; MRR is unchanged (D38).
- **D60**: `refunded` in the revenue report is money paid back to the card; refunds to the account credit are left
  out (the credit is spent on later invoices).
- **D61**: `minTotal` and `maxTotal` must be plain whole numbers (`-?[0-9]{1,15}`), stricter than `limit` (D48).
- **D62**: One refund of a payment at a time (BUG-31): a `refund-lock:<payment>` setting is taken in a write transaction
  before the gateway call and always dropped after. Meanwhile a second refund is a 409 "another refund of this payment
  is in progress", from any process; a lock older than 5 minutes (engine clock) is taken over.
- **D63**: Webhook names are resolved at delivery (2 s timeout, one-minute cache per process); any private address
  refuses (BUG-34). The real transport connects to the checked address; a name that does not resolve is an error. An
  injected `fetcher` gets only the verdict and is called even for a name that does not resolve. `allowPrivateHosts`
  skips resolution. In tests every lookup is stubbed (see "What the suite leaves out").
- **D64**: Of two active tax rates with one name for one place, the newest applies, ties to the larger id (BUG-7); a
  more specific place still beats a newer general one.
- **D65**: Q7 settled: by default only subscription and usage lines take a coupon (BUG-11); proration lines and
  adjustments do not. The credit side uses what was paid (D66), so a coupon is neither lost nor counted twice.
- **D66**: Unused time is credited only from a paid invoice for the current period (BUG-26). Cancel now: its
  subscription lines after discount plus their exclusive tax (BUG-29). Same-interval change: the old list price x
  paid/listed (BUG-22). Interval change with `none`: the new period is invoiced, no credit (BUG-25).
- **D67**: At the end of dunning, `pause` and `mark_unpaid` leave a paused subscription paused; `cancel` cancels
  (BUG-23). `collectDue` turns an unexpected error into outcome `error` for that invoice and collects the rest.
- **D68**: `dispatchDue` serves endpoints side by side, each in event order (BUG-33). It first claims an endpoint's
  listed deliveries in one transaction: the n-th gets `nextAttemptAt = now + n x (timeout + 2 s) + 1 min` (BUG-36), so
  a dead dispatcher's claims run out. `attempted` counts claims; with two dispatchers each queue goes to one of them.
- **D69**: Gateway texts lose 13-19 digit runs (spaces or dashes allowed) and 3-4 digits after `cvc`, `cvv`, `cid` or
  `security code` before being stored, returned or logged (BUG-35); 12 or 20 digits are kept.
- **D70**: The CLI reads `--from`/`--to` with `parseTimestamp` and keeps its "not a date: X" message; `--after` must be
  1-15 digits (BUG-52). `customers`, `invoices` and `events` print every row (BUG-54).
- **D71**: `ManualClock` takes ISO-8601 dates and date-times, zone-less ones as UTC (BUG-12); other text is a
  `RangeError`. It does not check the calendar; `parseTimestamp` does.
- **D72**: Void or write-off in the wrong state is 409 `invalid_state` with `details.status` (BUG-57). Voiding an open
  invoice that has a payment stays a 400 ("refund it instead"): the request is wrong, not the state.
- **D73**: Emails are keyed by lower case; one with a lone surrogate (only possible below the API) by its UTF-16 units
  in hex behind a NUL (BUG-16). Such a row written before the fix keeps its old key until saved again.
- **D74**: The OpenAPI document is generated from the route table and the route specs (`src/api/spec.ts`, merged with
  the scheduled-changes work): query parameters, success statuses (a usage record answers 201, or 200 for a retry),
  text content types, request bodies and the schema of every JSON success body. Every operation lists 400, 401, 404,
  409, 429, 500 and 503 with an `Error` schema; `/healthz` and `/openapi.json` are documented with `security: []`.
- **D75**: `FakeGateway` answers an amount that is not a whole number above zero with `invalid_amount`, stored under its
  key and listed like any answer (BUG-17).
- **D76**: `Db.tx` refuses an `async function` before running it; a callback that returns a thenable is rolled back and
  refused, and its later rejection is swallowed (BUG-18).
- **D77**: `listen()` returns `ready`: it resolves once the port is bound or rejects with the bind error (stopping the
  loop), never unhandled. `billkeeper serve` prints "listening on ..." after it (BUG-58).

## What the suite leaves out

- **Real payment providers and the real network.** The gateway is faked; webhooks go to injected fetchers or to
  loopback servers. No test makes a real DNS query: `test/setup.ts` stubs `node:dns` and `node:dns/promises` (names
  are "not found", IP literals and `localhost` answer without a query; `isolation.s11` checks it). Before request 11,
  seven files resolved `*.example.com`/`*.example.test` names for real (D63). Connecting to the checked address (the
  pinned transport) is not tested: it would need a public address.
- **Real time, kept on purpose** (every other wait is for an event: output printed, a request arrived, a charge
  reached the gateway, a process exited; guard timers only turn a hang into a failure):
  - SQLite's busy timeout is real time: `db.test.ts` waits out the 5 s timeout, and `bug19-busy.s9` has another
    process (`workers/hold-lock.ts`) hold the write lock for 800 ms and for more than 5 s.
  - Load from other processes runs for a fixed time: `workers/billing-writer.ts` (2.5 s while backups are taken) and
    `workers/open.ts` (20 ms steps) in `backup.test.ts` and `concurrency.test.ts`.
  - The dispatcher's abort timer is real: `dispatcher.s6` aborts after 100-500 ms, and measures that a fast endpoint
    is not held up (BUG-33) and that an abort comes within 1 s.
  - `DelayedGateway` adds 5-250 ms of latency on purpose: the contract suite behind random latency, the unforced
    20-requests-at-once races (`idempotency.s8`, `bug14-idempotency.s9`; the forced ones use `ControlledGateway`),
    and overlapping refunds (`refunds.test.ts`, `collection.s10`).
  - Showing that nothing is answered needs a window: `hostile.s8` gives a cut-off request 300 ms, then 50 ms to settle.
  - The real clock is the point in `signature.s6` (a receiver checks signatures against its own clock) and in the
    speed guard of `search.s7` (under 1 s).
- **Load and soak tests.** The only timing assertions are the ones above.
- **Heavy multi-process stress.** A few focused multi-process tests exist: four workers racing on sequences, optimistic
  updates and opening, a writer during backups, two runners, two servers, two dispatchers (BUG-36) and two refunds
  (BUG-31) on one file. They use small, fixed amounts of work; long-running or many-process stress is out of scope.
- **The background timer loop of `billkeeper serve`.** The loop body (`runDue` plus `dispatchDue`) is tested directly
  instead; `serve` itself is started and stopped with SIGTERM and SIGINT in a child process.
- **Visual layout of the HTML invoice.** Content, totals and escaping are tested; CSS and markup details are not.
- **Exact error message wording.** Codes and classes are tested; where a clear message is the point (catalog
  import, report ranges), the test checks only that the message names the field.
- **`node:sqlite` internals** and the year 0-99 behaviour of `Date` (D5).
- **Coverage gaps** (request 12: statements 98.5%, branches 96.1%, functions 98.7%; no gate on a number). Not run
  by any test in this process: `src/index.ts` (re-exports, 0%: no test imports the package entry); the real webhook
  transport that connects to the checked address (`dispatcher.ts` 91-104, see above); the server's background loop
  (`server.ts` 150-159) and `billkeeper serve` and the CLI entry point (`cli/index.ts` 116-123, 197-198), which run
  only in child processes, whose coverage is not counted; `Billing.ensureCustomerExists`/`conflictIfExists`, which
  nothing calls; and some error branches of the catalog import and statements.
- **Automated mutation testing** (e.g. Stryker). Mutations are spot-checked by hand per slice instead.
- **Reports that do not exist.** Request 7 asked for churn, revenue by month, a tax summary and usage totals. `src`
  has none of these as reports: revenue by month is tested as one revenue report per UTC month, the tax summary as
  the revenue report's tax total per currency, and usage only through invoice totals. Churn, tax by rate and usage
  totals cannot be tested until they exist.
- **Gauges above 100,000** are tested once (BUG-47) with rows written by SQL; larger backlogs are not.
