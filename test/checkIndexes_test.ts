import { assertEquals } from "https://deno.land/std@0.192.0/testing/asserts.ts";
import { indexGaps, indexSignature } from "../scripts/checkIndexes.ts";
import type { CompositeIndex } from "../helper/firestore/firestoreService.ts";

/**
 * scripts/checkIndexes.ts: which indexes of firestore.indexes.json the
 * database lacks. Firestore is not reached.
 *
 * Run: deno test --allow-env --allow-read test/checkIndexes_test.ts
 */

const NAME = { fieldPath: "__name__", order: "ASCENDING" };

const index = (collectionGroup: string, fields: CompositeIndex["fields"], state?: string): CompositeIndex => ({
  collectionGroup,
  queryScope: "COLLECTION",
  fields,
  state,
});

const TODAY = [{ fieldPath: "providerId", order: "ASCENDING" }, { fieldPath: "scheduledAt", order: "ASCENDING" }];
const SEARCH = [{ fieldPath: "clientId", order: "ASCENDING" }, { fieldPath: "searchTokens", arrayConfig: "CONTAINS" }];
const NEWEST_FIRST = [{ fieldPath: "providerId", order: "ASCENDING" }, { fieldPath: "scheduledAt", order: "DESCENDING" }];

Deno.test("index signature: the same with or without the __name__ field the Admin API appends", () => {
  assertEquals(indexSignature(index("consultations", TODAY)), "consultations (COLLECTION): providerId ASCENDING, scheduledAt ASCENDING");
  assertEquals(indexSignature(index("consultations", [...TODAY, NAME])), indexSignature(index("consultations", TODAY)));
  assertEquals(indexSignature(index("matters", SEARCH)), "matters (COLLECTION): clientId ASCENDING, searchTokens CONTAINS");
});

Deno.test("index gaps: none when every wanted index is deployed and READY", () => {
  const wanted = [index("consultations", TODAY), index("matters", SEARCH)];
  const deployed = [index("matters", [...SEARCH, NAME], "READY"), index("consultations", [...TODAY, NAME], "READY")];
  assertEquals(indexGaps(wanted, deployed), []);
});

Deno.test("index gaps: a missing index and one still building are both reported", () => {
  const wanted = [index("consultations", TODAY), index("matters", SEARCH)];
  const deployed = [index("matters", [...SEARCH, NAME], "CREATING"), index("consultations", [...NEWEST_FIRST, NAME], "READY")];
  assertEquals(indexGaps(wanted, deployed), [
    { index: "consultations (COLLECTION): providerId ASCENDING, scheduledAt ASCENDING", state: "MISSING" },
    { index: "matters (COLLECTION): clientId ASCENDING, searchTokens CONTAINS", state: "CREATING" },
  ]);
});

Deno.test("firestore.indexes.json: no index is listed twice", async () => {
  const file = await Deno.readTextFile(new URL("../firestore.indexes.json", import.meta.url));
  const signatures = (JSON.parse(file) as { indexes: CompositeIndex[] }).indexes.map(indexSignature);
  assertEquals(signatures.length, new Set(signatures).size);
});
