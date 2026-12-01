/**
 * scripts/checkIndexes.ts — does the database have every index the code needs?
 *
 *   deno run --allow-env --allow-read --allow-net scripts/checkIndexes.ts
 *
 * Read-only. Compares firestore.indexes.json with the composite indexes
 * deployed in the project of SERVICE_ACCOUNT_KEY and lists each one that is
 * missing or still building. Exit code 1 when there is any. A query whose
 * index is missing answers 503 `database_index_missing`.
 *
 * Deploy them: firebase deploy --only firestore:indexes --project <project>
 * (firebase.json points at firestore.indexes.json). Run this after every
 * change to firestore.indexes.json and before each production deploy.
 */
import { loadSync } from "dotenv/mod.ts";
import { type CompositeIndex, listCompositeIndexes } from "../helper/firestore/firestoreService.ts";

export interface IndexGap {
  index: string;
  /** MISSING, or the state Firestore reports while it is not READY (CREATING, NEEDS_REPAIR). */
  state: string;
}

/** One line that names an index. The Admin API appends `__name__` to every index; the file only sometimes does. */
export function indexSignature(index: CompositeIndex): string {
  const fields = index.fields
    .filter((f) => f.fieldPath !== "__name__")
    .map((f) => `${f.fieldPath} ${f.order ?? f.arrayConfig}`);
  return `${index.collectionGroup} (${index.queryScope}): ${fields.join(", ")}`;
}

/** Pure: the wanted indexes that are not deployed and READY. */
export function indexGaps(wanted: CompositeIndex[], deployed: CompositeIndex[]): IndexGap[] {
  const stateOf = new Map(deployed.map((index) => [indexSignature(index), index.state ?? "READY"]));
  return wanted
    .map((index) => ({ index: indexSignature(index), state: stateOf.get(indexSignature(index)) ?? "MISSING" }))
    .filter((gap) => gap.state !== "READY");
}

async function wantedIndexes(): Promise<CompositeIndex[]> {
  const file = await Deno.readTextFile(new URL("../firestore.indexes.json", import.meta.url));
  return (JSON.parse(file) as { indexes: CompositeIndex[] }).indexes;
}

if (import.meta.main) {
  loadSync({ export: true, allowEmptyValues: true, examplePath: null });
  const wanted = await wantedIndexes();
  const gaps = indexGaps(wanted, await listCompositeIndexes());
  for (const gap of gaps) console.log(`${gap.state.padEnd(12)} ${gap.index}`);
  console.log(
    gaps.length
      ? `${gaps.length} of ${wanted.length} indexes are not ready. Deploy: firebase deploy --only firestore:indexes`
      : `All ${wanted.length} indexes are deployed and ready.`,
  );
  Deno.exit(gaps.length ? 1 : 0);
}
