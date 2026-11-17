/**
 * helper/activity/describe.ts
 * ──────────────────────────────────────────────────────────────────────────
 * Pure pieces of the activity log (who did what, where, when and how):
 * the portal of a route, the category of an action, a readable label, the
 * device behind a user agent, the safe parts of a request body, and who may
 * see a row. No I/O here; record.ts and the activity router use these.
 */

export type ActorRole = "admin" | "staff" | "csm" | "lawyer" | "member" | "partner" | "system" | "anonymous";
export type Portal = "dashboard" | "csm" | "lawyer" | "status" | "partner" | "public" | "system";
export type Category =
  | "auth" | "privacy" | "finance" | "settings" | "opportunity" | "quote" | "contact" | "task" | "note"
  | "message" | "document" | "handoff" | "call" | "obligation" | "matter" | "membership" | "lawyer" | "profile" | "other";

/** Which portal a route belongs to (the "where" when the page is unknown). */
export function portalOf(path: string): Portal {
  const p = path.toLowerCase();
  if (p.startsWith("/api/csm")) return "csm";
  if (p.startsWith("/api/provider/") || p.startsWith("/api/provider-")) return "lawyer";
  if (/^\/api\/(client-status|portal|privacy\/me|payments\/me|retention\/me|push|notifications)/.test(p)) return "status";
  if (p.startsWith("/api/partner")) return "partner";
  if (/^\/api\/(dashboard|admin|finance|staff|journeys?\/admin|tasks|rules|templates|vendors|posts)/.test(p)) return "dashboard";
  return "public";
}

const CATEGORY_RULES: Array<[RegExp, Category]> = [
  [/(^auth\.|\/auth\/|login|logout|session)/, "auth"],
  [/(privacy|consent|retention|erasure|opt_out|unsubscribe)/, "privacy"],
  [/(finance|invoice|ledger|settlement|payout|margin|sales-report|earning)/, "finance"],
  [/(stage-config|stage-gates|overview-fields|template|automation|service-types|labels|settings|access-config|permission|collaborator|journey|experiment|rule\.|\/rules|email-queue|import)/, "settings"],
  [/opportunit/, "opportunity"],
  [/(quote|pricing|rfq)/, "quote"],
  [/(contact|outreach|playbook)/, "contact"],
  [/(csm_task|\btasks?\b|task\.|proposal_task)/, "task"],
  [/note/, "note"],
  [/(comment|message|chat|lily|thread)/, "message"],
  [/(document|upload|attachment|\/files?\b)/, "document"],
  [/handoff/, "handoff"],
  [/(consultation|\bcalls?\b|call\.|booking|\/book\b|meet|transcript|recording|slot|reschedul|no_show|no-show|rating)/, "call"],
  [/(obligation|deadline|alert)/, "obligation"],
  [/(matter|stage|board|\/move\b)/, "matter"],
  [/(membership|payment|join|renew|cancel|checkout|stripe)/, "membership"],
  [/(provider|availability|lawyer|apply|work_offer|routing|assign)/, "lawyer"],
  [/(profile|client|member|project|fields|\/me\b)/, "profile"],
];

/** The category of a semantic action ("matter.stage_changed") or a route ("/api/dashboard/clients/:id/notes"). */
export function categoryOf(actionOrPath: string): Category {
  const s = actionOrPath.toLowerCase();
  for (const [rx, cat] of CATEGORY_RULES) if (rx.test(s)) return cat;
  return "other";
}

/** Categories a member may see when the row is about them (their own actions are always visible). */
export const MEMBER_SHAREABLE: ReadonlySet<Category> = new Set(["profile", "document", "call", "handoff", "matter", "obligation", "membership", "message"]);
/** Categories a lawyer may see when the row is about their client or call (their own actions are always visible). */
export const LAWYER_SHAREABLE: ReadonlySet<Category> = new Set(["profile", "document", "call", "handoff", "matter", "obligation", "message", "lawyer"]);
/** Categories only admins see (CSMs and staff do not). */
export const ADMIN_ONLY: ReadonlySet<Category> = new Set(["finance", "settings", "privacy", "auth"]);
/** Categories a lawyer or member never sees from others, even about themselves. */
const INTERNAL: ReadonlySet<Category> = new Set(["opportunity", "contact", "task", "note", "finance", "settings"]);

