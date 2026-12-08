import { ValidationError } from "../util/errors.js";
import { asObject, fieldsOf, isEmail, optBool, optMetadata, optString, reqString } from "../util/validate.js";

export interface Customer {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  /** Fixed when the first subscription is created; every later subscription must use the same currency. */
  readonly currency: string | null;
  readonly country: string | null;
  readonly region: string | null;
  readonly taxId: string | null;
  readonly business: boolean;
  /** Credit the customer holds, in `currency` minor units. Applied to the next invoices. Never negative. */
  readonly balance: number;
  readonly metadata: Record<string, string>;
  readonly createdAt: number;
  readonly deletedAt: number | null;
}

export interface CustomerInput {
  readonly email: string;
  readonly name: string;
  readonly country: string | null;
  readonly region: string | null;
  readonly taxId: string | null;
  readonly business: boolean;
  readonly metadata: Record<string, string>;
}

function country(o: Record<string, unknown>): string | null {
  const c = optString(o, "country", 2);
  if (c === undefined) return null;
  if (!/^[A-Za-z]{2}$/.test(c)) throw new ValidationError("country must be a two-letter code");
  return c.toUpperCase();
}

export function parseCustomerInput(body: unknown): CustomerInput {
  const o = fieldsOf(body, ["email", "name", "country", "region", "taxId", "business", "metadata"]);
  const email = reqString(o, "email", 254).trim().toLowerCase();
  if (!isEmail(email)) throw new ValidationError("email is not a valid address");
  const region = optString(o, "region", 10);
  const taxId = optString(o, "taxId", 40);
  return {
    email,
    name: reqString(o, "name", 200),
    country: country(o),
    region: region === undefined ? null : region.toUpperCase(),
    taxId: taxId === undefined ? null : taxId.replace(/\s+/g, "").toUpperCase(),
    business: optBool(o, "business") ?? false,
    metadata: optMetadata(o),
  };
}

export interface CustomerPatch {
  readonly email?: string;
  readonly name?: string;
  readonly country?: string | null;
  readonly region?: string | null;
  readonly taxId?: string | null;
  readonly business?: boolean;
  readonly metadata?: Record<string, string>;
}

export function parseCustomerPatch(body: unknown): CustomerPatch {
  const o = asObject(body);
  const allowed = new Set(["email", "name", "country", "region", "taxId", "business", "metadata"]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new ValidationError(`${k} cannot be changed on a customer`);
  const patch: { -readonly [K in keyof CustomerPatch]: CustomerPatch[K] } = {};
  if (o.email !== undefined) {
    const email = reqString(o, "email", 254).trim().toLowerCase();
    if (!isEmail(email)) throw new ValidationError("email is not a valid address");
    patch.email = email;
  }
  if (o.name !== undefined) patch.name = reqString(o, "name", 200);
  if ("country" in o) patch.country = o.country === null ? null : country(o);
  if ("region" in o) patch.region = o.region === null ? null : (optString(o, "region", 10) ?? "").toUpperCase() || null;
  if ("taxId" in o) patch.taxId = o.taxId === null ? null : (optString(o, "taxId", 40) ?? "").replace(/\s+/g, "").toUpperCase() || null;
  if (o.business !== undefined) patch.business = optBool(o, "business") as boolean;
  if (o.metadata !== undefined) patch.metadata = optMetadata(o);
  return patch;
}

export function applyPatch(c: Customer, p: CustomerPatch): Customer {
  return {
    ...c,
    email: p.email ?? c.email,
    name: p.name ?? c.name,
    country: p.country === undefined ? c.country : p.country,
    region: p.region === undefined ? c.region : p.region,
    taxId: p.taxId === undefined ? c.taxId : p.taxId,
    business: p.business ?? c.business,
    metadata: p.metadata ?? c.metadata,
  };
}

/** A tax id must at least start with a country code and have a body; real validation is the tax authority's job. */
export function looksLikeTaxId(id: string): boolean {
  return /^[A-Z]{2}[A-Z0-9]{2,20}$/.test(id);
}
