import { describe, expect, it } from "vitest";
import {
  closedAtForStage,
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
