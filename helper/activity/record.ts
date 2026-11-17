/**
 * helper/activity/record.ts
 * ──────────────────────────────────────────────────────────────────────────
 * The activity log: every change made in any portal, as one `audit_log` row
 * that says who did what, where, when and how.
 *
 *   who    actorEmail, actorRole (admin | staff | csm | lawyer | member | system | anonymous), via (direct | staff_bypass)
 *   what   action, label, category, target, fields (names only), details (short safe values: stage, status, …)
 *   where  portal (dashboard | csm | lawyer | status | …), page (the screen, from X-ILP-Page), route
 *   when   at (ISO)
 *   how    method, status, durationMs, device ("Chrome on Mac"), ip (admins only), requestId
 *   scope  clientId, providerId, matterId, memberVisible, lawyerVisible, adminOnly
 *
 * Two writers share the row shape:
 *   - activityMiddleware(): after any successful (or refused, 403) change
 *     request, unless the handler already wrote a semantic row through
 *     helper/auditLog.ts in the same request;
 *   - helper/auditLog.ts: semantic rows ("matter.stage_changed"), enriched
 *     here with the request's context (actor, page, device) and scope.
 * Reads: API/activity/activityRouter.ts, scoped per portal.
 * Writes never fail a request: errors are logged.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import get from "../../db/get.ts";
import post from "../../db/post.ts";
import log from "../log.ts";
import type { AuthedRequest } from "../auth/session.ts";
import { staffRoleFor } from "../auth/roles.ts";
import {
  type ActorRole, bodyFields, categoryOf, deviceOf, labelForAction, labelForRoute, maskPath, type Portal, portalOf,
  SCOPED_COLLECTIONS, shouldRecord, targetOf, visibilityOf,
} from "./describe.ts";

export const ACTIVITY_COLLECTION = "audit_log";

export interface ActivityContext {
  requestId: string;
  method: string;
  path: string;
  portal: Portal;
  page: string | null;
  device: string | null;
  ip: string | null;
  startedAt: number;
  /** Set when a semantic row was written during this request (the generic row is then skipped). */
  semantic: boolean;
  req: Request;
}

const store = new AsyncLocalStorage<ActivityContext>();

export function activityContext(): ActivityContext | undefined {
  return store.getStore();
}

