export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * Rows keep their whole document as JSON in `data`; the other columns exist only to be indexed, looked up or made
 * unique. Money is always an integer number of minor units, never a float.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "core tables",
    sql: `
      CREATE TABLE customers (
        id TEXT PRIMARY KEY,
        email_key TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE UNIQUE INDEX customers_email_live ON customers (email_key) WHERE deleted = 0;
      CREATE TABLE plans (
        id TEXT PRIMARY KEY,
        active INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE coupons (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE redemptions (
        subscription_id TEXT PRIMARY KEY,
        coupon_id TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE tax_rates (
        id TEXT PRIMARY KEY,
        country TEXT NOT NULL,
        active INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers (id),
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL,
        due_at INTEGER,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX subscriptions_customer ON subscriptions (customer_id);
      CREATE INDEX subscriptions_due ON subscriptions (due_at) WHERE due_at IS NOT NULL;
      CREATE TABLE invoices (
        id TEXT PRIMARY KEY,
        number TEXT UNIQUE,
        customer_id TEXT NOT NULL REFERENCES customers (id),
        subscription_id TEXT,
        status TEXT NOT NULL,
        next_attempt_at INTEGER,
        period_start INTEGER,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX invoices_customer ON invoices (customer_id, created_at);
      CREATE INDEX invoices_subscription ON invoices (subscription_id, period_start);
      CREATE INDEX invoices_retry ON invoices (next_attempt_at) WHERE next_attempt_at IS NOT NULL;
      CREATE UNIQUE INDEX invoices_one_per_period ON invoices (subscription_id, period_start)
        WHERE subscription_id IS NOT NULL AND period_start IS NOT NULL AND status <> 'void';
    `,
  },
  {
    version: 2,
    name: "usage, payments and credit",
    sql: `
      CREATE TABLE usage_records (
        id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
        meter TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (subscription_id, idempotency_key)
      );
      CREATE INDEX usage_window ON usage_records (subscription_id, meter, ts);
      CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL REFERENCES invoices (id),
        customer_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX payments_invoice ON payments (invoice_id);
      CREATE TABLE refunds (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL REFERENCES payments (id),
        invoice_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE credit_notes (
        id TEXT PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        invoice_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE balance_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id TEXT NOT NULL REFERENCES customers (id),
        amount INTEGER NOT NULL,
        balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
        reason TEXT NOT NULL,
        ref TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX balance_entries_customer ON balance_entries (customer_id, id);
    `,
  },
  {
    version: 3,
    name: "events, webhooks and settings",
    sql: `
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        subject TEXT NOT NULL,
        customer_id TEXT,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX events_type ON events (type, seq);
      CREATE INDEX events_customer ON events (customer_id, seq);
      CREATE TABLE webhooks (
        id TEXT PRIMARY KEY,
        active INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES webhooks (id),
        event_seq INTEGER NOT NULL REFERENCES events (seq),
        status TEXT NOT NULL,
        next_attempt_at INTEGER,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (webhook_id, event_seq)
      );
      CREATE INDEX deliveries_due ON deliveries (next_attempt_at) WHERE status = 'pending';
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE sequences (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
      CREATE TABLE idempotency_keys (
        key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        response TEXT NOT NULL,
        status INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 4,
    name: "scheduled subscription changes",
    // One row per change, kept after it is settled as the record of what happened. A change leaves 'pending' exactly
    // once (the store's settle is a compare-and-set on status). The partial unique index allows one pending change per
    // subscription and instant, and is also the index for "this subscription's pending changes in date order".
    sql: `
      CREATE TABLE scheduled_changes (
        id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL REFERENCES subscriptions (id),
        status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'skipped', 'canceled')),
        effective_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        settled_at INTEGER,
        data TEXT NOT NULL,
        CHECK ((status = 'pending') = (settled_at IS NULL))
      );
      CREATE UNIQUE INDEX scheduled_changes_pending ON scheduled_changes (subscription_id, effective_at) WHERE status = 'pending';
      CREATE INDEX scheduled_changes_subscription ON scheduled_changes (subscription_id, effective_at, created_at);
    `,
  },
];
