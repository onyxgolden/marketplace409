// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getUser, signOut, signOutSafely } = vi.hoisted(() => {
  const state = { user: { email: "jason@example.com" } };
  return {
    getUser: vi.fn(() => Promise.resolve({ data: { user: state.user } })),
    signOut: vi.fn(() => Promise.resolve({})),
    signOutSafely: vi.fn(() => Promise.resolve({ success: true, error: null })),
    __state: state,
  };
});

vi.mock("next/navigation", () => ({ usePathname: () => "/forge" }));
vi.mock("@/components/theme/ThemeProvider", () => ({
  useTheme: () => ({ resolvedTheme: "dark", setThemePreference: vi.fn() }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { getUser, signOut } }),
}));
// Mocked so this file tests "did the rail call the shared helper and handle its result" in
// isolation -- the helper's own cache-clearing/redirect/failure behavior is tested once,
// directly, in src/lib/auth/signOutSafely.test.js.
vi.mock("@/lib/auth/signOutSafely.js", () => ({
  signOutSafely,
  friendlySignOutError: (error) => error?.message ?? "Sign-out didn't complete. Please try again.",
}));

import WorkspaceShell, { WorkspaceLinks, WorkspaceRightRail } from "./workspace-shell.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let mounted = null;
function mountRail() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<WorkspaceRightRail />);
  });
  mounted = { container, root };
  return container;
}

beforeEach(async () => {
  getUser.mockClear();
  signOut.mockClear();
  signOutSafely.mockClear();
  signOutSafely.mockResolvedValue({ success: true, error: null });
});

afterEach(() => {
  if (mounted) {
    act(() => {
      mounted.root.unmount();
    });
    mounted.container.remove();
    mounted = null;
  }
});

describe("WorkspaceRightRail command-palette trigger (D13)", () => {
  it("hangs the trigger tooltip left: the rail sits at the viewport's right edge", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<WorkspaceRightRail showCommandPalette />);
    });
    mounted = { container, root };
    const trigger = container.querySelector('button[aria-label^="Open command palette"]');
    expect(trigger).not.toBeNull();
    const tooltip = trigger.querySelector('span[aria-hidden="true"]');
    expect(tooltip).not.toBeNull();
    expect(tooltip.className).toContain("right-full");
    expect(tooltip.className).not.toContain("left-full");
  });
});

