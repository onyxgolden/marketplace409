// FORGE Manual — household gate (slice 1).
//
// The Manual is hidden from the public: only the owning household
// (primary owner + active co-owner) may see its nav tabs or read it.
// This reuses the External Accounts Register gate exactly —
// createAuthenticatedForgeApplication for the verified actor plus
// isRegisterHouseholdActor for the household decision — so there is
// one household definition in the codebase, not two.
//
// Fail-closed: no session, a denied auth response, or any error in
// resolving membership returns false, and callers render no Manual
// link / a non-disclosing "Not found" page. The content itself is
// static and generic (see manualContent.js); the gate exists because
// Jason asked for the tab to be hidden, not because the text is
// secret — there is no database table or migration behind it.

import { isRegisterHouseholdActor } from "@/domains/externalAccounts/externalAccountHouseholdGate";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";

export async function isManualHouseholdActor() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response || !authenticated.user?.id) {
      return false;
    }
    return await isRegisterHouseholdActor({
      supabaseClient: authenticated.supabaseClient,
      actorUserId: authenticated.user.id,
    });
  } catch {
    return false;
  }
}
