/**
 * helper/firestore/firestoreService.ts
 *
 * Centralized Firestore transport service.
 *
 * Every CRUD operation funnels through this module so that URL building,
 * auth, value conversion, error normalization, and logging live in exactly
 * one place. The `db/*.ts` adapters delegate here and keep their stable
 * signatures, so call sites never change.
 *
 * Inspired by the IRP-dashboard-server's single `firestore.ts` service
 * (readDocument / writeDocument / updateDocument / queryCollection /
 * deleteDocument) plus its paginated `listDocuments` helper. Not a migration:
 * the ILP value converters and URL getters are reused as-is.
 */

import { cachedRead, invalidateCollection } from "./readCache.ts";
import fetchWithAuth from "../fetchWithAuth.ts";
import log from "../log.ts";
import {
  getFirestoreCollectionUrl,
  getFirestoreDocumentUrl,
  getFirestoreIndexesUrl,
  getFirestoreRunQueryUrl,
} from "./firestoreUrlGetters.ts";
import { toFirestoreDocument, toFirestoreValue } from "./toFirestoreValue.ts";
import { fromFirestoreFields } from "./fromFirestoreValue.ts";
import { applyPlaceholderScope, placeholderExcluded } from "../placeholderScope.ts";
import { meterRead } from "./readMeter.ts";

/** A document as returned to callers: Firestore id plus decoded fields. */
export interface FirestoreDocument {
  id: string;
  [key: string]: unknown;
}

/** Equality/range filter for a structured query. */
export interface QueryFilter {
  field: string;
  op:
    | "EQUAL"
    | "NOT_EQUAL"
    | "LESS_THAN"
    | "LESS_THAN_OR_EQUAL"
    | "GREATER_THAN"
    | "GREATER_THAN_OR_EQUAL"
    | "ARRAY_CONTAINS"
    | "IN"; // value: an array of at most 30 values
  value: unknown;
}

/** Optional ordering for a structured query. */
export interface OrderBy {
  field: string;
  direction?: "ASCENDING" | "DESCENDING";
}

/**
 * Normalized Firestore failure. Every operation throws this same shape so
 * callers and the error detector can classify a fault uniformly.
 */
/** Operations that only read; every other operation is a write and clears the read cache of its collection. */
const READ_OPS = new Set(["GET", "list", "query"]);

export class FirestoreError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly target: string,
    body: string,
  ) {
    super(`Firestore ${operation} failed (${status}) for ${target}: ${body}`);
    this.name = "FirestoreError";
  }
}

/**
 * The single request funnel. Attaches auth, normalizes non-2xx responses into
 * a `FirestoreError`, and logs the round trip. No CRUD op bypasses this.
 */
async function firestoreRequest(
  operation: string,
  target: string,
  url: string,
  init: RequestInit = {},
  allowNotFound = false,
): Promise<Response> {
  const started = Date.now();
  const res = await fetchWithAuth(url, init);

  if (!res.ok) {
    // A 404 is a normal "does not exist" signal for read/delete paths, not a
    // fault. Let the caller decide how to handle it instead of throwing here.
    if (allowNotFound && res.status === 404) {
      log(`[FIRESTORE] ${operation} ${target} not found (404)`);
      return res;
    }

    const body = await res.text();
    log(`[FIRESTORE] ${operation} ${target} failed (${res.status}): ${body}`);
    throw new FirestoreError(operation, res.status, target, body);
  }

  log(`[FIRESTORE] ${operation} ${target} (${Date.now() - started}ms)`);
  // Any successful write clears the cached reads of its collection (readCache.ts).
  if (!READ_OPS.has(operation)) invalidateCollection(target.split(/[/ ]/)[0]);
  return res;
}

/**
 * Read a single document by id. Returns null when it does not exist (404).
 */
export async function readDocument(
  collection: string,
  id: string,
): Promise<Record<string, unknown> | null> {
  const url = getFirestoreDocumentUrl(collection, id);
  const res = await firestoreRequest("GET", `${collection}/${id}`, url, undefined, true);

  meterRead(collection, 1); // a missing document is still one read
  if (res.status === 404) return null;

  const data = (await res.json()) as { fields?: Record<string, unknown> };
  return data.fields ? fromFirestoreFields(data.fields) : {};
}

