"use client";

import Link from "next/link";
import {
  usePathname,
} from "next/navigation";
import {
  useEffect,
  useRef,
  useState,
} from "react";
import { LayoutGrid } from "lucide-react";

import {
  AccountMenu,
  WorkspaceLinks,
  WorkspaceRightRail,
} from "@/components/workspace-shell";
import ThemeToggle from "@/components/theme/ThemeToggle";
import CommandPaletteHost, { CommandPaletteTrigger } from "@/components/forge/CommandPalette";

// Rental Manager, Programmer, Scheduling, and Designer were promoted to
// their own sibling workspaces (see src/lib/workspaces.js) — this list is
// now Forge's *internal* sub-navigation only. Their own nested layouts
// (forge/rental/layout.js, forge/developer/layout.js,
// forge/scheduling/layout.js, forge/designer/layout.js) supply the outer
// workspace shell instead, and this rail steps aside for those subtrees
// below (see PROMOTED_PREFIXES).
export const FORGE_APPLICATIONS =
  Object.freeze([
    Object.freeze({
      // Jason, Dec 31 2026: Forge opens Financial Position directly; the
      // applications cards page was a duplicate chooser. /forge redirects
      // here too, so this entry names the destination honestly.
      href: "/forge/financial",
      label: "Financial Position",
      shortLabel: "FP",
    }),
    Object.freeze({
      href: "/forge/inbox",
      label: "Inbox",
      shortLabel: "Q",
    }),
    Object.freeze({
      href: "/forge/budget",
      label: "Budget",
      shortLabel: "B",
    }),
    Object.freeze({
      href: "/forge/property",
      label: "Property",
      shortLabel: "P",
    }),
    Object.freeze({
      // Was reachable only from the retired cards page tile; the page
      // itself gates on health-workspace membership.
      href: "/forge/health",
      label: "Health",
      shortLabel: "H",
      // Membership-gated visibility (Jason + Brandy only), same as the
      // retired cards-page tile; server layout supplies the boolean.
      gate: "health",
    }),
    Object.freeze({
      // Was reachable only from the retired cards page tile; owner/co-owner
      // gated visibility, same as that tile.
      href: "/forge/platform/external-accounts",
      label: "External Accounts",
      shortLabel: "EA",
      gate: "owner",
    }),
    Object.freeze({
      href: "/forge/work",
      label: "Work Packages",
      shortLabel: "WP",
    }),
    Object.freeze({
      href: "/forge/cost",
      label: "Cost Tracking",
      shortLabel: "CT",
    }),
    Object.freeze({
      href: "/forge/crm",
      label: "CRM",
      shortLabel: "CRM",
    }),
    Object.freeze({
      href: "/forge/doc-overview",
      label: "Doc-to-Overview",
      shortLabel: "DO",
    }),
    Object.freeze({
      href: "/forge/publishing",
      label: "Publishing",
      shortLabel: "Pb",
    }),
    Object.freeze({
      href: "/forge/timekeeper",
      label: "Timekeeper",
      shortLabel: "TK",
    }),
    Object.freeze({
      href: "/forge/notifications",
      label: "Notifications",
      shortLabel: "Nt",
    }),
    Object.freeze({
      href: "/forge/connections",
      label: "Connections",
      shortLabel: "C",
    }),
    Object.freeze({
      href: "/forge/results",
      label: "Results",
      shortLabel: "R",
    }),
    Object.freeze({
      href: "/forge/import",
      label: "Import",
      shortLabel: "I",
    }),
    Object.freeze({
      href: "/forge/workspace",
      label: "Members",
      shortLabel: "M",
    }),
    Object.freeze({
      href: "/forge/capture",
      label: "Capture",
      shortLabel: "Cp",
    }),
    Object.freeze({
      href: "/forge/call-shield",
      label: "Call Shield",
      shortLabel: "CS",
    }),
    Object.freeze({
      href: "/forge/charts",
      label: "Charts",
      shortLabel: "Ch",
    }),
  ]);

export const PROMOTED_PREFIXES = ["/forge/rental", "/forge/developer", "/forge/scheduling", "/forge/designer", "/forge/private-financing", "/forge/reservations", "/forge/charts", "/forge/work", "/forge/work-packages"];