function clientIp(req: Request): string | null {
  const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return (fwd || req.ip || (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress || null)?.slice(0, 64) ?? null;
}

/** The screen the change came from: X-ILP-Page (a path, never a query string). */
function pageOf(req: Request): string | null {
  const raw = String(req.headers["x-ilp-page"] ?? "").trim();
  if (!raw.startsWith("/")) return null;
  return raw.split(/[?#]/)[0].slice(0, 160);
}

export interface Actor {
  email: string;
  role: ActorRole;
  via: "direct" | "staff_bypass" | "system";
  clientId?: string;
  providerId?: string;
}

/** Who made the request, from whatever session the route's middleware attached. */
export function actorOfRequest(req: Request): Actor | null {
  const r = req as AuthedRequest;
  if (r.dashboardUser) return { email: r.dashboardUser, role: staffRoleFor(r.dashboardUser), via: "direct" };
  if (r.providerUser) {
    if (r.staffBypass) return { email: r.providerUser, role: staffRoleFor(r.providerUser), via: "staff_bypass", providerId: r.providerId || undefined };
    return { email: r.providerUser, role: "lawyer", via: "direct", providerId: r.providerId || undefined };
  }
  if (r.clientUser) {
    if (r.isIrpStaff) return { email: r.clientUser, role: staffRoleFor(r.clientUser), via: "staff_bypass", clientId: r.clientId || undefined };
    return { email: r.clientUser, role: "member", via: "direct", clientId: r.clientId || undefined };
  }
  const partner = (req as Request & { partnerEmail?: string; partnerUser?: string }).partnerEmail ?? (req as Request & { partnerUser?: string }).partnerUser;
  if (partner) return { email: partner, role: "partner", via: "direct" };
  return null;
}

function actorRoleFromStored(role: string | undefined, email: string): ActorRole {
  const r = String(role ?? "").toLowerCase();
  if (["admin", "staff", "csm", "lawyer", "member", "partner", "system", "anonymous"].includes(r)) return r as ActorRole;
  if (r === "client" || r === "customer") return "member";
  if (r === "provider") return "lawyer";
  if (!email || email === "system") return "system";
  return "staff";
}

type Doc = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined);

type Scope = { clientId?: string; providerId?: string; matterId?: string };
type Hints = { clientId?: unknown; providerId?: unknown; matterId?: unknown };
type Reader = (collection: string, id: string) => Promise<Doc | null>;
const readDoc: Reader = (c, id) => get(c, id).catch(() => null) as Promise<Doc | null>;

/** The scope known without reading anything, and whether a read could add to it. */
export function scopeFromHints(target: string | null, hints: Hints): { scope: Scope; needsLookup: boolean } {
  const scope: Scope = { clientId: str(hints.clientId), providerId: str(hints.providerId), matterId: str(hints.matterId) };
  const [coll, id] = (target ?? "").split("/");
  if (coll && id) {
    if (coll === "clients") scope.clientId ??= id;
    else if (coll === "providers") scope.providerId ??= id;
    else if (coll === "matters") scope.matterId ??= id;
  }
  const recordLookup = !!(coll && id && SCOPED_COLLECTIONS.has(coll) && (!scope.clientId || !scope.providerId));
  const lawyerLookup = !!scope.clientId && !scope.providerId;
  return { scope, needsLookup: recordLookup || lawyerLookup };
}

/** clientId / providerId / matterId of a row, from the target record and the hints given. */
export async function resolveScope(target: string | null, hints: Hints, read: Reader = readDoc): Promise<Scope> {
  const { scope, needsLookup } = scopeFromHints(target, hints);
  if (!needsLookup) return scope;
  const [coll, id] = (target ?? "").split("/");
  if (coll && id && SCOPED_COLLECTIONS.has(coll) && (!scope.clientId || !scope.providerId)) {
    const d = await read(coll, id);
    if (d) {
      scope.clientId ??= str(d.clientId);
      scope.providerId ??= str(d.providerId) ?? str(d.assignedProviderId);
      scope.matterId ??= str(d.matterId);
    }
  }
  // The member's lawyer, so their lawyer sees changes to the member's file.
  if (scope.clientId && !scope.providerId) {
    const c = await read("clients", scope.clientId);
    scope.providerId = str(c?.assignedProviderId);
  }
  return scope;
}

export interface ActivityRow {
  kind: "request" | "event";
  action: string;
  label: string;
  category: string;
  actor: { uid: string; email: string; role: string };
  actorEmail: string;
  actorRole: ActorRole;
  via: "direct" | "staff_bypass" | "system";
  portal: Portal;
  page: string | null;
  route: string | null;
  method: string | null;
  status: number | null;
  durationMs: number | null;
  device: string | null;
  ip: string | null;
  requestId: string | null;
  target: string | null;
  clientId?: string;
  providerId?: string;
  matterId?: string;
  fields: string[];
  details: Record<string, string | number | boolean>;
  meta?: Record<string, unknown>;
  memberVisible: boolean;
  lawyerVisible: boolean;
  adminOnly: boolean;
  at: string;
}

function strip<T extends Doc>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Build the row for a semantic audit entry (helper/auditLog.ts). The request
 * context, when there is one, adds the where and how; actor falls back to it.
 * `done` is the finished row; `ready` is set when no read was needed, so the
 * caller can write at once (fire-and-forget callers keep their old timing).
 */
export function semanticRow(
  entry: { actor: { uid: string; email: string; role: string }; action: string; target: string; meta?: Record<string, unknown> },
  at: string,
  read: Reader = readDoc,
): { ready: ActivityRow | null; done: Promise<ActivityRow> } {
  const ctx = store.getStore();
  if (ctx) ctx.semantic = true;
  const reqActor = ctx ? actorOfRequest(ctx.req) : null;
  const email = entry.actor.email && entry.actor.email !== "system" ? entry.actor.email : reqActor?.email ?? entry.actor.email ?? "system";
  const role = reqActor && reqActor.email === email ? reqActor.role : actorRoleFromStored(entry.actor.role, email);
  const via = reqActor && reqActor.email === email ? reqActor.via : ctx ? "direct" : "system";
  const meta = entry.meta ?? {};
  const target = entry.target || null;
  const hints: Hints = {
    clientId: meta.clientId ?? reqActor?.clientId,
    // A lawyer's own entry: the request's provider, else the uid callers set to the provider id.
    providerId: meta.providerId ?? (role === "lawyer" ? reqActor?.providerId ?? (entry.actor.uid !== email ? entry.actor.uid : undefined) : undefined),
    matterId: meta.matterId,
  };
  const category = categoryOf(entry.action);
  const build = (scope: Scope): ActivityRow => strip({
    kind: "event",
    action: entry.action,
    label: labelForAction(entry.action),
    category,
    actor: entry.actor,
    actorEmail: email,
    actorRole: role,
    via,
    portal: ctx?.portal ?? "system",
    page: ctx?.page ?? null,
    route: ctx ? routePattern(ctx.req) : null,
    method: ctx?.method ?? null,
    status: null,
    durationMs: null,
    device: ctx?.device ?? null,
    ip: ctx?.ip ?? null,
    requestId: ctx?.requestId ?? null,
    target,
    ...scope,
    fields: [],
    details: {},
    meta: entry.meta,
    ...visibilityOf(category, role, entry.action),
    at,
  }) as ActivityRow;
  const { scope, needsLookup } = scopeFromHints(target, hints);
  if (!needsLookup) {
    const row = build(scope);
    return { ready: row, done: Promise.resolve(row) };
  }
  return { ready: null, done: resolveScope(target, hints, read).then(build) };
}

function routePattern(req: Request): string {
  const routePath = (req as Request & { route?: { path?: unknown } }).route?.path;
  if (typeof routePath === "string") return `${req.baseUrl ?? ""}${routePath}`;
  // No route kept: put the param names back where their values are, then mask what looks like an id.
  const params = Object.entries((req.params ?? {}) as Record<string, string>);
  const segs = String(req.path).split("/").map((seg: string) => {
    const hit = params.find(([, v]) => v && decodeURIComponent(seg) === v);
    return hit ? `:${hit[0]}` : seg;
  });
  return maskPath(segs.join("/"));
}

/** The generic row for a change request with no semantic row. Exported for tests. */
export async function requestRow(req: Request, status: number, ctx: ActivityContext, now = new Date()): Promise<ActivityRow | null> {
  const actor = actorOfRequest(req);
  if (!shouldRecord(req.method, req.path, status, !!actor)) return null;
  const route = routePattern(req);
  const params = (req.params ?? {}) as Record<string, string>;
  const target = targetOf(route, params);
  const body = (req.body ?? {}) as Doc;
  const role: ActorRole = actor?.role ?? "anonymous";
  const scope = await resolveScope(target, {
    clientId: params.clientId ?? actor?.clientId ?? body.clientId,
    providerId: params.providerId ?? (role === "lawyer" ? actor?.providerId : undefined) ?? body.providerId,
    matterId: params.matterId ?? body.matterId,
  });
  const category = categoryOf(route);
  const { fields, details } = bodyFields(body);
  const action = `${req.method.toLowerCase()} ${route}`;
  const email = actor?.email ?? (typeof body.email === "string" ? body.email.toLowerCase().slice(0, 120) : "anonymous");
  return strip({
    kind: "request",
    action,
    label: status === 403 ? `Refused: ${labelForRoute(req.method, route).toLowerCase()}` : labelForRoute(req.method, route),
    category,
    actor: { uid: email, email, role },
    actorEmail: email,
    actorRole: role,
    via: actor?.via ?? "direct",
    portal: ctx.portal,
    page: ctx.page,
    route,
    method: req.method.toUpperCase(),
    status,
    durationMs: Math.max(0, now.getTime() - ctx.startedAt),
    device: ctx.device,
    ip: ctx.ip,
    requestId: ctx.requestId,
    target,
    ...scope,
    fields,
    details,
    ...visibilityOf(category, role, action),
    at: now.toISOString(),
  }) as ActivityRow;
}

/**
 * Wraps every /api request in a context (so semantic rows know the actor,
 * page and device) and writes the generic row when a change finishes.
 */
export function activityMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.path.startsWith("/api/")) return next();
    const ctx: ActivityContext = {
      requestId: crypto.randomUUID(),
      method: req.method.toUpperCase(),
      path: req.path,
      portal: portalOf(req.path),
      page: pageOf(req),
      device: deviceOf(String(req.headers["user-agent"] ?? "")),
      ip: clientIp(req),
      startedAt: Date.now(),
      semantic: false,
      req,
    };
    if (ctx.method !== "GET" && ctx.method !== "HEAD" && ctx.method !== "OPTIONS") {
      res.on("finish", () => {
        if (ctx.semantic) return;
        requestRow(req, res.statusCode, ctx)
          .then((row) => (row ? post(ACTIVITY_COLLECTION, row as unknown as Doc) : undefined))
          .catch((err) => log(`[activity] write failed: ${err instanceof Error ? err.message : err}`, "error"));
      });
    }
    store.run(ctx, () => next());
  };
}
