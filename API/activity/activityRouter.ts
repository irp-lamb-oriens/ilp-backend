/**
 * API/activity/activityRouter.ts
 * ──────────────────────────────────────────────────────────────────────────
 * ACTIVITY: who did what, where, when and how (helper/activity/record.ts),
 * read per portal, each scoped to what that person may see:
 *
 *   GET /api/dashboard/activity        admin: everything (with IP); staff: everything but admin-only
 *                                      rows (finance, settings, privacy, sign-ins); csm: their book
 *                                      and their own actions
 *   GET /api/csm/activity              the viewer's book and their own actions (no admin-only rows)
 *   GET /api/provider/activity         the lawyer's own actions and what happened on their clients'
 *                                      files and calls (lawyerVisible rows: never notes, tasks,
 *                                      opportunities, finance or settings)
 *   GET /api/client-status/me/activity the member's own actions and what the team and their lawyer
 *                                      did on their file (memberVisible rows)
 *
 * List contract (helper/listing.ts): ?limit, ?cursor, ?q, ?stream=1, newest first.
 * Filters: ?category=, ?portal=, ?role= (actor role), ?from=, ?to= (ISO dates);
 * staff and CSM also ?actor= (email) and ?clientId=.
 */

import type { Express, Request, Response } from "express";
import asyncHandler from "../../helper/asyncHandler.ts";
import get from "../../db/get.ts";
import log from "../../helper/log.ts";
import { type AuthedRequest, requireClientAuth, requireDashboardAuth, requireProviderAuth } from "../../helper/auth/session.ts";
import { staffRoleFor } from "../../helper/auth/roles.ts";
import { firestorePages, type ListParams, type ListSpec, mapProducer, matchesQuery, queryTokens, respondList, withFallback } from "../../helper/listing.ts";
import { ACTIVITY_COLLECTION } from "../../helper/activity/record.ts";
import { bookClientIds } from "../csm/book.ts";
import { teamName } from "../clientStatus/memberLogic.ts";

type Doc = Record<string, unknown>;
type Row = Doc & { id: string };
export type Viewer = "admin" | "staff" | "csm" | "lawyer" | "member";

export interface ActivityItem {
  id: string;
  at: string;
  who: { name: string; email?: string; role: string; via: string; you: boolean };
  what: { label: string; category: string; action?: string; target?: string; fields: string[]; details: Record<string, unknown> };
  where: { portal: string; page: string | null; route?: string };
  how: { method?: string; status?: number; device: string | null; ip?: string; durationMs?: number };
  member?: { id: string; name: string };
  lawyer?: { id: string; name: string };
}

const SPEC: ListSpec<Row> = { sorts: { at: (r) => String(r.at ?? "") }, defaultSort: "at", defaultDir: "desc", defaultLimit: 30 };

const s = (v: unknown) => (typeof v === "string" ? v : "");
const lower = (v: unknown) => s(v).trim().toLowerCase();

/** The stored role of an old row (written before ACTIVITY) or a new one. */
export function roleOfRow(r: Doc): string {
  if (s(r.actorRole)) return s(r.actorRole);
  const role = lower((r.actor as Doc | undefined)?.role);
  if (role === "client") return "member";
  if (role === "provider") return "lawyer";
  return role || "system";
}
const emailOfRow = (r: Doc) => lower(r.actorEmail) || lower((r.actor as Doc | undefined)?.email);

/** Filters shared by every view, applied in memory inside the page window. */
export function rowFilter(query: Record<string, unknown>): (r: Doc) => boolean {
  const category = lower(query.category);
  const portal = lower(query.portal);
  const role = lower(query.role);
  const actor = lower(query.actor);
  const from = s(query.from);
  const to = s(query.to);
  const tokens = queryTokens(s(query.q));
  return (r) => {
    if (category && lower(r.category) !== category) return false;
    if (portal && lower(r.portal) !== portal) return false;
    if (role && roleOfRow(r) !== role) return false;
    if (actor && !emailOfRow(r).includes(actor)) return false;
    const at = s(r.at);
    if (from && at < from) return false;
    if (to && at > (to.length === 10 ? `${to}T23:59:59.999Z` : to)) return false;
    if (tokens.length && !matchesQuery([r.label, r.action, emailOfRow(r), r.target, r.page, r.route, r.category, r.device], tokens)) return false;
    return true;
  };
}

