# Upgrading

This page covers upgrading a Billkeeper database to a new version and rolling it back. The first upgrade that needs
it is 0.1.0 → 0.2 (schema version 3 → 4: the `scheduled_changes` table). The same steps apply to every later upgrade.

## What happens in an upgrade

- **The schema version.** The database records it in `schema_migrations`: one row per migration applied. A build
  knows a numbered list of migrations (`src/storage/migrations.ts`).
- **When the upgrade runs.** Opening the database upgrades it, whether through `billkeeper migrate` or any other
  command, including `serve`. Two exceptions never upgrade: `billkeeper backup` and `billkeeper migrate --status`.
  - A command other than `migrate` that upgrades says so on stderr:
    `note: upgraded the database from schema version 3 to 4 (...)`.
- **All or nothing.** All pending migrations run in one transaction, each in its own savepoint. If any step fails, or
  the process is killed or the machine stops, everything rolls back: the database stays exactly as it was, at its old
  version. A failing step is named in the error:
  `migration 4 (scheduled subscription changes) failed: <reason>. Nothing was changed: the database is still at schema version 3`.
- **Existing rows.** The 0.2 upgrade only adds a table and two indexes. It does not rewrite or re-read any existing
  row: every row and every amount stays byte for byte what it was (`test/slice9/upgrade-rows.test.ts`).
- **Two processes at once.** If two processes open an old database at the same time, one upgrades. The other waits
  for the write lock (up to `BILLKEEPER_BUSY_TIMEOUT_MS`) and then finds nothing to do. No migration runs twice.
- **Cost.** It is fast and holds the write lock briefly. On a 77 MB database with 20 000 subscriptions, the upgrade
  took about 10 ms, held the write lock for about 7 ms, and peaked at about 90 MB of memory, most of it Node itself
  (`test/slice9/upgrade-speed.test.ts` prints its numbers).

## The steps, in order

1. **See what would happen.** `billkeeper migrate --status` prints the schema version and the pending migrations
   without applying them. It exits with 0 when the database is up to date and 2 when migrations are pending.
2. **Stop every process that writes to the database.** That means `billkeeper serve`, cron jobs running
   `billkeeper run`, and your own code using the library. A server left running on the old version keeps writing with
   the old rules. It would not corrupt the new schema, but it would ignore scheduled changes.
3. **Back up.** Run `billkeeper backup <file>` with the new build. It copies the database as it is, at its old schema
   version, and never upgrades it first. Keep the file until you are sure you will not roll back.
4. **Upgrade.** Run `billkeeper migrate`. It prints the versions and the migrations applied, and exits with 0. Running
   it again prints `already up to date, nothing to do`.
5. **Verify.** Run `billkeeper verify`; it should say `OK`. On a database that 0.1.0 damaged with the two-engine replay
   bug, verify reports that damage as `duplicate-payment`. That was there before the upgrade; see
   `billkeeper replay-credits`. No check reports old rows for lacking newer fields
   (`test/slice9/verify-upgraded.test.ts`).
6. **Start the new version.**

## Rolling back

Restoring the backup is the only way back. The new version's changes to the database go with it, including scheduled
changes made since the upgrade.

1. Stop every process that uses the database.
2. Replace the database file with the backup, and delete the `-wal` and `-shm` files next to it:
   `rm -f billing.db-wal billing.db-shm && cp before-0.2.db billing.db`.
3. Start the old version.

Do not just start the old version on the upgraded file. 0.1.0 does not check the schema version. It opens a version 4
database without complaint (see the walk-through), ignores the scheduled changes in it, and bills on the old rules.
Builds from 0.2 on refuse a database from a newer version (below), but 0.1.0 predates that.

## If the upgrade fails

The database is unchanged whenever the upgrade stops before it completes, so you can always try again.

