import ForgeApplicationRail from "@/components/forge/ForgeApplicationRail";

import {
  loadProgrammerAuthorization,
} from "@/lib/supabase/loadProgrammerAuthorization";
import { createClient } from "@/lib/supabase/server";
import { isHealthWorkspaceMember } from "@/lib/supabase/isHealthWorkspaceMember";
import { isRegisterHouseholdActor } from "@/domains/externalAccounts/externalAccountHouseholdGate";

// The developer page itself is still gated independently at the page level
// (src/app/forge/developer/page.jsx calls loadProgrammerAuthorization()
// and notFound()s if unauthorized) — that gate no longer needs plumbing
// through this layout now that /forge/developer is its own promoted
// workspace with its own nested layout. What IS plumbed here is only a
// boolean: whether the signed-in user is an authorized programmer, so the
// rail can hide the Dev link from everyone else instead of advertising a
// page they cannot open (the owner is deliberately not a programmer).
// Fail closed: any authorization failure hides the link; it never grants
// access, and the registry itself never leaves the server.
//
// Same fail-closed boolean plumbing for the Health rail entry
// (health-workspace members only) and External Accounts (owner/co-owner
// only) -- both were visibility-gated tiles on the retired Forge
// applications cards page (Jason, Dec 31 2026: FORGE opens Financial
// Position directly), so the rail entries keep that gating instead of
// advertising private workspaces to everyone. External Accounts uses
// the destination's own isRegisterHouseholdActor gate (ChatGPT PR #990
// P2): the looser shared helper reads a suspended-only co-owner as
// primary owner, advertising a rail link the destination then 404s.
// Signed-out visitors get neither; failures fail closed to hidden.
export default async function ForgeLayout({
  children,
}) {
  let isProgrammer = false;
  try {
    const authorization = await loadProgrammerAuthorization();
    isProgrammer = authorization?.ok === true && authorization?.authorized === true;
  } catch {
    isProgrammer = false;
  }

  let isHealthMember = false;
  let isOwnerOrCoOwner = false;
  try {
    const supabaseClient = await createClient();
    const {
      data: { user },
    } = await supabaseClient.auth.getUser();
    if (user) {
      [isHealthMember, isOwnerOrCoOwner] = await Promise.all([
        isHealthWorkspaceMember({ supabaseClient, actorUserId: user.id }),
        isRegisterHouseholdActor({ supabaseClient, actorUserId: user.id }).catch(() => false),
      ]);
    }
  } catch {
    isHealthMember = false;
    isOwnerOrCoOwner = false;
  }

  return (
    <ForgeApplicationRail
      isProgrammer={isProgrammer}
      isHealthMember={isHealthMember}
      isOwnerOrCoOwner={isOwnerOrCoOwner}
    >
      {children}
    </ForgeApplicationRail>
  );
}
