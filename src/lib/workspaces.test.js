import { describe, expect, it } from "vitest";
import { WORKSPACES, findActiveWorkspace, isWorkspaceActive } from "./workspaces";

describe("WORKSPACES", () => {
  it("lists Marketplace, Rentals, Private Financing, Reservations, Forge, Scheduling, Work Packages, Designer, then Dev, in that order", () => {
    expect(WORKSPACES.map((w) => w.id)).toEqual(["marketplace", "rentals", "private-financing", "reservations", "forge", "scheduling", "work-packages", "designer", "cost", "crm", "doc-overview", "publishing", "timekeeper", "notifications", "health", "dev"]);
  });

  it("points Forge at Financial Position directly, not the applications cards page (Jason, Dec 31 2026)", () => {
    expect(WORKSPACES.find((w) => w.id === "forge").href).toBe("/forge/financial");
  });

  it("is frozen, and gives every workspace an id, name, href, iconName, and description", () => {
    expect(Object.isFrozen(WORKSPACES)).toBe(true);
    for (const workspace of WORKSPACES) {
      expect(workspace.id.length).toBeGreaterThan(0);
      expect(workspace.name.length).toBeGreaterThan(0);
      expect(workspace.href.startsWith("/")).toBe(true);
      expect(workspace.iconName.length).toBeGreaterThan(0);
      expect(workspace.description.length).toBeGreaterThan(0);
    }
  });
});

describe("isWorkspaceActive", () => {
  it("matches Forge on its own root and on ordinary Forge sub-routes", () => {
    const forge = WORKSPACES.find((w) => w.id === "forge");
    expect(isWorkspaceActive("/forge", forge)).toBe(true);
    expect(isWorkspaceActive("/forge/financial", forge)).toBe(true);
    expect(isWorkspaceActive("/forge/property/123", forge)).toBe(true);
  });

  it("does not match Forge on subtrees promoted to their own workspace (rental, private-financing, reservations, developer, scheduling, designer, work-packages)", () => {
    const forge = WORKSPACES.find((w) => w.id === "forge");
    expect(isWorkspaceActive("/forge/rental", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/rental/portal", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/private-financing", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/private-financing/portal", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/reservations", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/developer", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/scheduling", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/scheduling/schedule_project_1", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/designer", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/designer/design_1", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/work", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/work/forge_wp_1", forge)).toBe(false);
    expect(isWorkspaceActive("/forge/work-packages/forge_wp_1/takeoff", forge)).toBe(false);
  });

  it("matches Scheduling on its own root and nested project routes", () => {
    const scheduling = WORKSPACES.find((w) => w.id === "scheduling");
    expect(isWorkspaceActive("/forge/scheduling", scheduling)).toBe(true);
    expect(isWorkspaceActive("/forge/scheduling/schedule_project_1", scheduling)).toBe(true);
    expect(isWorkspaceActive("/forge/scheduling/schedule_project_1/wbs", scheduling)).toBe(true);
    expect(isWorkspaceActive("/forge/financial", scheduling)).toBe(false);
  });

  it("matches Designer on its own root and nested design routes", () => {
    const designer = WORKSPACES.find((w) => w.id === "designer");
    expect(isWorkspaceActive("/forge/designer", designer)).toBe(true);
    expect(isWorkspaceActive("/forge/designer/design_1", designer)).toBe(true);
    expect(isWorkspaceActive("/forge/financial", designer)).toBe(false);
  });

  it("matches Work Packages on its own root, nested package routes, and takeoff routes", () => {
    const workPackages = WORKSPACES.find((w) => w.id === "work-packages");
    expect(isWorkspaceActive("/forge/work", workPackages)).toBe(true);
    expect(isWorkspaceActive("/forge/work/forge_wp_1", workPackages)).toBe(true);
    expect(isWorkspaceActive("/forge/work-packages/forge_wp_1/takeoff", workPackages)).toBe(true);
    expect(isWorkspaceActive("/forge/financial", workPackages)).toBe(false);
  });

  it("returns false for an empty or missing pathname", () => {
    const scheduling = WORKSPACES.find((w) => w.id === "scheduling");
    expect(isWorkspaceActive("", scheduling)).toBe(false);
    expect(isWorkspaceActive(null, scheduling)).toBe(false);
  });
});

describe("findActiveWorkspace", () => {
  it("finds Scheduling for a scheduling route, not Forge", () => {
    expect(findActiveWorkspace("/forge/scheduling/schedule_project_1")?.id).toBe("scheduling");
  });

  it("finds Designer for a designer route, not Forge", () => {
    expect(findActiveWorkspace("/forge/designer/design_1")?.id).toBe("designer");
  });

  it("finds Private Financing and Reservations for their promoted routes, not Forge", () => {
    expect(findActiveWorkspace("/forge/private-financing")?.id).toBe("private-financing");
    expect(findActiveWorkspace("/forge/private-financing/portal")?.id).toBe("private-financing");
    expect(findActiveWorkspace("/forge/reservations")?.id).toBe("reservations");
  });

  it("finds Work Packages for the planner list, a package route, and a takeoff route, not Forge", () => {
    expect(findActiveWorkspace("/forge/work")?.id).toBe("work-packages");
    expect(findActiveWorkspace("/forge/work/forge_wp_1")?.id).toBe("work-packages");
    expect(findActiveWorkspace("/forge/work-packages/forge_wp_1/takeoff")?.id).toBe("work-packages");
  });

  it("finds the Dec 2026 apps for their routes, not Forge (chooser regression: Cost/CRM/Doc/Publishing were rail-only)", () => {
    expect(findActiveWorkspace("/forge/cost")?.id).toBe("cost");
    expect(findActiveWorkspace("/forge/crm")?.id).toBe("crm");
    expect(findActiveWorkspace("/forge/doc-overview")?.id).toBe("doc-overview");
    expect(findActiveWorkspace("/forge/publishing")?.id).toBe("publishing");
    expect(findActiveWorkspace("/forge/timekeeper")?.id).toBe("timekeeper");
    expect(findActiveWorkspace("/forge/notifications")?.id).toBe("notifications");
    const forge = WORKSPACES.find((w) => w.id === "forge");
    for (const route of ["/forge/cost", "/forge/crm", "/forge/doc-overview", "/forge/publishing", "/forge/timekeeper", "/forge/notifications"]) {
      expect(isWorkspaceActive(route, forge)).toBe(false);
    }
  });

  it("finds Health for /forge/health, not Forge (Jason, Dec 31 2026: card back in Choose a workspace)", () => {
    expect(findActiveWorkspace("/forge/health")?.id).toBe("health");
    const forge = WORKSPACES.find((w) => w.id === "forge");
    expect(isWorkspaceActive("/forge/health", forge)).toBe(false);
    expect(WORKSPACES.find((w) => w.id === "health").href).toBe("/forge/health");
  });

  it("finds Forge for an ordinary Forge route", () => {
    expect(findActiveWorkspace("/forge/financial")?.id).toBe("forge");
  });

  it("returns null when nothing matches", () => {
    expect(findActiveWorkspace("/nonexistent")).toBeNull();
  });
});
