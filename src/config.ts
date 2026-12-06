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
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ValidationError(`${key} must be a whole number from ${min} to ${max}`);
  return n;
}

/** Read configuration from the environment. The API key has no default: the server refuses to start without one. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    dbPath: env["BILLKEEPER_DB"] || "billkeeper.db",
    port: int(env, "BILLKEEPER_PORT", 8080, 1, 65535),
    host: env["BILLKEEPER_HOST"] || "127.0.0.1",
    apiKey: env["BILLKEEPER_API_KEY"] ?? "",
    invoicePrefix: env["BILLKEEPER_INVOICE_PREFIX"] || "INV",
    dueDays: int(env, "BILLKEEPER_DUE_DAYS", 14, 0, 365),
    sellerName: env["BILLKEEPER_SELLER_NAME"] || "Billkeeper",
    tickMs: int(env, "BILLKEEPER_TICK_MS", 30_000, 1000, 3_600_000),
    allowPrivateWebhookHosts: env["BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS"] === "1",
  };
}
