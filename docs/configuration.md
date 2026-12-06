# Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `BILLKEEPER_DB` | `billkeeper.db` | Path of the SQLite file |
| `BILLKEEPER_API_KEY` | none | Required by `serve`; at least 16 characters |
| `BILLKEEPER_PORT` | `8080` | Port to listen on |
| `BILLKEEPER_HOST` | `127.0.0.1` | Interface to bind; use a reverse proxy with TLS in front of anything public |
| `BILLKEEPER_INVOICE_PREFIX` | `INV` | Invoice numbers are `<prefix>-<year>-<six digits>` |
| `BILLKEEPER_DUE_DAYS` | `14` | Days between issue and due date |
| `BILLKEEPER_SELLER_NAME` | `Billkeeper` | Shown on rendered invoices |
| `BILLKEEPER_TICK_MS` | `30000` | How often the server runs billing and sends webhooks |
| `BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS` | off | Set to `1` to allow webhook URLs on private networks (development only) |

Tax rates, the tax configuration and the dunning policy are stored in the database and changed through the API.
