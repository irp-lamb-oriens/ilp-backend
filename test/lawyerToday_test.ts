import { assertEquals, assertRejects } from "https://deno.land/std@0.192.0/testing/asserts.ts";
import { callsInWindow, type CallSources } from "../API/provider/lawyerHomeRoutes.ts";
import { FirestoreError } from "../helper/firestore/firestoreService.ts";

/**
 * Lawyer Today (GET /api/provider/today): the day's calls with and without
 * the (providerId, scheduledAt) composite index. Firestore is not reached.
 *
 * Run: deno test --allow-env --allow-read test/lawyerToday_test.ts
 */

// deno-lint-ignore no-explicit-any
type Any = any;

const FROM = "2026-12-01T06:00:00.000Z";
const TO = "2026-12-02T06:00:00.000Z";

const call = (id: string, scheduledAt: string, status = "booked"): Any => ({ id, providerId: "law1", scheduledAt, status });

const YESTERDAY = call("c0", "2026-11-30T15:00:00.000Z");
const MORNING = call("c1", "2026-12-01T15:00:00.000Z");
const AFTERNOON = call("c2", "2026-12-01T21:00:00.000Z");
const CANCELLED = call("c3", "2026-12-01T18:00:00.000Z", "cancelled");
const TOMORROW = call("c4", TO);
const EVERY_CALL = [TOMORROW, AFTERNOON, CANCELLED, YESTERDAY, MORNING];

const ids = (calls: Any[]) => calls.map((c) => c.id);

function sources(inWindow: CallSources["inWindow"]): CallSources & { readAll: number } {
  const s = {
    readAll: 0,
    inWindow,
    all: () => {
      s.readAll++;
      return Promise.resolve(EVERY_CALL);
    },
  };
  return s;
}

Deno.test("today: the indexed window, cancelled calls left out, in time order", async () => {
  const s = sources(() => Promise.resolve([AFTERNOON, CANCELLED, MORNING]));
  assertEquals(ids(await callsInWindow("law1", FROM, TO, s)), ["c1", "c2"]);
  assertEquals(s.readAll, 0);
});

Deno.test("today: without the index, the same window is cut from all of the lawyer's calls", async () => {
  const missingIndex = new FirestoreError("query", 400, "consultations", '{"error":{"status":"FAILED_PRECONDITION","message":"The query requires an index."}}');
  const s = sources(() => Promise.reject(missingIndex));
  assertEquals(ids(await callsInWindow("law1", FROM, TO, s)), ["c1", "c2"]);
  assertEquals(s.readAll, 1);
});

Deno.test("today: any other database fault is not hidden", async () => {
  const s = sources(() => Promise.reject(new FirestoreError("query", 503, "consultations", "UNAVAILABLE")));
  await assertRejects(() => callsInWindow("law1", FROM, TO, s), FirestoreError);
  assertEquals(s.readAll, 0);
});
