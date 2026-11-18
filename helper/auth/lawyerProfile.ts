/**
 * helper/auth/lawyerProfile.ts
 * ──────────────────────────────────────────────────────────────────────────
 * A lawyer session can be valid and still have no `providers` record behind
 * it: staff entering /lawyer through the audited bypass, and the
 * always-allowed addresses (alwaysAllowed.ts). Those sessions have
 * providerId "".
 *
 * Routes that need a lawyer's own records answer this with 403 and the code
 * below, never 401. A 401 means "not signed in": the site clears the token
 * and sends the person to the login screen (frontend lib/api.ts), which is
 * how the 15 Nov QA account lost its session on every page.
 * test/lawyerProfile_test.ts fails if a route goes back to a 401 for this.
 */
import type { Response } from "express";

export const NO_LAWYER_PROFILE = "no_lawyer_profile";
export const NO_LAWYER_PROFILE_MESSAGE =
  "You are signed in, but this email has no lawyer profile, so there are no calls or members to show.";

/** Answer "signed in, no lawyer profile" (403 + code). Returns the response for `return noLawyerProfile(res)`. */
export function noLawyerProfile(res: Response) {
  return res.status(403).json({ error: NO_LAWYER_PROFILE_MESSAGE, code: NO_LAWYER_PROFILE });
}
