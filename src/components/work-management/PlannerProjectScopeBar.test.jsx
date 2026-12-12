// @vitest-environment jsdom
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// PlannerProjectScopeBar — selector sync after hierarchy creates.
// PR #848 fix round (live check 2026-12-12, Leg 1): after the chained
// New client -> New site -> New project flow, the Client/Site/Project
// selects reset to placeholders even though the URL carried
// ?forgeProject=<new id> and the page body showed the new project; a
// full reload fixed them. Root cause: handleCreated skipped the
// selector tree refresh for project creates ("navigation handles it"),
// but navigation only changes the URL param — the selector derives its
// chain from the fetched tree, which never contained the new project,
// so the chain lookup missed and all three selects reset. The fix
// bumps refreshKey on every create; these tests drive the real scope
// bar (real selector + real add buttons, mocked fetch/navigation) so
// the desync cannot regress silently.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ query: "", pushes: [] }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (url) => { nav.pushes.push(url); },
  }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }) => <a href={href} {...props}>{children}</a>,
}));

import PlannerProjectScopeBar from "./PlannerProjectScopeBar.jsx";

function ok(body) {
  return { ok: true, status: 200, json: async () => body };
}

// One fake hierarchy backend serving both scope-bar children: the
// selector's tree read (GET, no includeArchived -> { selector }) and
// the add buttons' inventory read (GET includeArchived -> { inventory }),
// plus the shared POST create. Server state mutates on POST exactly
// like the real API, so a refetch after a create sees the new record —
// and a missing refetch leaves the selector's tree stale, which is the
// regression under test.
function stubFetch({ clients = [] } = {}) {
  const server = { canManage: true, clients: structuredClone(clients) };
  let seq = 100;
  const fetchMock = vi.fn(async (url, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    const path = String(url);
    if (!path.startsWith("/api/forge/hierarchy")) throw new Error(`unexpected fetch ${url}`);
    if (method === "GET") {
      if (path.includes("includeArchived")) return ok({ inventory: structuredClone(server) });
      return ok({ selector: { ownerId: "owner_1", clients: structuredClone(server.clients) } });
    }
    if (method === "POST") {
      if (body.entity === "client") {
        const created = { id: `forge_cli_new${seq++}`, name: body.name, status: "active", sites: [] };
        server.clients.push(created);
        return ok({ client: structuredClone(created) });
      }
      if (body.entity === "site") {
        const client = server.clients.find((c) => c.id === body.clientId);
        const created = { id: `forge_site_new${seq++}`, name: body.name, status: "active", clientId: body.clientId, projects: [] };
        client.sites.push(created);
        return ok({ site: structuredClone(created) });
      }
      if (body.entity === "project") {
        let created = null;
        for (const client of server.clients) {
          const site = (client.sites || []).find((s) => s.id === body.siteId);
          if (site) {
            created = { id: `forge_prj_new${seq++}`, name: body.name, projectCode: body.projectCode || null, status: "planned", siteId: body.siteId };
            site.projects.push(created);
          }
        }
        return ok({ project: structuredClone(created) });
      }
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const selectorGets = () =>
    fetchMock.mock.calls.filter(([url, options]) => (options?.method || "GET") === "GET" && !String(url).includes("includeArchived")).length;
  return { server, selectorGets };
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function setInputValue(elem, value) {
  const proto =
    elem.tagName === "SELECT"
      ? window.HTMLSelectElement.prototype
      : elem.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  act(() => {
    setter.call(elem, value);
    elem.dispatchEvent(new Event("input", { bubbles: true }));
    elem.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function click(el) {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function renderBar() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<PlannerProjectScopeBar />);
  });
  // Simulate Next completing a navigation: searchParams change and the
  // layout (scope bar included) re-renders in place — no remount, no
  // reload. The selector must converge from its own state + refetch.
  const navigate = async () => {
    const url = nav.pushes[nav.pushes.length - 1];
    nav.query = url.includes("?") ? url.split("?")[1] : "";
    act(() => {
      root.render(<PlannerProjectScopeBar />);
    });
    await flush();
  };
  return { container, root, navigate };
}

function scopeSelects(container) {
  return {
    client: container.querySelector("#planner-scope-client"),
    site: container.querySelector("#planner-scope-site"),
    project: container.querySelector("#planner-scope-project"),
  };
}

function selectedText(select) {
  return select.options[select.selectedIndex]?.textContent;
}

function buttonByText(container, text) {
  return [...container.querySelectorAll("button")].find((b) => b.textContent === text);
}

afterEach(() => {
  document.body.innerHTML = "";
  nav.query = "";
  nav.pushes = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PlannerProjectScopeBar selector sync after creates", () => {
  it("chained New client -> New site -> New project lands all three selects on the new chain without a reload (live check 2026-12-12 Leg 1)", async () => {
    const { server, selectorGets } = stubFetch();
    const { container, navigate } = renderBar();
    await flush();
    expect(scopeSelects(container).client.value).toBe("");

    // Step 1: create the client; the form auto-advances to New site.
    click(buttonByText(container, "New client"));
    await flush();
    setInputValue(container.querySelector("#planner-add-hierarchy-form-name"), "Acme");
    click(buttonByText(container, "Save"));
    await flush();
    expect(container.textContent).toContain("Acme created.");
    expect(container.querySelector('[data-testid="planner-add-hierarchy-form"]').textContent).toContain("New site");
    expect(scopeSelects(container).client.value).toBe(server.clients[0].id);

    // Step 2: create the site; the form auto-advances to New project.
    setInputValue(container.querySelector("#planner-add-hierarchy-form-name"), "Plant 1");
    click(buttonByText(container, "Save"));
    await flush();
    expect(container.textContent).toContain("Plant 1 created.");
    expect(container.querySelector('[data-testid="planner-add-hierarchy-form"]').textContent).toContain("New project");
    expect(scopeSelects(container).site.value).toBe(server.clients[0].sites[0].id);

    // Step 3: create the project. The scope bar navigates to it — and
    // must ALSO refresh the selector tree, or the new project is absent
    // from the tree and every select resets (the reported defect).
    const getsBeforeProjectSave = selectorGets();
    setInputValue(container.querySelector("#planner-add-hierarchy-form-name"), "Turnaround");
    click(buttonByText(container, "Save"));
    await flush();
    expect(container.querySelector('[data-testid="planner-add-hierarchy-form"]')).toBeNull();
    expect(container.textContent).toContain("Turnaround created.");
    expect(selectorGets()).toBeGreaterThan(getsBeforeProjectSave);

    const newProject = server.clients[0].sites[0].projects[0];
    expect(nav.pushes[nav.pushes.length - 1]).toBe(`/forge/work?forgeProject=${newProject.id}`);

    await navigate();

    const { client, site, project } = scopeSelects(container);
    expect(client.value).toBe(server.clients[0].id);
    expect(site.value).toBe(server.clients[0].sites[0].id);
    expect(project.value).toBe(newProject.id);
    // The visible confirmation and the selectors name the same project.
    expect(selectedText(client)).toBe("Acme");
    expect(selectedText(site)).toBe("Plant 1");
    expect(selectedText(project)).toBe("Turnaround");
    expect(container.textContent).toContain("Turnaround created.");
  });

  it("a standalone New project under another site moves all three selects to the new chain", async () => {
    const { server, selectorGets } = stubFetch({
      clients: [
        {
          id: "forge_cli_1", name: "Acme", status: "active",
          sites: [
            { id: "forge_site_1", name: "Plant 1", status: "active", clientId: "forge_cli_1", projects: [{ id: "forge_prj_1", name: "Turnaround", projectCode: null, status: "active" }] },
            { id: "forge_site_2", name: "Plant 2", status: "active", clientId: "forge_cli_1", projects: [] },
          ],
        },
      ],
    });
    nav.query = "forgeProject=forge_prj_1";
    const { container, navigate } = renderBar();
    await flush();
    expect(scopeSelects(container).project.value).toBe("forge_prj_1");

    click(buttonByText(container, "New project"));
    await flush();
    setInputValue(container.querySelector("#planner-add-hierarchy-form-parent"), "forge_site_2");
    setInputValue(container.querySelector("#planner-add-hierarchy-form-name"), "Expansion");
    const getsBeforeSave = selectorGets();
    click(buttonByText(container, "Save"));
    await flush();
    expect(selectorGets()).toBeGreaterThan(getsBeforeSave);
    expect(container.textContent).toContain("Expansion created.");

    const newProject = server.clients[0].sites[1].projects[0];
    expect(nav.pushes[nav.pushes.length - 1]).toBe(`/forge/work?forgeProject=${newProject.id}`);

    await navigate();

    const { client, site, project } = scopeSelects(container);
    expect(client.value).toBe("forge_cli_1");
    expect(site.value).toBe("forge_site_2");
    expect(project.value).toBe(newProject.id);
    expect(selectedText(project)).toBe("Expansion");
  });
});
