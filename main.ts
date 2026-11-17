import { loadSync } from "dotenv/mod.ts";

loadSync({ export: true, allowEmptyValues: true, examplePath: null });
import { armReadCache } from "./helper/firestore/readCache.ts";
import { readMeterMiddleware, startHourlyReadLog } from "./helper/firestore/readMeter.ts";
import { activityMiddleware } from "./helper/activity/record.ts";
import activityRouter from "./API/activity/activityRouter.ts";
import { armSessionCache } from "./helper/auth/sessionCache.ts";
import { idempotency } from "./helper/idempotency.ts";
import { EXCLUDE_HEADER, placeholderScope } from "./helper/placeholderScope.ts";
import express, { type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import http from "node:http";
import log from "./helper/log.ts";
import { AUTH_LIMIT, clientIpKey, GLOBAL_IP_LIMIT, hasOwnLimiter, isAuthCode, IP_LIMIT, isPublicRead, PUBLIC_READ_LIMIT, SESSION_LIMIT, sessionBucketKey, usesSessionBucket } from "./helper/rateLimitKeys.ts";

import profilesRouter from "./API/profiles/profilesRouter.ts";
import rulesRouter from "./API/rules/rulesRouter.ts";
import alertsRouter from "./API/alerts/alertsRouter.ts";
import countriesRouter from "./API/countries/countriesRouter.ts";
import updatesRouter from "./API/updates/updatesRouter.ts";
import templatesRouter from "./API/templates/templatesRouter.ts";
import consultationsRouter from "./API/consultations/consultationsRouter.ts";
import providersRouter from "./API/providers/providersRouter.ts";
import dashboardProvidersRouter from "./API/dashboard/providersRouter.ts";
import providerRfqDashboardRouter from "./API/dashboard/providerRfqDashboardRouter.ts";
import providerAuthRouter from "./API/provider/providerAuthRouter.ts";
import providerDashboardRouter from "./API/provider/providerDashboardRouter.ts";
import providerQuotesRouter from "./API/provider/providerQuotesRouter.ts";
import assignmentRouter from "./API/dashboard/assignmentRouter.ts";
import pricingRequestsRouter from "./API/dashboard/pricingRequestsRouter.ts";
import vendorRouter from "./API/vendors/vendorRouter.ts";
import tasksRouter from "./API/tasks/tasksRouter.ts";
import analyticsRouter from "./API/analytics/analyticsRouter.ts";
import leadsRouter from "./API/leads/leadsRouter.ts";
import dashboardRouter from "./API/dashboard/dashboardRouter.ts";
import calendarRouter from "./API/calendar/calendarRouter.ts";
import invoicesRouter from "./API/finance/invoicesRouter.ts";
import financeLedgerRouter from "./API/finance/financeLedgerRouter.ts";
import financeMetricsRouter from "./API/finance/financeMetricsRouter.ts";
import salesReportRouter from "./API/finance/salesReportRouter.ts";
import paymentsRouter from "./API/payments/paymentsRouter.ts";
import blogPublicRouter from "./API/blog/blogPublicRouter.ts";
import guidesPublicRouter from "./API/guides/guidesPublicRouter.ts";
import postsRouter from "./API/posts/postsRouter.ts";
import chatbotRouter from "./API/chatbot/chatbotRouter.ts";
import serviceTypesRouter from "./API/dashboard/serviceTypesRouter.ts";
import clientStatusRouter from "./API/clientStatus/clientStatusRouter.ts";
import quoteTemplatesRouter from "./API/dashboard/quoteTemplatesRouter.ts";
import quoteTemplateMapRouter from "./API/dashboard/quoteTemplateMapRouter.ts";
import quoteLineTemplatesRouter from "./API/dashboard/quoteLineTemplatesRouter.ts";
import quoteLabelsRouter from "./API/dashboard/quoteLabelsRouter.ts";
import quotesRouter from "./API/dashboard/quotesRouter.ts";
import emailAutomationRouter from "./API/dashboard/emailAutomationRouter.ts";
import stageGatesRouter from "./API/dashboard/stageGatesRouter.ts";
import stageConfigRouter from "./API/dashboard/stageConfigRouter.ts";
import overviewFieldsRouter from "./API/dashboard/overviewFieldsRouter.ts";
import crmLilyRouter from "./API/dashboard/crmLilyRouter.ts";
import clientsBulkImportRouter from "./API/dashboard/clientsBulkImportRouter.ts";
import portalRouter from "./API/portal/portalRouter.ts";
import pushRouter from "./API/push/pushRouter.ts";
import membersRouter from "./API/members/membersRouter.ts";
import callsRouter from "./API/calls/callsRouter.ts"; // P3
import privacyRouter from "./API/privacy/privacyRouter.ts"; // P6
import opportunitiesRouter from "./API/opportunities/opportunitiesRouter.ts"; // P5
import journeysRouter from "./API/journeys/journeysRouter.ts"; // JOURNEYS
import routingRouter from "./API/routing/routingRouter.ts"; // ROUTING
import lawyerCommsRouter from "./API/lawyerComms/lawyerCommsRouter.ts"; // COMMS-P2
import csmRouter from "./API/csm/csmRouter.ts"; // COMMS-P3
import notificationsRouter from "./API/notifications/notificationsRouter.ts"; // COMMS-P3
import referralsRouter from "./API/referrals/referralsRouter.ts"; // REFERRALS: partner links and commissions
import agreementsRouter from "./API/agreements/agreements.ts"; // AGREEMENT: signed membership agreement
import behaviorRouter from "./API/behavior/behaviorRouter.ts"; // BEHAVIOR: heat maps and on-page behavior
import { loginHooks } from "./helper/auth/loginHooks.ts";
import { registerSessionHooks, sessionRoutes } from "./helper/auth/sessionHooks.ts";
import { downloadTicketRoutes } from "./helper/auth/downloadTicket.ts";
import { warnIfNoAdmins } from "./helper/auth/roles.ts";
import { documentAccessRouter } from "./helper/storage.ts";
import { securityHeaders } from "./helper/auth/securityHeaders.ts";
import { errorHandler, installProcessErrorHandlers, registerHealthRoutes } from "./helper/errorReporter.ts";

import { startCronRunner } from "./jobs/cronRunner.ts";

const MINUTE = 60 * 1000;

/** Exported for scripts/devWorld.ts (the API on an in-memory database for local QA). */
export function createServer() {
  try {
    if (!Deno.env.get("SERVICE_ACCOUNT_KEY")) {
      log("FATAL: SERVICE_ACCOUNT_KEY environment variable is not set.");
      Deno.exit(1);
    }

    installProcessErrorHandlers();
    armReadCache(); // one database read per question until a write changes the answer (readCache.ts)
    armSessionCache(); // one session read a minute per signed-in person, not one per request (sessionCache.ts)
    startHourlyReadLog(); // "[reads] last hour: N docs (…)" so a runaway reader shows before the quota does
    const app = express();
    const isProduction = !!Deno.env.get("RENDER_EXTERNAL_URL");
    const port = parseInt(Deno.env.get("PORT") || "8000");
    const host = isProduction ? "0.0.0.0" : "localhost";
    const baseUrl = Deno.env.get("RENDER_EXTERNAL_URL") || `http://localhost:${port}`;

    const server = http.createServer(app);

    app.set("trust proxy", true);
    app.disable("x-powered-by");
    // nosniff, no-referrer, frame-ancestors 'none', HSTS in production.
    app.use(securityHeaders(isProduction));
    // Allow only known front-end origins (comma-separated ALLOWED_ORIGINS).
    // Localhost dev origins are permitted when not in production.
    const allowedOrigins = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
      .split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean);
    if (!allowedOrigins.length) {
      // Safety net: never ship a production API that blocks its own site.
      allowedOrigins.push("https://internationallegalpartner.com", "https://www.internationallegalpartner.com");
      log("WARN: ALLOWED_ORIGINS is not set; defaulting to internationallegalpartner.com (+www).");
    }
    if (!isProduction) allowedOrigins.push("http://localhost:3000", "http://127.0.0.1:3000");
    app.use(cors({
      origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
        // Non-browser clients (curl, server-to-server, health checks) send no Origin.
        if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
        cb(null, false);
      },
      // AUTH: sessions travel as `Authorization: Bearer` (legacy role headers
      // still accepted). credentials stays true only for AUTH_COOKIES=true.
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", "x-dashboard-token", "x-provider-token", "x-client-token", "x-client-id", "x-ilp-visitor", "x-ilp-page", "Idempotency-Key", EXCLUDE_HEADER],
      // Lets the front end read the file name of a blob download.
      // X-ILP-Sync / Idempotency-Replayed: write receipts (helper/idempotency.ts).
      exposedHeaders: ["Content-Disposition", "X-ILP-Sync", "Idempotency-Replayed"],
    }));
    // A change sent twice with the same Idempotency-Key runs once.
    app.use(idempotency());

    app.use((req: Request, _res: Response, next: NextFunction) => {
      log(`${req.method} ${req.originalUrl}`, "request");
      next();
    });
    // "[reads] GET /api/x 200 → N docs (…)" for any request that reads READ_LOG_MIN+ documents.
    app.use(readMeterMiddleware());

    // Per-IP for anonymous traffic and abuse-prone public routes; per session
    // for signed-in portal requests (helper/rateLimitKeys.ts, QA round 3).
    const globalLimiter = rateLimit({
      windowMs: 1 * MINUTE,
      max: GLOBAL_IP_LIMIT,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many requests. Retry in a minute." },
      validate: { trustProxy: false },
      keyGenerator: clientIpKey,
    });

    const apiLimiter = rateLimit({
      windowMs: 1 * MINUTE,
      max: IP_LIMIT,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many API requests. Retry in a minute." },
      validate: { trustProxy: false },
      keyGenerator: clientIpKey,
      skip: (req: Request) => usesSessionBucket(req) || hasOwnLimiter(req) || isPublicRead(req) || isAuthCode(req),
    });

    // Sign-in codes: their own per-IP bucket, so browsing never blocks signing in.
    const authLimiter = rateLimit({
      windowMs: 1 * MINUTE,
      max: AUTH_LIMIT,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many sign-in requests. Retry in a minute." },
      validate: { trustProxy: false },
      keyGenerator: clientIpKey,
      skip: (req: Request) => !isAuthCode(req),
    });

    const sessionLimiter = rateLimit({
      windowMs: 1 * MINUTE,
      max: SESSION_LIMIT,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many API requests. Retry in a minute." },
      validate: { trustProxy: false },
      skip: (req: Request) => !usesSessionBucket(req),
      keyGenerator: (req: Request) => sessionBucketKey(req),
    });

    // Public lists the marketing pages read (updates, templates, providers): own per-IP bucket.
    const publicReadLimiter = rateLimit({
      windowMs: 1 * MINUTE,
      max: PUBLIC_READ_LIMIT,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many API requests. Retry in a minute." },
      validate: { trustProxy: false },
      keyGenerator: clientIpKey,
      skip: (req: Request) => usesSessionBucket(req) || !isPublicRead(req),
    });

    app.use(globalLimiter);
    app.use("/api/", apiLimiter);
    app.use("/api/", authLimiter);
    app.use("/api/", publicReadLimiter);
    app.use("/api/", sessionLimiter);
    // Small default body limit; import/upload-style routes keep the large one.
    const bigJson = express.json({ limit: "10mb" });
    const smallJson = express.json({ limit: "1mb" });
    // JOURNEYS: public analytics beacons get a 32 KB limit; sendBeacon posts text/plain JSON.
    const tinyJson = express.json({ limit: "32kb" });
    const tinyText = express.text({ type: "text/plain", limit: "32kb" });
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith("/api/journey/")) return tinyJson(req, res, (err?: unknown) => (err ? next(err) : tinyText(req, res, next)));
      const big = /\/(import|bulk-import|voice-transcribe|upload|chat|chatbot|attachment|documents?)(\/|$|-)/.test(req.path);
      (big ? bigJson : smallJson)(req, res, next);
    });

    // ACTIVITY: who did what, where, when and how, for every change (helper/activity/record.ts).
    app.use(activityMiddleware());

    // "Exclude placeholder data": a GET with ?excludePlaceholder=1 reads real records only (helper/placeholderScope.ts).
    app.use("/api/", placeholderScope());

    // Audit + session hooks around the three OTP verify routes (before routers).
    registerSessionHooks();
    // ROLES: loud log when no admin is configured (ADMIN_EMAILS / OWNER_EMAILS).
    warnIfNoAdmins();
    app.use(loginHooks);
    sessionRoutes(app);
    // AUTH: POST /api/download-ticket, and ?ticket= on file routes only.
    downloadTicketRoutes(app);
    // Staff and assigned-lawyer document downloads (private bucket, audited).
    documentAccessRouter(app);
    // ACTIVITY: the Activity page of each portal, scoped per role.
    activityRouter(app);

    profilesRouter(app);
    rulesRouter(app);
    alertsRouter(app);
    countriesRouter(app);
    updatesRouter(app);
    templatesRouter(app);
    consultationsRouter(app);
    providersRouter(app);
    dashboardProvidersRouter(app);
    providerRfqDashboardRouter(app);
    providerAuthRouter(app);
    providerDashboardRouter(app);
    providerQuotesRouter(app);
    assignmentRouter(app);
    pricingRequestsRouter(app);
    vendorRouter(app);
    tasksRouter(app);
    analyticsRouter(app);
    leadsRouter(app);
    dashboardRouter(app);
    calendarRouter(app);
    invoicesRouter(app);
    financeLedgerRouter(app);
    financeMetricsRouter(app);
    salesReportRouter(app);
    paymentsRouter(app);
    blogPublicRouter(app);
    guidesPublicRouter(app);
    postsRouter(app);
    chatbotRouter(app);
    serviceTypesRouter(app);
    clientStatusRouter(app);
    quoteTemplatesRouter(app);
    quoteTemplateMapRouter(app);
    quoteLineTemplatesRouter(app);
    quoteLabelsRouter(app);
    quotesRouter(app);
    emailAutomationRouter(app);
    stageGatesRouter(app);
    stageConfigRouter(app);
    overviewFieldsRouter(app);
    crmLilyRouter(app);
    clientsBulkImportRouter(app);
    portalRouter(app);
    pushRouter(app);
    membersRouter(app);
    callsRouter(app); // P3: availability, Meet, no-show, transcripts
    privacyRouter(app); // P6: consents, data rights, CSP reports
    opportunitiesRouter(app); // P5: staff opportunities pipeline
    journeysRouter(app); // JOURNEYS: first-party journey analytics + A/B experiments
    routingRouter(app); // ROUTING: lawyer profiles, specialties, hidden ratings, routing, staff bell
    lawyerCommsRouter(app); // COMMS-P2: lawyer feedback page and thresholds, work offers
    csmRouter(app); // COMMS-P3: the CSM portal (/csm): book, health, playbooks, KPIs
    notificationsRouter(app); // COMMS-P3: the bell for staff, CSMs and lawyers
    referralsRouter(app); // REFERRALS: partner links, attribution, commissions, payouts, partner portal
    agreementsRouter(app); // AGREEMENT: GET /api/agreements/membership (the text the join form shows)
    behaviorRouter(app); // BEHAVIOR: POST /api/journey/behavior, staff heat maps under /api/dashboard/journeys/behavior

    // GET /health (public) and GET /health/deep (x-health-token: $HEALTH_TOKEN).
    registerHealthRoutes(app);

    // Last: unhandled route errors → error_log (+ Sentry when SENTRY_DSN is set).
    app.use(errorHandler);

    if (!baseUrl.includes("localhost") && Deno.env.get("CRON_RUNNER_ENABLED") === "true") {
      startCronRunner();
    }

    server.listen(port, host, () =>
      log(`Server running on ${baseUrl} (${host}:${port})`)
    );
  } catch (error) {
    log(error, "main");
  }
}

if (import.meta.main) {
  createServer();
}