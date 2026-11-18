import { assert, assertEquals } from "https://deno.land/std@0.192.0/testing/asserts.ts";
import { isSeedRecord, publicOnly } from "../helper/publicContent.ts";

/**
 * QA 15 Nov: the Costa Rica page showed a seed legal update. Seed records
 * never reach a page without sign-in.
 * Run: deno test --allow-read test/publicContent_test.ts
 */

Deno.test("seed records are recognised by flag or by id", () => {
  // The exact rows scripts/seedTestData.ts writes.
  assertEquals(isSeedRecord({ id: "seed_update_1", title: "New residency requirements", status: "published", seed: true }), true);
  assertEquals(isSeedRecord({ id: "seed_template_company", status: "published" }), true, "by id alone");
  assertEquals(isSeedRecord({ id: "abc", seed: true }), true, "by flag alone");
  assertEquals(isSeedRecord({ id: "ph_member_1" }), true);
  assertEquals(isSeedRecord({ id: "demo_lawyer" }), true);
  assertEquals(isSeedRecord({ id: "x", placeholder: true }), true);
  assertEquals(isSeedRecord({ id: "x", isPlaceholder: true }), true);
  // Real content, including ids that only contain the words.
  assertEquals(isSeedRecord({ id: "8fK2", title: "Seed capital rules for an S.A.", status: "published" }), false);
  assertEquals(isSeedRecord({ id: "reseed_2026", seed: false }), false);
  assertEquals(isSeedRecord(null), false);
});

Deno.test("publicOnly keeps real records in order", () => {
  const rows = [{ id: "a" }, { id: "seed_update_1" }, { id: "b", seed: true }, { id: "c" }];
  assertEquals(publicOnly(rows).map((r) => r.id), ["a", "c"]);
});

Deno.test("every public content route filters seed records", () => {
  const api = new URL("../API", import.meta.url).pathname;
  for (const file of ["updates/updatesRouter.ts", "templates/templatesRouter.ts", "guides/guidesPublicRouter.ts", "blog/blogPublicRouter.ts"]) {
    const text = Deno.readTextFileSync(`${api}/${file}`);
    assert(/publicOnly\(|isSeedRecord\(/.test(text), `${file} must pass its public reads through helper/publicContent.ts`);
  }
});
