import { ValidationError } from "./util/errors.js";

export interface Config {
  readonly dbPath: string;
  readonly port: number;
  readonly host: string;
  readonly apiKey: string;
  readonly invoicePrefix: string;
  readonly dueDays: number;
  readonly sellerName: string;
  readonly tickMs: number;
  readonly allowPrivateWebhookHosts: boolean;
  /** How long a write waits for another writer's lock before the request fails with 503 busy. */
  readonly busyTimeoutMs: number;
  /** The command line's JSON log lines on stderr (BILLKEEPER_LOG=on|off). The library never logs unless given a logger. */
  readonly log: boolean;
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  // Digits only: Number() would also take " 80", "0x50", "8e1" and "80.0".
  const n = /^[0-9]{1,10}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new ValidationError(`${key} must be a whole number from ${min} to ${max}`);
  return n;
}

/** A switch: the given values turn it on or off; anything else is a mistake worth stopping for, not a silent "off". */
function flag(env: NodeJS.ProcessEnv, key: string, fallback: boolean, on: string, off: string): boolean {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (raw === on) return true;
  if (raw === off) return false;
  throw new ValidationError(`${key} must be ${on} or ${off}`);
}

function text(env: NodeJS.ProcessEnv, key: string, fallback: string, pattern: RegExp, rule: string): string {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (!pattern.test(raw)) throw new ValidationError(`${key} must be ${rule}`);
  return raw;
}

/** Read configuration from the environment. The API key has no default: the server refuses to start without one. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    dbPath: env["BILLKEEPER_DB"] || "billkeeper.db",
    port: int(env, "BILLKEEPER_PORT", 8080, 1, 65535),
    host: env["BILLKEEPER_HOST"] || "127.0.0.1",
    apiKey: env["BILLKEEPER_API_KEY"] ?? "",
    invoicePrefix: text(env, "BILLKEEPER_INVOICE_PREFIX", "INV", /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/, "1 to 20 letters, digits, _ or -, starting with a letter or digit"),
    dueDays: int(env, "BILLKEEPER_DUE_DAYS", 14, 0, 365),
    sellerName: text(env, "BILLKEEPER_SELLER_NAME", "Billkeeper", /^[^\u0000-\u001f\u007f]{1,200}$/, "1 to 200 characters, with no control characters"),
    tickMs: int(env, "BILLKEEPER_TICK_MS", 30_000, 1000, 3_600_000),
    allowPrivateWebhookHosts: flag(env, "BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS", false, "1", "0"),
    busyTimeoutMs: int(env, "BILLKEEPER_BUSY_TIMEOUT_MS", 5000, 0, 600_000),
    log: flag(env, "BILLKEEPER_LOG", true, "on", "off"),
  };
}
