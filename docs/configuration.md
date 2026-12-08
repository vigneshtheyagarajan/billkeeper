# Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `BILLKEEPER_DB` | `billkeeper.db` | Path of the SQLite file. Opening it upgrades its schema (see [upgrading.md](upgrading.md)); `billkeeper backup` and `billkeeper migrate --status` never do |
| `BILLKEEPER_API_KEY` | none | Required by `serve`; at least 16 characters |
| `BILLKEEPER_PORT` | `8080` | Port to listen on: a whole number from 1 to 65535 |
| `BILLKEEPER_HOST` | `127.0.0.1` | Interface to bind; use a reverse proxy with TLS in front of anything public |
| `BILLKEEPER_INVOICE_PREFIX` | `INV` | Invoice numbers are `<prefix>-<year>-<six digits>`. 1 to 20 letters, digits, `_` or `-`, starting with a letter or digit |
| `BILLKEEPER_DUE_DAYS` | `14` | Days between issue and due date: 0 to 365 |
| `BILLKEEPER_SELLER_NAME` | `Billkeeper` | Shown on rendered invoices: 1 to 200 characters, no control characters |
| `BILLKEEPER_TICK_MS` | `30000` | How often the server runs billing and sends webhooks, in milliseconds: 1000 to 3600000 |
| `BILLKEEPER_LOG` | `on` | `on` or `off`. The command line writes JSON log lines to stderr (one per applied scheduled change; never personal data or secrets); `off` silences them |
| `BILLKEEPER_BUSY_TIMEOUT_MS` | `5000` | 0 to 600000. How long a write waits for another writer's lock (another engine, a backup). After that the request fails with `503` `busy` and `Retry-After: 1`; nothing was written and it is safe to send again |
| `BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS` | `0` | `1` allows webhook URLs on private networks (development only); `0` refuses them |

Tax rates, the tax configuration and the dunning policy are stored in the database and changed through the API.

A value that is not allowed stops the command with a message naming the variable and what it accepts, for example
`error: validation_failed: BILLKEEPER_PORT must be a whole number from 1 to 65535` (exit code 1). Numbers are digits
only (`8e3`, `0x50`, ` 80` are refused), and switches take exactly the two values listed: before 0.2 a value such as
`BILLKEEPER_LOG=OFF` or `BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS=true` was silently taken as the other setting. An empty
value means the default. `test/slice9/configuration.test.ts` checks that every variable the code reads is in this
table with its real default.
