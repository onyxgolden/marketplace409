import { describe, expect, it } from "vitest";
import {
  closedAtForStage,
  filterActivities,
  isOverdueTask,
  lastContactedBy,
  sortTimeline,
  taskBuckets,
  validateActivityInput,
  withActivityLinks,
  contactDisplayName,
  dealWeightedValue,
  filterCompanies,
  filterContacts,
  filterDeals,
  formatMoney,
  normalizeWebsite,
  pipelineTotals,
  validateCompanyInput,
  validateContactInput,
  validateDealInput,
  withCompanyNames,
  withContactCounts,
  withDealLinks,
  filterByTag,
  parseCsv,
  previewCrmImport,
  rentalContractorUrl,
  rentalTenantUrl,
  rentalVendorUrl,
  suggestCrmColumnMap,
  validateCrmColumnMap,
  validateTagInput,
  withLinkNames,
  withTagCounts,
  withTags,
} from "./crm";

describe("validateCompanyInput", () => {
  it("normalizes a full company payload", () => {
    const { ok, value } = validateCompanyInput({
      name: "  Acme CPA Group ", kind: "cpa_firm", website: "acmecpa.com",
      email: " Info@AcmeCPA.com ", phone: "409-555-0100", city: "Beaumont", state: "TX",
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      name: "Acme CPA Group", kind: "cpa_firm", website: "https://acmecpa.com/",
      email: "info@acmecpa.com", city: "Beaumont",
    });
  });

  it("defaults kind to other and blanks to null", () => {
    const { ok, value } = validateCompanyInput({ name: "Solo LLC", email: " ", website: "" });
    expect(ok).toBe(true);
    expect(value).toMatchObject({ kind: "other", email: null, website: null });
  });

  it("refuses blank name, bad kind, bad email, bad website (negative controls)", () => {
    expect(validateCompanyInput({ name: " " }).ok).toBe(false);
    expect(validateCompanyInput({ name: "X", kind: "bank" }).ok).toBe(false);
    expect(validateCompanyInput({ name: "X", email: "not-an-email" }).ok).toBe(false);
    expect(validateCompanyInput({ name: "X", website: "javascript:alert(1)" }).ok).toBe(false);
    expect(validateCompanyInput({ name: "X", website: "nodot" }).ok).toBe(false);
  });

  it("partial validation only carries fields present (PATCH)", () => {
    const { ok, value } = validateCompanyInput({ city: "Orange" }, { partial: true });
    expect(ok).toBe(true);
    expect(value).toEqual({ city: "Orange" });
    expect(validateCompanyInput({ name: "" }, { partial: true }).ok).toBe(false);
  });

  it("ignores unknown fields instead of passing them through", () => {
    const { value } = validateCompanyInput({ name: "X", owner_id: "someone_else", id: "hack" });
    expect(value.owner_id).toBeUndefined();
    expect(value.id).toBeUndefined();
  });
});

describe("validateContactInput", () => {
  it("normalizes a contact with a company", () => {
    const { ok, value } = validateContactInput({
      firstName: " Jane ", lastName: "Doe", relationship: "cpa",
      companyId: "crm_company_1", email: "JANE@ACME.COM",
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      first_name: "Jane", last_name: "Doe", relationship: "cpa",
      company_id: "crm_company_1", email: "jane@acme.com",
    });
  });

  it("company is optional and defaults to none", () => {
    const { ok, value } = validateContactInput({ firstName: "Sam" });
    expect(ok).toBe(true);
    expect(value).toMatchObject({ company_id: null, relationship: "other" });
  });

  it("refuses blank first name, bad relationship, bad email (negative controls)", () => {
    expect(validateContactInput({ firstName: " " }).ok).toBe(false);
    expect(validateContactInput({ firstName: "A", relationship: "friend" }).ok).toBe(false);
    expect(validateContactInput({ firstName: "A", email: "a@b" }).ok).toBe(false);
    expect(validateContactInput({ firstName: "A", companyId: 42 }).ok).toBe(false);
  });

  it("partial can clear the company but not the first name", () => {
    expect(validateContactInput({ companyId: null }, { partial: true }).value)
      .toEqual({ company_id: null });
    expect(validateContactInput({ firstName: "" }, { partial: true }).ok).toBe(false);
  });
});

