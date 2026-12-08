/** Base class for every error Billkeeper throws on purpose. `code` is stable and safe to show to API clients. */
export class BillingError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number = 400,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }

  toJSON(): { error: { code: string; message: string; details?: Record<string, unknown> } } {
    const body: { code: string; message: string; details?: Record<string, unknown> } = { code: this.code, message: this.message };
    if (this.details !== undefined) body.details = this.details;
    return { error: body };
  }
}

/** The input is malformed or breaks a rule that does not depend on stored state. */
export class ValidationError extends BillingError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "validation_failed", 400, details);
  }
}

/** The object asked for does not exist (HTTP 404, code not_found). */
export class NotFoundError extends BillingError {
  constructor(kind: string, id: string) {
    super(`${kind} ${id} does not exist`, "not_found", 404, { kind, id });
  }
}

/** The request would clash with something that already exists (a duplicate code, an idempotency key). */
export class ConflictError extends BillingError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "conflict", 409, details);
  }
}

/** The object exists but is in a state that does not allow this action. */
export class StateError extends BillingError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "invalid_state", 409, details);
  }
}

/** A request without the right API key (HTTP 401, code unauthorized). */
export class AuthError extends BillingError {
  constructor(message = "missing or invalid API key") {
    super(message, "unauthorized", 401);
  }
}

/** A payment gateway failed in a way that says nothing about the card (timeouts, 5xx). Retry later. */
export class GatewayError extends BillingError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "gateway_error", 502, details);
  }
}

/**
 * The database is locked by another writer (another engine, a backup, a long transaction) for longer than the busy
 * timeout. Nothing was written; the same request can be sent again (with the same Idempotency-Key, if it had one).
 */
export class BusyError extends BillingError {
  constructor(message = "the database is busy; nothing was written, retry in a moment") {
    super(message, "busy", 503, { retryable: true });
  }
}

/**
 * The database was written by a newer Billkeeper: its schema has migrations this build does not know. This build
 * refuses to touch it (it could misread or damage what the newer version wrote). Use the newer version, or restore the
 * backup taken before the upgrade.
 */
export class SchemaTooNewError extends BillingError {
  constructor(found: number, known: number) {
    super(
      `this database is at schema version ${found}, written by a newer Billkeeper; this build knows schema versions up to ${known} and will not open it. Run the newer version, or restore the backup taken before it upgraded the database (docs/upgrading.md)`,
      "schema_too_new",
      500,
      { found, known },
    );
  }
}

/** One step of a database upgrade failed. The whole upgrade was rolled back: the database is as it was before. */
export class MigrationError extends BillingError {
  constructor(version: number, name: string, from: number, cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(
      `migration ${version} (${name}) failed: ${why}. Nothing was changed: the database is still at schema version ${from}`,
      "migration_failed",
      500,
      { version, name, from },
    );
  }
}

/** Whether an error is one Billkeeper threw on purpose, with a stable `code` that is safe to show to a client. */
export function isBillingError(e: unknown): e is BillingError {
  return e instanceof BillingError;
}
