import { describe, expect, it } from "vitest";
import { validateCostTransactionInput } from "./costTransactions";

const valid = {
  projectId: "p1", costCodeId: "cc1", txnDate: "2026-12-24", amount: 1250.5,
};

describe("validateCostTransactionInput", () => {
  it("normalizes a full create payload", () => {
    const { ok, value } = validateCostTransactionInput({
      ...valid, workPackageId: "wp1", quantity: "10", manHours: 40,
      vendor: " Acme ", poRef: "PO-9", comment: "Week 1", tags: ["area-1", "area-1", " mech "],
      attachments: [{ name: "invoice.pdf", url: "https://x/y" }],
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      project_id: "p1", cost_code_id: "cc1", work_package_id: "wp1",
      txn_date: "2026-12-24", amount: 1250.5, quantity: 10, man_hours: 40,
      vendor: "Acme", po_ref: "PO-9", tags: ["area-1", "mech"],
      attachments: [{ name: "invoice.pdf", url: "https://x/y" }],
    });
  });

  it("defaults optional fields to null/empty and allows negative credit amounts", () => {
    const { ok, value } = validateCostTransactionInput({ ...valid, amount: -500 });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      amount: -500, work_package_id: null, quantity: null, man_hours: null,
      vendor: null, tags: [], attachments: [],
    });
  });

  it("rejects missing project/code/date/amount (negative controls)", () => {
    for (const patch of [{ projectId: "" }, { costCodeId: null }, { txnDate: "" }, { amount: "" }, { amount: "abc" }]) {
      expect(validateCostTransactionInput({ ...valid, ...patch }).ok).toBe(false);
    }
  });

  it("rejects impossible dates and negative quantity/hours (negative controls)", () => {
    expect(validateCostTransactionInput({ ...valid, txnDate: "2026-02-30" }).ok).toBe(false);
    expect(validateCostTransactionInput({ ...valid, txnDate: "12/24/2026" }).ok).toBe(false);
    expect(validateCostTransactionInput({ ...valid, quantity: -1 }).ok).toBe(false);
    expect(validateCostTransactionInput({ ...valid, manHours: -0.5 }).ok).toBe(false);
    expect(validateCostTransactionInput({ ...valid, quantity: "many" }).ok).toBe(false);
  });

  it("rejects malformed tags/attachments (negative controls)", () => {
    expect(validateCostTransactionInput({ ...valid, tags: "area-1" }).ok).toBe(false);
    expect(validateCostTransactionInput({ ...valid, attachments: [{ url: "https://x" }] }).ok).toBe(false);
    expect(validateCostTransactionInput({ ...valid, attachments: "invoice.pdf" }).ok).toBe(false);
  });

  it("partial mode only returns present fields and can clear optionals", () => {
    const { ok, value } = validateCostTransactionInput(
      { amount: 99, workPackageId: null, vendor: "" }, { partial: true },
    );
    expect(ok).toBe(true);
    expect(value).toEqual({ amount: 99, work_package_id: null, vendor: null });
  });

  it("partial mode still refuses blank required fields (negative control)", () => {
    expect(validateCostTransactionInput({ projectId: " " }, { partial: true }).ok).toBe(false);
    expect(validateCostTransactionInput({ amount: null }, { partial: true }).ok).toBe(false);
  });
});