describe("normalizeWebsite", () => {
  it("keeps http/https and adds https to bare domains", () => {
    expect(normalizeWebsite("https://acme.com/x").value).toBe("https://acme.com/x");
    expect(normalizeWebsite("www.acme.com").value).toBe("https://www.acme.com/");
    expect(normalizeWebsite("").value).toBeNull();
  });
  it("refuses non-web schemes (negative control)", () => {
    expect(normalizeWebsite("javascript:alert(1)").ok).toBe(false);
    expect(normalizeWebsite("ftp://files.example.com").ok).toBe(false);
  });
});

describe("joins, ordering, search", () => {
  const companies = [
    { id: "c2", name: "zeta Plumbing", kind: "vendor", city: "Orange" },
    { id: "c1", name: "Acme CPA Group", kind: "cpa_firm", city: "Beaumont" },
  ];
  const contacts = [
    { id: "p2", first_name: "Bob", last_name: "Young", company_id: "c1", relationship: "cpa" },
    { id: "p1", first_name: "Jane", last_name: "Doe", company_id: "c1", relationship: "cpa" },
    { id: "p3", first_name: "Sam", last_name: null, company_id: null, relationship: "tenant" },
  ];

  it("companies sort by name with contact counts", () => {
    const result = withContactCounts(companies, contacts);
    expect(result.map((c) => [c.name, c.contactCount])).toEqual([
      ["Acme CPA Group", 2],
      ["zeta Plumbing", 0],
    ]);
  });

  it("contacts sort by last name and carry company names", () => {
    const result = withCompanyNames(contacts, companies);
    expect(result.map((c) => [contactDisplayName(c), c.companyName])).toEqual([
      ["Jane Doe", "Acme CPA Group"],
      ["Sam", null],
      ["Bob Young", "Acme CPA Group"],
    ]);
  });

  it("search matches name, company, kind/relationship labels, and city", () => {
    expect(filterCompanies(withContactCounts(companies, contacts), "cpa firm").map((c) => c.id))
      .toEqual(["c1"]);
    expect(filterCompanies(companies, "orange").map((c) => c.id)).toEqual(["c2"]);
    expect(filterContacts(withCompanyNames(contacts, companies), "acme").map((c) => c.id))
      .toEqual(["p1", "p2"]);
    expect(filterContacts(withCompanyNames(contacts, companies), "tenant").map((c) => c.id))
      .toEqual(["p3"]);
    expect(filterContacts(contacts, "")).toHaveLength(3);
    expect(filterContacts(contacts, "nobody")).toEqual([]);
  });
});

describe("validateDealInput", () => {
  it("normalizes a full deal payload", () => {
    const { ok, value } = validateDealInput({
      title: " Acme engagement ", stage: "proposal", value: "$12,000.50",
      probability: "70", expectedClose: "2027-01-15",
      companyId: "co_a", contactId: "ct_a",
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      title: "Acme engagement", stage: "proposal", value: 12000.5,
      probability: 70, expected_close: "2027-01-15",
      company_id: "co_a", contact_id: "ct_a",
    });
  });

  it("defaults stage to lead and blanks to null", () => {
    const { ok, value } = validateDealInput({ title: "Solo", value: "", probability: "" });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      stage: "lead", value: null, expected_close: null,
      company_id: null, contact_id: null,
    });
    expect(value.probability).toBeUndefined();
  });

  it("refuses blank title, bad stage, negative value, bad probability/date (negative controls)", () => {
    expect(validateDealInput({ title: " " }).ok).toBe(false);
    expect(validateDealInput({ title: "X", stage: "closing" }).ok).toBe(false);
    expect(validateDealInput({ title: "X", value: -5 }).ok).toBe(false);
    expect(validateDealInput({ title: "X", value: "lots" }).ok).toBe(false);
    expect(validateDealInput({ title: "X", probability: 101 }).ok).toBe(false);
    expect(validateDealInput({ title: "X", probability: 33.5 }).ok).toBe(false);
    expect(validateDealInput({ title: "X", expectedClose: "01/15/2027" }).ok).toBe(false);
    expect(validateDealInput({ title: "X", companyId: 42 }).ok).toBe(false);
  });

  it("partial stage-only move carries only the stage", () => {
    expect(validateDealInput({ stage: "won" }, { partial: true }).value)
      .toEqual({ stage: "won" });
    expect(validateDealInput({ title: "" }, { partial: true }).ok).toBe(false);
  });
});

