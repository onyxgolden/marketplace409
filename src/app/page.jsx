import { redirect } from "next/navigation";

import { supabase } from "@/lib/supabase";
import { createClient } from "@/lib/supabase/server";
import { loadProgrammerAuthorization } from "@/lib/supabase/loadProgrammerAuthorization";
import { isHealthWorkspaceMember } from "@/lib/supabase/isHealthWorkspaceMember";
import WorkspaceHubGrid from "@/components/WorkspaceHubGrid";
import WorkspaceAccountPanel from "@/components/WorkspaceAccountPanel";
import ShareSiteButton from "@/components/ShareSiteButton";
import { WORKSPACES } from "@/lib/workspaces";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "409 Marketplace | Your Workspaces",
  description:
    "Pick your 409 Marketplace workspace — local listings, rentals, FORGE tools, and community, all in one place.",
};

async function loadWorkspaceHub() {
  const supabaseServer = await createClient();
  // The public listings count runs on the shared anon client and never reads
  // the signed-in user, so it is independent of auth resolution: start it now
  // (Promise.resolve makes the lazy query builder execute) and let it run
  // concurrently with the auth round trip instead of strictly after it. The
  // no-op catch only guards against an unhandled rejection if auth throws
  // first; the await below still surfaces any failure exactly as before.
  const listingsCountPromise = Promise.resolve(
    supabase.from("listings").select("*", { count: "exact", head: true })
  );
  listingsCountPromise.catch(() => {});

  const {
    data: { user },
  } = await supabaseServer.auth.getUser();

  const { count: listingsCount } = await listingsCountPromise;

  const stats = {
    marketplace:
      listingsCount != null
        ? `${listingsCount.toLocaleString()} active listing${listingsCount === 1 ? "" : "s"}`
        : "Browse local listings",
    rentals: "Sign in to view your portfolio",
    forge: "Sign in to view your workspace",
    scheduling: "Gantt chart wall-boards",
    health: "Private household records",
    dev: "Programmer tools",
  };

  if (!user) return { user: null, stats, isDeveloperAuthorized: false, isHealthMember: false, favoriteWorkspaceId: null };

  const [{ count: leaseCount }, { count: accountCount }, preference, programmerAuthorization, isHealthMember] = await Promise.all([
    supabaseServer
      .from("rental_leases")
      .select("*", { count: "exact", head: true })
      .eq("owner_id", user.id),
    supabaseServer
      .from("financial_accounts")
      .select("*", { count: "exact", head: true })
      .eq("owner_id", user.id),
    supabaseServer
      .from("user_workspace_preferences")
      .select("favorite_workspace_id")
      .eq("user_id", user.id)
      .maybeSingle(),
    // Same authorization check /forge/developer itself enforces (loadProgrammerAuthorization ->
    // notFound() there) -- reused here only to decide whether the Dev tile is worth showing at all.
    // That page-level check (and every API route under /api/forge/developer/) is the real
    // enforcement; hiding the tile from an unauthorized visitor is a UX courtesy on top of it, never
    // a substitute for it.
    loadProgrammerAuthorization(),
    // Same membership gate the Health rail entry and /forge/health
    // itself enforce (health_workspace_members, Jason + Brandy only).
    // Fail closed: isHealthWorkspaceMember returns false on any query
    // failure, so the private card never advertises itself to staff,
    // tenants, or signed-out visitors. Jason, Dec 31 2026: the card
    // belongs back in Choose a workspace -- for members.
    isHealthWorkspaceMember({ supabaseClient: supabaseServer, actorUserId: user.id }),
  ]);

  stats.rentals = `${leaseCount ?? 0} lease${leaseCount === 1 ? "" : "s"}`;
  stats.forge = `${accountCount ?? 0} linked account${accountCount === 1 ? "" : "s"}`;

  return {
    user,
    stats,
    isDeveloperAuthorized: Boolean(programmerAuthorization.ok && programmerAuthorization.authorized),
    isHealthMember: Boolean(isHealthMember),
    favoriteWorkspaceId: preference.data?.favorite_workspace_id ?? null,
  };
}

export default async function HubPage({ searchParams } = {}) {
  const { user, stats, isDeveloperAuthorized, isHealthMember, favoriteWorkspaceId } = await loadWorkspaceHub();

  // Dev and Health are both filtered out of the array itself (not just
  // skipped when rendering) so the tile grid AND the favorite-redirect
  // lookup see the same authorization-correct set -- a stale favorite
  // saved while authorized/member must not redirect once they no
  // longer are.
  const visibleWorkspaces = WORKSPACES.filter((workspace) =>
    (workspace.id !== "dev" || isDeveloperAuthorized) &&
    (workspace.id !== "health" || isHealthMember));

  // A favorite sends a fresh visit here straight to it, instead of the picker -- every app's "All
  // apps" sidebar link is how someone gets back to this page on purpose, so it passes chooseWorkspace
  // to explicitly opt out of that redirect (previously it linked to plain "/", which just re-triggered
  // the same redirect it was meant to escape -- a favorited workspace could never be left via that
  // link, only by clearing the favorite from outside this page, which itself lives only on this page).
  const params = await searchParams;
  const wantsPicker = params?.chooseWorkspace === "1";
  if (favoriteWorkspaceId && !wantsPicker) {
    const favorite = visibleWorkspaces.find((workspace) => workspace.id === favoriteWorkspaceId);
    if (favorite) redirect(favorite.href);
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-slate-100 px-6 py-16 text-slate-950 dark:bg-slate-950">
      <div className="mb-12 text-center">
        <div className="text-sm font-black uppercase tracking-[0.3em] text-amber-500">
          409 Marketplace
        </div>
        <h1 className="mt-2 text-4xl font-black tracking-tight dark:text-white">
          Choose a workspace
        </h1>
        <p className="mt-3 text-slate-600 dark:text-slate-300">
          Pick where you want to work, or star one as your favorite to open it automatically next time.
        </p>
      </div>

      <div className="mb-8 flex justify-center">
        <ShareSiteButton />
      </div>

      <WorkspaceAccountPanel initialUser={user} />

      <WorkspaceHubGrid
        workspaces={visibleWorkspaces}
        stats={stats}
        initialFavoriteWorkspaceId={favoriteWorkspaceId}
      />
    </main>
  );
}
