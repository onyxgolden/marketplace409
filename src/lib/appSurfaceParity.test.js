import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APP_SURFACE_DECLARATIONS, INTERNAL_ROUTES } from "./appSurfaces.js";
import { checkAppSurfaceParity, extractShellFacts } from "./appSurfaceParity.js";
import { WORKSPACES } from "./workspaces.js";
import { FORGE_APPLICATIONS } from "@/components/forge/ForgeApplicationRail.jsx";

// Row 180 wiring-parity contract. Expectations come from the
// applicability declaration; evidence is independent: route
// inventory from disk, actual chooser/rail registries, shell source.
// Structural claim only -- live 360px/S26 reachability stays with
// the live-check procedure.
function routeInventory() {
  const forgeDir = path.join(process.cwd(), "src/app/forge");
  const hrefs = ["/forge", "/market"];
  for (const entry of readdirSync(forgeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const hasPage = ["page.js", "page.jsx", "page.tsx"]
      .some((f) => existsSync(path.join(forgeDir, entry.name, f)));
    if (hasPage) hrefs.push(`/forge/${entry.name}`);
    else {
      // Nested route groups (e.g. platform/external-accounts, the gated
      // rail entry added Dec 31 2026) are real destinations too.
      for (const sub of readdirSync(path.join(forgeDir, entry.name), { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const subHasPage = ["page.js", "page.jsx", "page.tsx"]
          .some((f) => existsSync(path.join(forgeDir, entry.name, sub.name, f)));
        if (subHasPage) hrefs.push(`/forge/${entry.name}/${sub.name}`);
      }
    }
  }
  return hrefs;
}

function shellSources() {
  return {
    workspaceShellSource: readFileSync(
      path.join(process.cwd(), "src/components/workspace-shell.jsx"), "utf8"),
    forgeRailSource: readFileSync(
      path.join(process.cwd(), "src/components/forge/ForgeApplicationRail.jsx"), "utf8"),
  };
}

function shellFacts(overrides = {}) {
  return extractShellFacts({ ...shellSources(), ...overrides });
}

function liveInputs(overrides = {}) {
  return {
    declarations: APP_SURFACE_DECLARATIONS,
    internalRoutes: INTERNAL_ROUTES,
    routeHrefs: routeInventory(),
    chooserHrefs: WORKSPACES.map((w) => w.href),
    chooserEntries: WORKSPACES.map((w) => ({ id: w.id, href: w.href })),
    railHrefs: FORGE_APPLICATIONS.map((a) => a.href),
    shell: shellFacts(),
    ...overrides,
  };
}

describe("app-surface parity (row 180)", () => {
  it("current surface set has wiring parity", () => {
    expect(checkAppSurfaceParity(liveInputs())).toEqual([]);
  });

  it("pre-#921 omission fails: Cost/CRM/Doc/Publishing rail-only, no chooser tile", () => {
    const omitted = ["/forge/cost", "/forge/crm", "/forge/doc-overview", "/forge/publishing"];
    const violations = checkAppSurfaceParity(liveInputs({
      chooserHrefs: WORKSPACES.map((w) => w.href).filter((h) => !omitted.includes(h)),
    }));
    for (const href of omitted) {
      expect(violations.some((v) => v.includes("chooser") && v.includes(href))).toBe(true);
    }
  });

  it("pre-#924 omission fails: Notifications missing chooser tile", () => {
    const violations = checkAppSurfaceParity(liveInputs({
      chooserHrefs: WORKSPACES.map((w) => w.href).filter((h) => h !== "/forge/notifications"),
    }));
    expect(violations.some((v) => v.includes("notifications"))).toBe(true);
  });

  it("rail-only and chooser-only drift fail", () => {
    expect(checkAppSurfaceParity(liveInputs({
      railHrefs: [...FORGE_APPLICATIONS.map((a) => a.href), "/forge/secret-app"],
    })).some((v) => v.includes("secret-app"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      chooserHrefs: [...WORKSPACES.map((w) => w.href), "/forge/secret-app"],
    })).some((v) => v.includes("secret-app"))).toBe(true);
  });

  it("route with neither declaration fails; internal destination passes", () => {
    const violations = checkAppSurfaceParity(liveInputs({
      routeHrefs: [...routeInventory(), "/forge/brand-new-app"],
    }));
    expect(violations.some((v) => v.includes("brand-new-app"))).toBe(true);
    // /forge/health is a declared app since Dec 31 2026 (Jason: card
    // back in Choose a workspace), membership-gated -- not internal.
    expect(INTERNAL_ROUTES.some((r) => r.href === "/forge/health")).toBe(false);
    const health = APP_SURFACE_DECLARATIONS.find((d) => d.id === "health");
    expect(health).toMatchObject({ href: "/forge/health", rail: "forge", gate: "health-member" });
  });

  it("missing rail entry, buried phone All-apps, scroll dead-end, undeclared gate fail", () => {
    expect(checkAppSurfaceParity(liveInputs({
      railHrefs: FORGE_APPLICATIONS.map((a) => a.href).filter((h) => h !== "/forge/crm"),
    })).some((v) => v.includes("crm") && v.includes("rail"))).toBe(true);
    const facts = shellFacts();
    expect(checkAppSurfaceParity(liveInputs({
      shell: { ...facts, workspace: { ...facts.workspace, phoneToggleVisible: false } },
    })).some((v) => v.includes("#915"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      shell: { ...facts, forgeRail: { ...facts.forgeRail, drawerScrollable: false } },
    })).some((v) => v.includes("#922"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      declarations: APP_SURFACE_DECLARATIONS.map((d) =>
        d.id === "cost" ? { ...d, gate: undefined } : d),
    })).some((v) => v.includes("gate state unknown"))).toBe(true);
  });

  it("removing Forge rail All-apps links fails parity", () => {
    const facts = shellFacts();
    for (const control of ["desktopAllApps", "phoneHeaderAllApps", "drawerAllApps"]) {
      const violations = checkAppSurfaceParity(liveInputs({
        shell: { ...facts, forgeRail: { ...facts.forgeRail, [control]: false } },
      }));
      expect(violations.some((v) => v.includes("Forge rail") && v.includes("All-apps"))).toBe(true);
    }
    expect(facts.forgeRail.desktopAllApps).toBe(true);
    expect(facts.forgeRail.phoneHeaderAllApps).toBe(true);
    expect(facts.forgeRail.drawerAllApps).toBe(true);
    expect(facts.workspace.desktopAllApps).toBe(true);
    expect(facts.workspace.drawerAllApps).toBe(true);
  });

  // Third round (ChatGPT/Claude Dec 30): evidence must come from each
  // shell's actual controls. Mutating the real source of one shell
  // must fail parity even though the other shell is untouched, and an
  // inert/comment occurrence of the old href must not substitute.
  it("negative source mutations on both shells fail parity", () => {
    const { workspaceShellSource, forgeRailSource } = shellSources();
    // CRLF-tolerant: stock Windows checkout (core.autocrlf=true)
    // smudges these sources to CRLF (Claude review Dec 30).
    const scrollMutant = (src) => src.replace(
      /data-testid="mobile-nav-scroll"\r?\n(\s*)className="min-h-0 flex-1 overflow-y-auto/,
      'data-testid="mobile-nav-scroll"\n$1className="min-h-0 flex-1');
    expect(scrollMutant(forgeRailSource)).not.toBe(forgeRailSource);
    expect(scrollMutant(workspaceShellSource)).not.toBe(workspaceShellSource);
    // CRLF-smudged sources: parity still passes, mutant still bites.
    const crlf = (src) => src.replace(/\r?\n/g, "\r\n");
    expect(checkAppSurfaceParity(liveInputs({
      shell: shellFacts({
        workspaceShellSource: crlf(workspaceShellSource),
        forgeRailSource: crlf(forgeRailSource),
      }),
    }))).toEqual([]);
    expect(scrollMutant(crlf(forgeRailSource))).not.toBe(crlf(forgeRailSource));
    let violations = checkAppSurfaceParity(liveInputs({
      shell: shellFacts({ forgeRailSource: scrollMutant(forgeRailSource) }),
    }));
    expect(violations.some((v) => v.includes("Forge rail") && v.includes("#922"))).toBe(true);
    violations = checkAppSurfaceParity(liveInputs({
      shell: shellFacts({ workspaceShellSource: scrollMutant(workspaceShellSource) }),
    }));
    expect(violations.some((v) => v.includes("workspace shell") && v.includes("#922"))).toBe(true);

    // Each Forge All-apps control, mutated one at a time (nth real
    // occurrence), with an inert comment carrying the old href.
    for (let n = 0; n < 3; n += 1) {
      let seen = -1;
      const mutant = forgeRailSource.replace(/href="\/\?chooseWorkspace=1"/g, (m) => {
        seen += 1;
        return seen === n ? 'href="/forge"' : m;
      }) + '\n{/* href="/?chooseWorkspace=1" inert comment */}\n';
      const v = checkAppSurfaceParity(liveInputs({
        shell: shellFacts({ forgeRailSource: mutant }),
      }));
      expect(v.some((x) => x.includes("Forge rail") && x.includes("All-apps"))).toBe(true);
    }
    // Workspace desktop + drawer All-apps, one at a time.
    for (let n = 0; n < 2; n += 1) {
      let seen = -1;
      const mutant = workspaceShellSource.replace(/href="\/\?chooseWorkspace=1"/g, (m) => {
        seen += 1;
        return seen === n ? 'href="/"' : m;
      }) + '\n{/* href="/?chooseWorkspace=1" inert comment */}\n';
      const v = checkAppSurfaceParity(liveInputs({
        shell: shellFacts({ workspaceShellSource: mutant }),
      }));
      expect(v.some((x) => x.includes("workspace shell") && x.includes("All-apps"))).toBe(true);
    }
    // Phone toggles buried/renamed on each shell.
    violations = checkAppSurfaceParity(liveInputs({
      shell: shellFacts({
        forgeRailSource: forgeRailSource.replace(
          'aria-label="Open Forge navigation"', 'aria-label="Menu"'),
      }),
    }));
    expect(violations.some((v) => v.includes("Forge rail") && v.includes("#915"))).toBe(true);
    violations = checkAppSurfaceParity(liveInputs({
      shell: shellFacts({
        workspaceShellSource: workspaceShellSource.replace(
          'aria-label="Open workspace navigation"', 'aria-label="Menu"'),
      }),
    }));
    expect(violations.some((v) => v.includes("workspace shell") && v.includes("#915"))).toBe(true);
  });

  it("unknown gate, duplicate href, swapped chooser target fail", () => {
    expect(checkAppSurfaceParity(liveInputs({
      declarations: APP_SURFACE_DECLARATIONS.map((d) =>
        d.id === "cost" ? { ...d, gate: "UNKNOWN" } : d),
    })).some((v) => v.includes("gate state unknown"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      chooserHrefs: [...WORKSPACES.map((w) => w.href), "/forge/crm"],
    })).some((v) => v.includes("duplicate chooser"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      chooserEntries: WORKSPACES.map((w) =>
        w.id === "crm" ? { id: w.id, href: "/forge/cost" } : { id: w.id, href: w.href }),
    })).some((v) => v.includes("swapped target"))).toBe(true);
  });

  it("health-member Health is declared, not required for everybody", () => {
    const shell = readFileSync(
      path.join(process.cwd(), "src/components/workspace-shell.jsx"), "utf8");
    // Role-appropriate rendering stays: Health filtered unless member.
    expect(shell).toContain('workspace.href !== "/forge/health"');
    const chooser = readFileSync(
      path.join(process.cwd(), "src/app/page.jsx"), "utf8");
    expect(chooser).toContain('workspace.id !== "health" || isHealthMember');
  });

  it("programmer-only Dev is declared, not required for everybody", () => {
    const dev = APP_SURFACE_DECLARATIONS.find((d) => d.id === "dev");
    expect(dev.gate).toBe("programmer-only");
    const shell = readFileSync(
      path.join(process.cwd(), "src/components/workspace-shell.jsx"), "utf8");
    // Role-appropriate rendering stays: Dev filtered unless programmer.
    expect(shell).toContain('workspace.href !== "/forge/developer"');
  });
});