describe("deal stage/weighted/totals math", () => {
  const deals = [
    { id: "d1", title: "Bravo", stage: "proposal", value: 10000, probability: 65, company_id: "c1", contact_id: "p1", expected_close: "2027-02-01" },
    { id: "d2", title: "Alpha", stage: "lead", value: 4000, probability: 10, company_id: null, contact_id: null, expected_close: null },
    { id: "d3", title: "Closed", stage: "won", value: 9000, probability: 100, company_id: "c1", contact_id: null, expected_close: null },
    { id: "d4", title: "No value", stage: "lead", value: null, probability: 10, company_id: null, contact_id: null, expected_close: "2027-01-01" },
  ];
  const companies = [{ id: "c1", name: "Acme CPA Group" }];
  const contacts = [{ id: "p1", first_name: "Jane", last_name: "Doe" }];

  it("closed_at stamps on won/lost, keeps existing stamp, clears on reopen", () => {
    expect(closedAtForStage("won", null, "2026-12-25T00:00:00Z")).toBe("2026-12-25T00:00:00Z");
    expect(closedAtForStage("lost", "2026-12-20T00:00:00Z", "2026-12-25T00:00:00Z"))
      .toBe("2026-12-20T00:00:00Z");
    expect(closedAtForStage("negotiation", "2026-12-20T00:00:00Z", "2026-12-25T00:00:00Z"))
      .toBeNull();
  });

  it("weighted value is value x probability, no value weighs 0", () => {
    expect(dealWeightedValue(deals[0])).toBe(6500);
    expect(dealWeightedValue(deals[3])).toBe(0);
  });

  it("board order is stage, then expected close, with names joined", () => {
    const linked = withDealLinks(deals, companies, contacts);
    expect(linked.map((d) => d.id)).toEqual(["d4", "d2", "d1", "d3"]);
    expect(linked[2]).toMatchObject({
      companyName: "Acme CPA Group", contactName: "Jane Doe", weightedValue: 6500,
    });
    expect(linked[1].companyName).toBeNull();
  });

  it("pipeline totals exclude won/lost from the open pipeline", () => {
    const totals = pipelineTotals(deals);
    expect(totals.openCount).toBe(3);
    expect(totals.openTotal).toBe(14000);
    expect(totals.openWeighted).toBe(6900);
    expect(totals.stages.find((s) => s.stage === "won")).toMatchObject({ count: 1, total: 9000 });
    expect(totals.stages.find((s) => s.stage === "lead")).toMatchObject({ count: 2, total: 4000, weighted: 400 });
  });

  it("search matches title, company, contact, stage label", () => {
    const linked = withDealLinks(deals, companies, contacts);
    expect(filterDeals(linked, "acme").map((d) => d.id)).toEqual(["d1", "d3"]);
    expect(filterDeals(linked, "jane").map((d) => d.id)).toEqual(["d1"]);
    expect(filterDeals(linked, "proposal").map((d) => d.id)).toEqual(["d1"]);
    expect(filterDeals(linked, "nothing")).toEqual([]);
  });

  it("formatMoney renders whole dollars plainly", () => {
    expect(formatMoney(12000)).toBe("$12,000");
    expect(formatMoney(12000.5)).toBe("$12,000.50");
    expect(formatMoney(null)).toBe("—");
  });
});