/** May this viewer see this row at all (beyond the native where)? */
export function viewerMay(viewer: Viewer, r: Doc, ctx: { me: string; book?: Set<string>; clientId?: string; providerId?: string }): boolean {
  const mine = emailOfRow(r) === ctx.me;
  switch (viewer) {
    case "admin":
      return true;
    case "staff":
      return mine || r.adminOnly !== true && !isOldAdminOnly(r);
    case "csm":
      return mine || (r.adminOnly !== true && !isOldAdminOnly(r) && !!ctx.book && ctx.book.has(s(r.clientId)));
    case "lawyer":
      return mine || (r.lawyerVisible === true && !!ctx.providerId && s(r.providerId) === ctx.providerId);
    case "member":
      return r.memberVisible === true && !!ctx.clientId && s(r.clientId) === ctx.clientId;
  }
}

/** Rows written before ACTIVITY carry no adminOnly flag: sign-ins, finance, privacy and settings stay with admins. */
function isOldAdminOnly(r: Doc): boolean {
  if (r.adminOnly !== undefined) return false;
  return /^(auth\.|finance\.|privacy\.|rule\.|template\.|lawyer_feedback\.config)/.test(s(r.action));
}

async function names(ids: string[], collection: "clients" | "providers"): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(ids.filter(Boolean))];
  const docs = await Promise.all(unique.map((id) => get(collection, id).catch(() => null) as Promise<Doc | null>));
  unique.forEach((id, i) => {
    const d = docs[i];
    const full = d ? [s(d.name), s(d.surname)].filter(Boolean).join(" ") : "";
    out.set(id, full || s(d?.email) || (collection === "clients" ? "Member" : "Lawyer"));
  });
  return out;
}

/** Shape rows for a viewer: who in words, internal fields only for staff, IP only for admins. */
export async function shapeRows(rows: Row[], viewer: Viewer, me: string): Promise<ActivityItem[]> {
  const [clients, lawyers] = await Promise.all([
    names(rows.map((r) => s(r.clientId)), "clients"),
    names(rows.map((r) => s(r.providerId)), "providers"),
  ]);
  const staffView = viewer === "admin" || viewer === "staff" || viewer === "csm";
  return rows.map((r) => {
    const role = roleOfRow(r);
    const email = emailOfRow(r);
    const you = !!email && email === me;
    let name: string;
    if (you) name = "You";
    else if (role === "system" || !email || email === "system") name = "ILP (automatic)";
    else if (role === "lawyer") name = (s(r.providerId) && lawyers.get(s(r.providerId))) || (staffView ? email : "Your lawyer");
    else if (role === "member") name = (s(r.clientId) && clients.get(s(r.clientId))) || (staffView ? email : "Member");
    else if (role === "anonymous") name = staffView && email !== "anonymous" ? email : "A visitor";
    else name = staffView ? email : teamName(email);
    const item: ActivityItem = {
      id: r.id,
      at: s(r.at),
      who: { name, ...(staffView ? { email } : {}), role, via: s(r.via) || "direct", you },
      what: {
        label: s(r.label) || s(r.action),
        category: s(r.category) || "other",
        ...(staffView ? { action: s(r.action), target: s(r.target) || undefined } : {}),
        fields: Array.isArray(r.fields) ? (r.fields as string[]) : [],
        details: (r.details as Record<string, unknown>) ?? {},
      },
      where: { portal: s(r.portal) || "system", page: s(r.page) || null, ...(staffView && s(r.route) ? { route: s(r.route) } : {}) },
      how: {
        ...(staffView && s(r.method) ? { method: s(r.method) } : {}),
        ...(staffView && typeof r.status === "number" ? { status: r.status } : {}),
        device: s(r.device) || null,
        ...(viewer === "admin" && s(r.ip) ? { ip: s(r.ip) } : {}),
        ...(staffView && typeof r.durationMs === "number" ? { durationMs: r.durationMs } : {}),
      },
    };
    if (s(r.clientId) && viewer !== "member") item.member = { id: s(r.clientId), name: clients.get(s(r.clientId)) ?? "Member" };
    if (s(r.providerId) && viewer !== "lawyer") item.lawyer = { id: s(r.providerId), name: lawyers.get(s(r.providerId)) ?? "Lawyer" };
    return item;
  });
}

