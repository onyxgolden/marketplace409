// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TimekeeperScreen from "./TimekeeperScreen";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;

async function render() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<TimekeeperScreen />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  clearSWRCache();
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true, status: 200,
    json: async () => ({
      success: true,
      jobs: [{
        id: "job1", name: "Demo Turnaround (synthetic)", is_demo: true,
        ot_preset: "turnaround_7x12", per_diem_rule: "worked_day",
      }],
      crafts: [{ id: "c1", job_id: "job1", code: "PF", name: "Pipefitter", rate_cents: 4800, burden_pct: 30 }],
      workers: [{
        id: "w1", job_id: "job1", craft_id: "c1", full_name: "Demo Worker 01",
        payroll_employee_id: "DEMO-0001", per_diem_eligible: true, status: "active",
      }],
      timesheets: [{
        id: "ts1", job_id: "job1", work_date: "2026-12-21", crew_name: "Crew A",
        foreman_name: "Demo Foreman", status: "draft",
      }],
      entries: [{
        id: "e1", timesheet_id: "ts1", worker_id: "w1", craft_id: "c1",
        work_date: "2026-12-21", cost_code: "AREA-10", hours: 12,
        st_hundredths: 800, ot_hundredths: 400, dt_hundredths: 0,
      }],
      revisions: [], exports: [],
    }),
  })));
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

describe("TimekeeperScreen", () => {
  it("shows crew sheet bulk entry, demo seed, and ST/OT totals", async () => {
    await render();
    expect(container.textContent).toContain("Timekeeper");
    expect(container.textContent).toContain("no SSNs, no bank data, no tax filing");
    expect(container.textContent).toContain("Seed synthetic 40-man demo crew");
    expect(container.textContent).toContain("Demo Worker 01");
    expect(container.textContent).toContain("ST 8.00");
    expect(container.textContent).toContain("OT 4.00");
    const buttons = [...container.querySelectorAll("button")]
      .map((button) => button.textContent);
    expect(buttons).toContain("Save crew sheet");
    expect(buttons).toContain("Foreman approve");
  });

  it("shows plain-words not-applied state pre-migration", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false, status: 503,
      json: async () => ({
        error: "Timekeeper is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    await render();
    expect(container.textContent).toContain("has not been applied");
    expect(container.textContent).toContain("Jason gives the word");
  });
});
