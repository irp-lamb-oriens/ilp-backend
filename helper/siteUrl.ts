/**
 * helper/siteUrl.ts
 * ──────────────────────────────────────────────────────────────────────────
 * The one place that decides which site and API address go into emails,
 * PDFs, Stripe return URLs and stored links.
 *
 * Until 2026-11-17 a dozen files each read PUBLIC_SITE_URL / FRONTEND_URL
 * with their own fallback ("http://localhost:3000", "https://ilp.legal", the
 * Netlify alias). Production had neither variable set, so the membership
 * agreement on /join linked to localhost:3000 (QA, 15 Nov) and the free-check
 * email linked to a domain ILP does not use.
 *
 * Rule: in production (Render sets RENDER_EXTERNAL_URL) a missing or
 * localhost value falls back to the canonical site, never to localhost.
 * test/siteUrl_test.ts fails if another file hard-codes a site or API host.
 */

export const CANONICAL_SITE_URL = "https://internationallegalpartner.com";
const DEV_SITE_URL = "http://localhost:3000";
const DEV_API_URL = "http://localhost:8000";

const isProduction = () => !!Deno.env.get("RENDER_EXTERNAL_URL");
const isLocal = (v: string) => /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(v);

/** The first usable value among the named variables: an http(s) URL, and not localhost in production. */
function fromEnv(names: readonly string[]): string | null {
  for (const name of names) {
    const v = (Deno.env.get(name) ?? "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/\S+$/.test(v)) continue;
    if (isProduction() && isLocal(v)) continue;
    return v;
  }
  return null;
}

/**
 * The public site, no trailing slash. `first` keeps each caller's historic
 * order when both variables are set: "site" reads PUBLIC_SITE_URL then
 * FRONTEND_URL, "frontend" the reverse.
 */
export function siteUrl(first: "site" | "frontend" = "site"): string {
  const names = first === "frontend" ? ["FRONTEND_URL", "PUBLIC_SITE_URL"] : ["PUBLIC_SITE_URL", "FRONTEND_URL"];
  return fromEnv(names) ?? (isProduction() ? CANONICAL_SITE_URL : DEV_SITE_URL);
}

/** The API's public address (unsubscribe and tracking links), no trailing slash. */
export function apiUrl(): string {
  return fromEnv(["PUBLIC_API_URL", "API_PUBLIC_URL", "RENDER_EXTERNAL_URL"]) ?? DEV_API_URL;
}
