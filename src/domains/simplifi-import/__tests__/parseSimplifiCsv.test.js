import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSimplifiCsv } from "../parseSimplifiCsv";

const fixture = readFileSync(
  resolve(fileURLToPath(new URL(".", import.meta.url)), "fixtures/basic.csv"),
  "utf8",
);

describe("parseSimplifiCsv", () => {
  it("parses quoted cells, signed cents, tags, pending state, and calendar dates", () => {
    const result = parseSimplifiCsv(fixture);
    expect(result).toMatchObject({ row_count: 3, byte_length: Buffer.byteLength(fixture) });
    expect(result.batch_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.rows[0]).toMatchObject({
      account_name: "Business Checking",
      date: "2026-08-01",
      amount_cents: 150000,
      status: "cleared",
    });
    expect(result.rows[1]).toMatchObject({
      amount_cents: -12543,
      tags: ["Rental", "Property A"],
      notes: "Meter, main house",
    });
    expect(result.rows[2].status).toBe("pending");
  });

  it("reports unknown columns without persisting them on rows", () => {
    const result = parseSimplifiCsv("Account,Date,Payee,Amount,Mystery\nChecking,8/1/2026,A,1.00,x");
    expect(result.unknown_headers).toEqual(["Mystery"]);
    expect(result.rows[0]).not.toHaveProperty("mystery");
  });

  it.each([
    ["Aug 22, 2026", "2026-08-22"],
    ["Jan 2, 2025", "2025-01-02"],
    ["dec 31, 2024", "2024-12-31"],
  ])("parses Simplifi export date %s", (sourceDate, expectedDate) => {
    const result = parseSimplifiCsv(
      `Account,Date,Payee,Amount\nChecking,"${sourceDate}",A,1.00`,
    );
    expect(result.rows[0].date).toBe(expectedDate);
  });

  it.each([
    ["", "required"],
    ["Account,Date,Payee,Amount\nChecking,2/30/2026,A,1.00", "invalid date"],
    ['Account,Date,Payee,Amount\nChecking,"Foo 22, 2026",A,1.00', "invalid date"],
    ['Account,Date,Payee,Amount\nChecking,"Feb 30, 2026",A,1.00', "invalid date"],
    ["Account,Date,Payee,Amount\nChecking,8/1/2026,A,one", "invalid amount"],
    ["Account,Date,Payee\nChecking,8/1/2026,A", "missing required headers"],
    ['Account,Date,Payee,Amount\nChecking,8/1/2026,"A,1.00', "unterminated"],
  ])("fails closed for malformed input", (csv, message) => {
    expect(() => parseSimplifiCsv(csv)).toThrow(message);
  });

  it("parses the Simplifi Reviewed column instead of dropping it as unknown", () => {
    const result = parseSimplifiCsv(
      [
        "Date,Account,Check #,Reviewed,Status,Payee,Category,Split,Tags,Amount",
        "8/1/2026,Checking,,Yes,Cleared,Synthetic A,Utilities,No,,-10.00",
        "8/2/2026,Checking,,No,Cleared,Synthetic B,Utilities,No,,-20.00",
        "8/3/2026,Checking,,,Cleared,Synthetic C,Utilities,No,,-30.00",
        "8/4/2026,Checking,,TRUE,Cleared,Synthetic D,Utilities,No,,-40.00",
      ].join("\n"),
    );
    expect(result.unknown_headers).toEqual([]);
    expect(result.rows.map((row) => row.reviewed)).toEqual([true, false, false, true]);
  });

  it("marks reviewed unknown (null) when the export has no Reviewed column", () => {
    const result = parseSimplifiCsv(fixture);
    expect(result.rows.map((row) => row.reviewed)).toEqual([null, null, null]);
  });

  it("never guesses reviewed for an unrecognized value", () => {
    const result = parseSimplifiCsv(
      "Account,Date,Payee,Amount,Reviewed\nChecking,8/1/2026,A,1.00,maybe",
    );
    expect(result.rows[0].reviewed).toBeNull();
    expect(result.has_reviewed_column).toBe(true);
  });

  it("reports has_reviewed_column false when the header is absent", () => {
    expect(parseSimplifiCsv(fixture).has_reviewed_column).toBe(false);
  });

  it("rejects explicit byte and row cap overflow rather than truncating", () => {
    expect(() => parseSimplifiCsv(fixture, { maximumBytes: 10 })).toThrow("10 bytes or smaller");
    expect(() => parseSimplifiCsv(fixture, { maximumRows: 2 })).toThrow("2 rows or fewer");
  });
});