| What you see | What it means | What to do |
| --- | --- | --- |
| `error: migration_failed: migration N (...) failed: <reason>. Nothing was changed: the database is still at schema version M` | One step could not be applied. For example, a table it creates already exists because someone created it by hand. | Fix the reason and run `billkeeper migrate` again. If you cannot, keep running the old version; the database is exactly as it was. |
| `error: busy: the database is busy; nothing was written, retry in a moment` | Another process held the write lock for longer than `BILLKEEPER_BUSY_TIMEOUT_MS` (5 s by default). | Stop the other process (step 2 above), or raise the timeout, and run `billkeeper migrate` again. |
| The process was killed, or the machine stopped, during the upgrade | SQLite rolls back the unfinished transaction the next time the file is opened. | Run `billkeeper migrate --status` to see where it stands (it will show the old version), then `billkeeper migrate`. |
| `error: schema_too_new: this database is at schema version N, written by a newer Billkeeper; ...` | You are running an older build than the one that last upgraded this database. | See the next section. |
| The disk is full | The transaction cannot commit, so nothing changes. | Free space, then run `billkeeper migrate` again. |

## A database from a newer version

**Decision:** a build refuses to open a database whose schema version is higher than the last migration it knows. It
stops before writing anything, with this message (exit code 1 on the command line, `SchemaTooNewError` in the
library):

```text
error: schema_too_new: this database is at schema version 5, written by a newer Billkeeper; this build knows schema versions up to 4 and will not open it. Run the newer version, or restore the backup taken before it upgraded the database (docs/upgrading.md)
```

**Why:** an older build cannot know what the newer migrations mean. Running against that schema could misread what the
newer version stored, or damage it. An older build also cannot undo migrations it has never seen, so "downgrading the
schema" is not something it can offer.

**What still works:**
- `billkeeper backup <file>` copies the file as it is.
- `Store.open(path, { migrate: false })` opens the file without checking or upgrading it.
  `store.db.migrationStatus()` then reports `{ current: 5, latest: 4, pending: [], newer: true }`, for tools that need
  to decide.

Before this decision, a newer database was opened silently and used with the older rules.

## Walk-through

This was run on a real database file: `test/slice9/fixtures/original-0.1.0-plain.db`, written by the 0.1.0 code (see
`test/slice9/fixtures/generate.ts`), copied to `billing.db`.

- `billkeeper-0.1.0` is the 0.1.0 command line: commit `ec25fd7`, built with `tsc`.
- `billkeeper` is this version.
- The environment is `BILLKEEPER_DB=billing.db BILLKEEPER_LOG=off`.

The `busy.db` part ran while another process held a write transaction open on that file for 2.5 seconds.

```text
$ billkeeper-0.1.0 migrate
schema version 3
(exit 0)
$ billkeeper migrate --status
schema version 3; this build knows up to 4
pending: 4 (scheduled subscription changes); run billkeeper migrate to apply (back up first: billkeeper backup <file>)
(exit 2)
$ billkeeper backup before-0.2.db
wrote before-0.2.db
(exit 0)
$ billkeeper migrate
upgraded from schema version 3 to 4: applied 4 (scheduled subscription changes) in 2 ms
(exit 0)
$ billkeeper migrate
schema version 4: already up to date, nothing to do
(exit 0)
$ billkeeper verify
checked 10 customers, 15 invoices, 12 subscriptions, 18 payments
OK
(exit 0)
$ billkeeper mrr
plan     subscriptions  MRR
Seats    2              60.00 EUR
Yearly   1              55.42 USD
Metered  1              5.00 EUR
total MRR: 55.42 USD, 65.00 EUR   ARR: 665.04 USD, 780.00 EUR
(exit 0)
$ billkeeper-0.1.0 migrate
schema version 4
(exit 0)
$ rm -f billing.db-wal billing.db-shm && cp before-0.2.db billing.db
$ billkeeper migrate --status
schema version 3; this build knows up to 4
pending: 4 (scheduled subscription changes); run billkeeper migrate to apply (back up first: billkeeper backup <file>)
(exit 2)
$ billkeeper-0.1.0 overview
status    count
active    3
canceled  5
past_due  1
paused    1
trialing  1
unpaid    1
MRR: 55.42 USD, 65.00 EUR
open invoices: 1
(exit 0)
$ billkeeper migrate
upgraded from schema version 3 to 4: applied 4 (scheduled subscription changes) in 3 ms
(exit 0)
$ BILLKEEPER_DB=busy.db BILLKEEPER_BUSY_TIMEOUT_MS=500 billkeeper migrate
error: busy: the database is busy; nothing was written, retry in a moment
(exit 1)
$ BILLKEEPER_DB=busy.db billkeeper migrate --status
schema version 3; this build knows up to 4
pending: 4 (scheduled subscription changes); run billkeeper migrate to apply (back up first: billkeeper backup <file>)
(exit 2)
$ BILLKEEPER_DB=busy.db billkeeper migrate
upgraded from schema version 3 to 4: applied 4 (scheduled subscription changes) in 6 ms
(exit 0)
```

