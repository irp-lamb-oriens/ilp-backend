/**
 * helper/publicContent.ts
 * ──────────────────────────────────────────────────────────────────────────
 * What a page without sign-in may show. Records written by a seed script
 * (seedTestData, seedPlaceholders, seedDemo: `seed`, `placeholder` or
 * `isPlaceholder` true, or an id starting seed_, ph_ or demo_) are test
 * content. They stay visible to staff, but never reach a public page.
 *
 * QA 15 Nov: the Costa Rica page showed "New residency requirements"
 * (updates/seed_update_1), a seed row published like a real legal update.
 * Every public list of updates, templates, guides and articles goes through
 * publicOnly(); test/publicContent_test.ts checks that they do.
 */

type Doc = Record<string, unknown>;

const SEED_ID = /^(seed_|ph_|demo_)/;

export function isSeedRecord(doc: unknown): boolean {
  if (!doc || typeof doc !== "object") return false;
  const d = doc as Doc;
  return d.seed === true || d.placeholder === true || d.isPlaceholder === true || (typeof d.id === "string" && SEED_ID.test(d.id));
}

/** The records a public page may show. */
export function publicOnly<T>(docs: T[]): T[] {
  return docs.filter((d) => !isSeedRecord(d));
}