/**
 * Create a document with an auto-generated id. Returns the new id.
 */
export async function createDocument(
  collection: string,
  data: Record<string, unknown>,
): Promise<string> {
  const url = getFirestoreCollectionUrl(collection);
  const res = await firestoreRequest("create", collection, url, {
    method: "POST",
    body: JSON.stringify(toFirestoreDocument(data)),
  });

  const doc = (await res.json()) as { name: string };
  return doc.name.split("/").pop() ?? "";
}

/**
 * Create a document at a fixed id only if none exists (REL: slot claims).
 * True when created; false when the id is taken (Firestore answers 409).
 */
export async function createDocumentIfAbsent(
  collection: string,
  id: string,
  data: Record<string, unknown>,
): Promise<boolean> {
  const url = `${getFirestoreCollectionUrl(collection)}?documentId=${encodeURIComponent(id)}`;
  try {
    await firestoreRequest("create", `${collection}/${id}`, url, {
      method: "POST",
      body: JSON.stringify(toFirestoreDocument(data)),
    });
    return true;
  } catch (err) {
    if (err instanceof FirestoreError && err.status === 409) return false;
    throw err;
  }
}

/**
 * Full-document replace. Firestore REST has no PUT verb; a PATCH without an
 * updateMask replaces the entire document (clearing unspecified fields).
 */
export async function replaceDocument(
  collection: string,
  id: string,
  data: Record<string, unknown>,
): Promise<void> {
  const url = getFirestoreDocumentUrl(collection, id);
  await firestoreRequest("put", `${collection}/${id}`, url, {
    method: "PATCH",
    body: JSON.stringify(toFirestoreDocument(data)),
  });
}

/**
 * Quote one top-level key as a Firestore field path. Simple identifiers pass
 * through; anything else is wrapped in backticks with `\` and `` ` `` escaped.
 */
export function fieldPathFor(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
    ? key
    : "`" + key.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
}

/**
 * Merge write: only the top-level keys in `data` are written (updateMask);
 * every other field on the document is kept. Creates the doc if missing.
 * This is what `db/put` uses, because every caller in the codebase passes
 * partial payloads and expects the rest of the record to survive.
 */
export async function mergeDocument(
  collection: string,
  id: string,
  data: Record<string, unknown>,
): Promise<void> {
  const keys = Object.keys(data);
  if (!keys.length) return;
  const url = getFirestoreDocumentUrl(collection, id);
  const query = keys
    .map((k) => `updateMask.fieldPaths=${encodeURIComponent(fieldPathFor(k))}`)
    .join("&");
  await firestoreRequest("merge", `${collection}/${id}`, `${url}?${query}`, {
    method: "PATCH",
    body: JSON.stringify(toFirestoreDocument(data)),
  });
}

/**
 * One write to an EXISTING document through `documents:commit`: `set` keys
 * (top-level or dotted paths such as "clientFields.phone") are written,
 * `unset` paths are deleted, and `append` / `remove` add or take out array
 * elements in place (appendMissingElements / removeAllFromArray), so every
 * other field and every other array element stays exactly as stored (types
 * included). Fails when the document does not exist. Used by the account seed
 * (scripts/seedAccounts.ts) and its cleanup to touch real documents.
 */
