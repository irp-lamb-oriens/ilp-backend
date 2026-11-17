import post from "../db/post.ts";
import type { SessionUser } from "./auth/types.ts";
import { ACTIVITY_COLLECTION, semanticRow } from "./activity/record.ts";

/**
 * Append an immutable audit-log entry. The plan requires an audit log for
 * admin rule management and consent changes. Firestore appends are the
 * source of truth; entries are never updated or deleted.
 *
 * ACTIVITY: each entry is written as an activity row (helper/activity/record.ts):
 * the request's actor, portal, page, device and the member/lawyer scope are
 * added, so the row shows up in the right portal's Activity page.
 */
export interface AuditEntry {
  actor: { uid: string; email: string; role: string };
  action: string; // e.g. "rule.created", "consent.granted", "alert.responded"
  target: string; // e.g. "rules/CR-tax-001"
  meta?: Record<string, unknown>;
  at: string; // ISO timestamp
}

export default async function auditLog(entry: Omit<AuditEntry, "at">): Promise<void> {
  const { ready, done } = semanticRow(entry, new Date().toISOString());
  // Written at once when no lookup is needed (callers that do not await keep their timing).
  const row = ready ?? await done;
  await post(ACTIVITY_COLLECTION, row as unknown as Record<string, unknown>);
}

export function auditFrom(user: SessionUser | null | undefined) {
  return {
    uid: user?.uid ?? "system",
    email: user?.email ?? "system",
    role: user?.role ?? "system",
  };
}
