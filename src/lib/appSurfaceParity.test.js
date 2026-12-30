import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APP_SURFACE_DECLARATIONS, INTERNAL_ROUTES } from "./appSurfaces.js";
import { checkAppSurfaceParity } from "./appSurfaceParity.js";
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
  }
  return hrefs;
}

function shellFacts() {
  const source = readFileSync(
    path.join(process.cwd(), "src/components/workspace-shell.jsx"), "utf8");
  const railSource = readFileSync(
    path.join(process.cwd(), "src/components/forge/ForgeApplicationRail.jsx"), "utf8");
  return {
    allAppsHref: source.includes('href="/?chooseWorkspace=1"')
      ? "/?chooseWorkspace=1" : null,
    railAllAppsCount: (railSource.match(/href="\/\?chooseWorkspace=1"/g) || []).length,
    // #915: always-visible phone Apps button in the header.
    // Tied to the actual button: label + onClick toggle in one element.
    phoneAllAppsVisible: /aria-label="Open workspace navigation"[\s\S]{0,200}onClick=\{\(\) => setMobileOpen/.test(source),
    // #922: drawer nav scrolls instead of dead-ending.
    drawerScrollable: /data-testid="mobile-nav-scroll"\s+className="[^"]*overflow-y-auto/.test(source),
  };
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
    // /forge/health is declared internal in the live set (parity above).
    expect(INTERNAL_ROUTES.some((r) => r.href === "/forge/health")).toBe(true);
  });

  it("missing rail entry, buried phone All-apps, scroll dead-end, undeclared gate fail", () => {
    expect(checkAppSurfaceParity(liveInputs({
      railHrefs: FORGE_APPLICATIONS.map((a) => a.href).filter((h) => h !== "/forge/crm"),
    })).some((v) => v.includes("crm") && v.includes("rail"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      shell: { ...shellFacts(), phoneAllAppsVisible: false },
    })).some((v) => v.includes("#915"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      shell: { ...shellFacts(), drawerScrollable: false },
    })).some((v) => v.includes("#922"))).toBe(true);
    expect(checkAppSurfaceParity(liveInputs({
      declarations: APP_SURFACE_DECLARATIONS.map((d) =>
        d.id === "cost" ? { ...d, gate: undefined } : d),
    })).some((v) => v.includes("gate state unknown"))).toBe(true);
  });

  it("removing Forge rail All-apps links fails parity", () => {
    for (const count of [0, 1, 2]) {
      const violations = checkAppSurfaceParity(liveInputs({
        shell: { ...shellFacts(), railAllAppsCount: count },
      }));
      expect(violations.some((v) => v.includes("Forge rail All-apps"))).toBe(true);
    }
    expect(shellFacts().railAllAppsCount).toBeGreaterThanOrEqual(3);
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

  it("programmer-only Dev is declared, not required for everybody", () => {
    const dev = APP_SURFACE_DECLARATIONS.find((d) => d.id === "dev");
    expect(dev.gate).toBe("programmer-only");
    const shell = readFileSync(
      path.join(process.cwd(), "src/components/workspace-shell.jsx"), "utf8");
    // Role-appropriate rendering stays: Dev filtered unless programmer.
    expect(shell).toContain('workspace.href !== "/forge/developer"');
  });
});
