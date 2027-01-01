// App-surface parity checker (row 180). Pure function over declared
// expectations vs independent evidence: route inventory hrefs,
// chooser (WORKSPACES) hrefs, rail (FORGE_APPLICATIONS) hrefs, and
// shell facts (All-apps back link, phone All-apps visibility, drawer
// scrollability). Returns violation strings; empty = wiring parity.
// Honest gate semantics: undeclared gate = violation (unproved);
// this checker never lifts a gate and never requires a
// programmer-only app to render for everybody.

// --- Shell evidence extraction (row 180 third round, Dec 30) ---
// Facts are extracted per shell from that shell's ACTUAL controls:
// desktop aside, phone header, and mobile drawer are sliced as
// separate regions and each must carry its own <Link> element with
// the All-apps href. A bare href string anywhere (comment, inert
// literal, the other shell) is not evidence. Comments are stripped
// before extraction. Structural claim only.
const ALL_APPS_HREF = "/?chooseWorkspace=1";

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

// Opening tags for `name`, scanned brace/quote-aware so arrow
// functions in onClick props (which contain ">") do not end a tag.
function openingTags(source, name) {
  const tags = [];
  const needle = `<${name}`;
  let at = source.indexOf(needle);
  while (at !== -1) {
    const after = source[at + needle.length];
    if (after && /[\s/>]/.test(after)) {
      let depth = 0;
      let quote = null;
      let i = at + needle.length;
      for (; i < source.length; i += 1) {
        const ch = source[i];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
        } else if (ch === ">" && depth === 0) {
          break;
        }
      }
      tags.push(source.slice(at, i + 1));
    }
    at = source.indexOf(needle, at + needle.length);
  }
  return tags;
}

function region(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start === -1) return "";
  if (!endMarker) return source.slice(start);
  const end = source.indexOf(endMarker, start);
  return end === -1 ? source.slice(start) : source.slice(start, end);
}

function hasAllAppsLink(regionSource) {
  return openingTags(regionSource, "Link").some(
    (tag) => tag.includes(`href="${ALL_APPS_HREF}"`));
}

function drawerScrollable(regionSource) {
  return openingTags(regionSource, "div").some(
    (tag) => tag.includes('data-testid="mobile-nav-scroll"')
      && /className="[^"]*\boverflow-y-auto\b/.test(tag));
}

function phoneToggle(regionSource, label) {
  return openingTags(regionSource, "button").some(
    (tag) => tag.includes(`aria-label="${label}"`)
      && /onClick=\{\(\)\s*=>\s*setMobileOpen/.test(tag));
}

export function extractShellFacts({ workspaceShellSource, forgeRailSource }) {
  const workspace = stripComments(workspaceShellSource || "");
  const rail = stripComments(forgeRailSource || "");
  const wsDesktop = region(workspace, "data-workspace-app-switcher", "</aside>");
  const wsHeader = region(workspace, "<header", "</header>");
  const wsDrawer = region(workspace, 'aria-label="Workspace navigation"');
  const railDesktop = region(rail, "data-forge-application-rail", "</aside>");
  const railHeader = region(rail, "<header", "</header>");
  const railDrawer = region(rail, 'aria-label="Forge navigation"');
  return {
    workspace: {
      desktopAllApps: hasAllAppsLink(wsDesktop),
      drawerAllApps: hasAllAppsLink(wsDrawer),
      phoneToggleVisible: phoneToggle(wsHeader, "Open workspace navigation"),
      drawerScrollable: drawerScrollable(wsDrawer),
    },
    forgeRail: {
      desktopAllApps: hasAllAppsLink(railDesktop),
      phoneHeaderAllApps: hasAllAppsLink(railHeader),
      drawerAllApps: hasAllAppsLink(railDrawer),
      phoneToggleVisible: phoneToggle(railHeader, "Open Forge navigation"),
      drawerScrollable: drawerScrollable(railDrawer),
    },
  };
}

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
    if (!["live", "programmer-only", "health-member"].includes(app.gate)) {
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

  // Shell facts: each shell independently -- desktop/phone-header/
  // drawer All-apps return bound to that control, phone toggle not
  // buried (#915 shape), drawer scrollable (#922 shape). Evidence
  // from one shell never substitutes for the other.
  const shellChecks = [
    ["workspace shell", shell?.workspace, [
      ["desktopAllApps", "desktop All-apps link missing"],
      ["drawerAllApps", "drawer All-apps link missing"],
      ["phoneToggleVisible", "phone All-apps button buried/not always visible (#915)"],
      ["drawerScrollable", "navigation drawer not scrollable (#922 dead-end)"],
    ]],
    ["Forge rail", shell?.forgeRail, [
      ["desktopAllApps", "desktop All-apps link missing"],
      ["phoneHeaderAllApps", "phone-header All-apps link missing"],
      ["drawerAllApps", "drawer All-apps link missing"],
      ["phoneToggleVisible", "phone All-apps button buried/not always visible (#915)"],
      ["drawerScrollable", "navigation drawer not scrollable (#922 dead-end)"],
    ]],
  ];
  for (const [label, facts, checks] of shellChecks) {
    for (const [key, message] of checks) {
      if (!facts || facts[key] !== true) {
        violations.push(`shell: ${label} ${message}`);
      }
    }
  }
  return violations;
}