export async function commitFieldWrite(
  collection: string,
  id: string,
  o: { set?: Record<string, unknown>; unset?: string[]; append?: Record<string, unknown[]>; remove?: Record<string, unknown[]> },
): Promise<void> {
  const url = getFirestoreDocumentUrl(collection, id);
  const name = url.slice(url.indexOf("/projects/") + 1);
  const path = (p: string) => p.split(".").map(fieldPathFor).join(".");
  // Dotted paths in `set` become nested maps in the body; the mask names each path.
  const fields: Record<string, unknown> = {};
  for (const [p, v] of Object.entries(o.set ?? {})) {
    const parts = p.split(".");
    let node = fields;
    for (const part of parts.slice(0, -1)) node = (node[part] ??= {}) as Record<string, unknown>;
    node[parts[parts.length - 1]] = v;
  }
  const transforms = [
    ...Object.entries(o.append ?? {}).filter(([, v]) => v.length)
      .map(([p, v]) => ({ fieldPath: path(p), appendMissingElements: { values: v.map(toFirestoreValue) } })),
    ...Object.entries(o.remove ?? {}).filter(([, v]) => v.length)
      .map(([p, v]) => ({ fieldPath: path(p), removeAllFromArray: { values: v.map(toFirestoreValue) } })),
  ];
  const write: Record<string, unknown> = {
    update: { name, ...toFirestoreDocument(fields) },
    updateMask: { fieldPaths: [...Object.keys(o.set ?? {}), ...(o.unset ?? [])].map(path) },
    currentDocument: { exists: true },
  };
  if (transforms.length) write.updateTransforms = transforms;
  const commitUrl = `${url.slice(0, url.indexOf("/documents/"))}/documents:commit`;
  await firestoreRequest("commit", `${collection}/${id}`, commitUrl, {
    method: "POST",
    body: JSON.stringify({ writes: [write] }),
  });
}

/**
 * JOURNEYS: write many documents of one collection in `documents:commit`
 * calls of up to 400 writes. Each write sets the doc's top-level fields
 * (update mask = its keys), so a field holding a map is replaced as a whole.
 * Creates missing docs. Used for journey events and daily aggregates.
 */
export async function commitDocuments(
  collection: string,
  docs: Array<{ id: string; data: Record<string, unknown> }>,
): Promise<void> {
  for (let i = 0; i < docs.length; i += 400) {
    const chunk = docs.slice(i, i + 400);
    if (!chunk.length) continue;
    const first = getFirestoreDocumentUrl(collection, chunk[0].id);
    const commitUrl = `${first.slice(0, first.indexOf("/documents/"))}/documents:commit`;
    const writes = chunk.map(({ id, data }) => {
      const url = getFirestoreDocumentUrl(collection, id);
      return {
        update: { name: url.slice(url.indexOf("/projects/") + 1), ...toFirestoreDocument(data) },
        updateMask: { fieldPaths: Object.keys(data).map(fieldPathFor) },
      };
    });
    await firestoreRequest("commit", `${collection} ×${chunk.length}`, commitUrl, {
      method: "POST",
      body: JSON.stringify({ writes }),
    });
  }
}

/**
 * Upsert a document at a fixed id using PATCH. Only the provided fields are
 * written. When `overwrite` is false, existing fields are preserved
 * (field-level merge via updateMask); when true, the whole doc is replaced.
 */
export async function upsertDocument(
  collection: string,
  id: string,
  data: Record<string, unknown>,
  overwrite = false,
): Promise<void> {
  const keys = Object.keys(data);
  const url = getFirestoreDocumentUrl(collection, id);

  const query =
    keys.length && !overwrite
      ? `?${keys
          .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
          .join("&")}`
      : "";

  await firestoreRequest("patch", `${collection}/${id}`, `${url}${query}`, {
    method: "PATCH",
    body: JSON.stringify(toFirestoreDocument(data)),
  });
}

/**
 * Read-modify-write merge. Reads the existing doc, merges the updates, removes
 * null/undefined keys (deletion markers), then writes back. Mirrors the
 * IRP-dashboard-server `updateDocument` semantics.
 */
export async function updateDocument(
  collection: string,
  id: string,
  updates: Record<string, unknown>,
): Promise<void> {
  const existing = await readDocument(collection, id);
  const merged: Record<string, unknown> = { ...(existing || {}), ...updates };

  for (const key of Object.keys(merged)) {
    if (merged[key] === null || merged[key] === undefined) {
      delete merged[key];
    }
  }

  await replaceDocument(collection, id, merged);
}

/**
 * Delete a document. Returns true if it existed, false on 404.
 */
