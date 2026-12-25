// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CrmScreen from "./CrmScreen";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const COMPANIES = [
  {
    id: "co_a", name: "Acme CPA Group", kind: "cpa_firm", city: "Beaumont",
    state: "TX", contactCount: 1, lastContactedAt: "2026-12-20T15:00:00Z",
    tags: [{ id: "tg_a", name: "CPA network", color: "#2563eb" }],
    rental_vendor_id: "vd_a", rentalVendorName: "Bayou Plumbing",
    cost_company_name: "Acme CPA Group",
  },
  {
    id: "co_b", name: "Bayou Title", kind: "other", contactCount: 0,
    lastContactedAt: null, tags: [],
  },
];
const TAGS = [
  {
    id: "tg_a", name: "CPA network", color: "#2563eb",
    contactCount: 1, companyCount: 1, assignmentCount: 2,
  },
  {
    id: "tg_b", name: "Referral source", color: null,
    contactCount: 0, companyCount: 0, assignmentCount: 0,
  },
];
const LINK_OPTIONS = {
  success: true,
  tenants: [{ id: "tn_a", name: "Sam Tenant", email: "sam@example.com" }],
  vendors: [{ id: "vd_a", name: "Bayou Plumbing" }],
  contractors: [{ id: "kr_a", name: "BuildCo" }],
  costCompanyNames: ["Acme CPA Group"],
};
const BATCHES = [
  {
    id: "bt_a", target: "contacts", file_name: "contacts.csv",
    imported_count: 2, duplicate_count: 1, error_count: 1,
    companies_created: 1, mapping_name: "Address book",
    created_at: "2026-12-25T15:00:00Z",
  },
];
const CONTACTS = [
  {
    id: "ct_a", first_name: "Jane", last_name: "Doe", relationship: "cpa",
    company_id: "co_a", companyName: "Acme CPA Group", title: "Partner",
    email: "jane@acmecpa.com", phone: null,
    lastContactedAt: "2026-12-20T15:00:00Z",
    tags: [{ id: "tg_a", name: "CPA network", color: "#2563eb" }],
    rental_tenant_id: "tn_a", rentalTenantName: "Sam Tenant",
  },
  {
    id: "ct_b", first_name: "Sam", last_name: "Roe", relationship: "prospect",
    company_id: null, companyName: null, title: null, email: null,
    phone: null, lastContactedAt: null, tags: [],
  },
];

const DEALS = [
  {
    id: "dl_a", title: "Acme engagement", stage: "proposal", value: 10000,
    probability: 65, weightedValue: 6500, company_id: "co_a",
    companyName: "Acme CPA Group", contact_id: "ct_a", contactName: "Jane Doe",
    expected_close: "2027-02-01",
  },
  {
    id: "dl_b", title: "Closed one", stage: "won", value: 9000,
    probability: 100, weightedValue: 9000, company_id: null,
    companyName: null, contact_id: null, contactName: null, expected_close: null,
  },
];

