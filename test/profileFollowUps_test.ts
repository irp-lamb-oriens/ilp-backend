import { assertEquals } from "https://deno.land/std@0.192.0/testing/asserts.ts";
import {
  PROFILE_DETAIL_FIELDS,
  PROFILE_FIELDS,
  PROFILE_FOLLOW_UPS,
  PROFILE_SECTIONS,
  profileCompleteness,
  profileFieldApplies,
  staleFollowUps,
} from "../schemas/contracts.ts";

/**
 * Profile follow-ups (contracts PROFILE_FOLLOW_UPS): a field that hangs on a
 * yes/no question does not apply once the answer is "no". Beta report
 * 2026-12-19: "No" to owning property still asked where the property is.
 *
 * Run: deno test --allow-env --allow-read test/profileFollowUps_test.ts
 */

const sectionOf = (key: string) => PROFILE_SECTIONS.find((s) => [...PROFILE_FIELDS[s], ...PROFILE_DETAIL_FIELDS[s]].includes(key));

Deno.test("follow-ups: each hangs on a counted question of its own section", () => {
  for (const [followUp, question] of Object.entries(PROFILE_FOLLOW_UPS)) {
    const section = sectionOf(followUp);
    assertEquals(section !== undefined, true, `${followUp} is a profile field`);
    assertEquals(PROFILE_FIELDS[section!].includes(question), true, `${question} is counted in ${section}`);
  }
});

Deno.test("follow-ups: they apply unless the question is answered no", () => {
  assertEquals(profileFieldApplies("propertyLocation", { ownsProperty: true }), true);
  assertEquals(profileFieldApplies("propertyLocation", {}), true);
  for (const no of [false, "false", "no"]) assertEquals(profileFieldApplies("propertyLocation", { ownsProperty: no }), false);
  assertEquals(profileFieldApplies("ownsProperty", { ownsProperty: false }), true);
  assertEquals(profileFieldApplies("fullName", { ownsProperty: false }), true);
});

Deno.test("completeness: no property, company or vehicle completes those sections with the one answer", () => {
  const { bySection } = profileCompleteness({ ownsProperty: false, hasCompany: false, ownsVehicle: false });
  assertEquals([bySection.property, bySection.company, bySection.vehicle], [1, 1, 1]);
});

Deno.test("completeness: yes still needs the follow-up, and no answer at all counts both as missing", () => {
  assertEquals(profileCompleteness({ ownsProperty: true }).bySection.property, 0.5);
  assertEquals(profileCompleteness({ ownsProperty: true, propertyLocation: "Nosara" }).bySection.property, 1);
  assertEquals(profileCompleteness({}).bySection.property, 0);
});

Deno.test("completeness: a full profile with three \"no\" answers reaches 100%", () => {
  const profile = {
    fullName: "Linda Park", email: "linda@example.com", phone: "+1 555 0100", nationality: "US", dateOfBirth: "1961-04-02",
    maritalStatus: "married", dependents: 0,
    residencyStatus: "pensionado", residencyExpiresAt: "2027-03-01",
    ownsProperty: false, hasCompany: false, ownsVehicle: false,
  };
  const { score, consultationReady } = profileCompleteness(profile);
  assertEquals(score, 1);
  assertEquals(consultationReady, true);
});

Deno.test("saving no: the follow-ups that still hold a value are the ones to clear", () => {
  const stored = { ownsProperty: true, propertyLocation: "Nosara", propertyType: "house", propertyHolding: "", hasCompany: true, companyType: "SA" };
  assertEquals(staleFollowUps(stored), []);
  assertEquals(staleFollowUps({ ...stored, ownsProperty: false }), ["propertyLocation", "propertyType"]);
  assertEquals(staleFollowUps({ ...stored, ownsProperty: false, hasCompany: false }), ["propertyLocation", "propertyType", "companyType"]);
});