describe("validateActivityInput (slice 3)", () => {
  it("normalizes a logged call and a task", () => {
    const call = validateActivityInput({
      type: "call", subject: " Intro call ", contactId: "ct_a",
      occurredAt: "2026-12-20T15:00:00Z",
    });
    expect(call.ok).toBe(true);
    expect(call.value).toMatchObject({
      type: "call", subject: "Intro call", contact_id: "ct_a",
      company_id: null, deal_id: null,
      occurred_at: "2026-12-20T15:00:00.000Z",
    });
    const task = validateActivityInput({
      type: "task", subject: "Follow up", dueAt: "2026-12-28T14:00:00Z",
    });
    expect(task.ok).toBe(true);
    expect(task.value.due_at).toBe("2026-12-28T14:00:00.000Z");
  });

  it("defaults type to note and allows a fully unlinked activity", () => {
    const { ok, value } = validateActivityInput({ subject: "General note" });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      type: "note", contact_id: null, company_id: null, deal_id: null,
    });
  });

  it("refuses pairing violations and bad input (negative controls)", () => {
    expect(validateActivityInput({ type: "task", subject: "X" }).ok).toBe(false);
    expect(validateActivityInput({
      type: "task", subject: "X", dueAt: "2026-12-28T14:00:00Z",
      occurredAt: "2026-12-20T15:00:00Z",
    }).ok).toBe(false);
    expect(validateActivityInput({
      type: "note", subject: "X", dueAt: "2026-12-28T14:00:00Z",
    }).ok).toBe(false);
    expect(validateActivityInput({
      type: "call", subject: "X", completed: true,
    }).ok).toBe(false);
    expect(validateActivityInput({ type: "sms", subject: "X" }).ok).toBe(false);
    expect(validateActivityInput({ subject: " " }).ok).toBe(false);
    expect(validateActivityInput({ subject: "X", occurredAt: "yesterday-ish" }).ok).toBe(false);
    expect(validateActivityInput({ subject: "X", completed: "yes" }).ok).toBe(false);
    expect(validateActivityInput({ subject: "X", dealId: 42 }).ok).toBe(false);
  });

  it("partial complete/reopen carries only the flag", () => {
    expect(validateActivityInput({ completed: true }, { partial: true }).value)
      .toEqual({ completed: true });
    expect(validateActivityInput({ subject: "" }, { partial: true }).ok).toBe(false);
  });
});

