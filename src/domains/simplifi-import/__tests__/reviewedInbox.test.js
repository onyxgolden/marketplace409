import { describe, expect, it } from "vitest";
import {
  defaultReviewFilter,
  describeReviewedInbox,
  selectApprovableRows,
  summarizeReviewedInbox,
} from "../reviewedInbox";
import { fingerprintSimplifiRows } from "../fingerprintSimplifiRows";

// Synthetic rows only -- shaped like classified preview rows.
const rows = [
  { fingerprint: "a", approvable: true, reviewed: true },
  { fingerprint: "b", approvable: true, reviewed: false },
  { fingerprint: "c", approvable: true, reviewed: false },
  { fingerprint: "d", approvable: false, reviewed: false },
  { fingerprint: "e", approvable: true, reviewed: null },
];

describe("summarizeReviewedInbox", () => {
  it("counts reviewed, needs-review, and unknown rows, approvable split out", () => {
    expect(summarizeReviewedInbox(rows)).toEqual({
      row_count: 5,
      reviewed_count: 1,
      needs_review_count: 3,
      unknown_count: 1,
      approvable_reviewed_count: 1,
      approvable_needs_review_count: 2,
      approvable_unknown_count: 1,
      has_reviewed_column: true,
    });
  });

  it("reports no Reviewed column when every row is unknown", () => {
    const inbox = summarizeReviewedInbox([{ approvable: true, reviewed: null }]);
    expect(inbox.has_reviewed_column).toBe(false);
    expect(inbox.unknown_count).toBe(1);
  });

  it("handles an empty or missing row list", () => {
    expect(summarizeReviewedInbox([]).row_count).toBe(0);
    expect(summarizeReviewedInbox(undefined).has_reviewed_column).toBe(false);
  });
});

describe("defaultReviewFilter", () => {
  it("defaults to reviewed-only when the export carries review state", () => {
    expect(defaultReviewFilter(summarizeReviewedInbox(rows))).toBe("reviewed");
  });

  it("defaults to all rows when the export has no Reviewed column", () => {
    expect(
      defaultReviewFilter(summarizeReviewedInbox([{ approvable: true, reviewed: null }])),
    ).toBe("all");
  });
});

describe("selectApprovableRows", () => {
  it("reviewed filter takes only approvable reviewed rows", () => {
    expect(selectApprovableRows(rows, "reviewed").map((row) => row.fingerprint)).toEqual(["a"]);
  });

  it("needs-review filter takes only approvable unreviewed rows", () => {
    expect(selectApprovableRows(rows, "needs_review").map((row) => row.fingerprint)).toEqual([
      "b",
      "c",
    ]);
  });

  it("all filter keeps unknown-state rows importable and honors the batch limit", () => {
    expect(selectApprovableRows(rows, "all", 2).map((row) => row.fingerprint)).toEqual(["a", "b"]);
    expect(selectApprovableRows(rows, "all").map((row) => row.fingerprint)).toEqual([
      "a",
      "b",
      "c",
      "e",
    ]);
  });
});

describe("describeReviewedInbox", () => {
  it("spells the inbox out in plain words", () => {
    const text = describeReviewedInbox(summarizeReviewedInbox(rows));
    expect(text).toContain("3 of 5 transactions still need review");
    expect(text).toContain("1 is marked reviewed");
  });

  it("says plainly when the export cannot tell us", () => {
    const text = describeReviewedInbox(
      summarizeReviewedInbox([{ approvable: true, reviewed: null }]),
    );
    expect(text).toContain("no Reviewed column");
  });

  it("celebrates a clear inbox without inventing counts", () => {
    const text = describeReviewedInbox(
      summarizeReviewedInbox([{ approvable: true, reviewed: true }]),
    );
    expect(text).toContain("nothing is waiting on review");
  });
});

describe("reviewed state never changes transaction identity", () => {
  it("fingerprints are identical whether a row is reviewed or not", () => {
    const base = {
      account_name: "Checking",
      date: "2026-08-01",
      payee: "Synthetic Payee",
      amount_cents: -1234,
      category: "Utilities",
      tags: [],
      notes: "",
      check_number: "",
      status: "cleared",
      split_identity: "no",
    };
    const options = {
      accountMappings: { checking: { id: "acct_1", account_type: "checking", scope: "business" } },
      secret: "test-only-secret",
    };
    const [reviewed] = fingerprintSimplifiRows([{ ...base, reviewed: true }], options);
    const [unreviewed] = fingerprintSimplifiRows([{ ...base, reviewed: false }], options);
    expect(reviewed.fingerprint).toBe(unreviewed.fingerprint);
    expect(reviewed.evidence_hash).toBe(unreviewed.evidence_hash);
  });
});
