import { assert, assertEquals } from "https://deno.land/std@0.192.0/testing/asserts.ts";
import { NO_LAWYER_PROFILE, noLawyerProfile } from "../helper/auth/lawyerProfile.ts";

/**
 * QA 15 Nov: a lawyer session with no `providers` record (staff bypass, an
 * always-allowed address) got 401 "No provider identity on session" from
 * Today and Board. The site treats every 401 as "signed out" and drops the
 * token, so the portal was blank and the session ended on the next page.
 * Rule: signed in but no lawyer profile is 403 + code, from one helper.
 * Run: deno test --allow-read test/lawyerProfile_test.ts
 */

Deno.test("no lawyer profile: 403 with a code the site can read, not 401", () => {
  const out: { status?: number; body?: Record<string, unknown> } = {};
  const res = {
    status(n: number) { out.status = n; return this; },
    json(b: Record<string, unknown>) { out.body = b; return this; },
  };
  // deno-lint-ignore no-explicit-any
  noLawyerProfile(res as any);
  assertEquals(out.status, 403);
  assertEquals(out.body?.code, NO_LAWYER_PROFILE);
  assert(String(out.body?.error).length > 20, "a sentence a person can read");
});

function* sources(dir: string): Generator<string> {
  for (const e of Deno.readDirSync(dir)) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory) yield* sources(p);
    else if (e.name.endsWith(".ts") && !e.name.endsWith("_test.ts")) yield p;
  }
}

Deno.test("no route answers a missing lawyer profile with 401 or its own wording", () => {
  const root = new URL("../API", import.meta.url).pathname;
  const bad: string[] = [];
  let uses = 0;
  for (const file of sources(root)) {
    const text = Deno.readTextFileSync(file);
    uses += text.split("noLawyerProfile(res)").length - 1;
    text.split("\n").forEach((line, i) => {
      // A 401 sent because the session has no provider id, or any status worded as such.
      const missingId = /if \(!(pid|providerId|id)\)\s*\{?\s*(return )?res\.status\(401\)/.test(line);
      const worded = /res\.status\(\d+\).*No (lawyer|provider) (identity|profile)/i.test(line);
      if (missingId || worded) bad.push(`${file.slice(root.length + 1)}:${i + 1}`);
    });
  }
  assertEquals(bad, [], "use noLawyerProfile(res) from helper/auth/lawyerProfile.ts");
  assert(uses >= 10, `expected the lawyer routes to use the helper, found ${uses}`);
});