describe("timeline, last contacted, task buckets (slice 3)", () => {
  const activities = [
    { id: "a1", type: "call", subject: "Old call", contact_id: "ct_a", company_id: "co_a", deal_id: null, occurred_at: "2026-12-10T15:00:00Z", due_at: null, completed_at: null, created_at: "2026-12-10T15:00:00Z" },
    { id: "a2", type: "note", subject: "Newer note", contact_id: "ct_a", company_id: null, deal_id: null, occurred_at: "2026-12-24T15:00:00Z", due_at: null, completed_at: null, created_at: "2026-12-24T15:00:00Z" },
    { id: "a3", type: "meeting", subject: "Meeting", contact_id: "ct_a", company_id: "co_a", deal_id: "dl_a", occurred_at: "2026-12-20T15:00:00Z", due_at: null, completed_at: null, created_at: "2026-12-20T15:00:00Z" },
    { id: "a4", type: "task", subject: "Future task", contact_id: "ct_a", company_id: null, deal_id: null, occurred_at: null, due_at: "2026-12-30T15:00:00Z", completed_at: null, created_at: "2026-12-21T15:00:00Z" },
  ];

  it("timeline sorts newest first across occurred/due, stable on ties", () => {
    expect(sortTimeline(activities).map((a) => a.id)).toEqual(["a4", "a2", "a3", "a1"]);
    const tied = [
      { id: "b1", type: "note", occurred_at: "2026-12-20T15:00:00Z", created_at: "2026-12-20T15:00:00Z" },
      { id: "b2", type: "note", occurred_at: "2026-12-20T15:00:00Z", created_at: "2026-12-20T16:00:00Z" },
    ];
    expect(sortTimeline(tied).map((a) => a.id)).toEqual(["b2", "b1"]);
    expect(sortTimeline([...tied].reverse()).map((a) => a.id)).toEqual(["b2", "b1"]);
  });

  it("last contacted is the latest call/email/meeting -- notes/tasks excluded", () => {
    // The note (Dec 24) and task (due Dec 30) are both newer than the
    // meeting (Dec 20); neither counts as contact.
    expect(lastContactedBy(activities, "contact_id").get("ct_a"))
      .toBe("2026-12-20T15:00:00Z");
    expect(lastContactedBy(activities, "company_id").get("co_a"))
      .toBe("2026-12-20T15:00:00Z");
    expect(lastContactedBy(activities, "contact_id").get("nobody")).toBeUndefined();
  });

  it("links join names, unlinked stays null, filters narrow the timeline", () => {
    const linked = withActivityLinks(
      activities,
      [{ id: "co_a", name: "Acme CPA Group" }],
      [{ id: "ct_a", first_name: "Jane", last_name: "Doe" }],
      [{ id: "dl_a", title: "Acme engagement" }],
    );
    expect(linked.find((a) => a.id === "a3")).toMatchObject({
      companyName: "Acme CPA Group", contactName: "Jane Doe", dealTitle: "Acme engagement",
    });
    expect(linked.find((a) => a.id === "a2").companyName).toBeNull();
    expect(filterActivities(linked, { dealId: "dl_a" }).map((a) => a.id)).toEqual(["a3"]);
    expect(filterActivities(linked, { query: "jane" })).toHaveLength(4);
    expect(filterActivities(linked, { query: "meeting" }).map((a) => a.id)).toEqual(["a3"]);
  });

  it("buckets: overdue is due_at < now, today is later today, completed separate", () => {
    const now = new Date(2026, 11, 25, 10, 0, 0); // local Dec 25 10:00
    const at = (day, hour) => new Date(2026, 11, day, hour, 0, 0).toISOString();
    const tasks = [
      { id: "t_overdue_yesterday", type: "task", due_at: at(24, 9), completed_at: null },
      { id: "t_overdue_today", type: "task", due_at: at(25, 9), completed_at: null },
      { id: "t_today", type: "task", due_at: at(25, 15), completed_at: null },
      { id: "t_upcoming", type: "task", due_at: at(26, 9), completed_at: null },
      { id: "t_done_overdue", type: "task", due_at: at(20, 9), completed_at: at(21, 9) },
      { id: "n_note", type: "note", occurred_at: at(25, 9), due_at: null, completed_at: null },
    ];
    const buckets = taskBuckets(tasks, now);
    expect(buckets.overdue.map((t) => t.id))
      .toEqual(["t_overdue_yesterday", "t_overdue_today"]);
    expect(buckets.today.map((t) => t.id)).toEqual(["t_today"]);
    expect(buckets.upcoming.map((t) => t.id)).toEqual(["t_upcoming"]);
    expect(buckets.completed.map((t) => t.id)).toEqual(["t_done_overdue"]);
    expect(isOverdueTask(tasks[1], now)).toBe(true);
    expect(isOverdueTask(tasks[2], now)).toBe(false);
    expect(isOverdueTask(tasks[4], now)).toBe(false);
  });
});

