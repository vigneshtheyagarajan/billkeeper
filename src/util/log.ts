export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Where Billkeeper writes operational log lines (`logger` in the Billing options). docs/operations.md lists every message. */
export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** Keys whose values must never reach a log line. */
const SECRET_KEYS = /secret|token|password|authorization|api[-_]?key|card/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[deep]";
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = SECRET_KEYS.test(k) ? "[redacted]" : redact(v, depth + 1);
    return out;
  }
  return value;
}

/** One JSON object per line, secrets redacted. */
export function jsonLogger(write: (line: string) => void = (l) => void process.stderr.write(l + "\n"), min: Level = "info", now: () => number = Date.now): Logger {
  const emit = (level: Level, msg: string, fields?: Record<string, unknown>): void => {
    if (ORDER[level] < ORDER[min]) return;
    write(JSON.stringify({ t: new Date(now()).toISOString(), level, msg, ...(fields ? (redact(fields) as Record<string, unknown>) : {}) }));
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

/** The default logger: writes nothing. */
export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
