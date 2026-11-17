import { assert, assertEquals } from "https://deno.land/std@0.192.0/testing/asserts.ts";
import { fakeServiceAccount, type FakeWorld, installFakeWorld } from "./e2e/fakeWorld.ts";
import { FakeApp } from "./e2e/fakeApp.ts";
import { bodyFields, categoryOf, deviceOf, labelForRoute, portalOf, shouldRecord, targetOf, visibilityOf } from "../helper/activity/describe.ts";
import { activityMiddleware, resolveScope } from "../helper/activity/record.ts";
import { requireDashboardAuth } from "../helper/auth/session.ts";

/**
 * ACTIVITY: who did what, where, when and how (helper/activity/*, API/activity/activityRouter.ts).
 * Run: deno test --allow-env --allow-read test/activity_test.ts
 */

// deno-lint-ignore no-explicit-any
type Any = any;

Deno.test("activity describe: portal, category, label, device, fields", () => {
  assertEquals(portalOf("/api/provider/consultations/c1/handoff"), "lawyer");
  assertEquals(portalOf("/api/client-status/me/profile"), "status");
  assertEquals(portalOf("/api/csm/members/c1/contacts"), "csm");
  assertEquals(portalOf("/api/dashboard/clients/c1/notes"), "dashboard");
  assertEquals(categoryOf("/api/dashboard/clients/:id/notes"), "note");
  assertEquals(categoryOf("matter.stage_changed"), "matter");
  assertEquals(categoryOf("/api/dashboard/stage-config"), "settings");
  assertEquals(categoryOf("/api/dashboard/opportunities/:id/stage"), "opportunity");
  assertEquals(categoryOf("/api/finance/invoices/:id"), "finance");
  assertEquals(labelForRoute("POST", "/api/dashboard/clients/:id/notes"), "Added note");
  assertEquals(labelForRoute("DELETE", "/api/dashboard/clients/:id/notes/:noteId"), "Deleted note");
  assertEquals(labelForRoute("PATCH", "/api/dashboard/matters/:id/stage"), "Changed stage of matter");
  assertEquals(labelForRoute("PUT", "/api/client-status/me/profile"), "Updated profile");
  assertEquals(deviceOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"), "Chrome on Mac");
  assertEquals(deviceOf("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1"), "Safari on iPhone");
  const f = bodyFields({ stage: "filing", code: "123456", notes: "private text", token: "t", scheduledAt: "2026-11-20T15:00:00Z" });
  assertEquals(f.fields, ["stage", "notes", "scheduledAt"], "secret keys are not even named");
  assertEquals(f.details, { stage: "filing", scheduledAt: "2026-11-20T15:00:00Z" }, "values only for short safe keys");
  assertEquals(targetOf("/api/dashboard/clients/:id/notes/:noteId", { id: "c1", noteId: "n1" }), "clients/c1");
  assertEquals(targetOf("/api/provider/consultations/:id/handoff", { id: "k1" }), "consultations/k1");
});

Deno.test("activity describe: what reaches a member or a lawyer", () => {
  assertEquals(visibilityOf("note", "staff", "x"), { memberVisible: false, lawyerVisible: false, adminOnly: false });
  assertEquals(visibilityOf("opportunity", "staff", "x").lawyerVisible, false, "lawyers never see opportunities");
  assertEquals(visibilityOf("finance", "staff", "x"), { memberVisible: false, lawyerVisible: false, adminOnly: true });
  assertEquals(visibilityOf("handoff", "lawyer", "x"), { memberVisible: true, lawyerVisible: true, adminOnly: false });
  assertEquals(visibilityOf("quote", "staff", "post /api/dashboard/quotes/:id/draft").memberVisible, false, "a draft quote stays internal");
  assertEquals(visibilityOf("quote", "staff", "quote.sent").memberVisible, true);
  assertEquals(visibilityOf("privacy", "member", "privacy.request_created"), { memberVisible: true, lawyerVisible: false, adminOnly: false }, "own action");
  assertEquals(visibilityOf("lawyer", "lawyer", "availability.updated").lawyerVisible, true);
});

Deno.test("activity describe: which requests make a row", () => {
  assertEquals(shouldRecord("GET", "/api/dashboard/clients", 200, true), false, "reads are not activity");
  assertEquals(shouldRecord("POST", "/api/dashboard/clients/c1/notes", 201, true), true);
  assertEquals(shouldRecord("POST", "/api/dashboard/clients/c1/notes", 403, true), true, "refusals are kept");
  assertEquals(shouldRecord("POST", "/api/dashboard/clients/c1/notes", 400, true), false);
  assertEquals(shouldRecord("POST", "/api/journey/behavior", 204, false), false, "beacons are skipped");
  assertEquals(shouldRecord("POST", "/api/dashboard/auth/verify-otp", 200, false), false, "sign-ins are logged by the auth hooks");
  assertEquals(shouldRecord("POST", "/api/payments/join", 200, false), true, "joining has no session yet");
  assertEquals(shouldRecord("POST", "/api/whatever", 200, false), false);
});

Deno.test("activity scope: the record's member and lawyer, then the member's lawyer", async () => {
  const docs: Record<string, Record<string, unknown>> = {
    "matters/m1": { clientId: "c1", providerId: "p1" },
    "clients/c2": { assignedProviderId: "p2" },
  };
  const read = (c: string, id: string) => Promise.resolve(docs[`${c}/${id}`] ?? null);
  assertEquals(await resolveScope("matters/m1", {}, read), { clientId: "c1", providerId: "p1", matterId: "m1" });
  assertEquals((await resolveScope("clients/c2", {}, read)).providerId, "p2");
  assertEquals((await resolveScope(null, { clientId: "c3" }, read)).providerId, undefined);
});

// ── Routes ──────────────────────────────────────────────────────────────────

let world: FakeWorld;
let app: FakeApp;
const ADMIN = "boss@internationallegalpartner.com";
const STAFF = "ana@internationallegalpartner.com";
const CSM = "carla@internationallegalpartner.com";
const LAWYER = "lic@bufete.cr";
const MEMBER = "pat@example.com";

function row(id: string, r: Record<string, unknown>) {
  world.put("audit_log", id, { kind: "event", label: id, category: "other", portal: "dashboard", fields: [], details: {}, memberVisible: false, lawyerVisible: false, adminOnly: false, ip: "203.0.113.9", ...r });
}

async function setup() {
  Deno.env.set("SERVICE_ACCOUNT_KEY", await fakeServiceAccount());
  for (const k of ["AUTH_COOKIES", "DASHBOARD_ALLOWED_DOMAIN", "DASHBOARD_EXTRA_ALLOWED_EMAILS", "OWNER_EMAILS"]) Deno.env.delete(k);
  Deno.env.set("ADMIN_EMAILS", ADMIN);
  Deno.env.set("CSM_EMAILS", CSM);
  world = installFakeWorld("2026-11-14T15:00:00.000Z");
  app = new FakeApp();
  app.use(activityMiddleware());
  (await import("../API/activity/activityRouter.ts")).default(app as Any);
  const exp = new Date(world.now().getTime() + 3_600_000).toISOString();
  const created = world.now().toISOString();
  for (const e of [ADMIN, STAFF, CSM]) world.put("dashboard_sessions", `t_${e.split("@")[0]}`, { email: e, createdAt: created, expiresAt: exp });
  world.put("provider_sessions", "t_lawyer", { email: LAWYER, providerId: "p1", createdAt: created, expiresAt: exp });
  world.put("client_status_sessions", "t_member", { email: MEMBER, projectId: "c1", createdAt: created, expiresAt: exp });
  world.put("clients", "c1", { name: "Pat", surname: "Lee", email: MEMBER, assignedProviderId: "p1" });
  world.put("providers", "p1", { name: "Lic. Mora", email: LAWYER });
  world.put("memberships", "ms1", { clientId: "c1", csmEmail: CSM, status: "active" });
  row("r1_note", { at: "2026-11-14T10:00:00.000Z", action: "note.added", category: "note", actorEmail: STAFF, actorRole: "staff", clientId: "c1", providerId: "p1" });
  row("r2_handoff", { at: "2026-11-14T11:00:00.000Z", action: "handoff.created", category: "handoff", actorEmail: LAWYER, actorRole: "lawyer", clientId: "c1", providerId: "p1", memberVisible: true, lawyerVisible: true });
  row("r3_finance", { at: "2026-11-14T12:00:00.000Z", action: "finance.invoice.sent", category: "finance", actorEmail: ADMIN, actorRole: "admin", adminOnly: true });
  row("r4_profile", { at: "2026-11-14T13:00:00.000Z", action: "put /api/client-status/me/profile", category: "profile", actorEmail: MEMBER, actorRole: "member", clientId: "c1", providerId: "p1", memberVisible: true, lawyerVisible: true, portal: "status" });
  row("r5_other_member", { at: "2026-11-14T13:30:00.000Z", action: "profile.updated", category: "profile", actorEmail: STAFF, actorRole: "staff", clientId: "c2", providerId: "p2", memberVisible: true, lawyerVisible: true });
  row("r6_csm_own", { at: "2026-11-14T14:00:00.000Z", action: "task.closed", category: "task", actorEmail: CSM, actorRole: "csm", clientId: "c9" });
  row("r0_old", { at: "2026-11-01T09:00:00.000Z", action: "auth.login", actor: { uid: STAFF, email: STAFF, role: "staff" }, adminOnly: undefined, category: undefined });
}

async function ids(path: string, token: string): Promise<string[]> {
  const r = await app.call("GET", `${path}${path.includes("?") ? "&" : "?"}limit=50`, { headers: { authorization: `Bearer ${token}` } });
  assertEquals(r.status, 200, JSON.stringify(r.body));
  return (r.body.items as Array<{ id: string }>).map((x) => x.id);
}

Deno.test("activity routes: each portal sees its own scope, newest first", async () => {
  await setup();
  try {
    assertEquals(await ids("/api/dashboard/activity", "t_boss"), ["r6_csm_own", "r5_other_member", "r4_profile", "r3_finance", "r2_handoff", "r1_note", "r0_old"]);
    assertEquals(await ids("/api/dashboard/activity", "t_ana"), ["r6_csm_own", "r5_other_member", "r4_profile", "r2_handoff", "r1_note", "r0_old"], "staff: no finance; own old sign-in is theirs");
    assertEquals(await ids("/api/dashboard/activity", "t_carla"), ["r6_csm_own", "r4_profile", "r2_handoff", "r1_note"], "csm: book (c1) and own");
    assertEquals(await ids("/api/csm/activity", "t_ana"), ["r5_other_member", "r1_note", "r0_old"], "staff with no book in /csm: own actions only");
    assertEquals(await ids("/api/provider/activity", "t_lawyer"), ["r4_profile", "r2_handoff"], "lawyer: no internal note, no other lawyer's member");
    assertEquals(await ids("/api/client-status/me/activity", "t_member"), ["r4_profile", "r2_handoff"], "member: own file, shareable rows only");
    assertEquals(await ids("/api/dashboard/activity?category=handoff", "t_boss"), ["r2_handoff"]);
    assertEquals(await ids("/api/dashboard/activity?clientId=c1", "t_boss"), ["r4_profile", "r2_handoff", "r1_note"]);
    assertEquals(await ids("/api/dashboard/activity?q=finance", "t_boss"), ["r3_finance"]);
  } finally {
    world.restore();
  }
});

Deno.test("activity routes: who is named per viewer; IP for admins only", async () => {
  await setup();
  try {
    const call = (path: string, token: string) => app.call("GET", `${path}?limit=50`, { headers: { authorization: `Bearer ${token}` } });
    const admin = (await call("/api/dashboard/activity", "t_boss")).body.items as Any[];
    assertEquals(admin.find((x) => x.id === "r2_handoff").how.ip, "203.0.113.9");
    assertEquals(admin.find((x) => x.id === "r2_handoff").who.name, "Lic. Mora");
    assertEquals(admin.find((x) => x.id === "r2_handoff").member, { id: "c1", name: "Pat Lee" });
    const staff = (await call("/api/dashboard/activity", "t_ana")).body.items as Any[];
    assertEquals(staff.find((x) => x.id === "r2_handoff").how.ip, undefined);
    assertEquals(staff.find((x) => x.id === "r1_note").who.you, true);
    const member = (await call("/api/client-status/me/activity", "t_member")).body.items as Any[];
    assertEquals(member.map((x) => x.who.name), ["You", "Lic. Mora"]);
    assertEquals(member[1].who.email, undefined, "no emails in the member view");
    assertEquals(member[1].what.action, undefined, "no internal action names in the member view");
    const lawyer = (await call("/api/provider/activity", "t_lawyer")).body.items as Any[];
    assertEquals(lawyer.map((x) => x.who.name), ["Pat Lee", "You"]);
    assertEquals(lawyer[0].lawyer, undefined);
  } finally {
    world.restore();
  }
});

Deno.test("activity middleware: a change writes one row with who, what, where, when and how", async () => {
  await setup();
  try {
    app.post("/api/dashboard/clients/:id/notes", requireDashboardAuth, (_req: Any, res: Any) => res.status(201).json({ ok: true }));
    const r = await app.call("POST", "/api/dashboard/clients/c1/notes", {
      headers: { authorization: "Bearer t_ana", "x-ilp-page": "/dashboard/members/c1?tab=notes", "user-agent": "Mozilla/5.0 (Macintosh) Chrome/130.0 Safari/537.36" },
      body: { text: "private", stage: "filing" },
    });
    assertEquals(r.status, 201);
    await new Promise((ok) => setTimeout(ok, 20));
    const rows = world.all("audit_log").filter((x) => x.kind === "request");
    assertEquals(rows.length, 1);
    const w = rows[0];
    assertEquals([w.actorEmail, w.actorRole, w.via], [STAFF, "staff", "direct"]);
    assertEquals([w.label, w.category, w.target, w.clientId, w.providerId], ["Added note", "note", "clients/c1", "c1", "p1"]);
    assertEquals([w.portal, w.page], ["dashboard", "/dashboard/members/c1"], "the screen, without its query string");
    assertEquals([w.method, w.status, w.device], ["POST", 201, "Chrome on Mac"]);
    assertEquals(w.fields, ["text", "stage"]);
    assertEquals(w.details, { stage: "filing" }, "the note text itself is not copied");
    assertEquals([w.memberVisible, w.lawyerVisible], [false, false]);
    assert(typeof w.at === "string" && typeof w.requestId === "string");
    // Reads make no row.
    await app.call("GET", "/api/dashboard/activity?limit=5", { headers: { authorization: "Bearer t_ana" } });
    await new Promise((ok) => setTimeout(ok, 20));
    assertEquals(world.all("audit_log").filter((x) => x.kind === "request").length, 1);
  } finally {
    world.restore();
  }
});