export interface Visibility {
  memberVisible: boolean;
  lawyerVisible: boolean;
  adminOnly: boolean;
}

/**
 * Who may see a row besides staff. Own actions stay visible to their actor in
 * their portal (a member's own privacy request, a lawyer's own availability);
 * internal categories (opportunities, notes, tasks, finance, settings) never
 * reach a member or a lawyer, and quotes reach a member only when they were
 * sent, accepted or declined.
 */
export function visibilityOf(category: Category, actorRole: ActorRole, action: string): Visibility {
  const own = (role: ActorRole) => actorRole === role;
  const quoteForMember = category === "quote" && /(accept|declin|sent|send)/i.test(action);
  const memberVisible = own("member") || (!INTERNAL.has(category) && (MEMBER_SHAREABLE.has(category) || quoteForMember));
  const lawyerVisible = own("lawyer") || (!INTERNAL.has(category) && LAWYER_SHAREABLE.has(category));
  const adminOnly = ADMIN_ONLY.has(category) && !own("member") && !own("lawyer");
  return { memberVisible, lawyerVisible, adminOnly };
}

// ── Labels ──────────────────────────────────────────────────────────────────

const PREFIXES = new Set(["api", "dashboard", "provider", "client-status", "csm", "admin", "staff", "me", "portal", "partner"]);
const ACTION_WORDS = new Set([
  "accept", "approve", "archive", "assign", "assign-lawyer", "book", "cancel", "close", "complete", "confirm", "decline", "draft",
  "export", "hand-off", "handoff", "join", "mark-paid", "move", "pay", "publish", "reject", "reopen", "reschedule", "resolve",
  "restore", "retry", "send", "stage", "submit", "undo", "unarchive", "upload", "verify", "withdraw", "rate",
]);
const NOUNS: Record<string, string> = {
  clients: "member", client: "member", members: "member", project: "member record", consultations: "call", calls: "call",
  providers: "lawyer", provider: "lawyer", csm_tasks: "task", tasks: "task", obligations: "deadline", deadlines: "deadline",
  matters: "matter", handoffs: "handoff", opportunities: "opportunity", quotes: "quote", notes: "note", comments: "comment",
  documents: "document", memberships: "membership", invoices: "invoice", availability: "availability", profile: "profile",
};

