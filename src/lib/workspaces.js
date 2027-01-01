// Single source of truth for the top-level FORGE/409 Marketplace workspaces.
// Kept free of React/Next imports so it is safe to use from both server
// and client components without crossing any serialization boundary.
export const WORKSPACES = Object.freeze([
  Object.freeze({
    id: "marketplace",
    name: "Marketplace",
    href: "/market",
    iconName: "Store",
    description: "Buy, sell, and browse local listings.",
  }),
  Object.freeze({
    id: "rentals",
    name: "Rentals",
    href: "/forge/rental",
    iconName: "Building2",
    description: "FORGE Rental Manager — leases, payments, tenants.",
  }),
  Object.freeze({
    id: "private-financing",
    name: "Private Financing",
    href: "/forge/private-financing",
    iconName: "Landmark",
    description: "Private lending — borrower accounts, payments, and messages.",
  }),
  Object.freeze({
    id: "reservations",
    name: "Reservations",
    href: "/forge/reservations",
    iconName: "Tent",
    description: "RV & cabin reservations — inventory, rate plans, and bookings.",
  }),
  Object.freeze({
    id: "forge",
    name: "Forge",
    // Jason, Dec 31 2026: clicking Forge opens Financial Position directly,
    // not the Forge applications cards page (a duplicate of Choose a
    // workspace). Other Forge apps stay reachable via Applications/All apps.
    href: "/forge/financial",
    iconName: "Hammer",
    description: "Financial operations, properties, and connections.",
  }),
  Object.freeze({
    id: "scheduling",
    name: "Scheduling",
    href: "/forge/scheduling",
    iconName: "GanttChart",
    description: "Gantt chart wall-boards, calendars, and project templates.",
  }),
  Object.freeze({
    id: "work-packages",
    name: "Work Packages",
    href: "/forge/work",
    iconName: "ClipboardList",
    description: "Work package planner — drawings, steps, manpower, and IFA-to-IFC review.",
  }),
  Object.freeze({
    id: "designer",
    name: "Designer",
    href: "/forge/designer",
    iconName: "DraftingCompass",
    description: "Room and layout designer — 2D floor plans with 3D preview.",
  }),
  // Dec 2026 apps: merged + live by direct URL, but originally added only
  // to ForgeApplicationRail's internal list -- never here -- so the
  // choose-workspace picker (and every WorkspaceLinks switcher) could not
  // show them (Jason, Dec 27 S26). Every new app ships in BOTH lists.
  Object.freeze({
    id: "cost",
    name: "Cost Tracking",
    href: "/forge/cost",
    iconName: "Calculator",
    description: "Job cost codes, commitments, variance and EAC.",
  }),
  Object.freeze({
    id: "crm",
    name: "CRM",
    href: "/forge/crm",
    iconName: "Users",
    description: "Contacts, companies, deals pipeline, and follow-ups.",
  }),
  Object.freeze({
    id: "doc-overview",
    name: "Doc-to-Overview",
    href: "/forge/doc-overview",
    iconName: "FileSearch",
    description: "Turn documents into a plain-words overview.",
  }),
  Object.freeze({
    id: "publishing",
    name: "Publishing",
    href: "/forge/publishing",
    iconName: "Newspaper",
    description: "Posts, pages, members, and newsletter.",
  }),
  Object.freeze({
    id: "timekeeper",
    name: "Timekeeper",
    href: "/forge/timekeeper",
    iconName: "Clock",
    description: "Turnaround crew sheets, per diem, OT and ADP export.",
  }),
  Object.freeze({
    id: "notifications",
    name: "Notifications",
    href: "/forge/notifications",
    iconName: "Bell",
    description: "Inbox, subscribers, preferences, and delivery log.",
  }),
  // Private household Health (Jason, Dec 31 2026: card back in Choose a
  // workspace). Registry entry only -- visibility is membership-gated
  // everywhere it renders (chooser filters on health-workspace
  // membership, WorkspaceLinks on showHealth, rail on isHealthMember),
  // fail closed like Dev. Records stay behind /forge/health RLS.
  Object.freeze({
    id: "health",
    name: "Health",
    href: "/forge/health",
    iconName: "HeartPulse",
    description: "Private household health records — conditions, medications, and labs.",
  }),
  Object.freeze({
    id: "dev",
    name: "Dev",
    href: "/forge/developer",
    iconName: "Code2",
    description: "Programmer tools and engineering controls.",
  }),
]);

// Subtrees promoted out of Forge's own ForgeApplicationRail into their own
// sibling workspace (see that file's PROMOTED_PREFIXES) -- "Forge" must not
// read as active on any of these even though they share the /forge/* URL
// prefix, or the wrong tile would highlight.
const PROMOTED_OUT_OF_FORGE = ["/forge/rental", "/forge/developer", "/forge/scheduling", "/forge/designer", "/forge/private-financing", "/forge/reservations", "/forge/work", "/forge/work-packages", "/forge/cost", "/forge/crm", "/forge/doc-overview", "/forge/publishing", "/forge/timekeeper", "/forge/notifications", "/forge/health"];

export function isWorkspaceActive(pathname, workspace) {
  if (!pathname) return false;

  if (workspace.id === "forge") {
    if (pathname === "/forge") return true;
    return (
      pathname.startsWith("/forge/") &&
      !PROMOTED_OUT_OF_FORGE.some(
        (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
      )
    );
  }

  if (workspace.id === "work-packages") {
    // The planner's list and detail pages live under /forge/work, but takeoff
    // pages live under /forge/work-packages/[packageId]/takeoff -- both belong
    // to this workspace, so the tile highlights on either prefix.
    return (
      pathname === workspace.href ||
      pathname.startsWith(`${workspace.href}/`) ||
      pathname === "/forge/work-packages" ||
      pathname.startsWith("/forge/work-packages/")
    );
  }

  return pathname === workspace.href || pathname.startsWith(`${workspace.href}/`);
}

export function findActiveWorkspace(pathname) {
  return WORKSPACES.find((workspace) => isWorkspaceActive(pathname, workspace)) ?? null;
}