export function isPromotedSubtree(pathname) {
  return PROMOTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function isForgeApplicationActive(
  pathname,
  application,
) {
  if (
    application.exact
  ) {
    return pathname ===
      application.href;
  }

  return (
    pathname ===
      application.href ||
    pathname.startsWith(
      `${application.href}/`,
    )
  );
}

function ForgeApplicationLinks({
  pathname,
  expanded,
  onNavigate,
  applications =
    FORGE_APPLICATIONS,
}) {
  return (
    <nav
      aria-label="Forge applications"
      className="space-y-2"
    >
      {applications.map(
        (application) => {
          const active =
            isForgeApplicationActive(
              pathname,
              application,
            );

          return (
            <Link
              key={application.href}
              href={application.href}
              title={
                expanded
                  ? undefined
                  : application.label
              }
              aria-label={
                expanded
                  ? undefined
                  : application.label
              }
              aria-current={
                active
                  ? "page"
                  : undefined
              }
              onClick={onNavigate}
              className={[
                "group relative flex min-h-12 items-center rounded-xl border text-sm font-black transition",
                expanded
                  ? "gap-3 px-3"
                  : "justify-center px-2",
                active
                  ? "border-amber-400 bg-amber-400 text-slate-950 shadow"
                  : "border-white/10 bg-white/5 text-slate-200 hover:border-white/25 hover:bg-white/10 hover:text-white",
              ].join(" ")}
            >
              <span
                aria-hidden="true"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/20 text-sm"
              >
                {application.shortLabel}
              </span>

              {expanded && (
                <span className="truncate">
                  {application.label}
                </span>
              )}

              {/* Icon-only when collapsed: keyboard users get no visible label from `title`
                 alone, so mirror the hover tooltip on :focus-visible as well. aria-hidden
                 because the link's aria-label already announces the name. */}
              {!expanded && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute left-full top-1/2 z-50 ml-2 -translate-y-1/2 whitespace-nowrap rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white opacity-0 shadow-xl transition group-hover:opacity-100 group-focus-visible:opacity-100"
                >
                  {application.label}
                </span>
              )}
            </Link>
          );
        },
      )}
    </nav>
  );
}