/** One page of rows for a viewer: a native equality scope when there is one, the rest filtered in the page window. */
function respond(
  req: Request,
  res: Response,
  viewer: Viewer,
  me: string,
  where: Record<string, string | boolean>,
  scope: { book?: Set<string>; clientId?: string; providerId?: string },
) {
  const filter = rowFilter(req.query as Record<string, unknown>);
  const keep = (r: Row) => viewerMay(viewer, r, { me, ...scope }) && filter(r);
  return respondList(req, res, SPEC, (p: ListParams) => {
    const params: ListParams = { ...p, qTokens: [] }; // search runs in `keep`, not as an index token
    const primary = firestorePages<Row>({ collection: ACTIVITY_COLLECTION, where, sortField: "at" }, params, { keep, batchSize: 100 });
    const fallback = () => firestorePages<Row>({ collection: ACTIVITY_COLLECTION, where: {}, sortField: "at" }, params, { keep, batchSize: 200 });
    const produce = withFallback(primary, fallback, (e) => log(`[activity] index missing for ${JSON.stringify(Object.keys(where))}, scanning newest rows: ${e instanceof Error ? e.message : e}`, "warn"));
    return { produce: mapProducer(produce, (rows) => shapeRows(rows, viewer, me)), meta: { viewer } };
  });
}

export default function activityRouter(app: Express) {
  // Staff dashboard: everything the role allows.
  app.get(
    "/api/dashboard/activity",
    requireDashboardAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const me = lower((req as AuthedRequest).dashboardUser);
      const role = staffRoleFor(me);
      const viewer: Viewer = role === "admin" ? "admin" : role === "csm" ? "csm" : "staff";
      const clientId = s(req.query.clientId);
      const actor = lower(req.query.actor);
      const where: Record<string, string> = clientId ? { clientId } : actor.includes("@") ? { actorEmail: actor } : {};
      const book = viewer === "csm" ? await bookClientIds(me) : undefined;
      await respond(req, res, viewer, me, where, { book });
    }),
  );

  // CSM portal: the viewer's book, whatever their staff role.
  app.get(
    "/api/csm/activity",
    requireDashboardAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const me = lower((req as AuthedRequest).dashboardUser);
      const book = await bookClientIds(me);
      const clientId = s(req.query.clientId);
      if (clientId && !book.has(clientId)) return res.json({ items: [], nextCursor: null, hasMore: false });
      await respond(req, res, "csm", me, clientId ? { clientId } : {}, { book });
    }),
  );

  // Lawyer portal: their own actions and their clients' files and calls.
  app.get(
    "/api/provider/activity",
    requireProviderAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const r = req as AuthedRequest;
      const me = lower(r.providerUser);
      const providerId = s(r.providerId);
      const where: Record<string, string | boolean> = providerId ? { providerId, lawyerVisible: true } : { actorEmail: me };
      await respond(req, res, "lawyer", me, where, { providerId: providerId || undefined });
    }),
  );

  // Member portal: what happened on their own file.
  app.get(
    "/api/client-status/me/activity",
    requireClientAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const r = req as AuthedRequest;
      const clientId = s(r.clientId);
      if (!clientId) return res.status(400).json({ error: "Choose a member first." });
      const me = r.isIrpStaff ? "" : lower(r.clientUser);
      await respond(req, res, "member", me, { clientId, memberVisible: true }, { clientId });
    }),
  );
}
