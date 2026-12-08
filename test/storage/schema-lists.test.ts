import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EVENT_TYPES } from "../../src/core/events.js";
import { parseWebhookInput } from "../../src/core/webhooks.js";
import { TABLES, snapshot } from "../../src/storage/backup.js";
import { Db } from "../../src/storage/db.js";
import { MIGRATIONS } from "../../src/storage/migrations.js";
import { Store } from "../../src/storage/store.js";

/** The events added for scheduled changes. */
const SCHEDULING_EVENTS = [
  "subscription.coupon_removed",
  "subscription.change_scheduled",
  "subscription.scheduled_change_applied",
  "subscription.scheduled_change_skipped",
  "subscription.scheduled_change_canceled",
] as const;

/** The hand-written lists that must follow the schema and the event catalogue. */
describe("lists kept in step", () => {
  it("migrations are numbered 1..n without gaps or repeats, and a new database is at the last one", () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    expect(new Set(MIGRATIONS.map((m) => m.name)).size).toBe(MIGRATIONS.length);
    const db = new Db(":memory:");
    expect(db.schemaVersion()).toBe(MIGRATIONS.length);
    db.close();
  });

  it("the backup snapshot counts every table the migrations create", () => {
    const db = new Db(":memory:");
    const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => String(r["name"]));
    db.close();
    expect([...TABLES].sort()).toEqual(tables.filter((t) => t !== "schema_migrations").sort());
    const snap = snapshot(Store.open(), 0);
    expect(Object.keys(snap.counts).sort()).toEqual([...TABLES].sort());
    expect(snap.version).toBe(MIGRATIONS.length);
  });

  it("the scheduled-change events are in the catalogue, so webhooks can subscribe to them", () => {
    for (const t of SCHEDULING_EVENTS) expect(EVENT_TYPES).toContain(t);
    expect(parseWebhookInput({ url: "https://example.com/h", events: [...SCHEDULING_EVENTS] }).events).toEqual([...SCHEDULING_EVENTS]);
  });

  it("the design note names every scheduled-change event", () => {
    const doc = readFileSync(new URL("../../docs/scheduled-changes.md", import.meta.url), "utf8");
    for (const t of SCHEDULING_EVENTS) expect(doc, t).toContain(t);
  });
});