export default function ForgeApplicationRail({
  children,
  // Server-checked programmer boolean, supplied by src/app/forge/layout.js
  // via loadProgrammerAuthorization(). Fail closed: without it, the Dev
  // tile is hidden. Only a boolean crosses into this client component —
  // the programmer registry itself is never exposed to the client. The
  // developer page keeps its own independent gate (it 404s for
  // non-programmers); this prop only controls whether the rail advertises
  // the link at all.
  isProgrammer = false,
  isHealthMember = false,
  isOwnerOrCoOwner = false,
}) {
  const visibleApplications = FORGE_APPLICATIONS.filter((application) =>
    application.gate === "health" ? isHealthMember
    : application.gate === "owner" ? isOwnerOrCoOwner
    : true);
  const pathname =
    usePathname();
  const [
    expanded,
    setExpanded,
  ] = useState(false);
  const [
    mobileOpen,
    setMobileOpen,
  ] = useState(false);
  const drawerCloseRef =
    useRef(null);

  // Mobile drawer: Escape closes it, tapping the backdrop closes it, and focus moves to the
  // close control when it opens so keyboard users land inside the drawer instead of staying
  // behind it.
  useEffect(() => {
    if (!mobileOpen) return undefined;
    drawerCloseRef.current?.focus();
    function onKeyDown(event) {
      if (event.key === "Escape") setMobileOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  // /forge/rental, /forge/developer, /forge/scheduling, /forge/designer,
  // /forge/private-financing, /forge/reservations, and /forge/charts are their
  // own promoted workspaces now — their nested layouts already
  // supply WorkspaceShell, so this rail must not wrap them in Forge's own
  // chrome as well.
  if (isPromotedSubtree(pathname)) {
    return <>{children}</>;
  }

  return (
    <div
      data-forge-route-shell
      className="min-h-screen bg-slate-100 text-slate-950 dark:bg-slate-950 dark:text-slate-100 lg:flex"
    >
      <aside
        data-forge-application-rail
        data-expanded={
          expanded
            ? "true"
            : "false"
        }
        className={[
          "sticky top-0 hidden h-screen shrink-0 flex-col overflow-y-auto overscroll-contain border-r border-slate-800 bg-slate-950 p-3 text-white shadow-xl transition-[width] duration-200 lg:flex",
          expanded
            ? "w-60"
            : "w-20",
        ].join(" ")}
      >
        <div
          className={[
            "mb-5 flex items-center",
            expanded
              ? "justify-between gap-3"
              : "justify-center",
          ].join(" ")}
        >
          {expanded && (
            <Link
              href="/forge/financial"
              className="min-w-0"
            >
              <div className="text-lg font-black tracking-[0.18em]">
                FORGE
              </div>
              <div className="text-[10px] font-black uppercase tracking-[0.2em] text-amber-400">
                Applications
              </div>
            </Link>
          )}

          <button
            type="button"
            aria-label={
              expanded
                ? "Collapse Forge navigation"
                : "Expand Forge navigation"
            }
            aria-expanded={
              expanded
            }
            onClick={() =>
              setExpanded(
                (current) =>
                  !current,
              )
            }
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-white/15 bg-white/5 text-lg font-black hover:bg-white/10"
          >
            {expanded
              ? "‹"
              : "F"}
          </button>
        </div>

        {/* Global command palette (Cmd/Ctrl+K): fuzzy-searches actions and
           navigation across every Forge module. The trigger sits here in the
           rail for desktop users; phone users get the header button below. */}
        <div className="mb-5">
          <CommandPaletteTrigger expanded={expanded} />
        </div>

        {/* Deep inside Forge (e.g. /forge/financial), WorkspaceLinks below still keeps you
           inside Forge -- its own "Forge" tile just points back to /forge. This is the only
           one-click way back to the outer picker itself -- identical markup to WorkspaceShell's
           own "All apps" link, so the affordance looks and reads the same everywhere. */}
        <Link
          href="/?chooseWorkspace=1"
          title={expanded ? undefined : "All apps"}
          aria-label={expanded ? undefined : "All apps"}
          className={[
            "group relative mb-5 flex min-h-12 items-center rounded-xl border border-white/10 bg-white/5 text-sm font-black text-slate-300 transition hover:bg-white/10 hover:text-white",
            expanded ? "gap-3 px-3" : "justify-center px-2",
          ].join(" ")}
        >
          <LayoutGrid aria-hidden="true" className="h-5 w-5 shrink-0" />
          {expanded && <span>All apps</span>}
          {!expanded && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-full top-1/2 z-50 ml-2 -translate-y-1/2 whitespace-nowrap rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white opacity-0 shadow-xl transition group-hover:opacity-100 group-focus-visible:opacity-100"
            >
              All apps
            </span>
          )}
        </Link>

        {/* Outer cross-workspace switcher — identical to WorkspaceShell's,
           so switching to Rentals/Marketplace/Dev from inside Forge looks
           and behaves the same as it does everywhere else. */}
        <div className="mb-5">
          <WorkspaceLinks
            pathname={pathname}
            expanded={expanded}
            showDeveloper={isProgrammer}
            showHealth={isHealthMember}
          />
        </div>

        <div
          className="mb-3 border-t border-white/10 pt-3"
          aria-hidden={!expanded}
        >
          {expanded && (
            <div className="px-1 pb-2 text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">
              Forge
            </div>
          )}
          <ForgeApplicationLinks
            pathname={pathname}
            expanded={expanded}
            applications={visibleApplications}
          />
        </div>
      </aside>

      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-40 flex items-center justify-between gap-2 border-b border-slate-200 bg-white/95 px-4 py-3 shadow-sm backdrop-blur dark:border-slate-800 dark:bg-slate-950/95 lg:hidden">
          {/* Always-visible way back to the choose-application workspace on
              phone (Jason, Dec 26): every Forge app shares this shell, so
              Cost/CRM/Doc-to-Overview/Publishing/Notifications all get it
              without opening the drawer first. */}
          <div className="flex min-w-0 items-center gap-2">
            <Link
              href="/?chooseWorkspace=1"
              aria-label="All apps"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-2.5 text-sm font-black text-slate-950 dark:border-slate-700 dark:bg-slate-900 dark:text-white"
            >
              <LayoutGrid aria-hidden="true" className="h-4 w-4" />
              <span className="hidden min-[430px]:inline">All apps</span>
            </Link>
            <Link
              href="/forge/financial"
              className="shrink-0 font-black tracking-[0.16em] text-slate-950 dark:text-white"
            >
              FORGE
            </Link>
          </div>

          <div className="flex items-center gap-2">
            {/* Phone users previously had no way to reach the account menu at all -- sign-out
               required desktop width. The same shared account menu the desktop rail uses, now
               in the mobile header. */}
            <AccountMenu tone="light" />

            {/* Touch/mouse path to the command palette -- no keyboard on a phone.
               tooltipSide="left": the trigger sits at the header's right edge, so
               its hover tooltip must hang left into the viewport (D13). */}
            <CommandPaletteTrigger tone="light" tooltipSide="left" />

            <span className="hidden min-[430px]:contents">
              <ThemeToggle
                compact
                menuAlign="bottom-right"
                variant="onLight"
              />
            </span>

            <button
              type="button"
              aria-label="Open Forge navigation"
              aria-expanded={
                mobileOpen
              }
              onClick={() =>
                setMobileOpen(
                  (current) =>
                    !current,
                )
              }
              className="min-h-11 shrink-0 rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-sm font-black dark:border-slate-700 dark:bg-slate-900 dark:text-white"
            >
              Applications
            </button>
          </div>
        </header>

        {mobileOpen && (
          <div className="fixed inset-0 z-50 bg-slate-950/50 p-4 lg:hidden" onClick={() => setMobileOpen(false)}>
            <aside
              role="dialog"
              aria-modal="true"
              aria-label="Forge navigation"
              onClick={(event) => event.stopPropagation()}
              className="ml-auto flex h-full w-full max-w-xs flex-col rounded-2xl bg-slate-950 p-4 text-white shadow-2xl"
            >
              <div className="mb-5 flex items-center justify-between">
                <div>
                  <div className="text-xl font-black tracking-[0.18em]">
                    FORGE
                  </div>
                  <div className="text-[10px] font-black uppercase tracking-[0.2em] text-amber-400">
                    Applications
                  </div>
                </div>

                <button
                  ref={drawerCloseRef}
                  type="button"
                  aria-label="Close Forge navigation"
                  onClick={() =>
                    setMobileOpen(
                      false,
                    )
                  }
                  className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/15 bg-white/5 text-xl"
                >
                  ×
                </button>
              </div>

              <div
                data-testid="mobile-nav-scroll"
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
              >
                <Link
                  href="/?chooseWorkspace=1"
                  onClick={() => setMobileOpen(false)}
                  className="mb-5 flex min-h-12 items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-3 text-sm font-black text-slate-300"
                >
                  <LayoutGrid aria-hidden="true" className="h-5 w-5" />
                  All apps
                </Link>

                <div className="mb-5">
                  <WorkspaceLinks
                    pathname={pathname}
                    expanded
                    onNavigate={() => setMobileOpen(false)}
                    showDeveloper={isProgrammer}
                    showHealth={isHealthMember}
                  />
                </div>

                <div className="border-t border-white/10 pt-3">
                  <div className="px-1 pb-2 text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">
                    Forge
                  </div>
                  <ForgeApplicationLinks
                    pathname={pathname}
                    expanded
                    applications={visibleApplications}
                    onNavigate={() =>
                      setMobileOpen(
                        false,
                      )
                    }
                  />
                </div>
              </div>
            </aside>
          </div>
        )}

        <div
          data-forge-route-content
          className="min-w-0"
        >
          {children}
        </div>
      </div>

      {/* Mounted once at the Forge shell level so Cmd/Ctrl+K works in every
         non-promoted Forge module. Promoted subtrees (rental, scheduling, …)
         get their own host via WorkspaceShell's forgeCommandPalette prop. */}
      <CommandPaletteHost />

      <WorkspaceRightRail />
    </div>
  );
}
