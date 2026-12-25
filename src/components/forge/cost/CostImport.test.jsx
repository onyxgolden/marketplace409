// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CostImportSection from "./CostImportSection";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PROJECTS = [{ id: "p1", label: "TA-27 — Turnaround (Acme / Plant 1)" }];
const MAPPINGS = [{
  id: "m1", name: "Acme billing", company_name: "Acme", project_id: "p1",
  column_map: { txnDate: "Date", amount: "Amount", costCode: "Cost Code" }, defaults: {},
}];
const BATCHES = [{
  id: "b1", file_name: "billing.csv", mapping_name: "Acme billing",
  row_count: 3, imported_count: 2, error_count: 1, duplicate_count: 0, imported_total: 1500,
}];

function mount(element) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  return { container, root };
}
async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

describe("CostImportSection", () => {
  let mounted;
  beforeEach(() => {
    clearSWRCache();
    vi.stubGlobal("fetch", vi.fn(async (path) => ({
      ok: true,
      json: async () => {
        const url = String(path);
        if (url.includes("import-mappings")) return { success: true, mappings: MAPPINGS };
        if (url.includes("import-batches")) return { success: true, batches: BATCHES };
        return { success: true };
      },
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

  it("renders file pick, saved mappings, all-or-nothing rule, and import history", async () => {
    mounted = mount(<CostImportSection projects={PROJECTS} />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("Import transactions (CSV / Excel)");
    expect(text).toContain("Acme billing (Acme)");
    expect(text).toContain("All-or-nothing");
    expect(text).toContain("good rows import and bad rows skip");
    expect(text).toContain("billing.csv — imported 2 of 3 rows ($1,500.00)");
    expect(text).toContain("1 skipped with errors");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Preview import");
    expect(buttons).toContain("Edit");
    expect(buttons).toContain("Delete");
    expect(buttons).toContain("Delete record");
    const fileInput = mounted.container.querySelector('input[type="file"]');
    expect(fileInput.getAttribute("accept")).toContain(".xlsx");
  });

  it("shows the not-applied banner instead of a broken section (negative control)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "Cost Tracking is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    mounted = mount(<CostImportSection projects={PROJECTS} />);
    await flush();
    expect(mounted.container.textContent).toContain("has not been applied");
  });
});
