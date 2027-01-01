// App-surface applicability declaration (proposal row 180, ratified
// Dec 30, 2026). This is the EXPECTATION source for the parity test:
// every shipped FORGE app declares the surfaces it must be reachable
// on. It is deliberately NOT derived from WORKSPACES or
// FORGE_APPLICATIONS -- a test enumerating from either list cannot
// catch that list's own omission (the pre-#921/#924 bug shape).
// Independent coverage comes from the route inventory on disk plus
// the actual chooser/rail registries, cross-checked in
// appSurfaceParity.test.js. Claim scope: wiring parity (structural),
// not browser reachability; live 360px/S26 checks remain the
// reachability proof.
//
// gate: "live" = shipped to its role; "programmer-only" = must NOT
// render for non-programmers; "health-member" = must NOT render for
// non-members of the private health workspace (access never weakened
// by this test).
// rail: "forge" = ForgeApplicationRail entry required;
//       "promoted" = own layout/workspace-shell supplies navigation;
//       "shell" = workspace-shell nav entry (Marketplace).
export const APP_SURFACE_DECLARATIONS = Object.freeze([
  { id: "marketplace", href: "/market", rail: "shell", gate: "live" },
  { id: "rentals", href: "/forge/rental", rail: "promoted", gate: "live" },
  { id: "private-financing", href: "/forge/private-financing", rail: "promoted", gate: "live" },
  { id: "reservations", href: "/forge/reservations", rail: "promoted", gate: "live" },
  // Jason, Dec 31 2026: Forge opens Financial Position directly.
  { id: "forge", href: "/forge/financial", rail: "forge", gate: "live" },
  { id: "scheduling", href: "/forge/scheduling", rail: "promoted", gate: "live" },
  { id: "work-packages", href: "/forge/work", rail: "forge", gate: "live" },
  { id: "designer", href: "/forge/designer", rail: "promoted", gate: "live" },
  { id: "cost", href: "/forge/cost", rail: "forge", gate: "live" },
  { id: "crm", href: "/forge/crm", rail: "forge", gate: "live" },
  { id: "doc-overview", href: "/forge/doc-overview", rail: "forge", gate: "live" },
  { id: "publishing", href: "/forge/publishing", rail: "forge", gate: "live" },
  { id: "timekeeper", href: "/forge/timekeeper", rail: "forge", gate: "live" },
  { id: "notifications", href: "/forge/notifications", rail: "forge", gate: "live" },
  { id: "health", href: "/forge/health", rail: "forge", gate: "health-member" },
  { id: "dev", href: "/forge/developer", rail: "promoted", gate: "programmer-only" },
].map((entry) => Object.freeze({
  ...entry, chooser: true, phoneAllApps: true, backToAllApps: true,
})));

// Legitimate internal destinations: real routes that are not apps and
// need no chooser tile. Each carries a reason; an undeclared route
// fails parity (route-with-neither), so adding a route forces a
// declaration decision here.
export const INTERNAL_ROUTES = Object.freeze([
  { href: "/forge/inbox", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge", reason: "redirects to Financial Position (Jason, Dec 31 2026)" },
  { href: "/forge/budget", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/property", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/connections", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/results", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/import", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/workspace", reason: "Forge members, internal (rail)" },
  { href: "/forge/capture", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/call-shield", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/charts", reason: "Forge internal sub-navigation (rail)" },
  { href: "/forge/download", reason: "utility download route, no app surface" },
  { href: "/forge/platform/external-accounts", reason: "owner/co-owner register, gated rail entry (Jason, Dec 31 2026)" },
  { href: "/forge/platform/trials", reason: "platform trials utility, no app surface" },
  { href: "/forge/accounts/add", reason: "nested account-add flow, no app surface" },
  { href: "/forge/work-packages/[packageId]", reason: "nested work-package detail (takeoff), promoted workspace" },
].map((entry) => Object.freeze(entry)));
