import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildImportPreview,
  parseCsv,
  parseImportAmount,
  parseImportDate,
  suggestColumnMap,
  validateColumnMap,
  validateMappingInput,
} from "./costImport";

const hashFn = (text) => createHash("sha256").update(text).digest("hex");
const CODES = [
  { id: "cc1", parent_id: null, code: "01", name: "General" },
  { id: "cc2", parent_id: "cc1", code: "01-100", name: "Supervision" },
  { id: "cc3", parent_id: null, code: "02", name: "Piping" },
];
const PROJECTS = [{ id: "p1", name: "Turnaround", project_code: "TA-27" }];
const PACKAGES = [{ id: "wp1", code: "WP-1", title: "Package 1" }];
const MAP = { txnDate: "Date", amount: "Amount", costCode: "Cost Code", vendor: "Vendor", comment: "Memo" };

function preview(csv, extra = {}) {
  const { headers, rows } = parseCsv(csv);
  return buildImportPreview({
    headers, rows, columnMap: MAP, defaults: { projectId: "p1" },
    costCodes: CODES, projects: PROJECTS, workPackages: PACKAGES,
    existingFingerprints: new Set(), hashFn, ...extra,
  });
}

describe("parseCsv", () => {
  it("parses quoted commas, embedded newlines, escapes, CRLF, and BOM", () => {
    const { headers, rows } = parseCsv(
      "﻿Date,Amount,Cost Code,Vendor,Memo\r\n"
      + '12/20/2026,"$1,234.56",01-100,"Acme, Inc.","line one\nline ""two"""\r\n'
      + "12/21/2026,(500.00),02,Crane Co,credit\r\n",
    );
    expect(headers).toEqual(["Date", "Amount", "Cost Code", "Vendor", "Memo"]);
    expect(rows).toHaveLength(2);
    expect(rows[0].Vendor).toBe("Acme, Inc.");
    expect(rows[0].Memo).toBe('line one\nline "two"');
    expect(rows[1].Amount).toBe("(500.00)");
  });

  it("detects semicolon and tab delimiters; blank rows drop; duplicate headers disambiguate", () => {
    const semi = parseCsv("Date;Amount;Amount\n2026-12-20;100;100\n\n");
    expect(semi.headers).toEqual(["Date", "Amount", "Amount (2)"]);
    expect(semi.rows).toHaveLength(1);
    const tab = parseCsv("Date\tAmount\n2026-12-20\t100");
    expect(tab.rows[0].Amount).toBe("100");
  });
});

describe("cell parsing", () => {
  it("amounts: currency, commas, parentheses credit, trailing minus, junk refused", () => {
    expect(parseImportAmount("$1,234.56")).toBe(1234.56);
    expect(parseImportAmount("(1,234.56)")).toBe(-1234.56);
    expect(parseImportAmount("500-")).toBe(-500);
    expect(parseImportAmount(42.5)).toBe(42.5);
    expect(parseImportAmount("")).toBeNull();
    expect(parseImportAmount("abc")).toBeNull();
    expect(parseImportAmount("1.2.3")).toBeNull();
  });

  it("dates: ISO, US slash, named month; impossible dates refused", () => {
    expect(parseImportDate("2026-12-20")).toBe("2026-12-20");
    expect(parseImportDate("12/20/2026")).toBe("2026-12-20");
    expect(parseImportDate("12/20/26")).toBe("2026-12-20");
    expect(parseImportDate("20 Dec 2026")).toBe("2026-12-20");
    expect(parseImportDate("Dec 20, 2026")).toBe("2026-12-20");
    expect(parseImportDate("2026-02-30")).toBeNull();
    expect(parseImportDate("13/01/2026")).toBeNull();
    expect(parseImportDate("not a date")).toBeNull();
  });
});

describe("mapping", () => {
  it("suggests columns from common billing headers", () => {
    expect(suggestColumnMap(["Posting Date", "Billed Amount", "Cost Code", "Supplier", "Invoice Number"]))
      .toEqual({
        txnDate: "Posting Date", amount: "Billed Amount", costCode: "Cost Code",
        vendor: "Supplier", poRef: "Invoice Number",
      });
  });

  it("validateColumnMap requires date/amount/cost code/project and real headers", () => {
    const bad = validateColumnMap({ txnDate: "Nope" }, ["Date"], {});
    expect(bad.ok).toBe(false);
    expect(bad.errors.txnDate).toContain("not in this file");
    expect(bad.errors.amount).toContain("Amount");
    expect(bad.errors.project).toContain("project");
    const good = validateColumnMap(MAP, Object.keys(MAP).map((k) => MAP[k]), { projectId: "p1" });
    expect(good.ok).toBe(true);
  });

  it("validateMappingInput cleans and requires required fields mapped", () => {
    const ok = validateMappingInput({
      name: " ETS billing ", companyName: "ETS", projectId: "p1",
      columnMap: MAP, defaults: { vendor: "ETS" },
    });
    expect(ok.ok).toBe(true);
    expect(ok.value.name).toBe("ETS billing");
    expect(ok.value.column_map).toEqual(MAP);
    const missing = validateMappingInput({ name: "X", columnMap: { txnDate: "Date" } });
    expect(missing.ok).toBe(false);
    expect(missing.errors.columnMap).toContain("Amount");
    const unknown = validateMappingInput({ name: "X", columnMap: { ...MAP, bogus: "Z" } });
    expect(unknown.ok).toBe(false);
  });
});

