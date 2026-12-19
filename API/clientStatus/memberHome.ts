/**
 * API/clientStatus/memberHome.ts
 * ──────────────────────────────────────────────────────────────────────────
 * Member home routes for the client portal (W4). Every route is scoped to the
 * session's clientId (staff previewing pass ?clientId=, per W1). Responses go
 * through the router's CLIENT_HIDDEN_FIELDS strip as well as forClient().
 *
 *   GET   /api/client-status/me/home                    overview bundle
 *   GET   /api/client-status/me/slots?matterId=         bookable 20-min slots
 *   POST  /api/client-status/me/consultations           { scheduledAt, question, matterId?, recordingConsent? } (P3: Meet link, emails)
 *   (P3 cancel / reschedule / consent / join routes live in API/calls/callsRouter.ts)
 *   POST  /api/client-status/me/obligations/:id/ask     "Ask my lawyer" → question for the next call
 *   PATCH /api/client-status/me/profile                 { values: { field: value } } (PROFILE_FIELDS + PROFILE_DETAIL_FIELDS)
 *   GET   /api/client-status/me/documents               metadata list
 *   POST  /api/client-status/me/documents               raw file body + ?matterId&category&fileName (or legacy JSON dataBase64)
 *   GET   /api/client-status/me/documents/:id/file      download (audited; private bucket, see helper/storage.ts)
 *   GET   /api/client-status/me/money                   balance, charges, quotes (no cost/margin)
 *   POST  /api/client-status/me/quotes/:id/accept       { fullName, consent: true }
 *   GET   /api/client-status/me/messages                team + AI thread
 *   POST  /api/client-status/me/messages                { body } → team
 *   POST  /api/client-status/me/lily                    { message } → AI assistant
 */

import { isQuoteAccepted, isQuoteAwaitingClient, quoteKey } from "../../schemas/quoteStatus.ts";
import type { Express, Request, Response } from "express";
import { isListRequest, type ListSpec, pageProducer, pageRows, respondList } from "../../helper/listing.ts";
import { LIST_SCHEMAS } from "../../schemas/listSchemas.ts";
import asyncHandler from "../../helper/asyncHandler.ts";
import log from "../../helper/log.ts";
import get from "../../db/get.ts";
import put from "../../db/put.ts";
import patch from "../../db/patch.ts";
import query from "../../db/query.ts";
import { type AuthedRequest, requireClientAuth } from "../../helper/auth/session.ts";
import {
  COLLECTIONS,
  type ConsentRecord,
  type Consultation,
  type Matter,
  type Obligation,
  PLAN_STANDARD,
  PROFILE_DETAIL_FIELDS,
  PROFILE_FIELDS,
  PROFILE_SECTIONS,
  COUNTRY_ANSWERS_FIELD,
  accountTypeOf,
  staleFollowUps,
  toCountryCode,
} from "../../schemas/contracts.ts";
import { countryAnswersFrom, intakeFindings, profileFromCountryAnswers } from "../payments/joinIntake.ts";
import { evaluateCheck, normalizeAnswers } from "../leads/deadlineCheck.ts";
import {
  clientView,
  createRecord,
  findRecords,
  forClient,
  getRecord,
  memberBundle,
  nowIso,
  profileRecord,
  updateRecord,
  withDefaults,
} from "../members/service.ts";
import { emitEvent, obligationsFromLead, onRecordUpdated } from "../members/events.ts";
import {
  ensureStageConfig,
  getClientVisibleStageDetails,
  resolveClientDisplayStage,
} from "../dashboard/automation/stageConfig.ts";
import { chatWithLily } from "../chatbot/services/lilyChatEngine.ts";
import { aiAssistantAllowed } from "../privacy/privacyRouter.ts";
import { AI_CONSENT_REQUIRED, bookingRecordingConsent } from "../privacy/policy.ts";
import auditLog from "../../helper/auditLog.ts";
import { memberOnly } from "./accountGuard.ts";
import { registerMemberDeadlineRoutes } from "./memberDeadlines.ts";
import {
  auditDocumentDownload,
  DOCUMENTS_COLLECTION,
  documentMeta,
  rawDocumentBody,
  readMemberDocument,
  safeFileName,
  sendDocument,
  storeMemberDocument,
  uploadBytes,
} from "../../helper/storage.ts";
import { attachMeeting, type CallRecord, peopleFor, sendBookingEmails, slotsFor } from "../calls/callService.ts";
import { arrangingNotice, lawyerForBooking, memberLawyerMatch } from "../routing/service.ts"; // ROUTING
import { canChange } from "../calls/callLogic.ts";
import { claimSlot, withLawyerSlots } from "../calls/slotClaims.ts";
import { assignMember } from "../members/assignment.ts";
import { onQuoteAccepted } from "../finance/quoteAccepted.ts";
import { isPlaceholderId, PLACEHOLDER_PREFIX } from "../../helper/placeholder.ts";
import { newId } from "../../db/records.ts";