export async function deleteDocument(
  collection: string,
  id: string,
): Promise<boolean> {
  const url = getFirestoreDocumentUrl(collection, id);
  const res = await firestoreRequest("delete", `${collection}/${id}`, url, {
    method: "DELETE",
  }, true);

  if (res.status === 404) return false;
  return true;
}

/**
 * Structured query against a collection. Supports equality filters on indexed
 * fields plus optional ordering. Firestore REST requires a composite index for
 * equality+orderBy combos on different fields.
 */
export function queryCollection(
  collection: string,
  filters: QueryFilter[] = [],
  orderBy?: OrderBy,
): Promise<FirestoreDocument[]> {
  const structured: Record<string, unknown> = {
    from: [{ collectionId: collection }],
  };

  const where = filters.length
    ? {
        compositeFilter: {
          op: "AND",
          filters: filters.map((f) => ({
            fieldFilter: {
              field: { fieldPath: f.field },
              op: f.op,
              value: toFirestoreValue(f.value),
            },
          })),
        },
      }
    : undefined;

  if (where) structured.where = where;
  if (orderBy) {
    structured.orderBy = [
      {
        field: { fieldPath: orderBy.field },
        direction: orderBy.direction ?? "DESCENDING",
      },
    ];
  }

  return runStructuredQuery(collection, structured);
}

/**
 * Full Firestore resource name of a document, for `__name__` cursors
 * (`startAt` values in a structured query).
 */
export function documentName(collection: string, id: string): string {
  const url = getFirestoreDocumentUrl(collection, id);
  return decodeURIComponent(url.slice(url.indexOf("/projects/") + 1));
}

/**
 * Run a raw structured query (orderBy, startAt, limit included as given) and
 * decode the rows. `signal` aborts the HTTP request (lists stop reading when
 * the client disconnects). Used by helper/listing.ts for cursor pages.
 */