describe("buildImportPreview", () => {
  const CSV = "Date,Amount,Cost Code,Vendor,Memo\n"
    + '12/20/2026,"$1,000.00",01-100,Acme,supervision\n'
    + "12/21/2026,250.50,99-999,Ghost Co,unknown code\n"
    + "not-a-date,100,02,Crane Co,bad date\n"
    + "12/22/2026,(100.00),01 > 01-100,Acme,credit by path\n";

  it("validates per row: good rows importable, bad rows carry plain errors, nothing silently created", () => {
    const result = preview(CSV);
    expect(result.ok).toBe(true);
    expect(result.summary).toEqual({
      rowCount: 4, importableCount: 2, errorCount: 2, duplicateCount: 0, importableTotal: 900,
    });
    expect(result.rows[0].value).toMatchObject({
      project_id: "p1", cost_code_id: "cc2", txn_date: "2026-12-20", amount: 1000, vendor: "Acme",
    });
    expect(result.rows[1].errors[0]).toContain('Cost code "99-999" was not found');
    expect(result.rows[2].errors[0]).toContain("not a readable date");
    expect(result.rows[3].value.amount).toBe(-100);
    expect(result.rows[3].value.cost_code_id).toBe("cc2");
  });

  it("wrong cost-code path ancestry is a row error naming the real path", () => {
    const result = preview("Date,Amount,Cost Code,Vendor,Memo\n12/20/2026,100,02 > 01-100,Acme,x\n");
    expect(result.rows[0].errors[0]).toContain('does not match the code tree (found "01 > 01-100")');
  });

  it("duplicate protection: same rows reproduce fingerprints; identical rows in one file both import", () => {
    const csv = "Date,Amount,Cost Code,Vendor,Memo\n"
      + "12/20/2026,100,02,Crane Co,day rate\n"
      + "12/20/2026,100,02,Crane Co,day rate\n"
      + "12/21/2026,100,02,Crane Co,day rate\n";
    const first = preview(csv);
    expect(first.summary.importableCount).toBe(3);
    const fingerprints = first.rows.map((row) => row.fingerprint);
    expect(new Set(fingerprints).size).toBe(3);
    // Re-import of the same file: every row is a duplicate.
    const again = preview(csv, { existingFingerprints: new Set(fingerprints) });
    expect(again.summary).toMatchObject({ importableCount: 0, duplicateCount: 3, errorCount: 0 });
    // Same rows in a different order/file still collide on content.
    const shuffled = preview(
      "Date,Amount,Cost Code,Vendor,Memo\n12/21/2026,100,02,Crane Co,day rate\n",
      { existingFingerprints: new Set(fingerprints) },
    );
    expect(shuffled.summary.duplicateCount).toBe(1);
    // An edited amount is a different row (posts as new -- flagged).
    const edited = preview(
      "Date,Amount,Cost Code,Vendor,Memo\n12/20/2026,101,02,Crane Co,day rate\n",
      { existingFingerprints: new Set(fingerprints) },
    );
    expect(edited.summary.importableCount).toBe(1);
  });

  it("project/work-package columns resolve by code; unknown values are row errors", () => {
    const { headers, rows } = parseCsv(
      "Date,Amount,Cost Code,Job,WP\n"
      + "12/20/2026,100,02,TA-27,WP-1\n"
      + "12/20/2026,100,02,NOPE,WP-1\n"
      + "12/20/2026,100,02,TA-27,WP-9\n",
    );
    const result = buildImportPreview({
      headers, rows,
      columnMap: { txnDate: "Date", amount: "Amount", costCode: "Cost Code", project: "Job", workPackage: "WP" },
      defaults: {}, costCodes: CODES, projects: PROJECTS, workPackages: PACKAGES,
      existingFingerprints: new Set(), hashFn,
    });
    expect(result.rows[0].value).toMatchObject({ project_id: "p1", work_package_id: "wp1" });
    expect(result.rows[1].errors[0]).toContain('Project "NOPE" was not found');
    expect(result.rows[2].errors[0]).toContain('Work package "WP-9" was not found');
  });

  it("quantity/man-hours/tags parse; negative quantity refused", () => {
    const { headers, rows } = parseCsv(
      "Date,Amount,Cost Code,Qty,Hrs,Tags\n"
      + "12/20/2026,100,02,4,32,Area 8; Piping\n"
      + "12/20/2026,100,02,-1,32,\n",
    );
    const result = buildImportPreview({
      headers, rows,
      columnMap: { txnDate: "Date", amount: "Amount", costCode: "Cost Code", quantity: "Qty", manHours: "Hrs", tags: "Tags" },
      defaults: { projectId: "p1" }, costCodes: CODES, projects: PROJECTS, workPackages: PACKAGES,
      existingFingerprints: new Set(), hashFn,
    });
    expect(result.rows[0].value).toMatchObject({ quantity: 4, man_hours: 32, tags: ["Area 8", "Piping"] });
    expect(result.rows[1].errors[0]).toContain("Quantity");
  });
});