In order, the walk-through shows:

- 0.1.0 sees the database at schema version 3.
- The new build lists the pending migration without applying it, backs the database up as it is, and upgrades it in a
  few milliseconds. A second `migrate` does nothing.
- `verify` is clean, and the MRR is what 0.1.0 reported before the upgrade.
- 0.1.0 opens the upgraded file without complaint, which is why rolling back means restoring the backup.
- After the restore, the file is at version 3 again, 0.1.0 works on it, and the new build upgrades it again.
- The `busy.db` part: the upgrade gave up cleanly while another process held the lock, left the file at version 3, and
  succeeded once the lock was free.

## For library users

- `Store.open(path)` upgrades, exactly as the command line does. `store.db.migration` then says what it did:
  `{ from, to, applied, lockMs }`.
- `Store.open(path, { migrate: false })` opens the file as it is. From there:
  - `store.db.migrationStatus()` says where the schema stands;
  - `store.db.upgrade()` applies the pending migrations.
- Errors: `MigrationError` (code `migration_failed`), `SchemaTooNewError` (`schema_too_new`) and `BusyError` (`busy`)
  are `BillingError`s with stable codes.

## How this is tested

The tests are in `test/slice9/`. The fixtures are databases written by the 0.1.0 code, committed with the script that
makes them.

| Test file | What it checks |
| --- | --- |
| `upgrade-rows.test.ts` | Every row, every money value and every old schema object is unchanged by the upgrade. |
| `upgrade-then-run.test.ts` | The billing run on an upgraded book, compared with the same book written by the current code, over five months of runs and webhook dispatches. Identical, apart from `schema_migrations.applied_at`. |
| `interrupted-upgrade.test.ts` | SIGKILL at 12 moments, including in the middle of a deliberately slowed upgrade. The database is always either fully upgraded or untouched, and the restart upgrades it. |
| `concurrent-upgrade.test.ts` | Two processes upgrading at once, 8 rounds. A process opening the file while another is mid-upgrade. |
| `newer-schema.test.ts` | The decision above. |
| `backup-restore.test.ts` | Backup before, upgrade, restore, upgrade again to the same result. |
| `migration-steps.test.ts` | Each step made to fail, one test per step: nothing of it stays behind, and the error names it. |
| `old-clients.test.ts` | The recorded pre-0.2 API requests replayed on an upgraded database. OpenAPI and `docs/api.md` agree with the routes. |
| `old-events.test.ts` | Events without a payload version, the dispatcher, `replay-credits`, and the change log rebuilt from events. |
| `verify-upgraded.test.ts` | `verify`, the MRR report and the forecast on upgraded books. |
| `upgrade-speed.test.ts` | 20 000 subscriptions. |
| `migrate-cli.test.ts` | Upgrading twice, `migrate --status`. |
| `configuration.test.ts` | Every environment variable is documented with its real default, and bad values are refused. |
