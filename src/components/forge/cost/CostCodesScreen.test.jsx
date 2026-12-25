// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CostCodesScreen from "./CostCodesScreen";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CODES = [
  { id: "cc_a", parent_id: null, code: "01", name: "General", cost_type: "other", unit_of_measure: null, is_active: true, depth: 0, childCount: 1 },
  { id: "cc_b", parent_id: "cc_a", code: "01-100", name: "Supervision", cost_type: "labor", unit_of_measure: "MH", is_active: true, depth: 1, childCount: 0 },
];

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<CostCodesScreen />));
  return { container, root };
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("CostCodesScreen", () => {
  let mounted;
  beforeEach(() => {
    clearSWRCache();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, costCodes: CODES }),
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

  it("renders the tree with edit and delete on every code", async () => {
    mounted = mount();
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("01 — General");
    expect(text).toContain("01-100 — Supervision");
    expect(text).toContain("Labor");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons.filter((label) => label === "Edit")).toHaveLength(2);
    expect(buttons.filter((label) => label === "Delete")).toHaveLength(2);
    expect(buttons).toContain("Add cost code");
  });

  it("shows the not-applied banner instead of a broken screen (negative control)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "Cost Tracking is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    mounted = mount();
    await flush();
    expect(mounted.container.textContent).toContain("has not been applied");
  });
});
