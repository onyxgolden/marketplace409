import WorkspaceShell from "@/components/workspace-shell";
import SchedulingNavBar from "@/components/forge/scheduling/SchedulingNavBar";
import { isManualHouseholdActor } from "@/domains/manual/manualAccess";
import { isProgrammerAuthorized } from "@/lib/supabase/loadProgrammerAuthorization";

// Promoted out of Forge's own ForgeApplicationRail into its own sibling
// workspace, the same way /forge/rental and /forge/developer were -- see
// ForgeApplicationRail.jsx (PROMOTED_PREFIXES) and src/lib/workspaces.js,
// which steps aside for this entire subtree. This layout only supplies the
// shared top-level workspace chrome (Marketplace/Rentals/Forge/Scheduling/
// Dev switcher); auth is still gated independently by each page.
//
// Hidden Manual tab (Jason, Dec 27 2026): the within-Scheduling nav bar
// renders only for the owning household, so non-owners see no Manual
// link and no change to their Scheduling pages at all. The Manual page
// itself re-checks the same gate server-side.
export default async function SchedulingWorkspaceLayout({ children }) {
  const showManual = await isManualHouseholdActor();
  return (
    <WorkspaceShell forgeCommandPalette isProgrammer={await isProgrammerAuthorized()}>
      {showManual ? <SchedulingNavBar showManual /> : null}
      {children}
    </WorkspaceShell>
  );
}
