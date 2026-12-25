import { describe, expect, it } from "vitest";
import {
  contactDisplayName,
  filterCompanies,
  filterContacts,
  normalizeWebsite,
  validateCompanyInput,
  validateContactInput,
  withCompanyNames,
  withContactCounts,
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