/** REL: the consultation id is chosen before the write, so the slot claim can name it. */
const consultationIdFor = (clientId: string) => {
  const base = newId("consultations");
  return isPlaceholderId(clientId) ? `${PLACEHOLDER_PREFIX}${base}` : base;
};
import {
  bookingCapacity,
  coerceProfileValue,
  mergeThread,
  moneyView,
  nextStepFor,
  type ThreadItem,
} from "./memberLogic.ts";
import { trackServerStep } from "../journeys/track.ts"; // JOURNEYS
import { maybeSendProfileReady } from "../retention/closingLoops.ts"; // COMMS-P4

const CLIENTS = "clients";
const DOCUMENTS = DOCUMENTS_COLLECTION;
export const DOCUMENT_CATEGORIES = [
  "identity",
  "residency",
  "property",
  "company",
  "vehicle",
  "tax",
  "other",
] as const;

// T3: the detail keys (preferred name, household, property type…) are editable too; they do not count toward completeness.
// COUNTRIES: legalCountry (the membership's country) is set by joining and by staff, not here.
const EDITABLE_PROFILE_KEYS = new Set(
  PROFILE_SECTIONS.flatMap((s) => [...PROFILE_FIELDS[s], ...PROFILE_DETAIL_FIELDS[s]]).filter((k) => k !== "email" && k !== "legalCountry"),
);

type Doc = Record<string, unknown>;

function clientIdOf(req: Request, res: Response): string | null {
  const id = (req as AuthedRequest).clientId;
  if (!id) {
    res.status(400).json({ error: "No member selected for this session." });
    return null;
  }
  return id;
}

const isStaff = (req: Request) => !!(req as AuthedRequest).isIrpStaff;
const actor = (req: Request) => String((req as AuthedRequest).clientUser ?? "");

function memberName(doc: Doc | null): string {
  const n = [doc?.name, doc?.surname].filter((x) => typeof x === "string" && x).join(" ");
  return n || "You";
}

async function providerName(id?: string): Promise<string | null> {
  if (!id) return null;
  const p = await get("providers", id).catch(() => null) as Doc | null;
  return typeof p?.name === "string" ? p.name : null;
}

/** Upcoming consultations still counting against this month's allowance. */
function upcoming(cons: Consultation[]): Consultation[] {
  return cons.filter((c) => c.status === "booked" || c.status === "in_progress");
}

/**
 * Lily's engine writes the thread with a full-document replace (db/put). Until
 * that is fixed at the source, re-apply the rest of the client doc after a
 * Lily turn so a chat message can never wipe the member's record.
 */
async function chatPreservingDoc(clientId: string, message: string, email: string, staff: boolean) {
  const before = (await get(CLIENTS, clientId)) as Doc | null;
  const { reply } = await chatWithLily(clientId, "status", message, email, staff ? "staff" : "client");
  const after = (await get(CLIENTS, clientId)) as Doc | null;
  if (before && after) {
    const missing = Object.keys(before).filter((k) => !(k in after));
    if (missing.length) {
      const restore: Doc = {};
      for (const k of missing) restore[k] = before[k];
      await patch(CLIENTS, clientId, restore);
      log(`[member-home] restored ${missing.length} client fields after Lily turn on ${clientId}`);
    }
  }
  return reply;
}

