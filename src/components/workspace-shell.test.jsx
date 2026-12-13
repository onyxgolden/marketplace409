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
    expect(container.querySelector('a[href="/forge"]')).not.toBeNull();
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
    expect(switcher.querySelector('a[href="/forge"]')).not.toBeNull();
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
  // collapses to zero height so the plan gets the screen. Default
  // off — with no event the header is the expanded header above.
  it("immersive signal collapses the mobile header; clearing it restores", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(header.className).toContain("max-h-40");
    expect(header.className).toContain("py-3");
    act(() => {
      window.dispatchEvent(
        new CustomEvent("forge:immersive-chrome", { detail: { active: true, source: "designer" } }),
      );
    });
    expect(header.getAttribute("data-immersive-collapsed")).toBe("true");
    expect(header.className).toContain("max-h-0");
    expect(header.className).toContain("py-0");
    expect(header.className).toContain("invisible");
    expect(header.className).toContain("pointer-events-none");
    act(() => {
      window.dispatchEvent(
        new CustomEvent("forge:immersive-chrome", { detail: { active: false, source: "designer" } }),
      );
    });
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(header.className).toContain("max-h-40");
    expect(header.className).toContain("py-3");
    // Apps navigation is back in the same header (one-tap restore).
    expect(header.querySelector('button[aria-label="Open workspace navigation"]')).not.toBeNull();
  });

  it("ignores malformed immersive events (stays expanded)", async () => {
    const container = mountShell();
    await act(async () => {});
    const header = mobileHeader(container);
    act(() => {
      window.dispatchEvent(new CustomEvent("forge:immersive-chrome", { detail: {} }));
      window.dispatchEvent(new CustomEvent("forge:immersive-chrome"));
    });
    expect(header.getAttribute("data-immersive-collapsed")).toBeNull();
    expect(header.className).toContain("max-h-40");
  });
});
