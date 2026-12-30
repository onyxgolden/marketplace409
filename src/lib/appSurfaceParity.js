// App-surface parity checker (row 180). Pure function over declared
// expectations vs independent evidence: route inventory hrefs,
// chooser (WORKSPACES) hrefs, rail (FORGE_APPLICATIONS) hrefs, and
// shell facts (All-apps back link, phone All-apps visibility, drawer
// scrollability). Returns violation strings; empty = wiring parity.
// Honest gate semantics: undeclared gate = violation (unproved);
// this checker never lifts a gate and never requires a
// programmer-only app to render for everybody.
export function checkAppSurfaceParity({
  declarations, internalRoutes, routeHrefs, chooserHrefs, railHrefs, shell, chooserEntries,
}) {
  const violations = [];
  const routes = new Set(routeHrefs);
  const chooser = new Set(chooserHrefs);
  const rail = new Set(railHrefs);
  const declaredHrefs = new Set();

  for (const app of declarations) {
    if (declaredHrefs.has(app.href)) {
      violations.push(`duplicate declaration for ${app.href}`);
    }
    declaredHrefs.add(app.href);
    if (!["live", "programmer-only"].includes(app.gate)) {
      violations.push(`${app.id}: gate state unknown/undeclared (${app.gate}, unproved)`);
    }
    if (!routes.has(app.href)) {
      violations.push(`${app.id}: declared href ${app.href} has no route on disk`);
    }
    if (app.chooser && !chooser.has(app.href)) {
      violations.push(`${app.id}: missing workspace-chooser tile (${app.href})`);
    }
    if (app.rail === "forge" && !rail.has(app.href)) {
      violations.push(`${app.id}: missing Forge rail entry (${app.href})`);
    }
    if (!["forge", "promoted", "shell"].includes(app.rail)) {
      violations.push(`${app.id}: rail surface undeclared (${app.rail})`);
    }
    if (app.phoneAllApps !== true) {
      violations.push(`${app.id}: phone All-apps path not declared visible`);
    }
    if (app.backToAllApps !== true) {
      violations.push(`${app.id}: All-apps return not declared`);
    }
  }

  for (const [label, hrefs] of [["chooser", chooserHrefs], ["rail", railHrefs]]) {
    const seen = new Set();
    for (const href of hrefs) {
      if (seen.has(href)) violations.push(`duplicate ${label} href ${href}`);
      seen.add(href);
    }
  }
  // Identity-to-target: chooser entry id must point at declared href
  // (swapped targets pass membership-only checks).
  if (chooserEntries) {
    const byId = new Map(declarations.map((d) => [d.id, d.href]));
    for (const entry of chooserEntries) {
      if (byId.has(entry.id) && byId.get(entry.id) !== entry.href) {
        violations.push(`chooser entry ${entry.id} points at ${entry.href}, declared ${byId.get(entry.id)} (swapped target)`);
      }
    }
  }

  // Chooser/rail entries with no declaration: rail-only or
  // chooser-only drift (an app shipped to one surface, undeclared).
  for (const href of chooser) {
    if (!declaredHrefs.has(href)) {
      violations.push(`chooser tile ${href} has no app-surface declaration`);
    }
  }
  const internalHrefs = new Set(internalRoutes.map((r) => r.href));
  for (const href of rail) {
    if (!declaredHrefs.has(href) && !internalHrefs.has(href)) {
      violations.push(`rail entry ${href} has no declaration (app or internal)`);
    }
  }

  // Independent route coverage: every route on disk is a declared
  // app or a declared internal destination -- never neither.
  for (const href of routes) {
    if (!declaredHrefs.has(href) && !internalHrefs.has(href)) {
      violations.push(`route ${href} is neither a declared app nor internal destination`);
    }
  }
  for (const route of internalRoutes) {
    if (!route.reason) {
      violations.push(`internal route ${route.href} has no reason`);
    }
    if (!routes.has(route.href)) {
      violations.push(`internal route ${route.href} declared but absent on disk`);
    }
  }

  // Shell facts: visible All-apps return, phone path not buried
  // (#915 shape), drawer scrollable (#922 shape).
  if (!shell || shell.allAppsHref !== "/?chooseWorkspace=1") {
    violations.push("shell: All-apps back link missing or wrong href");
  }
  // Forge rail carries its own three All-apps links (desktop rail,
  // phone header, mobile drawer); removing them must fail parity
  // even though workspace-shell still has its link (ChatGPT Dec 30).
  if (!shell || !(shell.railAllAppsCount >= 3)) {
    violations.push(
      `shell: Forge rail All-apps links missing (found ${shell?.railAllAppsCount ?? 0}, need 3: desktop/phone-header/drawer)`);
  }
  if (!shell || shell.phoneAllAppsVisible !== true) {
    violations.push("shell: phone All-apps button buried/not always visible (#915)");
  }
  if (!shell || shell.drawerScrollable !== true) {
    violations.push("shell: navigation drawer not scrollable (#922 dead-end)");
  }
  return violations;
}
