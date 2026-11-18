import { assertEquals } from "https://deno.land/std@0.192.0/testing/asserts.ts";
import { apiUrl, CANONICAL_SITE_URL, siteUrl } from "../helper/siteUrl.ts";
import { siteUrl as agreementSiteUrl } from "../API/agreements/agreements.ts";
import { findingsEmailHtml } from "../API/leads/leadsRouter.ts";

/**
 * QA 15 Nov: the membership agreement on /join linked to localhost:3000,
 * because production had no PUBLIC_SITE_URL and a dozen files each fell back
 * to localhost (one to ilp.legal). One helper now decides; in production it
 * never answers localhost.
 * Run: deno test --allow-env --allow-read test/siteUrl_test.ts
 */

const KEYS = ["PUBLIC_SITE_URL", "FRONTEND_URL", "PUBLIC_API_URL", "API_PUBLIC_URL", "RENDER_EXTERNAL_URL"];

function withEnv(env: Record<string, string>, fn: () => void) {
  const before = KEYS.map((k) => [k, Deno.env.get(k)] as const);
  for (const k of KEYS) Deno.env.delete(k);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  try {
    fn();
  } finally {
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
}

const RENDER = { RENDER_EXTERNAL_URL: "https://ilp-backend.onrender.com" };

Deno.test("site URL: production never answers localhost", () => {
  withEnv(RENDER, () => {
    assertEquals(siteUrl(), CANONICAL_SITE_URL, "nothing set");
    assertEquals(siteUrl("frontend"), CANONICAL_SITE_URL);
    assertEquals(agreementSiteUrl(), CANONICAL_SITE_URL, "the agreement text and PDF");
    assertEquals(apiUrl(), "https://ilp-backend.onrender.com", "Render's own address when PUBLIC_API_URL is missing");
  });
  // The value .env.example ships with, copied to Render by mistake.
  withEnv({ ...RENDER, PUBLIC_SITE_URL: "http://localhost:3000", FRONTEND_URL: "http://127.0.0.1:3000/" }, () => {
    assertEquals(siteUrl(), CANONICAL_SITE_URL);
    assertEquals(siteUrl("frontend"), CANONICAL_SITE_URL);
  });
  withEnv({ ...RENDER, PUBLIC_SITE_URL: "not a url" }, () => assertEquals(siteUrl(), CANONICAL_SITE_URL));
});

Deno.test("site URL: configured values win, in each caller's order, without a trailing slash", () => {
  withEnv({ ...RENDER, PUBLIC_SITE_URL: "https://www.example.org/", FRONTEND_URL: "https://app.example.org" }, () => {
    assertEquals(siteUrl(), "https://www.example.org");
    assertEquals(siteUrl("frontend"), "https://app.example.org");
  });
  withEnv({ ...RENDER, FRONTEND_URL: "https://app.example.org" }, () => assertEquals(siteUrl(), "https://app.example.org", "the other variable stands in"));
  withEnv({ ...RENDER, PUBLIC_API_URL: "https://api.example.org/" }, () => assertEquals(apiUrl(), "https://api.example.org"));
});

Deno.test("site URL: local development keeps localhost", () => {
  withEnv({}, () => {
    assertEquals(siteUrl(), "http://localhost:3000");
    assertEquals(apiUrl(), "http://localhost:8000");
  });
  withEnv({ PUBLIC_SITE_URL: "http://localhost:4000" }, () => assertEquals(siteUrl(), "http://localhost:4000"));
});

Deno.test("free-check email links to the ILP site, not another domain", () => {
  withEnv(RENDER, () => {
    const html = findingsEmailHtml([], "CR");
    const hosts = [...html.matchAll(/href="https?:\/\/([^/"]+)/g)].map((m) => m[1]);
    assertEquals(hosts.filter((h) => h !== "internationallegalpartner.com"), []);
    assertEquals(hosts.length > 0, true, "the email has links");
  });
});

function* sources(dir: string): Generator<string> {
  for (const e of Deno.readDirSync(dir)) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory) yield* sources(p);
    else if (e.name.endsWith(".ts") && !e.name.endsWith("_test.ts")) yield p;
  }
}

Deno.test("no other file hard-codes a site or API host as a fallback", () => {
  const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const bad: string[] = [];
  for (const dir of ["API", "helper", "jobs", "config", "db", "schemas"]) {
    for (const file of sources(`${root}/${dir}`)) {
      if (file.endsWith("/helper/siteUrl.ts")) continue;
      Deno.readTextFileSync(file).split("\n").forEach((line, i) => {
        if (/https?:\/\/(localhost|127\.0\.0\.1)|ilp\.legal|netlify\.app/.test(line)) bad.push(`${file.slice(root.length + 1)}:${i + 1}`);
      });
    }
  }
  assertEquals(bad, [], "use siteUrl() / apiUrl() from helper/siteUrl.ts");
});
