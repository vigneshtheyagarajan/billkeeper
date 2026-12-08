import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32 without i, l, o, u

/** A random id with a readable prefix, such as `cus_4k9m2x7q1b8d5f3h`. 80 random bits. */
export function newId(prefix: string): string {
  const bytes = randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) out += ALPHABET[(bytes[i] as number) & 31];
  return `${prefix}_${out}`;
}

export const ID_PREFIXES = {
  customer: "cus",
  plan: "plan",
  subscription: "sub",
  invoice: "inv",
  line: "li",
  coupon: "cpn",
  payment: "pay",
  refund: "re",
  usage: "use",
  taxRate: "tax",
  event: "evt",
  webhook: "whk",
  delivery: "dlv",
  creditNote: "cn",
  scheduledChange: "sch",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

export function idFor(kind: IdKind): string {
  return newId(ID_PREFIXES[kind]);
}

/** True when `id` looks like one made by `idFor(kind)`. Does not check that it exists. */
export function isIdOf(kind: IdKind, id: unknown): id is string {
  if (typeof id !== "string") return false;
  const prefix = `${ID_PREFIXES[kind]}_`;
  if (!id.startsWith(prefix) || id.length !== prefix.length + 16) return false;
  for (let i = prefix.length; i < id.length; i++) if (!ALPHABET.includes(id[i] as string)) return false;
  return true;
}
