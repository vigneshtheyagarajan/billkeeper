/**
 * Remove card details from text Billkeeper does not control (gateway error and decline messages) before it is stored,
 * returned or logged (BUG-35; SECURITY.md: "Billkeeper never stores card numbers"). A card number is 13 to 19 digits,
 * possibly grouped with spaces or dashes; a security code is 3 or 4 digits after "cvc", "cvv", "cvv2", "cid" or
 * "security code".
 */
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
const CVC = /\b(?:cvc2?|cvv2?|cid|security code)\b\s*[:=#]?\s*\d{3,4}\b/gi;

export function redactCardData(text: string): string {
  return text.replace(CVC, "[security code removed]").replace(CARD, "[card number removed]");
}

/** The same error (same class, so `instanceof` still works), with card details removed from its message and stack. */
export function redactError(e: unknown): unknown {
  if (!(e instanceof Error)) return typeof e === "string" ? redactCardData(e) : e;
  const safe = new Error(redactCardData(e.message));
  Object.setPrototypeOf(safe, Object.getPrototypeOf(e) as object);
  safe.name = e.name;
  safe.stack = redactCardData(e.stack ?? `${e.name}: ${e.message}`);
  return safe;
}
