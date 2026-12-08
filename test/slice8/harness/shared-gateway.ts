import { DatabaseSync } from "node:sqlite";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../../src/gateway/gateway.js";

/**
 * A fake payment gateway shared by several processes, like a real one: its state is one SQLite file. A charge is
 * idempotent by key across every process (the first answer for a key is the answer), customers listed in `declines`
 * are refused, and each call can wait `delayMs` first so two engines really overlap on it.
 */
export class SharedGateway implements PaymentGateway {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly delayMs: () => number = () => 0, private readonly afterMs: () => number = () => 0) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS charges (key TEXT PRIMARY KEY, customer TEXT NOT NULL, amount INTEGER NOT NULL, ok INTEGER NOT NULL, ref TEXT NOT NULL, pid INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, pid INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS declines (customer TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS sent (id INTEGER PRIMARY KEY AUTOINCREMENT, delivery TEXT NOT NULL, event TEXT NOT NULL, pid INTEGER NOT NULL);`);
  }

  async charge(req: ChargeRequest): Promise<ChargeResult> {
    const wait = this.delayMs();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.db.prepare("INSERT INTO calls (key, pid) VALUES (?, ?)").run(req.idempotencyKey, process.pid);
    const declined = this.db.prepare("SELECT 1 AS x FROM declines WHERE customer = ?").get(req.customerId) !== undefined;
    const ref = `ch_shared_${req.idempotencyKey.replace(/[^A-Za-z0-9]/g, "_")}`;
    this.db.prepare("INSERT OR IGNORE INTO charges (key, customer, amount, ok, ref, pid) VALUES (?, ?, ?, ?, ?, ?)").run(req.idempotencyKey, req.customerId, req.amount, declined ? 0 : 1, ref, process.pid);
    const row = this.db.prepare("SELECT ok, ref FROM charges WHERE key = ?").get(req.idempotencyKey) as { ok: number; ref: string };
    // The charge is made; the answer takes a while to come back (a process killed now has charged but not recorded).
    const after = this.afterMs();
    if (after > 0) await new Promise((r) => setTimeout(r, after));
    return row.ok === 1 ? { ok: true, ref: row.ref } : { ok: false, code: "insufficient_funds", message: "declined", ref: row.ref };
  }

  async refund(_req: RefundRequest): Promise<RefundResult> {
    return { ok: true, ref: `re_shared_${Date.now()}` };
  }

  /** A webhook "sent" by a dispatcher: recorded so the test can check that no delivery went out twice. */
  recordSent(delivery: string, event: string): void {
    this.db.prepare("INSERT INTO sent (delivery, event, pid) VALUES (?, ?, ?)").run(delivery, event, process.pid);
  }

  close(): void {
    this.db.close();
  }
}