describe("tags (slice 4)", () => {
  const tags = [
    { id: "tg_b", name: "Referral source", color: null },
    { id: "tg_a", name: "CPA network", color: "#2563eb" },
    { id: "tg_c", name: "Unused", color: null },
  ];
  const links = [
    { tag_id: "tg_a", contact_id: "ct_1", company_id: null },
    { tag_id: "tg_a", contact_id: "ct_2", company_id: null },
    { tag_id: "tg_a", contact_id: null, company_id: "co_1" },
    { tag_id: "tg_b", contact_id: "ct_1", company_id: null },
  ];

  it("validates tag name/color, partial rename carries only the name", () => {
    expect(validateTagInput({ name: " CPA network ", color: "#2563EB" }))
      .toMatchObject({ ok: true, value: { name: "CPA network", color: "#2563eb" } });
    expect(validateTagInput({ name: " " }).ok).toBe(false);
    expect(validateTagInput({ name: "x".repeat(61) }).ok).toBe(false);
    expect(validateTagInput({ name: "Ok", color: "blue" }).ok).toBe(false);
    expect(validateTagInput({ name: "Renamed" }, { partial: true }).value)
      .toEqual({ name: "Renamed" });
    expect(validateTagInput({ color: "" }, { partial: true }).value)
      .toEqual({ color: null });
  });

  it("counts assignments per tag for the delete confirmation", () => {
    expect(withTagCounts(tags, links).map((t) => [t.name, t.contactCount, t.companyCount, t.assignmentCount]))
      .toEqual([
        ["CPA network", 2, 1, 3],
        ["Referral source", 1, 0, 1],
        ["Unused", 0, 0, 0],
      ]);
  });

  it("joins tags onto records sorted, and filters by tag", () => {
    const contacts = withTags(
      [{ id: "ct_1" }, { id: "ct_2" }, { id: "ct_3" }], tags, links, "contact_id");
    expect(contacts[0].tags.map((t) => t.name)).toEqual(["CPA network", "Referral source"]);
    expect(contacts[2].tags).toEqual([]);
    expect(filterByTag(contacts, "tg_a").map((c) => c.id)).toEqual(["ct_1", "ct_2"]);
    expect(filterByTag(contacts, "")).toHaveLength(3);
    const companies = withTags([{ id: "co_1" }], tags, links, "company_id");
    expect(companies[0].tags.map((t) => t.id)).toEqual(["tg_a"]);
  });

  it("contact/company saves carry tagIds replace-set and linkage ids", () => {
    const contact = validateContactInput({
      firstName: "Jane", tagIds: ["tg_a", "tg_a", " tg_b "],
      rentalTenantId: "tn_1", rentalVendorId: "", rentalContractorId: null,
    });
    expect(contact.ok).toBe(true);
    expect(contact.tagIds).toEqual(["tg_a", "tg_b"]);
    expect(contact.value).toMatchObject({
      rental_tenant_id: "tn_1", rental_vendor_id: null, rental_contractor_id: null,
    });
    // Absent tagIds/linkage stays absent (leave assignments/links alone).
    const plain = validateContactInput({ firstName: "Jane" }, { partial: true });
    expect(plain.tagIds).toBeUndefined();
    expect(plain.value).not.toHaveProperty("rental_tenant_id");
    expect(validateContactInput({ firstName: "J", tagIds: "tg_a" }).ok).toBe(false);
    expect(validateContactInput({ firstName: "J", rentalTenantId: 42 }).ok).toBe(false);

    const company = validateCompanyInput({
      name: "Acme", rentalVendorId: "vd_1", costCompanyName: " Acme CPA Group ",
      tagIds: [],
    });
    expect(company.tagIds).toEqual([]);
    expect(company.value).toMatchObject({
      rental_vendor_id: "vd_1", cost_company_name: "Acme CPA Group",
    });
    expect(validateCompanyInput({ name: "A", costCompanyName: " " }).value.cost_company_name)
      .toBeNull();
  });
});