export function runStructuredQuery(
  collection: string,
  structured: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<FirestoreDocument[]> {
  // An abortable read (streamed lists) goes straight to the database.
  // A query with a limit is a cursor page: its caller counts rows to find the
  // end of the list, so it filters placeholder rows itself (helper/listing.ts).
  const scoped = (docs: Promise<FirestoreDocument[]>) =>
    placeholderExcluded() && structured.limit === undefined ? docs.then(applyPlaceholderScope) : docs;
  if (signal) return scoped(runStructuredQueryNow(collection, structured, signal));
  return scoped(cachedRead(collection, `q:${JSON.stringify(structured)}`, () => runStructuredQueryNow(collection, structured)));
}

async function runStructuredQueryNow(
  collection: string,
  structured: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<FirestoreDocument[]> {
  const url = getFirestoreRunQueryUrl();
  const res = await firestoreRequest("query", collection, url, {
    method: "POST",
    body: JSON.stringify({ structuredQuery: structured }),
    signal,
  });

  const results = (await res.json()) as Array<{
    document?: { name: string; fields?: Record<string, unknown> };
  }>;

  const docs: FirestoreDocument[] = [];
  for (const row of results) {
    if (!row.document) continue; // query may return a readTime sentinel row
    const id = row.document.name.split("/").pop() ?? "";
    docs.push({
      id,
      ...(row.document.fields ? fromFirestoreFields(row.document.fields) : {}),
    });
  }
  meterRead(collection, docs.length);
  return docs;
}

/**
 * COUNT(*) with equality/range filters, answered by Firestore's index
 * (`runAggregationQuery`): one read per 1000 matching index entries, instead
 * of one read per document. For dashboard figures that only need a number.
 *
 * Under "Exclude placeholder data" the placeholder documents are subtracted
 * (a second count on `placeholder == true`; `!=` would also drop documents
 * that lack the field).
 */
export async function countDocuments(collection: string, filters: QueryFilter[] = []): Promise<number> {
  const total = await countNow(collection, filters);
  if (!placeholderExcluded()) return total;
  const ph = await countNow(collection, [...filters, { field: "placeholder", op: "EQUAL", value: true }]);
  return Math.max(0, total - ph);
}

async function countNow(collection: string, filters: QueryFilter[]): Promise<number> {
  const structuredQuery: Record<string, unknown> = { from: [{ collectionId: collection }] };
  if (filters.length) {
    structuredQuery.where = {
      compositeFilter: {
        op: "AND",
        filters: filters.map((f) => ({ fieldFilter: { field: { fieldPath: f.field }, op: f.op, value: toFirestoreValue(f.value) } })),
      },
    };
  }
  const [n] = await cachedRead(collection, `count:${JSON.stringify(structuredQuery)}`, async () => {
    const url = getFirestoreRunQueryUrl().replace(/:runQuery$/, ":runAggregationQuery");
    const res = await firestoreRequest("query", `${collection} (count)`, url, {
      method: "POST",
      body: JSON.stringify({ structuredAggregationQuery: { structuredQuery, aggregations: [{ alias: "n", count: {} }] } }),
    });
    const rows = (await res.json()) as Array<{ result?: { aggregateFields?: { n?: { integerValue?: string } } } }>;
    const value = Number(rows.find((r) => r.result)?.result?.aggregateFields?.n?.integerValue ?? 0);
    meterRead(collection, Math.ceil(value / 1000)); // billed per 1000 index entries, at least one
    return [value];
  });
  return n;
}

/**
 * List every document in a collection, paginating past the 1000-doc page cap.
 * Returns an array of `{ id, ...fields }`.
 */
export function listDocuments(
  collection: string,
): Promise<FirestoreDocument[]> {
  const docs = cachedRead(collection, "list", () => listDocumentsNow(collection));
  // "Exclude placeholder data" (helper/placeholderScope.ts): the cache keeps the full answer.
  return placeholderExcluded() ? docs.then(applyPlaceholderScope) : docs;
}

async function listDocumentsNow(
  collection: string,
): Promise<FirestoreDocument[]> {
  const out: FirestoreDocument[] = [];
  const pageSize = 1000;
  let pageToken: string | undefined;
  let page = 0;

  do {
    const base = getFirestoreCollectionUrl(collection);
    const url =
      `${base}?pageSize=${pageSize}` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");

    const res = await firestoreRequest("list", collection, url);

    const data = (await res.json()) as {
      documents?: Array<{ name: string; fields?: Record<string, unknown> }>;
      nextPageToken?: string;
    };

    for (const doc of data.documents ?? []) {
      const id = doc.name.split("/").pop() ?? "";
      out.push({ id, ...(doc.fields ? fromFirestoreFields(doc.fields) : {}) });
    }

    meterRead(collection, data.documents?.length ?? 0);
    pageToken = typeof data.nextPageToken === "string"
      ? data.nextPageToken
      : undefined;
    page++;

    // Safety valve — never scan more than ~50k docs unconditionally.
    if (page >= 50) break;
  } while (pageToken);

  return out;
}

/** A composite index, in the shape firestore.indexes.json and the Admin API share. */
export interface CompositeIndex {
  collectionGroup: string;
  queryScope: string;
  fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }>;
  /** Deployed indexes only: CREATING, READY or NEEDS_REPAIR. */
  state?: string;
}

/** `.../collectionGroups/<group>/indexes/<id>` → `<group>`. */
function collectionGroupOf(indexName: string): string {
  const parts = indexName.split("/");
  return parts[parts.indexOf("collectionGroups") + 1] ?? "";
}

/** Every composite index deployed in this database (scripts/checkIndexes.ts). */
export async function listCompositeIndexes(): Promise<CompositeIndex[]> {
  const out: CompositeIndex[] = [];
  let pageToken: string | undefined;

  do {
    const url = getFirestoreIndexesUrl() + (pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "");
    const res = await firestoreRequest("list", "indexes", url);
    const data = (await res.json()) as {
      indexes?: Array<Omit<CompositeIndex, "collectionGroup"> & { name: string }>;
      nextPageToken?: string;
    };

    for (const { name, queryScope, fields, state } of data.indexes ?? []) {
      out.push({ collectionGroup: collectionGroupOf(name), queryScope, fields, state });
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return out;
}