const dayMs = 24 * 60 * 60 * 1000;
const ACTIVITIES = [
  {
    id: "ac_task_future", type: "task", subject: "Future follow-up",
    contact_id: null, company_id: null, deal_id: null,
    contactName: null, companyName: null, dealTitle: null,
    occurred_at: null, due_at: new Date(Date.now() + 7 * dayMs).toISOString(),
    completed_at: null,
  },
  {
    id: "ac_note", type: "note", subject: "Newer note", body: "Prefers email",
    contact_id: "ct_a", company_id: null, deal_id: null,
    contactName: "Jane Doe", companyName: null, dealTitle: null,
    occurred_at: "2026-12-24T15:00:00Z", due_at: null, completed_at: null,
  },
  {
    id: "ac_call", type: "call", subject: "Intro call",
    contact_id: "ct_a", company_id: "co_a", deal_id: null,
    contactName: "Jane Doe", companyName: "Acme CPA Group", dealTitle: null,
    occurred_at: "2026-12-20T15:00:00Z", due_at: null, completed_at: null,
  },
  {
    id: "ac_task_old", type: "task", subject: "Overdue follow-up",
    contact_id: "ct_a", company_id: null, deal_id: "dl_a",
    contactName: "Jane Doe", companyName: null, dealTitle: "Acme engagement",
    occurred_at: null, due_at: new Date(Date.now() - dayMs).toISOString(),
    completed_at: null,
  },
  {
    id: "ac_task_done", type: "task", subject: "Done follow-up",
    contact_id: null, company_id: null, deal_id: null,
    contactName: null, companyName: null, dealTitle: null,
    occurred_at: null, due_at: new Date(Date.now() - 2 * dayMs).toISOString(),
    completed_at: new Date(Date.now() - dayMs).toISOString(),
  },
];

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<CrmScreen />));
  return { container, root };
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("CrmScreen", () => {
  let mounted;
  beforeEach(() => {
    clearSWRCache();
    vi.stubGlobal("fetch", vi.fn(async (path) => ({
      ok: true,
      json: async () =>
        String(path).includes("/link-options")
          ? LINK_OPTIONS
          : String(path).includes("/import-mappings")
            ? { success: true, mappings: [] }
            : String(path).includes("/import-batches")
              ? { success: true, batches: BATCHES }
              : String(path).includes("/tags")
                ? { success: true, tags: TAGS }
                : String(path).includes("/companies")
                  ? { success: true, companies: COMPANIES }
                  : String(path).includes("/deals")
                    ? { success: true, deals: DEALS }
                    : String(path).includes("/activities")
                      ? { success: true, activities: ACTIVITIES }
                      : { success: true, contacts: CONTACTS },
    })));
  });
  afterEach(() => {
    if (mounted) {
      act(() => mounted.root.unmount());
      mounted.container.remove();
      mounted = null;
    }
    vi.unstubAllGlobals();
  });

  it("renders contacts with company, edit and delete, and the add form", async () => {
    mounted = mount();
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("Jane Doe");
    expect(text).toContain("Acme CPA Group");
    expect(text).toContain("CPA");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Add contact");
    expect(buttons.filter((label) => label === "Edit")).toHaveLength(2);
    expect(buttons.filter((label) => label === "Delete")).toHaveLength(2);
  });

  it("companies tab lists companies with contact counts and edit/delete", async () => {
    mounted = mount();
    await flush();
    const companiesTab = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "Companies");
    await act(async () => companiesTab.click());
    const text = mounted.container.textContent;
    expect(text).toContain("Acme CPA Group");
    expect(text).toContain("CPA firm");
    expect(text).toContain("1 contact");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Add company");
    expect(buttons.filter((label) => label === "Delete")).toHaveLength(2);
  });

  it("shows the not-applied banner instead of a broken screen (negative control)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "CRM is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    mounted = mount();
    await flush();
    expect(mounted.container.textContent).toContain("has not been applied");
  });
  it("deals tab shows pipeline totals, stage groups, cards with move/edit/delete", async () => {
    mounted = mount();
    await flush();
    const dealsTab = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "Deals");
    await act(async () => dealsTab.click());
    const text = mounted.container.textContent;
    expect(text).toContain("Open pipeline:");
    expect(text).toContain("1 deal");
    expect(text).toContain("$10,000");
    expect(text).toContain("$6,500");
    expect(text).toContain("Acme engagement");
    expect(text).toContain("Proposal");
    expect(text).toContain("Won");
    expect(text).toContain("weighted $6,500");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Add deal");
    // Phone grouped list + wide columns both render cards (CSS hides one).
    expect(buttons.filter((label) => label === "Delete").length).toBeGreaterThanOrEqual(2);
    const moveSelects = [...mounted.container.querySelectorAll("select")]
      .filter((el) => (el.getAttribute("aria-label") || "").startsWith("Move Acme engagement"));
    expect(moveSelects.length).toBeGreaterThanOrEqual(1);
    expect(moveSelects[0].value).toBe("proposal");
  });

  it("activity tab shows the composer and timeline newest first with edit/delete", async () => {
    mounted = mount();
    await flush();
    const tab = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "Activity");
    await act(async () => tab.click());
    const text = mounted.container.textContent;
    expect(text).toContain("Log an activity or task");
    expect(text).toContain("Timeline");
    expect(text).toContain("Call: Intro call");
    expect(text).toContain("Note: Newer note");
    expect(text.indexOf("Newer note")).toBeLessThan(text.indexOf("Intro call"));
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Log activity");
    expect(buttons.filter((label) => label === "Complete").length).toBeGreaterThanOrEqual(1);
    expect(buttons.filter((label) => label === "Delete").length).toBeGreaterThanOrEqual(5);
  });

  it("tasks tab buckets overdue/upcoming/completed with complete/reopen", async () => {
    mounted = mount();
    await flush();
    const tab = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "Tasks");
    await act(async () => tab.click());
    const text = mounted.container.textContent;
    expect(text).toContain("1 overdue");
    expect(text).toContain("Overdue · 1");
    expect(text).toContain("Upcoming · 1");
    expect(text).toContain("Completed · 1");
    expect(text).toContain("Overdue follow-up");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Add task");
    expect(buttons).toContain("Complete");
    expect(buttons).toContain("Reopen");
  });

  it("contact row shows last contacted and expandable history", async () => {
    mounted = mount();
    await flush();
    expect(mounted.container.textContent).toContain("last contacted");
    expect(mounted.container.textContent).not.toContain("Intro call");
    const history = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "History");
    await act(async () => history.click());
    const text = mounted.container.textContent;
    expect(text).toContain("Call: Intro call");
    expect(text).toContain("Note: Newer note");
    expect(text).not.toContain("Future follow-up");
  });


  it("contact row shows tag chip + Rental tenant jump; tag filter narrows", async () => {
    mounted = mount();
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("CPA network");
    expect(text).toContain("Sam Roe");
    const tenantLink = [...mounted.container.querySelectorAll("a")]
      .find((a) => a.textContent.includes("Tenant: Sam Tenant"));
    expect(tenantLink.getAttribute("href"))
      .toBe("/forge/rental?section=tenants&recordType=tenant&recordId=tn_a");
    // Tag checkboxes ride the contact form.
    expect(text).toContain("Rental tenant (optional)");
    const chip = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.getAttribute("aria-label") === "Filter by tag CPA network");
    await act(async () => chip.click());
    const filtered = mounted.container.textContent;
    expect(filtered).toContain("Jane Doe");
    expect(filtered).not.toContain("Sam Roe");
  });

  it("tags tab lists counts with add/edit/delete and show-tagged", async () => {
    mounted = mount();
    await flush();
    const tab = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "Tags");
    await act(async () => tab.click());
    const text = mounted.container.textContent;
    expect(text).toContain("Add a tag");
    expect(text).toContain("CPA network");
    expect(text).toContain("1 contact · 1 company");
    expect(text).toContain("Referral source");
    expect(text).toContain("0 contacts · 0 companies");
    const buttons = [...mounted.container.querySelectorAll("button")]
      .map((b) => b.textContent);
    expect(buttons).toContain("Add tag");
    expect(buttons.filter((label) => label === "Show tagged")).toHaveLength(2);
    expect(buttons.filter((label) => label === "Delete")).toHaveLength(2);
  });

  it("import tab shows CSV flow and import history with delete-record", async () => {
    mounted = mount();
    await flush();
    const tab = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "Import");
    await act(async () => tab.click());
    const text = mounted.container.textContent;
    expect(text).toContain("Import contacts or companies from CSV");
    expect(text).toContain("already imported");
    expect(text).toContain("Import history");
    expect(text).toContain("contacts.csv · contacts");
    expect(text).toContain("2 imported");
    expect(text).toContain("1 duplicates skipped");
    expect(text).toContain("mapping Address book");
    const buttons = [...mounted.container.querySelectorAll("button")]
      .map((b) => b.textContent);
    expect(buttons).toContain("Read file");
    expect(buttons).toContain("Delete record");
    const fileInput = mounted.container.querySelector('input[type="file"]');
    expect(fileInput).toBeTruthy();
    expect(fileInput.getAttribute("accept")).toContain(".csv");
  });

  it("company row shows vendor jump and cost company name", async () => {
    mounted = mount();
    await flush();
    const tab = [...mounted.container.querySelectorAll("button")]
      .find((b) => b.textContent === "Companies");
    await act(async () => tab.click());
    const text = mounted.container.textContent;
    expect(text).toContain("Cost company: Acme CPA Group");
    expect(text).toContain("Bayou Title");
    const vendorLink = [...mounted.container.querySelectorAll("a")]
      .find((a) => a.textContent.includes("Vendor: Bayou Plumbing"));
    expect(vendorLink.getAttribute("href")).toBe("/forge/rental?section=vendors");
  });
});