export function registerMemberHomeRoutes(app: Express) {
  // DEADLINES: /me/deadlines (list, picker, add, change). Free accounts allowed.
  registerMemberDeadlineRoutes(app);

  // ── Overview ─────────────────────────────────────────────────────────────
  app.get(
    "/api/client-status/me/home",
    requireClientAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const [bundle] = await Promise.all([memberBundle(id), ensureStageConfig()]);
      if (!bundle.client) return res.status(404).json({ error: "We could not find your membership record." });
      const stages = getClientVisibleStageDetails();
      const lawyers = new Map<string, string | null>();
      for (const m of bundle.matters) {
        if (m.assignedProviderId && !lawyers.has(m.assignedProviderId)) {
          lawyers.set(m.assignedProviderId, await providerName(m.assignedProviderId));
        }
      }
      for (const c of upcoming(bundle.consultations)) {
        if (c.providerId && !lawyers.has(c.providerId)) lawyers.set(c.providerId, await providerName(c.providerId));
      }
      const matters = bundle.matters.map((m) => ({
        id: m.id,
        title: m.title,
        area: m.area,
        stage: resolveClientDisplayStage(m.stage),
        stageEnteredAt: m.stageEnteredAt,
        openedAt: m.openedAt,
        closedAt: m.closedAt,
        lawyerName: m.assignedProviderId ? lawyers.get(m.assignedProviderId) ?? null : null,
        nextStep: nextStepFor(m, bundle.handoffs),
      }));
      // A member without any matter still gets a next step from the latest handoff.
      const general = matters.length ? null : nextStepFor(null, bundle.handoffs);
      const capacity = bookingCapacity(bundle.membership, bundle.consultations);
      const profile = profileRecord(bundle.client);
      const view = clientView(bundle);
      res.json(forClient({
        member: {
          id,
          name: memberName(bundle.client),
          firstName: typeof bundle.client.name === "string" ? bundle.client.name : "",
          email: bundle.client.email ?? null,
        },
        membership: view.membership,
        capacity,
        matters,
        generalNextStep: general,
        stages,
        upcomingCalls: upcoming(bundle.consultations)
          .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))
          .map((c) => ({
            id: c.id,
            matterId: c.matterId,
            scheduledAt: c.scheduledAt,
            durationMin: c.durationMin,
            question: c.question,
            lawyerName: c.kind === "sales" ? "the ILP team" : lawyers.get(c.providerId) ?? null,
            kind: c.kind === "sales" ? "sales" : "member",
            // P3: the call itself
            status: c.status,
            meetUrl: c.meetUrl ?? null,
            linkPending: !c.meetUrl,
            consent: c.consent ?? { recording: "pending" },
            canChange: c.kind === "sales" ? false : canChange(c, new Date(), "member").ok, // ROUTING: sales calls are set by the team
          })),
        pastCalls: view.consultations
          .filter((c) => c.status === "completed")
          .slice(0, 5)
          .map((c) => ({ id: c.id, matterId: c.matterId, scheduledAt: c.scheduledAt, minutesUsed: c.minutesUsed, summary: c.summary?.text })),
        obligations: bundle.obligations.filter((o) => (o.status === "upcoming" || o.status === "asked") && !o.dismissedAt),
        // DEADLINES: "free" (saved deadlines from the free check, no membership) or "member".
        account: { type: accountTypeOf(bundle.client, bundle.membership) },
        completeness: bundle.completeness,
        profile: Object.fromEntries(
          [
            ...PROFILE_SECTIONS.flatMap((s) => [...PROFILE_FIELDS[s], ...PROFILE_DETAIL_FIELDS[s]]).map((k) => [k, profile[k] ?? null]),
            // COUNTRIES: the member's country (membership first) and their answers to its situation questions.
            ["legalCountry", toCountryCode(bundle.membership?.country) ?? toCountryCode(profile.legalCountry) ?? toCountryCode(profile.country) ?? "CR"],
            [COUNTRY_ANSWERS_FIELD, profile[COUNTRY_ANSWERS_FIELD] ?? null],
          ],
        ),
        pendingQuestions: Array.isArray(bundle.client.pendingQuestions) ? bundle.client.pendingQuestions : [],
        // ROUTING: "assigned" (with the lawyer's name), or "arranging" while no lawyer matches (with the sales call).
        lawyerMatch: await memberLawyerMatch(id),
      }));
    }),
  );

  // ── Booking (P3: availability, routing, Google Meet) ─────────────────────
  // Slots = the lawyer's weekly windows − blackout dates − booked calls −
  // Google Calendar busy times, with lead time and a daily cap (calls/callLogic.ts).
  // Lawyer = matter's, else client's, else specialty match, else DEFAULT_PROVIDER_ID.

  app.get(
    "/api/client-status/me/slots",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      // ROUTING: the member's lawyer (continuity) or a fresh automatic route,
      // persisted now so the times shown are the lawyer the booking will use.
      const mq = typeof req.query.matterId === "string" && req.query.matterId ? String(req.query.matterId) : undefined;
      const routed = await lawyerForBooking(id, mq, { email: actor(req) || "system", role: isStaff(req) ? "staff" : "client" });
      const providerId = routed.providerId;
      if (!providerId) {
        // No lawyer passes: staff were alerted, the member emailed, a sales call set up.
        const match = await memberLawyerMatch(id);
        const country = routed.decision?.request.country ?? "CR";
        return res.json({ slots: [], lawyerName: null, matching: true, country, reason: arrangingNotice(country), salesCall: match.salesCall ?? null });
      }
      const slots = await slotsFor(providerId);
      res.json({ slots, lawyerName: await providerName(providerId), lengthMin: PLAN_STANDARD.callLengthMin });
    }),
  );

  app.post(
    "/api/client-status/me/consultations",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const { scheduledAt, question, matterId, recordingConsent } = (req.body ?? {}) as Record<string, unknown>;
      const when = typeof scheduledAt === "string" ? new Date(scheduledAt) : null;
      if (!when || Number.isNaN(when.getTime())) return res.status(400).json({ error: "Pick a time for the call." });
      const q = typeof question === "string" ? question.trim().slice(0, 1000) : "";
      if (!q) return res.status(400).json({ error: "Tell us what you would like to ask." });
      // P7: with no answer on the form, a member who withdrew recording on
      // /status/privacy books with recording declined.
      const consentRows = (await query(COLLECTIONS.consents, [{ field: "clientId", op: "EQUAL", value: id }]).catch(() => [])) as unknown as ConsentRecord[];
      const consent = bookingRecordingConsent(recordingConsent, consentRows);

      const bundle = await memberBundle(id);
      const cap = bookingCapacity(bundle.membership, bundle.consultations);
      if (!cap.canBook) return res.status(409).json({ error: cap.reason, capacity: cap });

      const mId = typeof matterId === "string" && bundle.matters.some((m) => m.id === matterId) ? matterId : undefined;
      const routed = await lawyerForBooking(id, mId, { email: actor(req) || "system", role: isStaff(req) ? "staff" : "client" });
      const providerId = routed.providerId;
      if (!providerId) {
        const match = await memberLawyerMatch(id);
        const country = routed.decision?.request.country ?? "CR";
        return res.status(409).json({ error: arrangingNotice(country), matching: true, country, salesCall: match.salesCall ?? null });
      }

      const iso = when.toISOString();
      // REL: a member who asked to cancel books only inside the paid period.
      const m0 = bundle.membership;
      if (m0?.cancelAtPeriodEnd && m0.periodEnd && iso >= m0.periodEnd) {
        return res.status(409).json({ error: `Your membership ends on ${m0.periodEnd.slice(0, 10)}. Pick a time before then.` });
      }

      const pending = Array.isArray(bundle.client?.pendingQuestions) ? bundle.client!.pendingQuestions as string[] : [];
      const fullQuestion = pending.length ? `${q}\n\nAlso on my list:\n- ${pending.join("\n- ")}` : q;
      const record = withDefaults("consultations", {
        id: consultationIdFor(id),
        clientId: id,
        matterId: mId,
        providerId,
        scheduledAt: iso,
        durationMin: PLAN_STANDARD.callLengthMin,
        question: fullQuestion,
        bookedBy: actor(req),
        // ROUTING: how the lawyer was picked (staff-only; stripped from member and lawyer responses).
        ...(routed.decision ? { routing: routed.decision } : {}),
        consent: consent === "pending"
          ? { recording: "pending" }
          : { recording: consent, at: nowIso(), by: "client", where: recordingConsent === consent ? "booking" : "privacy_page" },
      });
      // REL: the slot must still be offered and free. Under the lawyer's slot lock
      // the second of two members pressing Book on the same time gets a 409, and
      // the claim document stops a second server instance from taking it too.
      const created = await withLawyerSlots(providerId, async () => {
        const offered = await slotsFor(providerId);
        if (!offered.includes(iso)) return null;
        if (!(await claimSlot(providerId, iso, String(record.id)))) return null;
        return await createRecord(COLLECTIONS.consultations, record);
      });
      if (!created) return res.status(409).json({ error: "That time was just taken. Please pick another." });
      // REL: persist the routing (member-level assignment) the first time, so the
      // lawyer, the matter and later bookings agree on who the lawyer is.
      const viaMatter = mId ? bundle.matters.find((m) => m.id === mId)?.assignedProviderId === providerId : false;
      if (!viaMatter && bundle.client?.assignedProviderId !== providerId) {
        await assignMember(id, providerId, { email: actor(req) || "system", role: isStaff(req) ? "staff" : "client" }, { auto: true, reason: "Routed at booking" })
          .catch((err) => log(`[member-home] assignment after booking failed for ${id}: ${err instanceof Error ? err.message : err}`, "error"));
      }
      if (pending.length) await patch(CLIENTS, id, { pendingQuestions: [] });
      await emitEvent("consultation.booked", { clientId: id, matterId: mId, sourceId: created.id, detail: memberName(bundle.client) });
      log(`[member-home] consultation ${created.id} booked for ${id} at ${iso}`);
      // Google Meet: never fails the booking. On error the CSM gets a task and the member sees "link coming by email".
      const people = await peopleFor(created as unknown as CallRecord);
      const withMeet = await attachMeeting(created as unknown as CallRecord, people);
      await sendBookingEmails(withMeet, people);
      const after = bookingCapacity(bundle.membership, [...bundle.consultations, created as unknown as Consultation]);
      res.status(201).json(forClient({
        consultation: {
          ...created,
          transcript: undefined,
          meetUrl: withMeet.meetUrl ?? null,
          calendarEventId: undefined,
          calendarError: undefined,
          linkPending: !withMeet.meetUrl,
        },
        capacity: after,
      }));
    }),
  );

  // ── Obligations: "Ask my lawyer" ─────────────────────────────────────────
  app.post(
    "/api/client-status/me/obligations/:oid/ask",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const o = await getRecord<Obligation>(COLLECTIONS.obligations, req.params.oid);
      if (!o || o.clientId !== id) return res.status(404).json({ error: "Not found." });
      const text = `Does this apply to me: ${o.title}?`;
      const after = await updateRecord<Obligation>(COLLECTIONS.obligations, o.id, { status: "asked", askedAt: nowIso() });
      if (after) {
        await onRecordUpdated("obligations", o as unknown as Doc, after as unknown as Doc, { actor: actor(req) });
      }
      // Attach to the next booked call, else keep it for the next booking.
      const cons = await findRecords<Consultation>(COLLECTIONS.consultations, { clientId: id, status: "booked" }, { sortBy: "scheduledAt" });
      const next = cons.find((c) => c.scheduledAt >= nowIso());
      let addedTo: "call" | "list";
      if (next) {
        const q = next.question ? `${next.question}\n- ${text}` : text;
        await updateRecord(COLLECTIONS.consultations, next.id, { question: q });
        addedTo = "call";
      } else {
        const client = (await get(CLIENTS, id)) as Doc | null;
        const list = Array.isArray(client?.pendingQuestions) ? client!.pendingQuestions as string[] : [];
        if (!list.includes(text)) await patch(CLIENTS, id, { pendingQuestions: [...list, text].slice(-10) });
        addedTo = "list";
      }
      res.json(forClient({ obligation: after, addedTo, callAt: next?.scheduledAt ?? null }));
    }),
  );

  // ── Profile ──────────────────────────────────────────────────────────────
  app.patch(
    "/api/client-status/me/profile",
    requireClientAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const values = (req.body?.values ?? {}) as Doc;
      const updates: Doc = {};
      for (const [k, v] of Object.entries(values)) {
        if (EDITABLE_PROFILE_KEYS.has(k)) updates[k] = coerceProfileValue(v);
      }
      const client = (await get(CLIENTS, id)) as Doc | null;
      if (!client) return res.status(404).json({ error: "Not found." });
      // COUNTRIES: the situation answers for the member's country, cleaned against its questions.
      const rawCountry = values[COUNTRY_ANSWERS_FIELD];
      let newFindings = 0;
      if (rawCountry && typeof rawCountry === "object") {
        const bundle0 = await memberBundle(id);
        const country = toCountryCode(bundle0.membership?.country) ?? toCountryCode(client.legalCountry) ?? toCountryCode(client.country) ?? "CR";
        const { answers } = countryAnswersFrom(country, rawCountry as Doc);
        Object.assign(updates, { [COUNTRY_ANSWERS_FIELD]: answers, legalCountry: country }, profileFromCountryAnswers(country, answers));
        // New answers can bring new dates: add the obligations that are not on the list yet (existing ones are left alone).
        const checked = normalizeAnswers({ country, ...answers }).answers;
        if (checked) {
          for (const o of obligationsFromLead(id, { country, findings: intakeFindings(evaluateCheck(checked)) })) {
            if (await getRecord<Obligation>(COLLECTIONS.obligations, o.id)) continue;
            await createRecord(COLLECTIONS.obligations, o);
            newFindings++;
          }
        }
      }
      // "No" to a question clears what was stored for its follow-ups (contracts PROFILE_FOLLOW_UPS).
      for (const key of staleFollowUps({ ...profileRecord(client), ...updates })) updates[key] = null;
      if (!Object.keys(updates).length) return res.status(400).json({ error: "Nothing to save." });
      const clientFields = { ...((client.clientFields as Doc) ?? {}), ...updates };
      // Top level and clientFields both, so profileRecord() reads the new value
      // whichever place older code wrote it.
      await patch(CLIENTS, id, { ...updates, clientFields, updatedAt: nowIso() });
      const bundle = await memberBundle(id);
      if (bundle.completeness.consultationReady) {
        await trackServerStep("profile_ready", { clientId: id }); // JOURNEYS
        // COMMS-P4: profile ready and no call booked yet: "book your first call" (once per membership).
        if (!isStaff(req)) await maybeSendProfileReady(id);
      }
      if (newFindings) log(`[member-home] ${newFindings} obligations added from the country answers of ${id}`);
      res.json({ completeness: bundle.completeness, newObligations: newFindings });
    }),
  );

  // ── Documents (P1: private storage, see helper/storage.ts) ──────────────
  app.get(
    "/api/client-status/me/documents",
    requireClientAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const docs = await query(DOCUMENTS, [{ field: "clientId", op: "EQUAL", value: id }]);
      const items = (docs as Doc[])
        .map(documentMeta)
        .sort((a, b) => String(b.uploadedAt ?? "").localeCompare(String(a.uploadedAt ?? "")));
      if (isListRequest(req)) {
        // LISTS: the member's own documents (clientId query above), paged and searched.
        type Meta = (typeof items)[number];
        const spec: ListSpec<Meta> = {
          sorts: { uploadedAt: (d) => String(d.uploadedAt ?? ""), fileName: (d) => String(d.fileName ?? "").toLowerCase() },
          defaultSort: "uploadedAt",
          defaultDir: "desc",
          filters: { category: (d, v) => d.category === v, matterId: (d, v) => d.matterId === v },
          search: (d) => [d.fileName, d.category],
          schema: LIST_SCHEMAS.memberDocuments,
        };
        return respondList(req, res, spec, (p) => ({
          produce: pageProducer(pageRows(items, p, spec), (chunk) => forClient(chunk)),
          meta: { categories: DOCUMENT_CATEGORIES },
        }));
      }
      res.json({ items: forClient(items), categories: DOCUMENT_CATEGORIES });
    }),
  );

  /**
   * Upload one file. Preferred: the raw file as the body (Content-Type = the
   * file's type) with ?matterId=&category=&fileName= in the query (15 MB).
   * Legacy: JSON { matterId, category, fileName, dataBase64 } (smaller files).
   * The stored type comes from the file's bytes (pdf, jpg, png, heic, docx).
   */
  app.post(
    "/api/client-status/me/documents",
    requireClientAuth,
    rawDocumentBody,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const isJson = !(req.body instanceof Uint8Array);
      const input = (isJson ? req.body ?? {} : req.query ?? {}) as Record<string, unknown>;
      const { matterId, category, fileName } = input;
      const bytes = uploadBytes(req.body);
      if (!bytes) return res.status(400).json({ error: "Choose a file to upload." });
      const cat = DOCUMENT_CATEGORIES.includes(category as typeof DOCUMENT_CATEGORIES[number]) ? String(category) : "other";
      let mId: string | undefined;
      if (typeof matterId === "string" && matterId) {
        const m = await getRecord<Matter>(COLLECTIONS.matters, matterId);
        if (!m || m.clientId !== id) return res.status(404).json({ error: "Matter not found." });
        mId = m.id;
      }
      const docId = `doc_${Date.now().toString(36)}${crypto.randomUUID().slice(0, 8)}`;
      const stored = await storeMemberDocument(id, docId, bytes);
      if (!stored.ok) return res.status(stored.status).json({ error: stored.error });
      const meta = {
        id: docId,
        clientId: id,
        ...(mId ? { matterId: mId } : {}),
        category: cat,
        fileName: safeFileName(fileName, stored.contentType),
        contentType: stored.contentType,
        size: stored.size,
        uploadedAt: nowIso(),
        uploadedBy: actor(req),
      };
      await put(DOCUMENTS, docId, { ...meta, ...stored.fields });
      auditLog({
        actor: { uid: actor(req), email: actor(req), role: isStaff(req) ? "staff" : "client" },
        action: "document.upload",
        target: `clients/${id}`,
        meta: { docId, category: cat, size: stored.size, storage: stored.fields.storage },
      }).catch(() => {});
      log(`[member-home] document ${docId} (${cat}, ${stored.size} B, ${stored.fields.storage}) uploaded for ${id}`);
      res.status(201).json(forClient(meta));
    }),
  );

  app.get(
    "/api/client-status/me/documents/:docId/file",
    requireClientAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const d = (await get(DOCUMENTS, req.params.docId)) as Doc | null;
      if (!d || d.clientId !== id) return res.status(404).json({ error: "Not found." });
      const bytes = await readMemberDocument(d);
      if (!bytes) return res.status(404).json({ error: "Not found." });
      await auditDocumentDownload(
        { email: actor(req), role: isStaff(req) ? "staff" : "client" },
        { ...d, id: req.params.docId },
        isStaff(req) ? "staff" : "member",
      );
      sendDocument(res, d, bytes);
    }),
  );

  // ── Money ────────────────────────────────────────────────────────────────
  app.get(
    "/api/client-status/me/money",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const doc = (await get(CLIENTS, id)) as Doc | null;
      if (!doc) return res.status(404).json({ error: "Not found." });
      res.json(forClient(moneyView(doc)));
    }),
  );

  app.post(
    "/api/client-status/me/quotes/:qid/accept",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      if (isStaff(req)) return res.status(403).json({ error: "Only the member can accept a proposal." });
      const fullName = String(req.body?.fullName ?? "").trim();
      if (req.body?.consent !== true) return res.status(400).json({ error: "Please confirm you agree to the proposal." });
      if (!fullName) return res.status(400).json({ error: "Type your full name to accept." });
      const doc = (await get(CLIENTS, id)) as Doc | null;
      if (!doc) return res.status(404).json({ error: "Not found." });
      const quotes = Array.isArray(doc.quotes) ? doc.quotes as Doc[] : [];
      const target = quotes.find((q) => quoteKey(q) === req.params.qid);
      if (!target) return res.status(404).json({ error: "Proposal not found." });
      const targetId = quoteKey(target);
      if (isQuoteAccepted(target)) return res.status(409).json({ error: "You already accepted this proposal." });
      if (!isQuoteAwaitingClient(target)) {
        return res.status(409).json({ error: "This proposal can no longer be accepted. Ask your team for an update." });
      }
      const at = nowIso();
      const email = actor(req);
      const view = moneyView({ quotes: [target] }).quotes[0];
      const updated = quotes.map((q) =>
        quoteKey(q) === targetId
          ? { ...q, status: "accepted", acceptedAt: at, acceptedBy: email, clientAcceptedAt: at, clientAcceptedBy: email, typedFullName: fullName, consent: true, consentAt: at }
          : q
      );
      const charges = Array.isArray(doc.charges) ? doc.charges as Doc[] : [];
      const charge = view?.totalCents
        ? [{ id: `ch_quote_${targetId}`, label: view.title, amountMinor: view.totalCents, currency: view.currency, status: "pending", createdAt: at, quoteId: targetId }]
        : [];
      await patch(CLIENTS, id, {
        quotes: updated,
        charges: [...charges.filter((c) => c.id !== `ch_quote_${targetId}`), ...charge],
        quoteAcceptance: { quoteId: targetId, acceptedAt: at, acceptedBy: email, typedFullName: fullName, consent: true, consentAt: at },
        ...(doc.stage === "quote_sent" ? { stage: "quote_accepted", stageEnteredAt: at } : {}),
        updatedAt: at,
      });
      log(`[member-home] quote ${targetId} accepted by ${email} on ${id}`);
      // REL: settlement opened (lawyer fee pending), audit, linked opportunities won. Never throws.
      await onQuoteAccepted(id, { ...target, status: "accepted", clientAcceptedAt: at }, { email, role: "client" });
      res.json(forClient(moneyView({ ...doc, quotes: updated, charges: [...charges, ...charge] })));
    }),
  );

  // ── Messages ─────────────────────────────────────────────────────────────
  app.get(
    "/api/client-status/me/messages",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const doc = (await get(CLIENTS, id)) as Doc | null;
      if (!doc) return res.status(404).json({ error: "Not found." });
      if (isListRequest(req)) {
        // LISTS: newest first, so the thread opens on the latest page and loads older ones on scroll up.
        const spec: ListSpec<ThreadItem> = {
          sorts: { at: (m) => m.at },
          defaultSort: "at",
          defaultDir: "desc",
          filters: { kind: (m, v) => m.kind === v },
          search: (m) => [m.body, m.author],
          schema: LIST_SCHEMAS.memberMessages,
        };
        return respondList(req, res, spec, (p) => ({ produce: pageProducer(pageRows(mergeThread(doc, memberName(doc)), p, spec)) }));
      }
      res.json({ items: mergeThread(doc, memberName(doc)) });
    }),
  );

  app.post(
    "/api/client-status/me/messages",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const body = String(req.body?.body ?? "").trim().slice(0, 4000);
      if (!body) return res.status(400).json({ error: "Write a message first." });
      const doc = (await get(CLIENTS, id)) as Doc | null;
      if (!doc) return res.status(404).json({ error: "Not found." });
      const existing = Array.isArray(doc.statusComments) ? doc.statusComments as Doc[] : [];
      const comment = {
        id: `cmt_${Date.now().toString(36)}${crypto.randomUUID().slice(0, 6)}`,
        author: actor(req),
        authorType: isStaff(req) ? "staff" : "client",
        body,
        createdAt: nowIso(),
      };
      await patch(CLIENTS, id, { statusComments: [...existing, comment] });
      res.status(201).json({ items: mergeThread({ ...doc, statusComments: [...existing, comment] }, memberName(doc)) });
    }),
  );

  app.post(
    "/api/client-status/me/lily",
    requireClientAuth,
    memberOnly,
    asyncHandler(async (req: Request, res: Response) => {
      const id = clientIdOf(req, res);
      if (!id) return;
      const message = String(req.body?.message ?? "").trim().slice(0, 2000);
      if (!message) return res.status(400).json({ error: "Write a question first." });
      // P7: members need a granted, not withdrawn, ai_assistant consent.
      if (!isStaff(req) && !(await aiAssistantAllowed(id))) return res.status(403).json(AI_CONSENT_REQUIRED);
      await chatPreservingDoc(id, message, actor(req), isStaff(req));
      const doc = (await get(CLIENTS, id)) as Doc | null;
      res.json({ items: mergeThread(doc ?? {}, memberName(doc)) });
    }),
  );
}
