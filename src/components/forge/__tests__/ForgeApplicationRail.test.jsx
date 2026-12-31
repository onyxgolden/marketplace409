import {
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  renderToStaticMarkup,
} from "react-dom/server";

vi.mock(
  "next/navigation",
  () => ({
    usePathname: () =>
      "/forge/property",
  }),
);

import ThemeProvider from "@/components/theme/ThemeProvider";

import ForgeApplicationRail, {
  FORGE_APPLICATIONS,
  isForgeApplicationActive,
  isPromotedSubtree,
} from "../ForgeApplicationRail.jsx";

describe(
  "ForgeApplicationRail",
  () => {
    it(
      "defines the shared application destinations",
      () => {
        expect(
          FORGE_APPLICATIONS.map(
            ({ label }) =>
              label,
          ),
        ).toEqual([
          "Financial Position",
          "Inbox",
          "Budget",
          "Property",
          "Health",
          "External Accounts",
          "Work Packages",
          "Cost Tracking",
          "CRM",
          "Doc-to-Overview",
          "Publishing",
          "Timekeeper",
          "Notifications",
          "Connections",
          "Results",
          "Import",
          "Members",
          "Capture",
          "Call Shield",
          "Charts",
        ]);

        expect(
          Object.isFrozen(
            FORGE_APPLICATIONS,
          ),
        ).toBe(true);
      },
    );

    it(
      "keeps Notifications inside the Forge rail (no own layout, so not a promoted subtree)",
      () => {
        // Like Cost/CRM/Doc-to-Overview/Publishing/Timekeeper, Notifications
        // has no nested WorkspaceShell layout: PROMOTED_PREFIXES would strip
        // the rail, All-apps back button, and account menu from its page.
        expect(isPromotedSubtree("/forge/notifications")).toBe(false);
        const entry = FORGE_APPLICATIONS.find(
          (application) => application.href === "/forge/notifications",
        );
        expect(entry?.label).toBe("Notifications");
        expect(
          isForgeApplicationActive("/forge/notifications", entry),
        ).toBe(true);
      },
    );

    it(
      "resolves exact and nested active routes",
      () => {
        const byHref = (href) =>
          FORGE_APPLICATIONS.find((application) => application.href === href);

        // Jason, Dec 31 2026: Forge opens Financial Position directly --
        // the first rail entry is that destination, not the cards page.
        expect(FORGE_APPLICATIONS[0].href).toBe("/forge/financial");
        expect(FORGE_APPLICATIONS[0].label).toBe("Financial Position");
        expect(
          FORGE_APPLICATIONS.some((a) => a.href === "/forge"),
        ).toBe(false);
        expect(
          isForgeApplicationActive(
            "/forge/financial",
            FORGE_APPLICATIONS[0],
          ),
        ).toBe(true);

        expect(
          isForgeApplicationActive(
            "/forge/inbox",
            byHref("/forge/inbox"),
          ),
        ).toBe(true);

        expect(
          isForgeApplicationActive(
            "/forge/financial/report",
            byHref("/forge/financial"),
          ),
        ).toBe(true);

        expect(
          isForgeApplicationActive(
            "/forge/property",
            byHref("/forge/financial"),
          ),
        ).toBe(false);

        expect(
          isForgeApplicationActive(
            "/forge/import/review",
            byHref("/forge/import"),
          ),
        ).toBe(true);

        expect(
          isForgeApplicationActive(
            "/forge/workspace",
            byHref("/forge/workspace"),
          ),
        ).toBe(true);
      },
    );

    it(
      "keeps the Work Packages entry (D2) in the frozen destination list",
      () => {
        const entry = FORGE_APPLICATIONS.find(
          (application) => application.href === "/forge/work",
        );

        expect(entry).toBeDefined();
        expect(entry.label).toBe("Work Packages");
        expect(entry.shortLabel).toBe("WP");

        // Navigation keys must stay unique or rail rendering/active state
        // would collide between two entries.
        const hrefs = FORGE_APPLICATIONS.map((application) => application.href);
        expect(new Set(hrefs).size).toBe(hrefs.length);
      },
    );

    it(
      "activates Work Packages for its list, create, and detail routes only",
      () => {
        const byHref = (href) =>
          FORGE_APPLICATIONS.find((application) => application.href === href);
        const work = byHref("/forge/work");

        expect(isForgeApplicationActive("/forge/work", work)).toBe(true);
        expect(isForgeApplicationActive("/forge/work/new", work)).toBe(true);
        expect(
          isForgeApplicationActive("/forge/work/forge_wp_1", work),
        ).toBe(true);
        expect(isForgeApplicationActive("/forge", work)).toBe(false);
        expect(isForgeApplicationActive("/forge/workspaces", work)).toBe(false);
        expect(
          isForgeApplicationActive("/forge/financial", byHref("/forge/financial")),
        ).toBe(true);
      },
    );

    it(
      "renders the Work Packages link, not active, in the collapsed rail",
      () => {
        const markup =
          renderToStaticMarkup(
            <ThemeProvider>
              <ForgeApplicationRail>
                <main>
                  Property workspace
                </main>
              </ForgeApplicationRail>
            </ThemeProvider>,
          );

        // Collapsed rail: the link is announced by aria-label and mirrors the
        // visible label in its tooltip; it must not be the active page (the
        // mocked route is /forge/property).
        expect(markup).toContain('href="/forge/work"');
        expect(markup).toContain('aria-label="Work Packages"');
        const workLink = markup.match(/<a[^>]*href="\/forge\/work"[^>]*>/);
        expect(workLink).not.toBeNull();
        expect(workLink[0]).not.toContain("aria-current");
      },
    );

    it(
      "wraps one route surface with desktop and mobile navigation",
      () => {
        const markup =
          renderToStaticMarkup(
            <ThemeProvider>
              <ForgeApplicationRail>
                <main>
                  Property workspace
                </main>
              </ForgeApplicationRail>
            </ThemeProvider>,
          );

        expect(markup).toContain(
          "data-forge-route-shell",
        );
        expect(markup).toContain(
          "data-forge-application-rail",
        );
        expect(markup).toContain(
          "data-forge-route-content",
        );
        expect(markup).toContain(
          "Property workspace",
        );
        expect(markup).toContain(
          'aria-label="Forge applications"',
        );
        expect(markup).toContain(
          'aria-current="page"',
        );
        expect(markup).toContain(
          'data-expanded="false"',
        );
        // Live-check Dec 27: expanded sticky h-screen aside had
        // overflow visible, so entries below the fold were unreachable.
        expect(markup).toContain(
          "overflow-y-auto overscroll-contain",
        );
        expect(markup).toContain(
          "Open Forge navigation",
        );
      },
    );

    it(
      "offers a one-click way back to the outer workspace picker from deep inside Forge",
      () => {
        const markup =
          renderToStaticMarkup(
            <ThemeProvider>
              <ForgeApplicationRail>
                <main>
                  Property workspace
                </main>
              </ForgeApplicationRail>
            </ThemeProvider>,
          );

        expect(markup).toContain(
          "All apps",
        );
        // "All apps" links to /?chooseWorkspace=1, not plain "/" -- the hub page redirects a
        // fresh "/" visit straight to a saved favorite workspace, so "All apps" must opt out of
        // that redirect explicitly or it would just send you right back where you came from.
        expect(
          markup.match(/href="\/\?chooseWorkspace=1"/g),
        ).not.toBeNull();
      },
    );

    it(
      "shows All apps in the phone header without opening the drawer (new apps: Cost/CRM/Doc-to-Overview/Publishing/Notifications)",
      () => {
        const markup =
          renderToStaticMarkup(
            <ThemeProvider>
              <ForgeApplicationRail>
                <main>
                  Cost workspace
                </main>
              </ForgeApplicationRail>
            </ThemeProvider>,
          );

        // Static markup renders the desktop rail + phone header; the phone
        // drawer is closed and absent. Two chooseWorkspace links therefore
        // prove one lives in the always-visible phone header, not only
        // buried two taps deep in the drawer (Jason, Dec 26).
        const links =
          markup.match(/<a[^>]*href="\/\?chooseWorkspace=1"[^>]*>/g) ?? [];
        expect(links.length).toBeGreaterThanOrEqual(2);
        // Phone header button is a 44px touch target with a plain label.
        expect(
          links.some((link) => link.includes("min-h-11")),
        ).toBe(true);
        expect(markup).toContain("All apps");
      },
    );

    it(
      "hides the Dev link by default: the developer page 404s for non-programmers",
      () => {
        const markup =
          renderToStaticMarkup(
            <ThemeProvider>
              <ForgeApplicationRail>
                <main>
                  Property workspace
                </main>
              </ForgeApplicationRail>
            </ThemeProvider>,
          );

        // Fail closed: no isProgrammer prop means the Dev tile is not
        // advertised at all — a non-programmer (including the owner) must
        // never see a link to /forge/developer, which 404s for them.
        expect(markup).not.toContain('href="/forge/developer"');
        // Every other promoted workspace is untouched.
        expect(markup).toContain('href="/forge/rental"');
        expect(markup).toContain('href="/forge/scheduling"');
        expect(markup).toContain('href="/forge/designer"');
        // Forge tile opens Financial Position directly (Jason, Dec 31 2026).
        expect(markup).toContain('href="/forge/financial"');
        expect(markup).not.toContain('href="/forge"');
      },
    );

    it(
      "shows the Dev link to an authorized programmer",
      () => {
        const markup =
          renderToStaticMarkup(
            <ThemeProvider>
              <ForgeApplicationRail isProgrammer>
                <main>
                  Property workspace
                </main>
              </ForgeApplicationRail>
            </ThemeProvider>,
          );

        expect(markup).toContain('href="/forge/developer"');
        expect(markup).toContain('aria-label="Dev"');
      },
    );

    it(
      "renders a compact, accessible theme menu button in the persistent nav",
      () => {
        const markup =
          renderToStaticMarkup(
            <ThemeProvider>
              <ForgeApplicationRail>
                <main>
                  Property workspace
                </main>
              </ForgeApplicationRail>
            </ThemeProvider>,
          );

        expect(markup).toContain(
          'aria-haspopup="menu"',
        );
        expect(markup).toContain(
          'aria-expanded="false"',
        );
        expect(markup).toContain(
          "Theme: System",
        );
      },
    );
  },
);

describe("ForgeApplicationRail gated entries", () => {
  const render = (props) => renderToStaticMarkup(
    <ThemeProvider><ForgeApplicationRail {...props}><main>x</main></ForgeApplicationRail></ThemeProvider>);
  it("hides Health and External Accounts by default (fail closed)", () => {
    const markup = render({});
    expect(markup).not.toContain('href="/forge/health"');
    expect(markup).not.toContain('href="/forge/platform/external-accounts"');
  });
  it("shows Health to health members and External Accounts to owner/co-owner", () => {
    const markup = render({ isHealthMember: true, isOwnerOrCoOwner: true });
    expect(markup).toContain('href="/forge/health"');
    expect(markup).toContain('href="/forge/platform/external-accounts"');
  });
});
