"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  Bell,
  Building2,
  Calculator,
  ClipboardList,
  Clock,
  Code2,
  DraftingCompass,
  FileSearch,
  GanttChart,
  Hammer,
  HeartPulse,
  Landmark,
  LayoutGrid,
  Menu,
  Moon,
  Newspaper,
  Settings,
  Store,
  Sun,
  Tent,
  UserRound,
  Users,
  X,
} from "lucide-react";

import { createClient } from "@/lib/supabase/client";
import { friendlySignOutError, signOutSafely } from "@/lib/auth/signOutSafely.js";
import { useTheme } from "@/components/theme/ThemeProvider";
import ThemeToggle from "@/components/theme/ThemeToggle";
import { WORKSPACES, isWorkspaceActive } from "@/lib/workspaces";
import CommandPaletteHost, { CommandPaletteTrigger } from "@/components/forge/CommandPalette";

const WORKSPACE_ICONS = { Store, Building2, Hammer, GanttChart, DraftingCompass, Code2, Landmark, Tent, ClipboardList, Clock, Bell, Calculator, Users, FileSearch, Newspaper, HeartPulse };

// Named export so ForgeApplicationRail can render the identical
// cross-workspace switcher above its own Forge-internal sub-nav, instead
// of duplicating this markup.
//
// showHealth (default false — fail closed): the Health tile points at
// the private household workspace (/forge/health, membership-gated).
// Callers must pass the server-checked membership boolean explicitly;
// omitting it hides the tile instead of advertising a private surface.
// Jason, Dec 31 2026: Health card back in Choose a workspace, members
// only -- the switcher follows the same gate.
//
// showDeveloper (default false — fail closed): the Dev tile points at
// /forge/developer, whose page 404s for anyone who is not an authorized
// programmer (loadProgrammerAuthorization + notFound()). Callers must pass
// the server-checked programmer boolean explicitly; omitting it hides the
// tile instead of advertising a page the viewer cannot open. The Forge
// rail and WorkspaceShell both pass it — no caller may rely on the default
// to show Dev.
export function WorkspaceLinks({ pathname, expanded, onNavigate, showDeveloper = false, showHealth = false }) {
  const visibleWorkspaces = WORKSPACES.filter((workspace) =>
    (workspace.href !== "/forge/developer" || showDeveloper) &&
    (workspace.href !== "/forge/health" || showHealth));

  return (
    <nav aria-label="Workspaces" className="space-y-2">
      {visibleWorkspaces.map((workspace) => {
        const Icon = WORKSPACE_ICONS[workspace.iconName];
        const active = isWorkspaceActive(pathname, workspace);

        return (
          <Link
            key={workspace.id}
            href={workspace.href}
            title={expanded ? undefined : workspace.name}
            aria-current={active ? "page" : undefined}
            aria-label={expanded ? undefined : workspace.name}
            onClick={onNavigate}
            className={[
              "group relative flex min-h-12 items-center rounded-xl border text-sm font-black transition",
              expanded ? "gap-3 px-3" : "justify-center px-2",
              active
                ? "border-amber-400 bg-amber-400 text-slate-950 shadow"
                : "border-white/10 bg-white/5 text-slate-200 hover:border-white/25 hover:bg-white/10 hover:text-white",
            ].join(" ")}
          >
            <Icon aria-hidden="true" className="h-5 w-5 shrink-0" />
            {expanded && <span className="truncate">{workspace.name}</span>}
            {/* Icon-only when collapsed: keyboard users get no visible label from `title` alone,
               so mirror the hover tooltip on :focus-visible as well. aria-hidden because the
               link's aria-label already announces the name. */}
            {!expanded && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-full top-1/2 z-50 ml-2 -translate-y-1/2 whitespace-nowrap rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white opacity-0 shadow-xl transition group-hover:opacity-100 group-focus-visible:opacity-100"
              >
                {workspace.name}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

// Shared account menu: avatar button + dropdown showing the signed-in email with an explicit
// Sign out item. Rendered in the desktop right rail (tone="dark") and in Forge's mobile header
// (tone="light") so phone users can reach the account menu -- and sign out -- without a
// desktop-width viewport. Sign-out goes through the shared signOutSafely() helper (clears the
// IndexedDB Financial Overview dashboard cache before navigating, so stale financial data never
// survives on a shared device); a failure keeps the menu open with an inline message instead of
// navigating away or alert()ing raw error text.
export function AccountMenu({ tone = "dark" }) {
  const [user, setUser] = useState(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const accountMenuRef = useRef(null);
  const light = tone === "light";

  useEffect(() => {
    let active = true;
    // Created lazily inside the effect (never at module load or during
    // server rendering) so this component stays safe to render statically
    // — e.g. in tests — without a live Supabase URL/key configured.
    createClient()
      .auth.getUser()
      .then(({ data }) => {
        if (active) setUser(data.user);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError("");
    const result = await signOutSafely({ supabase: createClient(), redirectTo: "/" });
    if (!result.success) {
      // Keep the menu open so the failure is visible where the user acted -- never claim
      // success or navigate away when the sign-out itself failed.
      setSigningOut(false);
      setSignOutError(friendlySignOutError(result.error));
      return;
    }
    setAccountMenuOpen(false);
    // On success, signOutSafely() has already navigated away.
  }

  // Close the account menu on outside click or Escape. The menu itself is the
  // explicit second step, so sign-out can never fire from a single stray
  // click on the avatar.
  useEffect(() => {
    if (!accountMenuOpen) return undefined;
    function onPointerDown(event) {
      if (accountMenuRef.current && !accountMenuRef.current.contains(event.target)) {
        setAccountMenuOpen(false);
      }
    }
    function onKeyDown(event) {
      if (event.key === "Escape") setAccountMenuOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [accountMenuOpen]);

  return (
    <div className="group relative" ref={accountMenuRef}>
      <button
        type="button"
        aria-label={user ? `Account menu, signed in as ${user.email}` : "Account"}
        aria-haspopup={user ? "menu" : undefined}
        aria-expanded={user ? accountMenuOpen : undefined}
        onClick={user ? () => setAccountMenuOpen((open) => !open) : () => (window.location.href = "/auth")}
        className={
          light
            ? "flex h-11 w-11 items-center justify-center rounded-xl border border-slate-300 bg-white text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            : "flex h-11 w-11 items-center justify-center rounded-xl border border-white/10 bg-white/5 hover:border-white/25 hover:bg-white/10"
        }
      >
        <UserRound aria-hidden="true" className="h-5 w-5" />
      </button>
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute whitespace-nowrap rounded-lg px-3 py-2 text-xs font-bold shadow-xl transition group-hover:opacity-100 ${
          light
            ? "left-0 top-full z-50 mt-2 max-w-[calc(100vw-2rem)] truncate bg-white text-slate-800 opacity-0 min-[400px]:left-auto min-[400px]:right-0 min-[400px]:translate-x-[max(0px,calc(470px_-_100vw))] dark:bg-slate-900 dark:text-white"
            : "right-full top-1/2 mr-2 -translate-y-1/2 bg-slate-900 text-white opacity-0"
        } ${accountMenuOpen ? "hidden" : ""}`}
      >
        {user ? user.email : "Sign in"}
      </div>
      {/* Light (mobile-header) menu anchoring — Jason's S26+ report,
          2026-12-13: below 400px the avatar sits at the header's left
          edge, so a right-anchored 224px menu rendered ~164px
          off-screen; anchor left there. At 400px+ the actions cluster
          moves right and right-anchoring fits in this header (measured
          menu left edge 64px at 400px) — but ForgeApplicationRail's
          trigger sits further left (its right-anchored menu still
          overflows until ~454px), so a viewport clamp shifts the menu
          right by exactly that shortfall (470px = 454px fit point +
          16px header margin) across the 400-470px band. The tooltip
          above carries the same anchoring. The geometry guard
          (scripts/phone-layout-geometry-check.mjs, header-menu cases)
          pins both headers' containment if this geometry ever drifts. */}
      {user && accountMenuOpen ? (
        <div
          role="menu"
          aria-label="Account"
          className={`absolute z-50 w-56 rounded-xl border p-2 shadow-2xl ${
            light
              ? "left-0 top-full mt-2 max-w-[calc(100vw-2rem)] border-slate-200 bg-white text-slate-900 min-[400px]:left-auto min-[400px]:right-0 min-[400px]:translate-x-[max(0px,calc(470px_-_100vw))] dark:border-slate-700 dark:bg-slate-900 dark:text-white"
              : "right-full top-1/2 mr-2 -translate-y-1/2 border-white/10 bg-slate-900 text-white"
          }`}
        >
          <p className={`truncate px-3 py-2 text-xs font-bold ${light ? "text-slate-500 dark:text-slate-400" : "text-slate-300"}`}>
            Signed in as
            <span className={`block truncate text-sm ${light ? "text-slate-950 dark:text-white" : "text-white"}`}>{user.email}</span>
          </p>
          {signOutError ? (
            <p role="alert" className="mx-1 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs font-bold text-red-800 dark:bg-red-950/60 dark:text-red-200">
              {signOutError}
            </p>
          ) : null}
          <button
            type="button"
            role="menuitem"
            onClick={handleSignOut}
            disabled={signingOut}
            className={`mt-1 flex w-full items-center rounded-lg px-3 py-2 text-left text-sm font-bold disabled:opacity-60 ${
              light
                ? "text-red-700 hover:bg-red-50 dark:text-red-300 dark:hover:bg-white/10"
                : "text-red-300 hover:bg-white/10 hover:text-red-200"
            }`}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

// Icon-only account/notifications/settings rail. Exported standalone so
// Forge's own ForgeApplicationRail can render the identical rail alongside
// its existing sidebar instead of duplicating this markup.
export function WorkspaceRightRail({ showCommandPalette = false }) {
  const { resolvedTheme, setThemePreference } = useTheme();

  function toggleTheme() {
    setThemePreference(resolvedTheme === "dark" ? "light" : "dark");
  }

  return (
    <aside
      data-workspace-right-rail
      className="sticky top-0 hidden h-screen w-16 shrink-0 flex-col items-center gap-2 border-l border-slate-800 bg-slate-950 py-4 text-white lg:flex"
    >
      <AccountMenu tone="dark" />

      {/* Touch/mouse path to the FORGE command palette on desktop. Only
         rendered when the host shell opts in (promoted Forge subtrees) --
         the Marketplace shell never sets this, so its rail stays clean.
         tooltipSide="left": this rail sits at the viewport's right edge, so
         the trigger's hover tooltip must hang left into the viewport --
         a right-hanging tooltip sticks out past the edge and widens the
         page (D13). */}
      {showCommandPalette ? <CommandPaletteTrigger tooltipSide="left" /> : null}

      {/* Notifications: no backend yet (no cross-workspace notification
         source exists in the app today) — present but inert, not wired to
         fabricated data. */}
      <button
        type="button"
        aria-label="Notifications (not yet available)"
        disabled
        title="Notifications are not available yet"
        className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/5 bg-white/5 text-slate-500"
      >
        <Bell aria-hidden="true" className="h-5 w-5" />
      </button>

      {/* Settings: no account/settings page exists yet — same treatment. */}
      <button
        type="button"
        aria-label="Settings (not yet available)"
        disabled
        title="Settings are not available yet"
        className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/5 bg-white/5 text-slate-500"
      >
        <Settings aria-hidden="true" className="h-5 w-5" />
      </button>

      <button
        type="button"
        aria-label={resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
        onClick={toggleTheme}
        className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/10 bg-white/5 hover:border-white/25 hover:bg-white/10"
      >
        {resolvedTheme === "dark" ? (
          <Sun aria-hidden="true" className="h-5 w-5" />
        ) : (
          <Moon aria-hidden="true" className="h-5 w-5" />
        )}
      </button>
    </aside>
  );
}

// isProgrammer (default false — fail closed): the server-checked programmer
// boolean, supplied by the promoted-workspace layout that renders this
// shell. It is passed as showDeveloper to both WorkspaceLinks instances
// (desktop rail and mobile drawer), so non-programmers — including the
// platform owner, who is deliberately not a programmer — never see a link
// to a page they cannot open, while authorized programmers keep the Dev
// tile everywhere, including inside the developer subtree itself.
export default function WorkspaceShell({ children, forgeCommandPalette = false, isProgrammer = false, isHealthMember = false }) {
  const pathname = usePathname();
  const [expanded, setExpanded] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const drawerCloseRef = useRef(null);
  // Designer phone immersive mode (opt-in, Designer-scoped): the
  // Designer dispatches "forge:immersive-chrome" while zoomed past
  // fit view on a phone, and the mobile header collapses so the plan
  // gets the screen. Default off — no other app dispatches the event,
  // so every other app's header renders exactly as before. The
  // Designer's restore button (or zooming back to fit) clears it.
  const [immersiveChrome, setImmersiveChrome] = useState(false);
  // Measured natural height of the mobile header, used ONLY as the
  // max-height animation target while a collapse/expand transition
  // is in flight. null = header expanded and settled: NO cap and no
  // transition classes — the normal expanded layout, byte-identical
  // to the pre-immersive contract, so a taller header (narrower
  // viewport, more content, another app in this same mounted shell)
  // can never clip against a stale measurement. The cap is measured
  // fresh from the UNCAPPED header at each engagement and removed
  // entirely when expansion settles; it never survives into settled
  // layout (PR #883 FR1 P2-1; FR2 cap-lifecycle residual).
  const [immersiveCapPx, setImmersiveCapPx] = useState(null);
  // True once the expand transition has finished: only then may the
  // header overflow visibly, so the account/theme popovers inside it
  // are never clipped by the collapse animation's overflow-hidden.
  const [immersiveSettled, setImmersiveSettled] = useState(true);
  const mobileHeaderRef = useRef(null);
  const collapseFrameRef = useRef(null);
  // Mirror of immersiveChrome for the once-registered listener: the
  // restore path must know whether the collapse flip actually ran
  // (state in the []-deps closure would be stale).
  const immersiveChromeRef = useRef(false);
  // Transition ownership (PR #883 FR3): every immersive intent —
  // engage or restore — bumps the generation, superseding every
  // settlement callback armed by earlier intents. Expansion
  // settlement (the header's own max-height transitionend, or the
  // 350ms fallback timer) applies only while the generation that
  // started the expansion is still current, so an obsolete
  // expansion completion can never clear the cap a newer pending
  // collapse owns (FR2 residual P2: re-engage during expansion,
  // old settlement fires before the collapse frame, cap cleared,
  // flip renders the expanded header despite the collapsed state).
  const immersiveGenerationRef = useRef(0);
  // Generation that started the current expansion; settlement is
  // fenced against it.
  const expansionGenerationRef = useRef(0);
  useEffect(() => {
    function onImmersiveChrome(event) {
      const detail = event?.detail;
      // Only the Designer's own well-formed signal counts: the
      // expected source marker AND a boolean active. Anything else —
      // missing/wrong source, non-boolean active, no detail — is
      // ignored WITHOUT mutating current state, so a stray event can
      // never collapse or restore the header (PR #883 FR1, P2-1).
      if (!detail || detail.source !== "designer" || typeof detail.active !== "boolean") return;
      if (detail.active) {
        // New intent: supersede any pending expansion settlement
        // and any earlier collapse frame (FR3).
        const generation = ++immersiveGenerationRef.current;
        setImmersiveCapPx((cap) => {
          // Non-null cap = a transition is already in flight; keep
          // its target so the animation reverses from the current
          // height instead of re-measuring mid-flight. Null cap =
          // expanded and settled, so offsetHeight is the header's
          // true current natural height — measure it fresh, uncapped,
          // on every engagement (FR2).
          if (cap !== null) return cap;
          const measured = mobileHeaderRef.current?.offsetHeight;
          return measured > 0 ? measured : 160;
        });
        // The measured cap must commit first (expanded, capped at the
        // natural height) and the collapse flip a frame later, or
        // the first collapse snaps instead of transitioning
        // (max-height: none → 0 does not interpolate).
        if (collapseFrameRef.current !== null) cancelAnimationFrame(collapseFrameRef.current);
        collapseFrameRef.current = requestAnimationFrame(() => {
          collapseFrameRef.current = null;
          // A newer intent superseded this collapse while the frame
          // was pending: the cap it committed belongs to that
          // intent now — do not flip (FR3).
          if (immersiveGenerationRef.current !== generation) return;
          setImmersiveSettled(false);
          immersiveChromeRef.current = true;
          setImmersiveChrome(true);
        });
      } else {
        // New intent: supersede any pending collapse frame and any
        // settlement armed by an earlier expansion (FR3).
        const generation = ++immersiveGenerationRef.current;
        if (collapseFrameRef.current !== null) {
          cancelAnimationFrame(collapseFrameRef.current);
          collapseFrameRef.current = null;
        }
        if (immersiveChromeRef.current) {
          // Collapsed (or mid-collapse): expand back to the cap;
          // settle removes the cap when the transition finishes.
          // This generation owns the expansion's settlement.
          expansionGenerationRef.current = generation;
          setImmersiveSettled(false);
          immersiveChromeRef.current = false;
          setImmersiveChrome(false);
        } else {
          // The collapse flip never ran (restore raced the engage
          // frame) or immersive never engaged: the header is already
          // expanded and settled, so drop any just-committed cap —
          // no stale cap may survive into normal layout (FR2).
          setImmersiveCapPx(null);
          setImmersiveSettled(true);
        }
      }
    }
    window.addEventListener("forge:immersive-chrome", onImmersiveChrome);
    return () => {
      window.removeEventListener("forge:immersive-chrome", onImmersiveChrome);
      // Invalidate every armed settlement/frame callback so nothing
      // can settle (or flip) after unmount (FR3).
      immersiveGenerationRef.current += 1;
      if (collapseFrameRef.current !== null) cancelAnimationFrame(collapseFrameRef.current);
    };
  }, []);
  const settleImmersiveHeader = () => {
    // Ownership fence (FR3): only the current expansion's own
    // completion may settle. If a newer intent (a pending or
    // completed collapse) superseded this expansion, its late
    // transitionend / fallback-timer completion is inert — the
    // cap stays with the transition that owns it now.
    if (immersiveGenerationRef.current !== expansionGenerationRef.current) return;
    setImmersiveSettled(true);
    // Expansion finished: remove the cap entirely. Measuring here
    // would read offsetHeight UNDER the cap and could never discover
    // a natural height larger than it (FR2) — the next engagement
    // measures the uncapped header instead.
    setImmersiveCapPx(null);
  };
  // Fallback if transitionend is ever missed (interrupted
  // transition): settle just after the 300ms animation would end.
  // The settle call is generation-fenced (FR3): if a collapse
  // intent superseded this expansion while the timer was armed,
  // the timer's completion is inert and the cap stays with the
  // pending collapse.
  useEffect(() => {
    if (immersiveChrome || immersiveCapPx === null || immersiveSettled) return undefined;
    const timer = setTimeout(settleImmersiveHeader, 350);
    return () => clearTimeout(timer);
  }, [immersiveChrome, immersiveCapPx, immersiveSettled]);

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

  return (
    <div data-workspace-shell className="flex min-h-screen flex-col bg-slate-100 dark:bg-slate-950 text-slate-950 lg:flex-row">
      <aside
        data-workspace-app-switcher
        data-expanded={expanded ? "true" : "false"}
        className={[
          "sticky top-0 hidden h-screen shrink-0 flex-col border-r border-slate-800 bg-slate-950 p-3 text-white shadow-xl transition-[width] duration-200 lg:flex",
          expanded ? "w-60" : "w-20",
        ].join(" ")}
      >
        <div className={["mb-3 flex items-center", expanded ? "justify-between gap-3" : "justify-center"].join(" ")}>
          {expanded && (
            <div className="min-w-0 text-lg font-black tracking-[0.18em]">409 MARKETPLACE</div>
          )}
          <button
            type="button"
            aria-label={expanded ? "Collapse workspace navigation" : "Expand workspace navigation"}
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-white/15 bg-white/5 text-lg font-black hover:bg-white/10"
          >
            {expanded ? "‹" : "M"}
          </button>
        </div>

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

        <WorkspaceLinks pathname={pathname} expanded={expanded} showDeveloper={isProgrammer} showHealth={isHealthMember} />
      </aside>

      {/* The content column fills the viewport below the sticky mobile
         header (flex-1 in the column shell), so a full-screen page like
         the Designer fits exactly instead of running h-screen under the
         header and scrolling the page — which slid its hint bar under
         the sticky header on phones (Jason's S26+ report, 2026-11-23).
         Taller pages still grow the shell (min-h-screen is a minimum)
         and scroll normally. */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          ref={mobileHeaderRef}
          data-immersive-collapsed={immersiveChrome ? "true" : undefined}
          aria-hidden={immersiveChrome || undefined}
          onTransitionEnd={(event) => {
            // Only the header's OWN max-height completion settles
            // it — a child's bubbled transitionend is not the
            // expansion's completion — and settleImmersiveHeader
            // fences it against the current generation, so a
            // completion superseded by a pending collapse is
            // inert (FR3).
            if (
              !immersiveChrome &&
              event.target === event.currentTarget &&
              event.propertyName === "max-height"
            ) {
              settleImmersiveHeader();
            }
          }}
          style={
            immersiveCapPx === null
              ? undefined
              : { maxHeight: immersiveChrome ? 0 : immersiveCapPx }
          }
          className={
            immersiveCapPx === null
              ? // Expanded and settled (never engaged, or a cycle has
                // fully settled): the normal expanded header,
                // byte-identical to the pre-immersive layout (no
                // cap, no transition classes) — FR2 removes the cap
                // at settle so this is also the post-cycle state.
                "sticky top-0 z-40 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white/95 px-4 py-3 shadow-sm backdrop-blur lg:hidden"
              : `sticky top-0 z-40 flex flex-wrap items-center justify-between gap-2 bg-white/95 px-4 shadow-sm backdrop-blur transition-[max-height,opacity,padding] duration-300 lg:hidden ${
                  immersiveChrome
                    ? "invisible pointer-events-none overflow-hidden border-b-0 border-transparent py-0 opacity-0"
                    : `border-b border-slate-200 py-3 opacity-100 ${
                        immersiveSettled ? "overflow-visible" : "overflow-hidden"
                      }`
                }`
          }
        >
          <Link href="/" className="order-1 font-black tracking-[0.16em] text-slate-950">
            409 MARKETPLACE
          </Link>
          {/* Secondary actions (account, theme, command palette) sit on
             their own row below 400px — the single row needs 400px, so at
             360/390px it pushed the Apps button past the viewport edge.
             At 400px and up they return to the middle of the single row
             (ml-auto keeps them clustered against Apps, exactly as
             before). Apps stays in the first row at every width. */}
          <div className="order-3 flex w-full items-center gap-2 min-[400px]:order-2 min-[400px]:ml-auto min-[400px]:w-auto">
            {/* Phone users previously had no way to reach the account menu at all on
               workspace pages (Rental, Charts, Designer, Scheduling, Dev, …) — sign-out
               required desktop width. The same shared account menu the desktop right
               rail uses, now in the mobile header — mirroring ForgeApplicationRail. */}
            <AccountMenu tone="light" />

            <ThemeToggle
              compact
              menuAlign="bottom-right-responsive"
              variant="onLight"
            />

            {/* Touch/mouse path to the FORGE command palette -- phone users
               have no keyboard for Cmd/Ctrl+K. tooltipSide="left": the
               trigger sits at the header's right edge, so its hover tooltip
               must hang left into the viewport (D13). */}
            {forgeCommandPalette ? <CommandPaletteTrigger tone="light" tooltipSide="left" /> : null}
          </div>
          <button
            type="button"
            aria-label="Open workspace navigation"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((current) => !current)}
            className="order-2 flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-black min-[400px]:order-3"
          >
            <Menu aria-hidden="true" className="h-4 w-4" />
            Apps
          </button>
        </header>

        {mobileOpen && (
          <div className="fixed inset-0 z-50 bg-slate-950/50 p-4 lg:hidden" onClick={() => setMobileOpen(false)}>
            <aside
              role="dialog"
              aria-modal="true"
              aria-label="Workspace navigation"
              onClick={(event) => event.stopPropagation()}
              className="ml-auto flex h-full w-full max-w-xs flex-col rounded-2xl bg-slate-950 p-4 text-white shadow-2xl"
            >
              <div className="mb-5 flex items-center justify-between">
                <div className="text-lg font-black tracking-[0.18em]">409 MARKETPLACE</div>
                <button
                  ref={drawerCloseRef}
                  type="button"
                  aria-label="Close workspace navigation"
                  onClick={() => setMobileOpen(false)}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/15 bg-white/5"
                >
                  <X aria-hidden="true" className="h-5 w-5" />
                </button>
              </div>

              <Link
                href="/?chooseWorkspace=1"
                onClick={() => setMobileOpen(false)}
                className="mb-5 flex min-h-12 items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-3 text-sm font-black text-slate-300"
              >
                <LayoutGrid aria-hidden="true" className="h-5 w-5" />
                All apps
              </Link>

              <div
                data-testid="mobile-nav-scroll"
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
              >
                <WorkspaceLinks pathname={pathname} expanded onNavigate={() => setMobileOpen(false)} showDeveloper={isProgrammer} showHealth={isHealthMember} />
              </div>
            </aside>
          </div>
        )}

        <div data-workspace-content className="flex min-h-0 min-w-0 flex-1 flex-col">
          {children}
        </div>
      </div>

      {/* FORGE command palette host. Mounted once at the workspace-shell level
         (opt-in per layout) so Cmd/Ctrl+K works across every promoted Forge
         subtree -- rental, scheduling, designer, developer, private-financing,
         reservations, charts. Forge's own ForgeApplicationRail mounts its own
         host for the remaining /forge/* modules, so the two never overlap. */}
      {forgeCommandPalette ? <CommandPaletteHost /> : null}

      <WorkspaceRightRail showCommandPalette={forgeCommandPalette} />
    </div>
  );
}
