import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ValidationError } from "../util/errors.js";
import { fieldsOf, optBool, reqArray, reqString } from "../util/validate.js";
import { EVENT_TYPES } from "./events.js";
import { MINUTE, HOUR } from "../util/clock.js";

export interface Webhook {
  readonly id: string;
  readonly url: string;
  /** Used to sign each delivery. Shown once, when the endpoint is created. */
  readonly secret: string;
  /** Event types or patterns ("invoice.*", "*"). */
  readonly events: readonly string[];
  readonly active: boolean;
  readonly createdAt: number;
}

export type DeliveryStatus = "pending" | "delivered" | "dead";

export interface Delivery {
  readonly id: string;
  readonly webhookId: string;
  readonly eventSeq: number;
  readonly status: DeliveryStatus;
  readonly attempts: number;
  readonly nextAttemptAt: number | null;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly deliveredAt: number | null;
}

export interface WebhookInput {
  readonly url: string;
  readonly events: readonly string[];
}

const PATTERN_OK = (p: string): boolean =>
  p === "*" || (EVENT_TYPES as readonly string[]).includes(p) || (p.endsWith(".*") && EVENT_TYPES.some((t) => t.startsWith(p.slice(0, -1))));

export function parseWebhookInput(body: unknown): WebhookInput {
  const o = fieldsOf(body, ["url", "events"]);
  const url = reqString(o, "url", 2000);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError("url is not a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new ValidationError("url must use http or https");
  if (parsed.username || parsed.password) throw new ValidationError("url must not contain credentials");
  const raw = o["events"] === undefined ? ["*"] : reqArray(o, "events", 50);
  if (raw.length === 0) throw new ValidationError("events must not be empty");
  const events: string[] = [];
  for (const e of raw) {
    if (typeof e !== "string" || !PATTERN_OK(e)) throw new ValidationError(`unknown event type or pattern: ${String(e)}`);
    if (!events.includes(e)) events.push(e);
  }
  return { url: parsed.toString(), events };
}

export function parseWebhookActive(body: unknown): boolean {
  const v = optBool(fieldsOf(body, ["active"]), "active");
  if (v === undefined) throw new ValidationError("active is required");
  return v;
}

export function newSecret(): string {
  return `whsec_${randomBytes(24).toString("hex")}`;
}

/** The header value sent with each delivery: `t=<unix seconds>,v1=<hex hmac of "t.body">`. */
export function signPayload(secret: string, body: string, timestampMs: number): string {
  const t = Math.floor(timestampMs / 1000);
  const mac = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${mac}`;
}

/** What a receiver runs. Rejects a bad signature and anything older than `toleranceMs`. */
export function verifySignature(secret: string, body: string, header: string, nowMs: number, toleranceMs = 5 * MINUTE): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts["t"]);
  const sig = parts["v1"];
  if (!Number.isFinite(t) || typeof sig !== "string") return false;
  if (Math.abs(nowMs - t * 1000) > toleranceMs) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(sig, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Delays between delivery attempts. After the last one the delivery is dead. */
export const DELIVERY_BACKOFF_MS: readonly number[] = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR, 24 * HOUR];

export function nextDeliveryAttempt(attemptsMade: number, now: number): number | null {
  const delay = DELIVERY_BACKOFF_MS[attemptsMade - 1];
  return delay === undefined ? null : now + delay;
}

export function maskSecret(secret: string): string {
  return secret.length <= 10 ? "whsec_***" : `${secret.slice(0, 10)}***`;
}