describe("linkage names and Rental jumps (slice 4)", () => {
  it("joins names, unknown target keeps id with null name", () => {
    const [linked, dangling, plain] = withLinkNames([
      { id: "ct_1", rental_tenant_id: "tn_1", rental_vendor_id: "vd_1", rental_contractor_id: null },
      { id: "ct_2", rental_tenant_id: "tn_gone", rental_vendor_id: null, rental_contractor_id: "kr_1" },
      { id: "ct_3" },
    ], {
      tenants: [{ id: "tn_1", display_name: "Sam Tenant" }],
      vendors: [{ id: "vd_1", name: "Bayou Plumbing" }],
      contractors: [{ id: "kr_1", business_name: "BuildCo" }],
    });
    expect(linked).toMatchObject({
      rentalTenantName: "Sam Tenant", rentalVendorName: "Bayou Plumbing",
      rentalContractorName: null,
    });
    expect(dangling.rentalTenantName).toBeNull();
    expect(dangling.rentalContractorName).toBe("BuildCo");
    expect(plain.rentalTenantName).toBeNull();
  });

  it("jumps use only real Rental routes", () => {
    expect(rentalTenantUrl("tn 1"))
      .toBe("/forge/rental?section=tenants&recordType=tenant&recordId=tn%201");
    expect(rentalVendorUrl("vd_1")).toBe("/forge/rental?section=vendors");
    expect(rentalContractorUrl("kr_1")).toBe("/forge/rental?section=maintenance");
    expect(rentalTenantUrl(null)).toBeNull();
    expect(rentalVendorUrl("")).toBeNull();
  });
});

describe("CSV import parsing and mapping (slice 4)", () => {
  it("parses RFC-4180 quoting, CRLF, BOM, semicolons, duplicate headers", () => {
    const table = parseCsv(
      "﻿First Name,Last Name,Notes,Notes\r\n"
      + 'Jane,"Doe, CPA","said ""hi""\nthen left",x\r\n'
      + "Sam,Roe,,\r\n\r\n");
    expect(table.headers).toEqual(["First Name", "Last Name", "Notes", "Notes (2)"]);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]["Last Name"]).toBe("Doe, CPA");
    expect(table.rows[0].Notes).toBe('said "hi"\nthen left');
    const semi = parseCsv("Name;Email\nAcme;info@acme.com\n");
    expect(semi.headers).toEqual(["Name", "Email"]);
    expect(semi.rows[0].Email).toBe("info@acme.com");
    expect(parseCsv("")).toEqual({ headers: [], rows: [] });
  });

  it("suggests mappings from address-book headers without double-claiming", () => {
    expect(suggestCrmColumnMap("contacts",
      ["First Name", "Last Name", "E-mail", "Company", "Tags"]))
      .toEqual({
        firstName: "First Name", lastName: "Last Name", email: "E-mail",
        company: "Company", tags: "Tags",
      });
    // A lone Name column goes to fullName, not firstName.
    expect(suggestCrmColumnMap("contacts", ["Name", "Phone"]))
      .toEqual({ fullName: "Name", phone: "Phone" });
    expect(suggestCrmColumnMap("companies", ["Company Name", "City", "Type"]))
      .toEqual({ name: "Company Name", city: "City", kind: "Type" });
  });

  it("refuses unmapped required fields and columns not in the file", () => {
    expect(validateCrmColumnMap("contacts", { email: "Email" }, ["Email"]).ok).toBe(false);
    expect(validateCrmColumnMap("contacts", { fullName: "Name" }, ["Name"]).ok).toBe(true);
    expect(validateCrmColumnMap("companies", { name: "Nope" }, ["Name"]).ok).toBe(false);
    expect(validateCrmColumnMap("companies", { bogus: "Name", name: "Name" }, ["Name"]).ok)
      .toBe(false);
  });
});

