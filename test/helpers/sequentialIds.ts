/**
 * Sequential ids (prefix_0000000000000001, ...) instead of random ones, for the randomized engine tests. With random
 * ids, "the n-th customer" depends on how random ids sort, so the same fast-check seed would play a different sequence
 * each time. Sequential ids keep the documented shape (prefix + 16 characters of the Crockford alphabet) and make every
 * run reproducible from its seed. Use it from a mock factory, which supplies the real module (this file must not import
 * src/util/ids.js itself, or the mock would wait on itself):
 *
 *   vi.mock("../../src/util/ids.js", async (importOriginal) => sequentialIds(await importOriginal()));
 */
export function sequentialIds<T extends { ID_PREFIXES: Record<string, string> }>(real: T): T {
  let counter = 0;
  const newId = (prefix: string): string => `${prefix}_${String(++counter).padStart(16, "0")}`;
  return { ...real, newId, idFor: (kind: string) => newId(real.ID_PREFIXES[kind] as string) };
}
