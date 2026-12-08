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

export function isBillingError(e: unknown): e is BillingError {
  return e instanceof BillingError;
}