describe("CSV import preview (slice 4)", () => {
  const hash = (content, occurrence) => `${content}#${occurrence}`;

  it("contacts: splits full name, resolves/creates companies, parses enums and tags", () => {
    const table = parseCsv([
      "Name,Email,Relationship,Company,Tags",
      "Jane Doe,jane@acme.com,CPA,Acme CPA Group,CPA network; Referral source",
      "Sam Roe,sam@new.com,tenant,New Firm LLC,CPA network",
      "Pat Lee,not-an-email,wizard,Acme CPA Group,",
    ].join("\n"));
    const preview = previewCrmImport("contacts", table, {
      fullName: "Name", email: "Email", relationship: "Relationship",
      company: "Company", tags: "Tags",
    }, {
      existing: [{ id: "ct_old", email: "jane@acme.com" }],
      companies: [{ id: "co_a", name: "Acme CPA Group" }],
      existingTags: [{ id: "tg_a", name: "CPA network" }],
      hashContent: hash,
    });
    expect(preview.counts).toEqual({
      rowCount: 3, importable: 2, errors: 1, duplicates: 0, warnings: 1,
    });
    expect(preview.rows[0].value).toMatchObject({
      first_name: "Jane", last_name: "Doe", relationship: "cpa",
    });
    expect(preview.rows[0].createsCompany).toBe(false);
    expect(preview.rows[0].warnings[0]).toContain("Possible duplicate");
    expect(preview.rows[1].createsCompany).toBe(true);
    expect(preview.companiesToCreate).toEqual(["New Firm LLC"]);
    expect(preview.tagsToCreate).toEqual(["Referral source"]);
    expect(preview.rows[2].value).toBeNull();
    expect(preview.rows[2].errors.join(" ")).toContain("wizard");
  });

  it("ambiguous company name is a row error, never a guess", () => {
    const table = parseCsv("First Name,Company\nJane,Acme\n");
    const preview = previewCrmImport("contacts", table,
      { firstName: "First Name", company: "Company" }, {
        companies: [
          { id: "co_1", name: "Acme" },
          { id: "co_2", name: "ACME" },
        ],
        hashContent: hash,
      });
    expect(preview.rows[0].value).toBeNull();
    expect(preview.rows[0].errors[0]).toContain("matches 2 existing companies");
    expect(preview.companiesToCreate).toEqual([]);
  });

  it("duplicate guard: identical rows both post once, re-import skips both", () => {
    const table = parseCsv("First Name,Email\nJane,jane@x.com\nJane,jane@x.com\n");
    const map = { firstName: "First Name", email: "Email" };
    const first = previewCrmImport("contacts", table, map, { hashContent: hash });
    expect(first.counts).toMatchObject({ importable: 2, duplicates: 0 });
    expect(first.rows[0].fingerprint).not.toBe(first.rows[1].fingerprint);
    const again = previewCrmImport("contacts", table, map, {
      hashContent: hash,
      importedFingerprints: new Set(first.rows.map((row) => row.fingerprint)),
    });
    expect(again.counts).toMatchObject({ importable: 0, duplicates: 2 });
    // Editing a field changes the fingerprint: corrected row posts as new.
    const edited = previewCrmImport("contacts",
      parseCsv("First Name,Email\nJane,jane@y.com\n"), map, {
        hashContent: hash,
        importedFingerprints: new Set(first.rows.map((row) => row.fingerprint)),
      });
    expect(edited.counts).toMatchObject({ importable: 1, duplicates: 0 });
  });

  it("companies: kind labels, website normalization, name/email warnings", () => {
    const table = parseCsv([
      "Company,Type,Website,Email,City",
      "Acme CPA Group,CPA firm,acmecpa.com,info@acmecpa.com,Beaumont",
      ",Vendor,,,",
    ].join("\n"));
    const preview = previewCrmImport("companies", table, {
      name: "Company", kind: "Type", website: "Website", email: "Email", city: "City",
    }, {
      existing: [{ id: "co_a", name: "acme cpa group", email: "info@acmecpa.com" }],
      hashContent: hash,
    });
    expect(preview.rows[0].value).toMatchObject({
      name: "Acme CPA Group", kind: "cpa_firm", website: "https://acmecpa.com/",
    });
    expect(preview.rows[0].warnings).toHaveLength(2);
    expect(preview.rows[1].errors[0]).toContain("company name is required");
    expect(preview.counts).toMatchObject({ importable: 1, errors: 1 });
  });

  it("error/duplicate rows create no companies or tags", () => {
    const table = parseCsv([
      "First Name,Email,Company,Tags",
      "Jane,not-an-email,Ghost Firm,Ghost Tag",
    ].join("\n"));
    const preview = previewCrmImport("contacts", table, {
      firstName: "First Name", email: "Email", company: "Company", tags: "Tags",
    }, { hashContent: hash });
    expect(preview.counts.errors).toBe(1);
    expect(preview.companiesToCreate).toEqual([]);
    expect(preview.tagsToCreate).toEqual([]);
  });
});