function human(seg: string): string {
  const s = NOUNS[seg] ?? seg.replace(/[-_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return s.endsWith("ies") ? s.slice(0, -3) + "y" : s.endsWith("ss") ? s : s.replace(/s$/, "");
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** "POST /api/dashboard/clients/:id/notes" → "Added a note". "PATCH …/matters/:id/stage" → "Changed matter stage". */
export function labelForRoute(method: string, route: string): string {
  const segs = route.split("?")[0].split("/").filter(Boolean);
  const statics = segs.filter((s) => !s.startsWith(":") && !PREFIXES.has(s.toLowerCase()));
  const last = statics[statics.length - 1] ?? "record";
  const prev = statics[statics.length - 2];
  const m = method.toUpperCase();
  if (ACTION_WORDS.has(last.toLowerCase())) {
    const verb = last.toLowerCase() === "stage" ? "Changed stage of" : cap(last.replace(/-/g, " "));
    return prev ? `${verb} ${human(prev)}` : verb;
  }
  const noun = human(last);
  const ends = segs[segs.length - 1] ?? "";
  if (m === "DELETE") return `Deleted ${noun}`;
  if (m === "POST" && !ends.startsWith(":")) return `Added ${noun}`;
  return `Updated ${noun}`;
}

/** "matter.stage_changed" → "Matter stage changed". */
export function labelForAction(action: string): string {
  if (action === "auth.login") return "Signed in";
  if (action === "auth.login_failed") return "Sign-in failed";
  if (action === "auth.logout") return "Signed out";
  if (action === "auth.logout_all") return "Signed out everywhere";
  if (action === "auth.staff_bypass") return "Opened the portal as ILP staff";
  return cap(action.replace(/\./g, " ").replace(/_/g, " ").trim());
}

// ── How: device, fields, details ────────────────────────────────────────────

/** "Mozilla/5.0 (iPhone …) … Safari/…" → "Safari on iPhone". */
export function deviceOf(ua: string | undefined | null): string | null {
  if (!ua) return null;
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari" : /Deno|node|curl|python|axios/i.test(ua) ? "Script" : "Browser";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X|Macintosh/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : null;
  return os ? `${browser} on ${os}` : browser;
}

/** Field names never recorded, even as names (secrets) — values are never recorded for any field outside DETAIL_KEYS. */
const SECRET_KEY = /(code|token|password|secret|otp|card|cvc|cvv|iban|signature|base64|bytes)/i;
/** Short, non-personal values worth showing ("moved to filing", "status: completed"). */
const DETAIL_KEYS = new Set(["stage", "status", "type", "kind", "area", "consent", "scheduledAt", "dueAt", "role", "priority", "decision", "channel", "language", "country", "durationMinutes", "minutes"]);

export function bodyFields(body: unknown): { fields: string[]; details: Record<string, string | number | boolean> } {
  const fields: string[] = [];
  const details: Record<string, string | number | boolean> = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return { fields, details };
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (SECRET_KEY.test(k) || fields.length >= 25) continue;
    fields.push(k.slice(0, 40));
    if (DETAIL_KEYS.has(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
      details[k] = typeof v === "string" ? v.slice(0, 60) : v;
    }
  }
  return { fields, details };
}

/** Request paths not worth a row (beacons, reads sent as POST, sign-in codes logged elsewhere). */
const SKIP = [
  /^\/api\/journey\//, /^\/api\/analytics\//, /^\/api\/csp-report/, /^\/api\/chatbot\//, /\/auth\/(request-otp|verify-otp|check)$/,
  /^\/api\/download-ticket/, /\/notifications\/(read|seen|mark)/, /\/unread-count$/, /^\/api\/activity\//, /\/activity$/,
  /^\/api\/payments\/stripe\/webhook/, /\/search$/, /\/preview$/, /^\/api\/referrals\/ingest/,
];
/** Anonymous writes worth a row (no session yet: joining, the free check, a lawyer applying). */
const ANONYMOUS_KEEP = [/^\/api\/payments\/join/, /^\/api\/leads(\/|$)/, /^\/api\/providers\/apply/, /^\/api\/lawyers\/apply/];

export function shouldRecord(method: string, path: string, status: number, hasActor: boolean): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) return false;
  if (!path.startsWith("/api/")) return false;
  if (SKIP.some((rx) => rx.test(path))) return false;
  if (!(status < 400 || status === 403)) return false;
  return hasActor || ANONYMOUS_KEEP.some((rx) => rx.test(path));
}

/** A path with ids masked, for rows where Express did not keep the route pattern. */
export function maskPath(path: string): string {
  return path.split("/").map((s) => (/^[A-Za-z0-9_-]{16,}$/.test(s) || /\d{3,}/.test(s) || s.includes("@") ? ":id" : s)).join("/");
}

/** Collections whose records carry clientId / providerId / matterId (looked up to scope a row). */
export const SCOPED_COLLECTIONS = new Set([
  "matters", "consultations", "handoffs", "obligations", "csm_tasks", "opportunities", "memberships", "member_documents", "invoices", "csm_contacts",
]);

/** "/api/dashboard/clients/:id/notes" + params → the main record touched: "clients/abc". */
export function targetOf(route: string, params: Record<string, string>): string | null {
  const segs = route.split("/").filter(Boolean);
  let out: string | null = null;
  segs.forEach((s, i) => {
    if (!s.startsWith(":")) return;
    const value = params[s.slice(1)];
    if (!value) return;
    const before = (segs[i - 1] ?? "").toLowerCase();
    const coll = before === "project" || before === "members" ? "clients" : before === "tasks" ? "csm_tasks" : before;
    if (!out || s === ":id") out = `${coll || s.slice(1)}/${value}`;
  });
  if (params.clientId && !out) out = `clients/${params.clientId}`;
  return out;
}
