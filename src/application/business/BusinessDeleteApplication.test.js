import { describe, expect, it, vi } from "vitest";

import { BusinessDeleteApplication } from "./BusinessDeleteApplication";

function createSupabaseMock({ deleteError = null, deleteRows = [{ id: "business-1" }] } = {}) {
  const deleteSelect = vi.fn(async () => ({
    data: deleteRows,
    error: deleteError,
  }));
  const deleteEq = vi.fn(() => ({
    select: deleteSelect,
  }));

  const deleteOperation = vi.fn(() => ({
    eq: deleteEq,
  }));

  const from = vi.fn((table) => {
    expect(table).toBe("businesses");

    return {
      delete: deleteOperation,
    };
  });

  return {
    from,
    mocks: {
      from,
      deleteOperation,
      deleteEq,
    },
  };
}

describe("BusinessDeleteApplication", () => {
  it("deletes a business", async () => {
    const supabase = createSupabaseMock();

    const application = new BusinessDeleteApplication({
      supabase,
    });

    const result = await application.deleteBusiness({
      businessId: "business-1",
    });

    expect(supabase.mocks.from).toHaveBeenCalledWith("businesses");
    expect(supabase.mocks.deleteEq).toHaveBeenCalledWith(
      "id",
      "business-1",
    );

    expect(result).toEqual({
      ok: true,
      reload: true,
      message: "Business deleted",
    });
  });

  it("reports failure instead of false success when a delete touches zero rows", async () => {
    const supabase = createSupabaseMock({ deleteRows: [] });

    const application = new BusinessDeleteApplication({
      supabase,
    });

    const result = await application.deleteBusiness({
      businessId: "business-1",
    });

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/wasn't deleted/i);
  });

  it("normalizes delete failures", async () => {
    const deleteError = {
      message: "Delete failed",
    };

    const supabase = createSupabaseMock({
      deleteError,
    });

    const application = new BusinessDeleteApplication({
      supabase,
    });

    const result = await application.deleteBusiness({
      businessId: "business-1",
    });

    expect(result).toEqual({
      ok: false,
      message: "Delete failed",
      error: deleteError,
    });
  });

  it("provides a fallback delete error message", async () => {
    const deleteError = {};

    const supabase = createSupabaseMock({
      deleteError,
    });

    const application = new BusinessDeleteApplication({
      supabase,
    });

    const result = await application.deleteBusiness({
      businessId: "business-1",
    });

    expect(result).toEqual({
      ok: false,
      message: "Error deleting business",
      error: deleteError,
    });
  });
});