describe("WorkspaceRightRail account menu", () => {
  it("clicking the avatar while signed in opens an account menu and does NOT sign out", async () => {
    const container = mountRail();
    await act(async () => {});
    const avatar = container.querySelector('button[aria-label^="Account menu"]');
    expect(avatar).not.toBeNull();
    act(() => {
      avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    expect(signOut).not.toHaveBeenCalled();
  });

  it("sign-out requires the explicit menu action and reuses the shared signOutSafely() helper", async () => {
    const container = mountRail();
    await act(async () => {});
    const avatar = container.querySelector('button[aria-label^="Account menu"]');
    act(() => {
      avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const signOutItem = container.querySelector('[role="menuitem"]');
    expect(signOutItem).not.toBeNull();
    expect(signOutItem.textContent).toContain("Sign out");
    await act(async () => {
      signOutItem.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    // The rail reuses the shared signOutSafely() helper (cache-clear-then-redirect ordering),
    // not a raw client sign-out -- this is also what guarantees the Financial Overview cache dies.
    expect(signOutSafely).toHaveBeenCalledOnce();
    expect(signOutSafely).toHaveBeenCalledWith(expect.objectContaining({ redirectTo: "/" }));
    expect(signOut).not.toHaveBeenCalled();
    expect(signOutItem.disabled).toBe(true);
  });

  it("a failed sign-out keeps the menu open with an inline friendly error -- never navigates or claims success", async () => {
    signOutSafely.mockResolvedValueOnce({ success: false, error: { message: "network error" } });
    const container = mountRail();
    await act(async () => {});
    const avatar = container.querySelector('button[aria-label^="Account menu"]');
    act(() => {
      avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const signOutItem = container.querySelector('[role="menuitem"]');
    await act(async () => {
      signOutItem.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // The shared helper owns the redirect on success; on failure the menu stays open and the
    // friendly error renders where the user acted -- never an alert() on top of their view.
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    const alert = container.querySelector('[role="menu"] [role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain("network error");
    expect(signOutItem.disabled).toBe(false);
  });

  it("Escape closes the account menu without signing out", async () => {
    const container = mountRail();
    await act(async () => {});
    const avatar = container.querySelector('button[aria-label^="Account menu"]');
    act(() => {
      avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(signOut).not.toHaveBeenCalled();
  });

  it("clicking outside the menu closes it without signing out", async () => {
    const container = mountRail();
    await act(async () => {});
    const avatar = container.querySelector('button[aria-label^="Account menu"]');
    act(() => {
      avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    act(() => {
      document.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(signOut).not.toHaveBeenCalled();
  });

  it("menu shows the signed-in account email", async () => {
    const container = mountRail();
    await act(async () => {});
    const avatar = container.querySelector('button[aria-label^="Account menu"]');
    act(() => {
      avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const menu = container.querySelector('[role="menu"]');
    expect(menu.textContent).toContain("jason@example.com");
  });
});

describe("WorkspaceShell mobile drawer", () => {
  function mountShell() {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<WorkspaceShell><main>workspace content</main></WorkspaceShell>);
    });
    mounted = { container, root };
    return container;
  }

  function openDrawer(container) {
    const openButton = container.querySelector('button[aria-label="Open workspace navigation"]');
    expect(openButton).not.toBeNull();
    act(() => {
      openButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    return container.querySelector('aside[aria-label="Workspace navigation"]');
  }

  it("focuses the close control when the drawer opens, so keyboard users land inside it", async () => {
    const container = mountShell();
    await act(async () => {});
    const drawer = openDrawer(container);
    expect(drawer).not.toBeNull();
    expect(document.activeElement).toBe(drawer.querySelector('button[aria-label="Close workspace navigation"]'));
  });

  it("Escape closes the drawer", async () => {
    const container = mountShell();
    await act(async () => {});
    expect(openDrawer(container)).not.toBeNull();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('aside[aria-label="Workspace navigation"]')).toBeNull();
  });

  it("tapping the backdrop closes the drawer but clicks inside it do not", async () => {
    const container = mountShell();
    await act(async () => {});
    const drawer = openDrawer(container);
    expect(drawer).not.toBeNull();

    // Click inside the drawer: stays open.
    act(() => {
      drawer.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('aside[aria-label="Workspace navigation"]')).not.toBeNull();

    // Click the backdrop (the drawer's parent): closes.
    act(() => {
      drawer.parentElement.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('aside[aria-label="Workspace navigation"]')).toBeNull();
  });
});

describe("WorkspaceLinks developer tile gating", () => {
  function mountLinks(props) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<WorkspaceLinks pathname="/forge" expanded {...props} />);
    });
    mounted = { container, root };
    return container;
  }

  it("hides the Dev link by default — fail closed, no caller may rely on the default to show Dev", () => {
    const container = mountLinks({});
    // The P1 fix round changed the default: omitting showDeveloper used to
    // show Dev, which silently advertised the 404 to every WorkspaceShell
    // caller that forgot to pass the server-checked boolean.
    expect(container.querySelector('a[href="/forge/developer"]')).toBeNull();
    expect(container.querySelector('a[href="/forge/rental"]')).not.toBeNull();
  });

  it("shows the Dev link when showDeveloper is true", () => {
    const container = mountLinks({ showDeveloper: true });
    expect(container.querySelector('a[href="/forge/developer"]')).not.toBeNull();
  });

  it("hides the Dev link when showDeveloper is false, and keeps every other workspace", () => {
    const container = mountLinks({ showDeveloper: false });
    // The developer page 404s for non-programmers, so the switcher must not
    // advertise it to them — but nothing else may disappear with it.
    expect(container.querySelector('a[href="/forge/developer"]')).toBeNull();
    expect(container.querySelector('a[href="/forge/rental"]')).not.toBeNull();
    expect(container.querySelector('a[href="/forge/scheduling"]')).not.toBeNull();
    expect(container.querySelector('a[href="/forge/designer"]')).not.toBeNull();
    expect(container.querySelector('a[href="/forge/financial"]')).not.toBeNull();
  });
});

describe("WorkspaceLinks health tile gating (Jason, Dec 31 2026)", () => {
  function mountLinks(props) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<WorkspaceLinks pathname="/forge/health" expanded {...props} />);
    });
    mounted = { container, root };
    return container;
  }

  it("hides the Health link by default — fail closed for non-members", () => {
    const container = mountLinks({});
    expect(container.querySelector('a[href="/forge/health"]')).toBeNull();
    expect(container.querySelector('a[href="/forge/rental"]')).not.toBeNull();
  });

  it("shows the Health link when showHealth is true, marked active on /forge/health", () => {
    const container = mountLinks({ showHealth: true });
    const link = container.querySelector('a[href="/forge/health"]');
    expect(link).not.toBeNull();
    expect(link.getAttribute("aria-current")).toBe("page");
  });
});

describe("WorkspaceShell programmer gating (P1 fix round)", () => {
  function mountShell(props) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<WorkspaceShell {...props}><main>workspace content</main></WorkspaceShell>);
    });
    mounted = { container, root };
    return container;
  }

  function openDrawer(container) {
    const openButton = container.querySelector('button[aria-label="Open workspace navigation"]');
    expect(openButton).not.toBeNull();
    act(() => {
      openButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    return container.querySelector('aside[aria-label="Workspace navigation"]');
  }

  function desktopSwitcher(container) {
    return container.querySelector("aside[data-workspace-app-switcher]");
  }

  it("desktop: hides the Dev link by default and keeps every other workspace", async () => {
    const container = mountShell({});
    await act(async () => {});
    const switcher = desktopSwitcher(container);
    expect(switcher).not.toBeNull();
    expect(switcher.querySelector('a[href="/forge/developer"]')).toBeNull();
    expect(switcher.querySelector('a[href="/forge/rental"]')).not.toBeNull();
    expect(switcher.querySelector('a[href="/forge/scheduling"]')).not.toBeNull();
    expect(switcher.querySelector('a[href="/forge/designer"]')).not.toBeNull();
    expect(switcher.querySelector('a[href="/forge/financial"]')).not.toBeNull();
  });

  it("desktop: shows the Dev link for an authorized programmer", async () => {
    const container = mountShell({ isProgrammer: true });
    await act(async () => {});
    expect(desktopSwitcher(container).querySelector('a[href="/forge/developer"]')).not.toBeNull();
  });

  it("desktop: hides the Dev link when isProgrammer is explicitly false", async () => {
    const container = mountShell({ isProgrammer: false });
    await act(async () => {});
    expect(desktopSwitcher(container).querySelector('a[href="/forge/developer"]')).toBeNull();
  });

  it("mobile drawer: hides the Dev link by default (interactive open)", async () => {
    const container = mountShell({});
    await act(async () => {});
    const drawer = openDrawer(container);
    expect(drawer).not.toBeNull();
    expect(drawer.querySelector('a[href="/forge/developer"]')).toBeNull();
    expect(drawer.querySelector('a[href="/forge/rental"]')).not.toBeNull();
  });

  it("mobile drawer: shows the Dev link for an authorized programmer (interactive open)", async () => {
    const container = mountShell({ isProgrammer: true });
    await act(async () => {});
    const drawer = openDrawer(container);
    expect(drawer).not.toBeNull();
    expect(drawer.querySelector('a[href="/forge/developer"]')).not.toBeNull();
  });
});

describe("WorkspaceShell mobile header", () => {
  function mountShell() {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<WorkspaceShell><main>workspace content</main></WorkspaceShell>);
    });
    mounted = { container, root };
    return container;
  }

  function mobileHeader(container) {
    // The mobile header is the only <header> rendered below the lg breakpoint
    // (the desktop switcher is a hidden <aside>).
    return container.querySelector("header");
  }

  it("reaches the account menu on narrow viewports — sign-out no longer needs desktop width", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    expect(header).not.toBeNull();
    // AccountMenu is inside the mobile header; the mocked getUser resolves a user,
    // so the avatar button announces the account menu (not a bare "Account").
    const accountButton = header.querySelector('button[aria-label^="Account"]');
    expect(accountButton).not.toBeNull();
    act(() => {
      accountButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('[role="menu"][aria-label="Account"]')).not.toBeNull();
  });

  it("includes the theme toggle in the mobile header", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    expect(header).not.toBeNull();
    expect(header.querySelector('button[aria-label^="Theme:"]')).not.toBeNull();
  });

  it("Phone Slice 5: below 400px the secondary actions drop to a second row and Apps stays in the first", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    expect(header).not.toBeNull();
    // Row 1 (order 1 brand + order 2 Apps) — Apps never leaves the
    // first row; the account/theme/palette group (order 3, full width)
    // wraps below it. At 400px and up the group returns to the middle
    // of the single row (ml-auto keeps it clustered against Apps).
    const apps = header.querySelector('button[aria-label="Open workspace navigation"]');
    expect(apps).not.toBeNull();
    expect(apps.className).toContain("order-2");
    expect(apps.className).toContain("min-[400px]:order-3");
    const accountButton = header.querySelector('button[aria-label^="Account"]');
    expect(accountButton).not.toBeNull();
    // The secondary row is a direct child of the header (the account
    // button's nearest div is AccountMenu's own wrapper, not the row).
    const secondaryRow = [...header.children].find((el) => el.className.includes("order-3"));
    expect(secondaryRow).toBeDefined();
    expect(secondaryRow.className).toContain("w-full");
    expect(secondaryRow.className).toContain("min-[400px]:order-2");
    expect(secondaryRow.className).toContain("min-[400px]:ml-auto");
    expect(secondaryRow.className).toContain("min-[400px]:w-auto");
  });

  // Jason's S26+ report, 2026-12-13: the light account menu was
  // right-anchored to a trigger at the header's left edge below 400px,
  // rendering ~164px off-screen. The menu (and its tooltip) must anchor
  // left below 400px, right at 400px+, carry the viewport max-width
  // guard, and the 400-470px clamp that keeps ForgeApplicationRail's
  // further-left trigger contained. Pixel containment itself is pinned
  // by scripts/phone-layout-geometry-check.mjs (header-menu cases).
  it("anchors the light account menu left below 400px and right at 400px+ with the viewport clamp", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    const accountButton = header.querySelector('button[aria-label^="Account"]');
    expect(accountButton).not.toBeNull();
    act(() => {
      accountButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const menu = container.querySelector('[role="menu"][aria-label="Account"]');
    expect(menu).not.toBeNull();
    expect(menu.className).toContain("left-0");
    expect(menu.className).toContain("min-[400px]:left-auto");
    expect(menu.className).toContain("min-[400px]:right-0");
    expect(menu.className).toContain("max-w-[calc(100vw-2rem)]");
    expect(menu.className).toContain("min-[400px]:translate-x-[max(0px,calc(470px_-_100vw))]");
  });

  it("anchors the light account tooltip the same way (it shares the menu's anchor)", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    const accountButton = header.querySelector('button[aria-label^="Account"]');
    expect(accountButton).not.toBeNull();
    const tooltip = accountButton.parentElement.querySelector('div[aria-hidden="true"]');
    expect(tooltip).not.toBeNull();
    expect(tooltip.className).toContain("left-0");
    expect(tooltip.className).toContain("min-[400px]:left-auto");
    expect(tooltip.className).toContain("min-[400px]:right-0");
    expect(tooltip.className).toContain("max-w-[calc(100vw-2rem)]");
    expect(tooltip.className).toContain("min-[400px]:translate-x-[max(0px,calc(470px_-_100vw))]");
  });

  it("opens the theme menu with responsive anchoring in the mobile header", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    const themeButton = header.querySelector('button[aria-label^="Theme:"]');
    expect(themeButton).not.toBeNull();
    act(() => {
      themeButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const menu = container.querySelector('[role="menu"][aria-label="Color theme"]');
    expect(menu).not.toBeNull();
    expect(menu.className).toContain("left-0");
    expect(menu.className).toContain("min-[400px]:left-auto");
    expect(menu.className).toContain("min-[400px]:right-0");
    expect(menu.className).toContain("max-w-[calc(100vw-2rem)]");
  });

  it("leaves the dark desktop-rail account menu anchoring unchanged", async () => {
    const container = mountRail();
    await act(async () => {});
    const avatar = container.querySelector('button[aria-label^="Account menu"]');
    act(() => {
      avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const menu = container.querySelector('[role="menu"][aria-label="Account"]');
    expect(menu).not.toBeNull();
    // The rail menu hangs off the trigger's left edge (right-full) —
    // the phone flip/clamp classes belong to the light tone only.
    expect(menu.className).toContain("right-full");
    expect(menu.className).not.toContain("min-[400px]");
    expect(menu.className).not.toContain("translate-x-[max(0px");
  });

  // Designer phone immersive mode (2026-12-13): the Designer opts in
  // via a window event while zoomed past fit; the mobile header
  // collapses to zero height so the plan gets the screen. FR1
  // (P2-1): the shell validates the event (Designer source marker +
  // boolean active) and ignores anything else without mutating
  // state, and the max-height transition cap exists only once
  // immersive has engaged — before that the header is the normal
  // expanded header, layout contract untouched.
  const dispatchImmersive = async (detail) => {
    act(() => {
      window.dispatchEvent(
        detail === undefined
          ? new CustomEvent("forge:immersive-chrome")
          : new CustomEvent("forge:immersive-chrome", { detail }),
      );
    });
    // The collapse flips one animation frame after the signal (the
    // measured cap commits first); flush that frame.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  };
  const settleHeaderTransition = (header) =>
    act(() => {
      const event = new window.Event("transitionend", { bubbles: true });
      Object.defineProperty(event, "propertyName", { value: "max-height" });
      header.dispatchEvent(event);
    });

  it("before immersive ever engages: normal expanded header, no max-height cap", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(header.getAttribute("aria-hidden")).toBeNull();
    expect(header.style.maxHeight).toBe("");
    expect(header.className).not.toContain("max-h-");
    expect(header.className).not.toContain("transition-[max-height");
    expect(header.className).toContain("border-b border-slate-200");
    expect(header.className).toContain("py-3");
  });

  it("valid Designer signal collapses the mobile header; clearing it restores with the measured cap", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    expect(header.getAttribute("aria-hidden")).toBe("true");
    expect(header.style.maxHeight).toBe("0px");
    expect(header.className).toContain("py-0");
    expect(header.className).toContain("invisible");
    expect(header.className).toContain("pointer-events-none");
    expect(header.className).toContain("overflow-hidden");
    await dispatchImmersive({ active: false, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    // Mid-expand the cap is the measured natural height (jsdom
    // measures 0, so the 160px fallback applies) — the animation
    // target, present only while the transition is in flight.
    expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
    expect(header.className).toContain("py-3");
    // Still clipping until the expand transition settles, so header
    // popovers cannot be cut mid-animation...
    expect(header.className).toContain("overflow-hidden");
    settleHeaderTransition(header);
    // ...then FR2 removes the cap entirely: settled layout is the
    // normal expanded header again (no max-height, no transition
    // classes, no overflow clipping), so the account/theme popovers
    // paint below it unclipped and a taller natural height can
    // never be trapped under a stale measurement.
    expect(header.style.maxHeight).toBe("");
    expect(header.className).not.toContain("transition-[max-height");
    expect(header.className).not.toContain("overflow-hidden");
    expect(header.className).toContain("border-b border-slate-200");
    expect(header.className).toContain("py-3");
    // Apps navigation is back in the same header (one-tap restore).
    expect(header.querySelector('button[aria-label="Open workspace navigation"]')).not.toBeNull();
  });

  it("ignores active:true from a wrong or missing source", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: true, source: "rental" });
    await dispatchImmersive({ active: true });
    await dispatchImmersive({ active: true, source: "" });
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    // Never engaged: no cap was captured either.
    expect(header.style.maxHeight).toBe("");
    expect(header.className).not.toContain("max-h-");
  });

  it("ignores non-boolean active even with the Designer source", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: "true", source: "designer" });
    await dispatchImmersive({ active: 1, source: "designer" });
    await dispatchImmersive({ source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(header.style.maxHeight).toBe("");
  });

  it("malformed or foreign events while immersive is active do not restore the header", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    await dispatchImmersive({});
    await dispatchImmersive(undefined);
    await dispatchImmersive({ active: false, source: "rental" });
    await dispatchImmersive({ active: "false", source: "designer" });
    await dispatchImmersive(null);
    // State unmutated: still collapsed.
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    expect(header.style.maxHeight).toBe("0px");
    // The Designer's own clear (route transition away: the hook
    // dispatches active:false on unmount) restores it.
    await dispatchImmersive({ active: false, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
  });

  it("unmount removes the immersive listener; a remounted shell starts never-engaged", async () => {
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    act(() => {
      mounted.root.unmount();
    });
    expect(removeSpy).toHaveBeenCalledWith("forge:immersive-chrome", expect.any(Function));
    removeSpy.mockRestore();
    // A stray event after unmount is inert (no listener, no throw).
    expect(() =>
      window.dispatchEvent(
        new CustomEvent("forge:immersive-chrome", { detail: { active: true, source: "designer" } }),
      ),
    ).not.toThrow();
    mounted.container.remove();
    mounted = null;
    const fresh = mountShell();
    await act(async () => {});
    const freshHeader = mobileHeader(fresh);
    expect(freshHeader.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(freshHeader.style.maxHeight).toBe("");
  });

  // FR2 (cap-lifecycle residual): the measured cap must exist only
  // while a transition is in flight. FR1 left it applied after
  // expansion settled and re-measured under it, so a header that
  // grew taller (narrower viewport, more content) stayed clipped
  // at the stale cap — including after navigating to another app
  // in the same mounted shell. These regressions fail on FR1.
  const dispatchImmersiveRaw = (detail) =>
    act(() => {
      window.dispatchEvent(new CustomEvent("forge:immersive-chrome", { detail }));
    });
  const flushFrames = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
  };
  // jsdom has no layout (offsetHeight is always 0), so simulate the
  // one layout rule under test: a max-height cap bounds the
  // measured height. naturalHeight is mutable so a test can grow
  // the header the way a narrower viewport would.
  const mockHeaderHeight = (header, initialNaturalHeight) => {
    const state = { naturalHeight: initialNaturalHeight };
    Object.defineProperty(header, "offsetHeight", {
      configurable: true,
      get() {
        const cap = header.style.maxHeight;
        if (cap === "") return state.naturalHeight;
        const capPx = Number.parseFloat(cap);
        return Number.isFinite(capPx) ? Math.min(state.naturalHeight, capPx) : state.naturalHeight;
      },
    });
    return state;
  };

  it("FR2: post-cycle growth — settled header takes its full new natural height, next engage re-measures uncapped", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    const height = mockHeaderHeight(header, 115);
    // Full cycle at the original height.
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    await dispatchImmersive({ active: false, source: "designer" });
    expect(header.style.maxHeight).toBe("115px");
    settleHeaderTransition(header);
    // Settled: cap gone, header at full natural height.
    expect(header.style.maxHeight).toBe("");
    expect(header.offsetHeight).toBe(115);
    // The header grows taller (narrower viewport wraps a second
    // row). With no cap applied it simply takes the new height —
    // FR1 kept the 115px cap and clipped it here.
    height.naturalHeight = 160;
    expect(header.offsetHeight).toBe(160);
    // The next engagement measures the CURRENT uncapped height:
    // the expand animation targets 160, not the stale 115.
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    await dispatchImmersive({ active: false, source: "designer" });
    expect(header.style.maxHeight).toBe("160px");
    settleHeaderTransition(header);
    expect(header.style.maxHeight).toBe("");
    expect(header.offsetHeight).toBe(160);
  });

  it("FR2: persistent-shell navigation — no cap survives a route change in the same mounted shell", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    // Leaving the Designer while immersive: its unmount clear
    // restores the header; settle completes the cycle.
    await dispatchImmersive({ active: false, source: "designer" });
    settleHeaderTransition(header);
    expect(header.style.maxHeight).toBe("");
    // Navigate within the same mounted shell (layout persists,
    // children swap — the Next.js same-layout route change). The
    // other app's header must render the untouched normal layout:
    // no cap, no transition classes. FR1 carried the cap across.
    act(() => {
      mounted.root.render(
        <WorkspaceShell>
          <main>another app</main>
        </WorkspaceShell>,
      );
    });
    await act(async () => {});
    const navHeader = mobileHeader(container);
    expect(navHeader).toBe(header);
    expect(navHeader.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(navHeader.style.maxHeight).toBe("");
    expect(navHeader.className).not.toContain("transition-[max-height");
    expect(navHeader.className).not.toContain("max-h-");
    expect(navHeader.className).toContain("border-b border-slate-200");
    expect(navHeader.className).toContain("py-3");
    expect(container.textContent).toContain("another app");
  });

  it("FR2: restore racing the engage frame leaves no cap behind", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    // Engage and restore in the same tick — the restore lands
    // before the collapse-flip animation frame runs.
    dispatchImmersiveRaw({ active: true, source: "designer" });
    dispatchImmersiveRaw({ active: false, source: "designer" });
    await flushFrames();
    // The header never collapsed, and the just-committed cap was
    // dropped instead of surviving into settled layout (FR1 kept
    // it: maxHeight stayed at the measured fallback).
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(header.style.maxHeight).toBe("");
    expect(header.className).not.toContain("transition-[max-height");
    expect(header.className).toContain("py-3");
  });

  it("FR2: interrupted transitions end consistent — mid-expand re-engage and mid-collapse restore", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    // Restore, then re-engage BEFORE the expand settles: the cap
    // stays as the animation target and the collapse reverses.
    await dispatchImmersive({ active: false, source: "designer" });
    expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
    expect(header.className).toContain("overflow-hidden");
    await dispatchImmersive({ active: true, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    expect(header.style.maxHeight).toBe("0px");
    // Restore mid-collapse (flip ran, transition in flight), then
    // settle: expanded, cap removed, normal layout.
    await dispatchImmersive({ active: false, source: "designer" });
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
    settleHeaderTransition(header);
    expect(header.style.maxHeight).toBe("");
    expect(header.className).not.toContain("transition-[max-height");
    expect(header.className).not.toContain("overflow-hidden");
    expect(header.className).toContain("py-3");
  });

  // FR3 (transition-settlement ownership): an expansion's
  // completion — its max-height transitionend or the 350ms
  // fallback timer — must never clear the cap a newer pending
  // collapse owns. FR2 left expansion settlement unfenced: during
  // expansion, active:true kept the cap and queued the collapse
  // frame, but the old expansion's settlement could fire first,
  // clearing the cap so the flip rendered the expanded header
  // despite the collapsed state. The race regressions below
  // deliver the stale settlement between collapse intent and the
  // collapse frame (held via a stubbed rAF queue) and fail on FR2.
  const stubAnimationFrames = () => {
    const queue = new Map();
    let nextId = 1;
    const originalRaf = window.requestAnimationFrame;
    const originalCancel = window.cancelAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      const id = nextId++;
      queue.set(id, callback);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      queue.delete(id);
    };
    return {
      pending: () => queue.size,
      flush: () =>
        act(() => {
          const callbacks = [...queue.values()];
          queue.clear();
          callbacks.forEach((callback) => callback(performance.now()));
        }),
      restore: () => {
        window.requestAnimationFrame = originalRaf;
        window.cancelAnimationFrame = originalCancel;
      },
    };
  };

  it("FR3: stale expansion transitionend between collapse intent and frame cannot clear the cap", async () => {
    const frames = stubAnimationFrames();
    try {
      const container = mountShell();
      await act(async () => {});
      const header = mobileHeader(container);
      // Engage and run the collapse frame: collapsed, cap in flight.
      dispatchImmersiveRaw({ active: true, source: "designer" });
      frames.flush();
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      expect(header.style.maxHeight).toBe("0px");
      // Restore: expansion begins (cap is the animation target).
      dispatchImmersiveRaw({ active: false, source: "designer" });
      expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
      expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
      // Re-engage DURING expansion: collapse intent recorded, the
      // collapse frame queued but not yet run.
      dispatchImmersiveRaw({ active: true, source: "designer" });
      expect(frames.pending()).toBe(1);
      // The old expansion's transitionend lands now — after the
      // intent, before the frame. On FR2 this settled the header
      // (cap cleared) and the frame then flipped the collapsed
      // state with no cap: expanded layout despite the collapse.
      settleHeaderTransition(header);
      // The cap survives the stale settlement...
      expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
      // ...and the collapse frame renders the actual collapsed
      // header: cap at 0, collapsed chrome classes.
      frames.flush();
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      expect(header.style.maxHeight).toBe("0px");
      expect(header.className).toContain("invisible");
      expect(header.className).toContain("py-0");
      // A subsequent restore settles normally: expanded, cap
      // removed entirely, normal layout.
      dispatchImmersiveRaw({ active: false, source: "designer" });
      settleHeaderTransition(header);
      expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
      expect(header.style.maxHeight).toBe("");
      expect(header.className).not.toContain("transition-[max-height");
      expect(header.className).toContain("py-3");
    } finally {
      frames.restore();
    }
  });

  it("FR3: stale expansion fallback timer between collapse intent and frame cannot clear the cap", async () => {
    const frames = stubAnimationFrames();
    try {
      const container = mountShell();
      await act(async () => {});
      const header = mobileHeader(container);
      dispatchImmersiveRaw({ active: true, source: "designer" });
      frames.flush();
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      // Restore: expansion begins and arms the 350ms fallback timer.
      dispatchImmersiveRaw({ active: false, source: "designer" });
      expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
      // Re-engage during expansion; hold the collapse frame.
      dispatchImmersiveRaw({ active: true, source: "designer" });
      expect(frames.pending()).toBe(1);
      // Let the fallback timer fire while the frame is still held.
      // On FR2 the timer settled the header here (cap cleared).
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 450));
      });
      // The stale timer completion was inert: cap intact...
      expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
      // ...and the held frame collapses the header for real.
      frames.flush();
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      expect(header.style.maxHeight).toBe("0px");
      // Normal restore afterwards.
      dispatchImmersiveRaw({ active: false, source: "designer" });
      settleHeaderTransition(header);
      expect(header.style.maxHeight).toBe("");
    } finally {
      frames.restore();
    }
  });

  it("FR3: stale expansion completion after the collapse flip cannot resurrect the expanded header", async () => {
    const frames = stubAnimationFrames();
    try {
      const container = mountShell();
      await act(async () => {});
      const header = mobileHeader(container);
      dispatchImmersiveRaw({ active: true, source: "designer" });
      frames.flush();
      dispatchImmersiveRaw({ active: false, source: "designer" }); // expansion
      dispatchImmersiveRaw({ active: true, source: "designer" }); // intent
      frames.flush(); // flip: collapsed
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      expect(header.style.maxHeight).toBe("0px");
      // The superseded expansion's completion arrives late, both
      // as transitionend and via the fallback window passing.
      settleHeaderTransition(header);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 450));
      });
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      expect(header.style.maxHeight).toBe("0px");
      expect(header.className).toContain("invisible");
    } finally {
      frames.restore();
    }
  });

  it("FR3: rapid engage/restore/engage inside one frame window ends consistent", async () => {
    const frames = stubAnimationFrames();
    try {
      const container = mountShell();
      await act(async () => {});
      const header = mobileHeader(container);
      // Engage, restore, re-engage — all before any frame runs.
      dispatchImmersiveRaw({ active: true, source: "designer" });
      dispatchImmersiveRaw({ active: false, source: "designer" });
      dispatchImmersiveRaw({ active: true, source: "designer" });
      // Exactly one collapse frame survives (earlier intents were
      // superseded), header not yet collapsed, cap committed.
      expect(frames.pending()).toBe(1);
      expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
      expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
      frames.flush();
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      expect(header.style.maxHeight).toBe("0px");
      // Restore, re-engage, restore again inside one frame window:
      // ends expanded and settled with no cap, no frame pending.
      dispatchImmersiveRaw({ active: false, source: "designer" });
      dispatchImmersiveRaw({ active: true, source: "designer" });
      dispatchImmersiveRaw({ active: false, source: "designer" });
      expect(frames.pending()).toBe(0);
      expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
      expect(header.style.maxHeight).toBe("");
      expect(header.className).not.toContain("transition-[max-height");
      // And the shell still engages cleanly afterwards.
      dispatchImmersiveRaw({ active: true, source: "designer" });
      frames.flush();
      expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
      expect(header.style.maxHeight).toBe("0px");
    } finally {
      frames.restore();
    }
  });

  it("FR3: a child's bubbled max-height transitionend does not settle the header", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    await dispatchImmersive({ active: true, source: "designer" });
    await dispatchImmersive({ active: false, source: "designer" });
    // Mid-expand: cap is the animation target.
    expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
    // A max-height transitionend bubbling from a header child is
    // not the header expansion's completion — it must not settle
    // (FR2 settled on any bubbled max-height transitionend).
    const appsButton = header.querySelector('button[aria-label="Open workspace navigation"]');
    act(() => {
      const event = new window.Event("transitionend", { bubbles: true });
      Object.defineProperty(event, "propertyName", { value: "max-height" });
      appsButton.dispatchEvent(event);
    });
    expect(header.style.maxHeight).toMatch(/^[1-9]\d*px$/);
    expect(header.className).toContain("overflow-hidden");
    // The header's own completion still settles.
    settleHeaderTransition(header);
    expect(header.style.maxHeight).toBe("");
  });

  it("FR3: unmount with a collapse frame pending cancels it — no flip after unmount", async () => {
    const frames = stubAnimationFrames();
    try {
      const container = mountShell();
      await act(async () => {});
      const header = mobileHeader(container);
      dispatchImmersiveRaw({ active: true, source: "designer" });
      expect(frames.pending()).toBe(1);
      act(() => {
        mounted.root.unmount();
      });
      // Cleanup cancelled the pending frame (and invalidated the
      // generation): flushing is a no-op, header never collapsed.
      expect(frames.pending()).toBe(0);
      frames.flush();
      expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
      mounted.container.remove();
      mounted = null;
    } finally {
      frames.restore();
    }
  });
});
