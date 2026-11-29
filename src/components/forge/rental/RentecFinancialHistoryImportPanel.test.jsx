// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import RentecFinancialHistoryImportPanel from "./RentecFinancialHistoryImportPanel.jsx";

function mountPanel(ui) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => { root.render(ui); });
  return { container, root };
}
function unmountPanel({ container, root }) {
  act(() => { root.unmount(); });
  container.remove();
}
async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}
function findButtonByText(container, text) {
  const button = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent.trim() === text);
  if (!button) throw new Error(`No button found with text "${text}". Buttons: ${Array.from(container.querySelectorAll("button")).map((b) => JSON.stringify(b.textContent.trim())).join(", ")}`);
  return button;
}
async function clickButtonAndFlush(button) {
  await act(async () => { button.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

function previewBody({ eligibleByYear = [], heldBackCommissions = { count: 0, amountCents: 0 }, excludedZeroAmountCount = 0, cutoffDate = "2026-08-23", skippedByCutoffTotalsByYear = {}, notes = [], items = [] } = {}) {
  return {
    success: true, status: "preview_only",
    cutoffDate,
    preview: { cutoffDate, notes, classificationCounts: { alreadyRepresented: 4128, safeMissing: 1290, ambiguous: 0, conflict: 63, unsupported: 199, skippedByCutoff: 0 }, skippedByCutoffTotalsByYear, items },
    batchPlan: { eligibleByYear, heldBackCommissions, excludedZeroAmountCount },
  };
}

function setInputValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  act(() => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
}

function fetchRouter({ preview, approve } = {}) {
  return vi.fn((url) => {
    const href = String(url);
    if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => preview });
    if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: true, json: async () => approve });
    throw new Error(`Unexpected fetch: ${href}`);
  });
}

describe("RentecFinancialHistoryImportPanel (static markup)", () => {
  it("never calls Rentec and never shows an approval action before any preview has run", () => {
    const markup = renderToStaticMarkup(<RentecFinancialHistoryImportPanel />);
    expect(markup).toContain("Preview only");
    expect(markup).not.toContain("Approve");
    expect(markup).not.toContain("Confirm");
  });
});

describe("RentecFinancialHistoryImportPanel preview", () => {
  let mounted;
  afterEach(() => {
    if (mounted) { unmountPanel(mounted); mounted = null; }
    vi.unstubAllGlobals();
  });

  it("never calls the preview endpoint before the button is clicked", async () => {
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the yearly batch plan with counts and dollar totals after running the preview", async () => {
    const fetchMock = fetchRouter({
      preview: previewBody({ eligibleByYear: [
        { year: "2019", count: 23, incomeCents: 94832, expenseCents: 51200, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] },
        { year: "2020", count: 5, incomeCents: 12000, expenseCents: 3400, otherCents: 0, sourceRecordIds: ["3:none"] },
      ] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("2019");
    expect(mounted.container.textContent).toContain("$948.32");
    expect(mounted.container.textContent).toContain("2020");
    expect(mounted.container.textContent).toContain("$120.00");
  });

  it("shows classification counts as aggregate numbers only", async () => {
    const fetchMock = fetchRouter({ preview: previewBody() });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("4128");
    expect(mounted.container.textContent).toContain("1290");
  });

  it("shows a note about held-back Commissions rows without exposing any per-row detail", async () => {
    const fetchMock = fetchRouter({ preview: previewBody({ heldBackCommissions: { count: 20, amountCents: 76673019 } }) });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("20 rows");
    expect(mounted.container.textContent).toContain("$766,730.19");
    expect(mounted.container.textContent).toContain("held back for manual review");
  });

  it("shows a note about excluded $0.00 rows without exposing any per-row detail", async () => {
    const fetchMock = fetchRouter({ preview: previewBody({ excludedZeroAmountCount: 40 }) });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("40 rows");
    expect(mounted.container.textContent).toContain("$0.00 amount excluded automatically");
  });

  it("never renders a raw sourceRecordId, transaction id, or category name anywhere on the page", async () => {
    const fetchMock = fetchRouter({
      preview: previewBody({ eligibleByYear: [{ year: "2021", count: 1, incomeCents: 1000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["123456789:none"] }] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).not.toContain("123456789");
    expect(mounted.container.innerHTML).not.toContain("123456789");
  });

  it("only enables the Approve button for the oldest pending year", async () => {
    const fetchMock = fetchRouter({
      preview: previewBody({ eligibleByYear: [
        { year: "2019", count: 1, incomeCents: 100, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none"] },
        { year: "2020", count: 1, incomeCents: 100, expenseCents: 0, otherCents: 0, sourceRecordIds: ["2:none"] },
      ] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
    expect(findButtonByText(mounted.container, "Approve 2020").disabled).toBe(true);
  });
});

describe("RentecFinancialHistoryImportPanel approval flow", () => {
  let mounted;
  afterEach(() => {
    if (mounted) { unmountPanel(mounted); mounted = null; }
    vi.unstubAllGlobals();
  });

  const singleYearPreview = previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] });

  it("requires an explicit confirmation before approving — clicking Approve does not immediately call the API", async () => {
    const fetchMock = fetchRouter({ preview: singleYearPreview });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    const callsBefore = fetchMock.mock.calls.length;
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    expect(mounted.container.textContent).toContain("Confirm: import 2 rows for 2019");
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it("cancelling the confirmation never calls the approve route", async () => {
    const fetchMock = fetchRouter({ preview: singleYearPreview });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Cancel"));
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("approve"))).toBe(true);
  });

  it("sends exactly that year's sourceRecordIds to the approve route on confirmation", async () => {
    const fetchMock = fetchRouter({
      preview: singleYearPreview,
      approve: { success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 },
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));

    const approveCall = fetchMock.mock.calls.find(([url]) => String(url).includes("rentec-financial-history-import-approve"));
    expect(approveCall).toBeTruthy();
    const sentBody = JSON.parse(approveCall[1].body);
    expect(sentBody.sourceRecordIds).toEqual(["1:none", "2:none"]);
    expect(sentBody.importBatchId).toBeTruthy();
  });

  // Regression: the panel used to auto-refresh the preview right after a successful approval —
  // a second full-account Rentec fetch fired back-to-back with the one the approval itself already
  // did, which could hit Rentec's own rate limit and leave the page showing stale "Ready" status
  // even though the approval had genuinely succeeded. "Done" must reflect the approval response
  // alone, never a follow-up preview call.
  it("shows Done immediately from the approval response alone, without any follow-up preview fetch", async () => {
    const fetchMock = fetchRouter({
      preview: singleYearPreview,
      approve: { success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 },
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    const previewCallsBefore = fetchMock.mock.calls.filter(([url]) => String(url).includes("preview")).length;
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    const previewCallsAfter = fetchMock.mock.calls.filter(([url]) => String(url).includes("preview")).length;
    expect(previewCallsAfter).toBe(previewCallsBefore);
    expect(mounted.container.textContent).toContain("Done — 2 imported");
    expect(mounted.container.querySelector("button")?.textContent).not.toBe("Approve 2019");
  });

  it("unlocks the next year using only the approval response, even if the batch plan is never refreshed", async () => {
    const fetchMock = fetchRouter({
      preview: previewBody({ eligibleByYear: [
        { year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] },
        { year: "2020", count: 1, incomeCents: 5000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["3:none"] },
      ] }),
      approve: { success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 },
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(findButtonByText(mounted.container, "Approve 2020").disabled).toBe(false);
  });

  it("surfaces a server-side rejection (e.g. a row that became unsafe between preview and approval) without crashing", async () => {
    const fetchMock = fetchRouter({
      preview: singleYearPreview,
      approve: { success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 1, skippedCount: 0, rejected: [{ sourceRecordId: "2:none", reason: "This row is now classified as \"conflict\"." }], incomeCents: 100000, expenseCents: 0 },
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).not.toContain("undefined");
    expect(mounted.container.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows an error message if the preview request fails, without throwing", async () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: false, json: async () => ({ error: "Rentec API request failed with HTTP 500." }) }));
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("Rentec API request failed with HTTP 500.");
  });
});

describe("RentecFinancialHistoryImportPanel pinned cutoff (fix round 1, P1.2)", () => {
  let mounted;
  afterEach(() => {
    if (mounted) { unmountPanel(mounted); mounted = null; }
    vi.unstubAllGlobals();
  });

  const singleYearPreview = previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] });

  it("shows the resolved cutoff date and the skipped totals after a preview", async () => {
    const fetchMock = fetchRouter({
      preview: previewBody({
        eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none"] }],
        skippedByCutoffTotalsByYear: { 2026: { count: 3, incomeCents: 50000, expensesCents: 20000 } },
        notes: ["The cutoff is a filter, not proof of coverage."],
      }),
    });
    // Classification counts in the helper default skippedByCutoff to 0; surface the skipped
    // count through the totals instead — the panel sums them.
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("Aug 23, 2026");
    expect(mounted.container.textContent).toContain("3 rows");
    expect(mounted.container.textContent).toContain("excluded by the selected cutoff");
    expect(mounted.container.textContent).toContain("source-signed");
    expect(mounted.container.textContent).toContain("not proof of coverage");
  });

  it("sends the pinned cutoff from the preview with the approval, unchanged", async () => {
    const fetchMock = fetchRouter({
      preview: singleYearPreview,
      approve: { success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 },
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    const approveCall = fetchMock.mock.calls.find(([url]) => String(url).includes("rentec-financial-history-import-approve"));
    expect(approveCall).toBeTruthy();
    expect(JSON.parse(approveCall[1].body).cutoffDate).toBe("2026-08-23");
  });

  it("the pinned cutoff does not move between preview and approval even when a newer preview exists", async () => {
    let previewCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        const cutoffDate = previewCalls === 1 ? "2026-08-23" : "2026-09-15";
        return Promise.resolve({ ok: true, json: async () => previewBody({ cutoffDate, eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(previewCalls).toBe(1);
    const approveCall = fetchMock.mock.calls.find(([url]) => String(url).includes("rentec-financial-history-import-approve"));
    expect(JSON.parse(approveCall[1].body).cutoffDate).toBe("2026-08-23");
  });

  it("a fresh preview keeps the retained session cutoff, and the next approval sends the original one", async () => {
    // FR2 (P1.2a): the old expectation — a fresh preview re-pins to the server's moved
    // default — is wrong. The session cutoff is retained; only an intentional reset (or an
    // explicitly typed date) changes it. The mock's default moves between previews (history
    // advanced), so a panel that re-took the default would send Sep 15 on the second call.
    let previewCalls = 0;
    const previewBodies = [];
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        const body = options.body ? JSON.parse(options.body) : {};
        previewBodies.push(body);
        const cutoffDate = body.cutoffDate || (previewCalls === 1 ? "2026-08-23" : "2026-09-15");
        return Promise.resolve({ ok: true, json: async () => previewBody({ cutoffDate, eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewBodies[1]).toEqual({ cutoffDate: "2026-08-23" });
    expect(mounted.container.textContent).toContain("Aug 23, 2026");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    const approveCall = fetchMock.mock.calls.find(([url]) => String(url).includes("rentec-financial-history-import-approve"));
    expect(JSON.parse(approveCall[1].body).cutoffDate).toBe("2026-08-23");
  });

  it("editing the cutoff invalidates the preview and its confirmation", async () => {
    const fetchMock = fetchRouter({ preview: singleYearPreview });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    expect(mounted.container.textContent).toContain("Confirm: import 2 rows for 2019");
    const input = mounted.container.querySelector('input[type="date"]');
    expect(input).not.toBeNull();
    setInputValue(input, "2026-01-01");
    await flush();
    expect(mounted.container.textContent).not.toContain("Confirm: import 2 rows for 2019");
    expect(mounted.container.textContent).not.toContain("Approve 2019");
    expect(findButtonByText(mounted.container, "Run preview")).toBeTruthy();
  });

  it("a failed preview invalidates the stale plan instead of leaving it approvable", async () => {
    let previewCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => singleYearPreview });
        return Promise.resolve({ ok: false, json: async () => ({ error: "Rentec API request failed with HTTP 500." }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("Approve 2019");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(mounted.container.textContent).toContain("Rentec API request failed with HTTP 500.");
    expect(mounted.container.textContent).not.toContain("Approve 2019");
  });

  it("a partially rejected approval is not Done, shows the reasons, and stays retryable after a fresh preview", async () => {
    let previewCalls = 0;
    const leftoverPreview = previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 0, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["2:none"] }] });
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (previewCalls === 1 ? singleYearPreview : leftoverPreview) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 1, skippedCount: 0, rejected: [{ sourceRecordId: "2:none", reason: "This row is now classified as \"conflict\"." }], incomeCents: 100000, expenseCents: 0 }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).not.toContain("Done —");
    expect(mounted.container.textContent).toContain("1 not imported");
    expect(mounted.container.textContent).toContain("conflict");
    expect(mounted.container.textContent).not.toContain("2:none");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
    expect(mounted.container.textContent).toContain("Previously imported 1");
  });
});

describe("RentecFinancialHistoryImportPanel session cutoff + race safety (fix round 2, P1.2)", () => {
  let mounted;
  afterEach(() => {
    if (mounted) { unmountPanel(mounted); mounted = null; }
    vi.unstubAllGlobals();
  });

  const singleYearPreview = previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] });
  const approvedTwo = { success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 };

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  // Resolves a deferred fetch response and flushes the panel's continuation
  // (response.json() + state updates) inside act.
  async function resolveFetchAndFlush(pending, response) {
    await act(async () => {
      pending.resolve(response);
      await pending.promise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  // Stateful Rentec mock whose server-side default cutoff MOVES after an insert: the stored
  // max advances from Aug 23 to Aug 24 once the first Aug 24 row is inserted. Rows are dated
  // Aug 24, so a caller that re-takes the moved default excludes the remaining sibling; a
  // caller that retains its session cutoff keeps it eligible. The approve handler rejects
  // 501 once (transiently) and inserts it on the retry.
  // Options: failPreviewCall (1-based preview call number that fails with a 500).
  function movingDefaultFetch({ failPreviewCall = null } = {}) {
    const inserted = new Set();
    const previewBodies = [];
    const approveBodies = [];
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        const body = options.body ? JSON.parse(options.body) : {};
        previewBodies.push(body);
        if (previewCalls === failPreviewCall) {
          return Promise.resolve({ ok: false, json: async () => ({ error: "Rentec API request failed with HTTP 500." }) });
        }
        const cutoff = body.cutoffDate || (inserted.size > 0 ? "2026-08-24" : "2026-08-23");
        const remaining = ["500:none", "501:none"].filter((id) => !inserted.has(id) && "2026-08-24" > cutoff);
        return Promise.resolve({ ok: true, json: async () => previewBody({
          cutoffDate: cutoff,
          eligibleByYear: remaining.length > 0
            ? [{ year: "2026", count: remaining.length, incomeCents: 100000 * remaining.length, expenseCents: 0, otherCents: 0, sourceRecordIds: remaining }]
            : [],
        }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        const body = JSON.parse(options.body);
        approveBodies.push(body);
        const rejected = [];
        let insertedCount = 0;
        for (const id of body.sourceRecordIds) {
          if (approveCalls === 1 && id === "501:none") {
            rejected.push({ sourceRecordId: id, reason: "Temporarily unavailable — retry." });
            continue;
          }
          if (!inserted.has(id)) { inserted.add(id); insertedCount += 1; }
        }
        return Promise.resolve({ ok: true, json: async () => ({
          success: true, importBatchId: "batch_1", requestedCount: body.sourceRecordIds.length,
          insertedCount, skippedCount: 0, rejected,
          incomeCents: 100000 * insertedCount, expenseCents: 0,
        }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    return { fetchMock, previewBodies, approveBodies };
  }

  it("a fresh preview after a partial approval keeps the original session cutoff, and the remaining same-date sibling stays eligible and approvable", async () => {
    const mock = movingDefaultFetch();
    vi.stubGlobal("fetch", mock.fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mock.previewBodies[0]).toEqual({});
    expect(mounted.container.textContent).toContain("Aug 23, 2026");
    expect(findButtonByText(mounted.container, "Approve 2026").disabled).toBe(false);
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2026"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("1 not imported");
    expect(mounted.container.textContent).not.toContain("Done —");
    // The server default has now moved to Aug 24 (row 500 inserted), but the refresh must
    // send the retained Aug 23 session cutoff — otherwise the remaining Aug 24 sibling is
    // excluded by the moved default and can never be retried.
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(mock.previewBodies[1]).toEqual({ cutoffDate: "2026-08-23" });
    expect(findButtonByText(mounted.container, "Approve 2026").disabled).toBe(false);
    expect(mounted.container.textContent).toContain("Previously imported 1");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2026"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mock.approveBodies[1].cutoffDate).toBe("2026-08-23");
    expect(mock.approveBodies[1].sourceRecordIds).toEqual(["501:none"]);
    expect(mounted.container.textContent).toContain("Done — 2 imported");
  });

  it("a failed refresh after a partial approval keeps the original session cutoff for the retry", async () => {
    const mock = movingDefaultFetch({ failPreviewCall: 2 });
    vi.stubGlobal("fetch", mock.fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2026"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("1 not imported");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(mounted.container.textContent).toContain("Rentec API request failed with HTTP 500.");
    expect(mounted.container.textContent).not.toContain("Approve 2026");
    // The session cutoff survives the failed refresh and is shown, not re-derived.
    expect(mounted.container.textContent).toContain("Session cutoff: Aug 23, 2026");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mock.previewBodies[2]).toEqual({ cutoffDate: "2026-08-23" });
    expect(findButtonByText(mounted.container, "Approve 2026").disabled).toBe(false);
  });

  it("resetting the session cutoff is intentional: only the reset button clears it, and the next preview takes the fresh suggested default", async () => {
    const previewBodies = [];
    let previewCalls = 0;
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        const body = options.body ? JSON.parse(options.body) : {};
        previewBodies.push(body);
        // The server default has moved to Sep 15 since the first preview (history advanced).
        const cutoffDate = body.cutoffDate || (previewCalls === 1 ? "2026-08-23" : "2026-09-15");
        return Promise.resolve({ ok: true, json: async () => previewBody({ cutoffDate, eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => approvedTwo });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("Session cutoff: Aug 23, 2026");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Use latest suggested cutoff"));
    expect(mounted.container.textContent).not.toContain("Session cutoff:");
    expect(mounted.container.querySelector('input[type="date"]').value).toBe("");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(previewBodies[1]).toEqual({});
    expect(mounted.container.textContent).toContain("Sep 15, 2026");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    const approveCall = fetchMock.mock.calls.find(([url]) => String(url).includes("rentec-financial-history-import-approve"));
    expect(JSON.parse(approveCall[1].body).cutoffDate).toBe("2026-09-15");
  });

  it("editing the cutoff while a preview is pending discards the stale response instead of installing its plan", async () => {
    const firstPreview = deferred();
    let previewCalls = 0;
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return firstPreview.promise;
        const body = options.body ? JSON.parse(options.body) : {};
        const cutoffDate = body.cutoffDate || "2026-08-23";
        return Promise.resolve({ ok: true, json: async () => previewBody({ cutoffDate, eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    // Start a preview for the default cutoff and leave it pending.
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(mounted.container.textContent).toContain("Running preview…");
    // Edit the date while the fetch is pending — the stale Aug 23 response must not install.
    const input = mounted.container.querySelector('input[type="date"]');
    expect(input).not.toBeNull();
    setInputValue(input, "2026-09-15");
    await flush();
    await resolveFetchAndFlush(firstPreview, { ok: true, json: async () => singleYearPreview });
    expect(mounted.container.textContent).not.toContain("Approve 2019");
    expect(mounted.container.textContent).not.toContain("Aug 23, 2026");
    expect(findButtonByText(mounted.container, "Run preview")).toBeTruthy();
    // The next preview sends the edited date, not the stale one.
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ cutoffDate: "2026-09-15" });
    expect(mounted.container.textContent).toContain("Sep 15, 2026");
  });

  it("starting a fresh preview clears the open confirmation and disables approval until the refresh lands", async () => {
    const refresh = deferred();
    let previewCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => singleYearPreview });
        return refresh.promise;
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => approvedTwo });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    expect(mounted.container.textContent).toContain("Confirm: import 2 rows for 2019");
    // Start the refresh and leave it pending: the confirmation must clear immediately and
    // approval must stay disabled until the new plan lands — no Confirm click can overlap it.
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(mounted.container.textContent).not.toContain("Confirm: import 2 rows for 2019");
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("approve"))).toHaveLength(0);
    // The refresh lands with the same year: approval is possible again, against the new plan.
    await resolveFetchAndFlush(refresh, { ok: true, json: async () => singleYearPreview });
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("Done — 2 imported");
  });

  it("while an approval is in flight the preview button and the cutoff input are disabled, so no refresh can overlap it", async () => {
    const approval = deferred();
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => singleYearPreview });
      if (href.includes("rentec-financial-history-import-approve")) return approval.promise;
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    // Approval in flight: nothing else can start or change context until it settles.
    expect(findButtonByText(mounted.container, "Run fresh preview").disabled).toBe(true);
    expect(mounted.container.querySelector('input[type="date"]').disabled).toBe(true);
    expect(mounted.container.textContent).toContain("Approving…");
    await resolveFetchAndFlush(approval, { ok: true, json: async () => approvedTwo });
    expect(mounted.container.textContent).toContain("Done — 2 imported");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("preview"))).toHaveLength(1);
  });

  it("session totals accumulate across a retry: a transiently rejected row that later imports counts once, and the year totals both attempts", async () => {
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        const rows = previewCalls === 1 ? ["500:none", "501:none"] : ["501:none"];
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: rows.length, incomeCents: 100000 * rows.length, expenseCents: 0, otherCents: 0, sourceRecordIds: rows }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        const body = JSON.parse(options.body);
        const rejected = approveCalls === 1 ? [{ sourceRecordId: "501:none", reason: "Temporarily unavailable — retry." }] : [];
        const insertedCount = body.sourceRecordIds.length - rejected.length;
        return Promise.resolve({ ok: true, json: async () => ({
          success: true, importBatchId: "batch_1", requestedCount: body.sourceRecordIds.length,
          insertedCount, skippedCount: 0, rejected,
          incomeCents: 100000 * insertedCount, expenseCents: 0,
        }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("1 not imported");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(mounted.container.textContent).toContain("Previously imported 1");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    // Both attempts count: 1 + 1 = 2 imported, and the transient rejection is resolved, so
    // the year is Done — not "1 imported" from the latest attempt alone.
    expect(mounted.container.textContent).toContain("Done — 2 imported");
    expect(mounted.container.textContent).not.toContain("not imported");
  });

  it("a permanently rejected row stays counted as not imported in the session total, even after the other rows import", async () => {
    let previewCalls = 0;
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        const rows = previewCalls === 1 ? ["500:none", "501:none", "502:none"] : [];
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: rows.length ? [{ year: "2019", count: rows.length, incomeCents: 100000 * rows.length, expenseCents: 0, otherCents: 0, sourceRecordIds: rows }] : [] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        const body = JSON.parse(options.body);
        return Promise.resolve({ ok: true, json: async () => ({
          success: true, importBatchId: "batch_1", requestedCount: body.sourceRecordIds.length,
          insertedCount: 2, skippedCount: 0,
          rejected: [{ sourceRecordId: "502:none", reason: "This row is now classified as \"conflict\"." }],
          incomeCents: 200000, expenseCents: 0,
        }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(mounted.container.textContent).toContain("Imported 2 — 1 not imported");
    expect(mounted.container.textContent).toContain("conflict");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("labels dollar totals as amounts requested when some rows were already inserted by another import", async () => {
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 3, incomeCents: 300000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none", "2:none", "3:none"] }] }) });
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => ({
          success: true, importBatchId: "batch_1", requestedCount: 3,
          insertedCount: 1, skippedCount: 2, rejected: [],
          incomeCents: 300000, expenseCents: 0,
        }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).toContain("amounts requested");
    expect(mounted.container.textContent).toContain("2 rows");
  });
});

describe("RentecFinancialHistoryImportPanel multi-chunk retry reporting (fix round 3, residual P1)", () => {
  let mounted;
  afterEach(() => {
    if (mounted) { unmountPanel(mounted); mounted = null; }
    vi.unstubAllGlobals();
  });

  const THOUSAND_IDS = Array.from({ length: 1000 }, (_, index) => `${500 + index}:none`); // 500..1499
  const REMAINING_ID = "1500:none";
  const UNSAFE_ID = "1501:none";
  const ALL_IDS = [...THOUSAND_IDS, REMAINING_ID, UNSAFE_ID];

  // The actual approve-route response shapes (see route.test.js): a 500 partial failure
  // carrying the completed chunk receipt + the unknown rows, and a retry success whose
  // rejected entries carry the structured outcome — never a reason-string parse.
  // (Fix round 4, P1.1: committedSourceRecordIds renamed completedSourceRecordIds —
  // the set is the completed chunk's rows, inserted AND RPC-skipped together, never a
  // per-ID inserted claim.)
  function partialFailureBody({ unknownSourceRecordIds = [REMAINING_ID, UNSAFE_ID] } = {}) {
    return {
      error: "boom",
      partialFailure: true,
      importBatchId: "batch_1",
      cutoffDate: "2026-08-23",
      requestedCount: ALL_IDS.length,
      insertedCount: 1000,
      skippedCount: 0,
      unknownCount: unknownSourceRecordIds.length,
      unknownSourceRecordIds,
      completedSourceRecordIds: THOUSAND_IDS,
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }],
      incomeCents: 1000 * 100000,
      expenseCents: 0,
    };
  }

  function retrySuccessBody() {
    return {
      success: true, importBatchId: "batch_1", requestedCount: ALL_IDS.length,
      insertedCount: 1, skippedCount: 0,
      alreadyRepresentedCount: 1000,
      rejected: [
        ...THOUSAND_IDS.map((sourceRecordId) => ({ sourceRecordId, outcome: "alreadyRepresented", reason: "This row is now classified as \"alreadyRepresented\", not safe to import automatically. Re-preview before approving." })),
        { sourceRecordId: UNSAFE_ID, outcome: "rejected", reason: "This row is now classified as \"conflict\"." },
      ],
      incomeCents: 100000, expenseCents: 0,
    };
  }

  function multiChunkFetch({ approveSecond = retrySuccessBody } = {}) {
    let approveCalls = 0;
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        return Promise.resolve({ ok: true, json: async () => previewBody({
          eligibleByYear: [{ year: "2026", count: ALL_IDS.length, incomeCents: 100000 * ALL_IDS.length, expenseCents: 0, otherCents: 0, sourceRecordIds: ALL_IDS }],
        }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, json: async () => partialFailureBody() });
        return Promise.resolve({ ok: true, json: async () => approveSecond() });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    return { fetchMock, get approveCalls() { return approveCalls; } };
  }

  async function runPreviewApprove(mounted) {
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2026"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
  }

  it("a partial RPC failure flags the unknown rows as uncertain — never as not imported — and never marks the year Done", async () => {
    const mock = multiChunkFetch();
    vi.stubGlobal("fetch", mock.fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await runPreviewApprove(mounted);
    // The 1000 committed rows are confirmed inserted; the 2 remaining rows are UNKNOWN,
    // not "not imported" — the panel must say so, and the year must not read Done.
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(mounted.container.textContent).toContain("unknown outcome");
    expect(mounted.container.textContent).not.toContain("Done —");
    expect(mounted.container.textContent).not.toContain("1000 not imported");
    expect(mounted.container.textContent).not.toContain("2 not imported");
  });

  it("retrying the same batch after a partial failure shows 0 false not-imported, and the genuinely unsafe sibling stays unresolved", async () => {
    const mock = multiChunkFetch();
    vi.stubGlobal("fetch", mock.fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await runPreviewApprove(mounted);
    expect(mock.approveCalls).toBe(1);
    // The batch stays in the plan after the 500, so the same batch is retried as-is.
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2026"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mock.approveCalls).toBe(2);
    // Session truth: 1000 committed by the first attempt + 1 inserted by the retry =
    // 1001 imported; the 1000 are already counted as inserted this session, so they
    // must NOT also appear as "not imported" — only the genuinely unsafe sibling is.
    expect(mounted.container.textContent).toContain("Imported 1001 — 1 not imported");
    expect(mounted.container.textContent).toContain("conflict");
    expect(mounted.container.textContent).not.toContain("1000 not imported");
    expect(mounted.container.textContent).not.toContain("Done —");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("a fresh preview after the 500 reconciles the unknown rows: the committed rows stay counted, the remaining row stays eligible, and approving it reaches a truthful Done", async () => {
    // No unsafe sibling here: the only unknown row is the remaining one, which the
    // fresh preview finds still eligible (safeMissing) while the committed rows show
    // as alreadyRepresented in the preview items.
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) {
          // No unsafe sibling in this test: the batch is the 1000 committed rows plus
          // the one remaining row.
          return Promise.resolve({ ok: true, json: async () => previewBody({
            eligibleByYear: [{ year: "2026", count: 1001, incomeCents: 100000 * 1001, expenseCents: 0, otherCents: 0, sourceRecordIds: [...THOUSAND_IDS, REMAINING_ID] }],
          }) });
        }
        return Promise.resolve({ ok: true, json: async () => previewBody({
          eligibleByYear: [{ year: "2026", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [REMAINING_ID] }],
          items: [
            ...THOUSAND_IDS.map((sourceRecordId) => ({ sourceRecordId, classification: "alreadyRepresented", reason: "Already imported in a prior run of this importer." })),
            { sourceRecordId: REMAINING_ID, classification: "safeMissing", reason: "" },
          ],
        }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, json: async () => partialFailureBody({ unknownSourceRecordIds: [REMAINING_ID] }) });
        return Promise.resolve({ ok: true, json: async () => ({
          success: true, importBatchId: "batch_1", requestedCount: 1,
          insertedCount: 1, skippedCount: 0, alreadyRepresentedCount: 0, rejected: [],
          incomeCents: 100000, expenseCents: 0,
        }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await runPreviewApprove(mounted);
    expect(mounted.container.textContent).toContain("unknown outcome");
    // The fresh preview reconciles: the committed 1000 are already counted as imported
    // this session, and the remaining row is proven still eligible — no unknown outcome
    // may survive into the Done line.
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(findButtonByText(mounted.container, "Approve 2026").disabled).toBe(false);
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2026"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("Done — 1001 imported");
    expect(mounted.container.textContent).not.toContain("not imported");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("rows already represented before this session show as a separate already-represented count, not as not imported", async () => {
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        return Promise.resolve({ ok: true, json: async () => previewBody({
          eligibleByYear: [{ year: "2019", count: 3, incomeCents: 300000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none", "2:none", "3:none"] }],
        }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => ({
          success: true, importBatchId: "batch_1", requestedCount: 3,
          insertedCount: 1, skippedCount: 0, alreadyRepresentedCount: 2,
          rejected: [
            { sourceRecordId: "2:none", outcome: "alreadyRepresented", reason: "This row is now classified as \"alreadyRepresented\"." },
            { sourceRecordId: "3:none", outcome: "alreadyRepresented", reason: "This row is now classified as \"alreadyRepresented\"." },
          ],
          incomeCents: 100000, expenseCents: 0,
        }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).toContain("2 already represented");
    expect(mounted.container.textContent).not.toContain("not imported");
  });

  it("dollar totals are labelled cumulative amounts requested across attempts, not unique financial amounts", async () => {
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url, options = {}) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        const rows = previewCalls === 1 ? ["500:none", "501:none"] : ["501:none"];
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: rows.length, incomeCents: 100000 * rows.length, expenseCents: 0, otherCents: 0, sourceRecordIds: rows }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        const body = JSON.parse(options.body);
        const rejected = approveCalls === 1 ? [{ sourceRecordId: "501:none", outcome: "rejected", reason: "Temporarily unavailable — retry." }] : [];
        const insertedCount = body.sourceRecordIds.length - rejected.length;
        return Promise.resolve({ ok: true, json: async () => ({
          success: true, importBatchId: "batch_1", requestedCount: body.sourceRecordIds.length,
          insertedCount, skippedCount: 0, alreadyRepresentedCount: 0, rejected,
          incomeCents: 100000 * body.sourceRecordIds.length, expenseCents: 0,
        }) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    // Row 501's dollars were requested in BOTH attempts ($1000 + $1000), so the session
    // dollar total ($3000) repeats a retried row — the label must say so instead of
    // presenting it as unique financial amounts.
    expect(mounted.container.textContent).toContain("Done — 2 imported");
    expect(mounted.container.textContent).toContain("cumulative");
    expect(mounted.container.textContent).toContain("not unique financial amounts");
  });
});

describe("RentecFinancialHistoryImportPanel synchronous operation guard (fix round 3, P1.2b note)", () => {
  let mounted;
  afterEach(() => {
    if (mounted) { unmountPanel(mounted); mounted = null; }
    vi.unstubAllGlobals();
  });

  const singleYearPreview = previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 100000, expenseCents: 20000, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] });
  const approvedTwo = { success: true, importBatchId: "batch_1", requestedCount: 2, insertedCount: 2, skippedCount: 0, alreadyRepresentedCount: 0, rejected: [], incomeCents: 100000, expenseCents: 20000 };

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  async function resolveFetchAndFlush(pending, response) {
    await act(async () => {
      pending.resolve(response);
      await pending.promise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  // Both clicks fire inside one synchronous act batch, before React re-renders the
  // disabled state from the first click — so only the handler-level synchronous guard
  // can refuse the second dispatch. The UI disabling alone cannot stop this pair.
  async function clickTwoInOneTick(first, second) {
    await act(async () => { first.click(); second.click(); await Promise.resolve(); });
  }

  it("a Confirm click landing in the same tick as a fresh preview dispatches only the preview", async () => {
    const refresh = deferred();
    let previewCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => singleYearPreview });
        return refresh.promise;
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        return Promise.resolve({ ok: true, json: async () => approvedTwo });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    expect(mounted.container.textContent).toContain("Confirm: import 2 rows for 2019");
    await clickTwoInOneTick(
      findButtonByText(mounted.container, "Run fresh preview"),
      findButtonByText(mounted.container, "Confirm approval"),
    );
    expect(previewCalls).toBe(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("approve"))).toHaveLength(0);
    // The refused Confirm leaves the panel usable: the refresh lands and approval works.
    await resolveFetchAndFlush(refresh, { ok: true, json: async () => singleYearPreview });
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Confirm approval"));
    expect(mounted.container.textContent).toContain("Done — 2 imported");
  });

  it("a fresh-preview click landing in the same tick as a Confirm dispatches only the approval", async () => {
    const approval = deferred();
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => singleYearPreview });
      if (href.includes("rentec-financial-history-import-approve")) return approval.promise;
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await clickButtonAndFlush(findButtonByText(mounted.container, "Approve 2019"));
    await clickTwoInOneTick(
      findButtonByText(mounted.container, "Confirm approval"),
      findButtonByText(mounted.container, "Run fresh preview"),
    );
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("preview"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("approve"))).toHaveLength(1);
    await resolveFetchAndFlush(approval, { ok: true, json: async () => approvedTwo });
    expect(mounted.container.textContent).toContain("Done — 2 imported");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("preview"))).toHaveLength(1);
  });
});

describe("RentecFinancialHistoryImportPanel exhaustive partial-failure accounting (fix round 4, P1.1/P1.2)", () => {
  let mounted;
  afterEach(() => {
    if (mounted) { unmountPanel(mounted); mounted = null; }
    vi.unstubAllGlobals();
  });

  const THOUSAND_IDS = Array.from({ length: 1000 }, (_, index) => `${500 + index}:none`);
  const REMAINING_ID = "1500:none";
  const UNSAFE_ID = "1501:none";
  const A_ID = "499:none";
  const B_ID = "503:none";
  const R1_ID = "501:none";
  const R2_ID = "502:none";
  const S1_ID = "601:none";

  function partialFailureBody({ insertedCount = 0, skippedCount = 0, rejected = [], alreadyRepresentedCount = 0, unknownSourceRecordIds = [], unknownCount, completedSourceRecordIds = [], chunkReceipts = [] } = {}) {
    return {
      error: `${unknownSourceRecordIds.length || unknownCount || 0} rows have an unknown outcome. Run a fresh preview to reconcile; the year is not marked done, and the remaining rows were not written.`,
      partialFailure: true, success: false, importBatchId: "batch-1", cutoffDate: "2026-08-23",
      requestedCount: 1001, insertedCount, skippedCount, rejected, alreadyRepresentedCount,
      unknownCount: unknownCount ?? unknownSourceRecordIds.length,
      unknownSourceRecordIds, completedSourceRecordIds, chunkReceipts,
      incomeCents: 0, expenseCents: 0,
    };
  }

  function approveSuccessBody({ insertedCount = 0, skippedCount = 0, alreadyRepresentedCount = 0, rejected = [], completedSourceRecordIds = [], chunkReceipts = [] } = {}) {
    return {
      success: true, importBatchId: "batch-1", cutoffDate: "2026-08-23",
      requestedCount: 2, insertedCount, skippedCount, alreadyRepresentedCount, rejected,
      completedSourceRecordIds, chunkReceipts, incomeCents: 0, expenseCents: 0,
    };
  }

  function thousandBatchPreview() {
    return previewBody({ eligibleByYear: [{ year: "2026", count: 1001, incomeCents: 100100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [...THOUSAND_IDS, REMAINING_ID] }] });
  }

  async function approveCurrentYear(container, year) {
    await clickButtonAndFlush(findButtonByText(container, `Approve ${year}`));
    await clickButtonAndFlush(findButtonByText(container, "Confirm approval"));
  }

  it("P1.1: a mixed completed chunk (999 inserted, 1 skipped) plus a retry reports Done 1000 imported with 1 already represented, never 1001 imported", async () => {
    // FR4 P1.1 proof: chunk 1 commits 1000 rows but the RPC skips 1 (concurrent
    // import already holds it); chunk 2 fails. The retry inserts the remaining row
    // and reports the other 1000 as already represented. The panel must not
    // credit the skipped row as session-inserted AND represented, and must not
    // report 1001 imported when only 1000 were inserted this session.
    // FR5 correction: the skipped row is a per-attempt skip, not a unique
    // represented row — it is shown as a skip attempt in the footnote, never
    // summed into the unique "already represented" headline (see the FR5
    // verdict: repeated overlapping completed receipts cannot support exact
    // unique attribution from the per-attempt skippedCount).
    const partialFailure = partialFailureBody({
      insertedCount: 999, skippedCount: 1,
      completedSourceRecordIds: THOUSAND_IDS,
      unknownSourceRecordIds: [REMAINING_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 999, skippedCount: 1 }],
    });
    const retrySuccess = approveSuccessBody({
      insertedCount: 1, skippedCount: 0, alreadyRepresentedCount: 1000,
      rejected: THOUSAND_IDS.map((sourceRecordId) => ({ sourceRecordId, outcome: "alreadyRepresented", reason: "Already recorded in this Rentec property, category and amount, before this import." })),
      completedSourceRecordIds: [REMAINING_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => thousandBatchPreview() });
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
        return Promise.resolve({ ok: true, json: async () => retrySuccess });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2026");
    expect(mounted.container.textContent).toContain("Previously imported 999");
    expect(mounted.container.textContent).toContain("unknown outcome");
    expect(mounted.container.textContent).not.toContain("Done —");
    await approveCurrentYear(mounted.container, "2026");
    // 999 inserted in the first attempt + 1 inserted in the retry = 1000
    // imported this session; the 1 skipped row is a per-attempt skip (shown
    // separately in the footnote), not a unique represented row on top of the
    // 1000 completed IDs — the completed set already accounts for it.
    expect(mounted.container.textContent).toContain("Done — 1000 imported");
    expect(mounted.container.textContent).toContain("1 row skipped as already present");
    expect(mounted.container.textContent).not.toContain("already represented");
    expect(mounted.container.textContent).not.toContain("1000 already represented");
    expect(mounted.container.textContent).not.toContain("1001 imported");
  });

  it("P1.1: a successful mixed chunk followed by a later retry does not double-count the skipped row", async () => {
    const firstSuccess = approveSuccessBody({
      insertedCount: 1, skippedCount: 1,
      completedSourceRecordIds: ["1:none", "2:none"],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 2, insertedCount: 1, skippedCount: 1 }],
    });
    const retrySuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0, alreadyRepresentedCount: 2,
      rejected: [
        { sourceRecordId: "1:none", outcome: "alreadyRepresented", reason: "Already recorded." },
        { sourceRecordId: "2:none", outcome: "alreadyRepresented", reason: "Already recorded." },
      ],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (approveCalls === 1 ? firstSuccess : retrySuccess) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    // The first attempt inserted 1 and skipped 1 as already present; the skip
    // is a per-attempt count shown separately (FR5), not a unique represented
    // row — the completed set already accounts for both rows.
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).toContain("1 row skipped as already present");
    expect(mounted.container.textContent).not.toContain("already represented");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    // The retry reports both rows as already represented, but both are already in
    // this session's completed set — they add no represented count on top of the
    // skipped row already counted from the first attempt.
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).toContain("1 row skipped as already present");
    expect(mounted.container.textContent).not.toContain("already represented");
    expect(mounted.container.textContent).not.toContain("2 already represented");
  });

  it("P1.2a: a partial failure keeps the already-represented and conflict rows visible, and a refresh-then-retry of only the remaining row cannot show Done while the conflict is unresolved", async () => {
    const partialFailure = partialFailureBody({
      insertedCount: 1000, skippedCount: 0,
      rejected: [
        { sourceRecordId: A_ID, outcome: "alreadyRepresented", reason: "Already recorded." },
        { sourceRecordId: UNSAFE_ID, outcome: "rejected", reason: "Conflicts with a recorded row." },
      ],
      alreadyRepresentedCount: 1,
      completedSourceRecordIds: THOUSAND_IDS,
      unknownSourceRecordIds: [REMAINING_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }],
    });
    const firstPreview = previewBody({ eligibleByYear: [{ year: "2026", count: 1002, incomeCents: 100200000, expenseCents: 0, otherCents: 0, sourceRecordIds: [...THOUSAND_IDS, REMAINING_ID, UNSAFE_ID, A_ID] }] });
    const secondPreview = previewBody({
      eligibleByYear: [{ year: "2026", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [REMAINING_ID] }],
      items: [
        { sourceRecordId: A_ID, classification: "alreadyRepresented" },
        { sourceRecordId: UNSAFE_ID, classification: "conflict", reason: "Conflicts with a recorded row." },
        { sourceRecordId: REMAINING_ID, classification: "safeMissing" },
      ],
    });
    const retrySuccess = approveSuccessBody({
      insertedCount: 1, completedSourceRecordIds: [REMAINING_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (previewCalls === 1 ? firstPreview : secondPreview) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
        return Promise.resolve({ ok: true, json: async () => retrySuccess });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2026");
    // The partial response carries A and B — they survive the failure instead of
    // being lost with the unknown row. (The conflict row shows as a grouped
    // rejection line while the batch is still pending; the "N not imported"
    // summary only appears once the batch leaves the plan after a success.)
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(mounted.container.textContent).toContain("1 already represented");
    expect(mounted.container.textContent).toContain("1 row: Conflicts with a recorded row.");
    expect(mounted.container.textContent).toContain("unknown outcome");
    expect(mounted.container.textContent).not.toContain("Done —");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(mounted.container.textContent).toContain("1 already represented");
    expect(mounted.container.textContent).toContain("1 row: Conflicts with a recorded row.");
    expect(findButtonByText(mounted.container, "Approve 2026").disabled).toBe(false);
    await approveCurrentYear(mounted.container, "2026");
    // The remaining row imported, but the conflict row is still unresolved — the
    // year must not read Done.
    expect(mounted.container.textContent).toContain("Imported 1001 — 1 not imported");
    expect(mounted.container.textContent).not.toContain("Done —");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("P1.2b: two consecutive partial failures remove the newly completed rows from uncertainty", async () => {
    const firstFailure = partialFailureBody({
      insertedCount: 1000, skippedCount: 0,
      completedSourceRecordIds: Array.from({ length: 1000 }, (_, index) => `${500 + index}:none`),
      unknownSourceRecordIds: Array.from({ length: 1001 }, (_, index) => `${1500 + index}:none`),
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }],
    });
    const secondFailure = partialFailureBody({
      insertedCount: 1000, skippedCount: 0,
      completedSourceRecordIds: Array.from({ length: 1000 }, (_, index) => `${1500 + index}:none`),
      unknownSourceRecordIds: ["2500:none"],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }],
    });
    const allIds = Array.from({ length: 2001 }, (_, index) => `${500 + index}:none`);
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2026", count: 2001, incomeCents: 200100000, expenseCents: 0, otherCents: 0, sourceRecordIds: allIds }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        return Promise.resolve({ ok: false, status: 500, json: async () => (approveCalls === 1 ? firstFailure : secondFailure) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2026");
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(mounted.container.textContent).toContain("1001 rows from an interrupted attempt have an unknown outcome");
    await approveCurrentYear(mounted.container, "2026");
    // The 1000 rows that committed in the second attempt leave uncertainty —
    // only the one row that failed again stays unknown.
    expect(mounted.container.textContent).toContain("Previously imported 2000");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("1001 rows");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("P1.2c: a safeMissing row held back from the batch plan stays unresolved instead of clearing uncertainty", async () => {
    const partialFailure = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [R1_ID],
      chunkReceipts: [],
    });
    const heldBackPreview = previewBody({
      eligibleByYear: [],
      items: [{ sourceRecordId: R1_ID, classification: "safeMissing", categoryName: "Commissions", financialEventRow: { amount: 1000 } }],
    });
    let previewCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => heldBackPreview });
      }
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    // The row is safeMissing but absent from the batch plan (held back as a
    // Commissions row) — it is unresolved, not eligible, so it must not clear
    // the uncertainty and must not let the year read Done.
    expect(mounted.container.textContent).toContain("1 not imported");
    expect(mounted.container.textContent).toContain("held back");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(mounted.container.textContent).not.toContain("Done —");
    expect(Array.from(mounted.container.querySelectorAll("button")).some((button) => button.textContent.trim() === "Approve 2019")).toBe(false);
  });

  it("P1.2d: known unresolved rows survive a fresh preview that omits them, per year", async () => {
    // The panel approves oldest-first, so 2020 cannot be approved while 2019
    // still has a pending batch: 2019 succeeds first (leaving its conflict row
    // unresolved), then 2020 partially fails, then a later 2019 batch partially
    // fails too — so both years hold uncertainty when the reconciling preview
    // arrives. Reconciling 2019 must not disturb 2020's uncertainty (per-year
    // scoping), and rows the preview omits stay uncertain in either year.
    const X1_ID = "501:none";
    const Y1_ID = "502:none";
    const firstPreview = previewBody({ eligibleByYear: [
      { year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: [X1_ID, B_ID] },
      { year: "2020", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [S1_ID] },
    ] });
    const secondPreview = previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [Y1_ID] }], items: [] });
    const thirdPreview = previewBody({
      eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [Y1_ID] }],
      items: [{ sourceRecordId: Y1_ID, classification: "safeMissing" }],
    });
    const success2019 = approveSuccessBody({
      insertedCount: 1,
      rejected: [{ sourceRecordId: B_ID, outcome: "rejected", reason: "Conflicts with a recorded row." }],
      completedSourceRecordIds: [X1_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    const failure2020 = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [S1_ID],
      chunkReceipts: [],
    });
    const failure2019Retry = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [Y1_ID],
      chunkReceipts: [],
    });
    function rowText(container, year) {
      const row = Array.from(container.querySelectorAll("tbody tr")).find((candidate) => candidate.querySelector("td")?.textContent.trim() === year);
      if (!row) throw new Error(`No table row for year ${year}`);
      return row.textContent;
    }
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => firstPreview });
        if (previewCalls === 2) return Promise.resolve({ ok: true, json: async () => secondPreview });
        return Promise.resolve({ ok: true, json: async () => thirdPreview });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: true, json: async () => success2019 });
        if (approveCalls === 2) return Promise.resolve({ ok: false, status: 500, json: async () => failure2020 });
        return Promise.resolve({ ok: false, status: 500, json: async () => failure2019Retry });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Imported 1 — 1 not imported");
    await approveCurrentYear(mounted.container, "2020");
    expect(rowText(mounted.container, "2020")).toContain("unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    // S1 was omitted from the new preview and stays uncertain; the conflict
    // row B stays unresolved (grouped rejection line while the batch is
    // pending); 2019 is approvable again for its new row.
    expect(rowText(mounted.container, "2020")).toContain("unknown outcome");
    expect(mounted.container.textContent).toContain("1 row: Conflicts with a recorded row.");
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
    await approveCurrentYear(mounted.container, "2019");
    expect(rowText(mounted.container, "2019")).toContain("unknown outcome");
    expect(rowText(mounted.container, "2020")).toContain("unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(3);
    // Y1 reconciled as eligible in 2019; S1 was omitted again and stays
    // uncertain in 2020 — the per-year reconciliation did not touch it.
    expect(rowText(mounted.container, "2019")).not.toContain("unknown outcome");
    expect(rowText(mounted.container, "2020")).toContain("unknown outcome");
    expect(mounted.container.textContent).toContain("1 row: Conflicts with a recorded row.");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("P1.2d: an uncertain row the fresh preview calls alreadyRepresented moves to represented instead of staying unknown", async () => {
    const partialFailure = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [R1_ID],
      chunkReceipts: [],
    });
    const reconcilingPreview = previewBody({
      eligibleByYear: [],
      items: [{ sourceRecordId: R1_ID, classification: "alreadyRepresented" }],
    });
    let previewCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => reconcilingPreview });
      }
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    expect(mounted.container.textContent).toContain("1 already represented");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("P1.2e: a rejected approval fetch marks the requested rows uncertain until a fresh preview reconciles them", async () => {
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      if (href.includes("rentec-financial-history-import-approve")) return Promise.reject(new Error("Failed to fetch"));
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    // The request never reached the server (or its answer was lost) — the two
    // rows may or may not have been written, so they stay uncertain, never
    // "not imported" and never Done.
    expect(mounted.container.textContent).toContain("Failed to fetch");
    expect(mounted.container.textContent).toContain("2 rows from an interrupted attempt have an unknown outcome");
    expect(mounted.container.textContent).not.toContain("Done —");
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
  });

  it("P1.2e: a bare 500 approval response marks the requested rows uncertain, while a 400 validation failure does not", async () => {
    const bare500 = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: "boom" }) });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", bare500);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("boom");
    expect(mounted.container.textContent).toContain("2 rows from an interrupted attempt have an unknown outcome");
    expect(mounted.container.textContent).not.toContain("Done —");
    unmountPanel(mounted);
    mounted = null;

    const validation400 = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: false, status: 400, json: async () => ({ error: "cutoffDate is required" }) });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", validation400);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    // A 400 means the server refused the request outright — nothing may have
    // been written, so there is no unknown outcome to reconcile.
    expect(mounted.container.textContent).toContain("cutoffDate is required");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
  });

  it("P1.2c: a partial failure that reports an unknown count with no row IDs preserves the count instead of claiming Done", async () => {
    // The route's unknownCount is a defensive aggregate: the receipt carried no
    // row IDs, so the panel cannot reconcile individual rows — it keeps the
    // count visible and never shows Done from it.
    const partialFailure = partialFailureBody({
      insertedCount: 1000, skippedCount: 0,
      completedSourceRecordIds: THOUSAND_IDS,
      unknownSourceRecordIds: [],
      unknownCount: 2,
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }],
    });
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => thousandBatchPreview() });
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2026");
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(mounted.container.textContent).toContain("2 rows from an interrupted attempt have an unknown outcome");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("FR5 P1: 1000 complete + 1 unknown, lost retry response, fresh preview all represented — exact partition, no false Done", async () => {
    // The verdict's repro, end to end: chunk 1 commits 1000 rows, the last row
    // stays unknown, and the retry of the same batch loses its HTTP response.
    // Only the 1 previously unresolved row may become uncertain — the 1000
    // known-completed rows must stay completed. A fresh preview that then
    // classifies all 1001 as alreadyRepresented may credit exactly the 1
    // uncertain row as represented, never the 1000 completed ones.
    const partialFailure = partialFailureBody({
      insertedCount: 1000, skippedCount: 0,
      completedSourceRecordIds: THOUSAND_IDS,
      unknownSourceRecordIds: [REMAINING_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }],
    });
    const allRepresentedPreview = previewBody({
      eligibleByYear: [],
      items: [...THOUSAND_IDS, REMAINING_ID].map((sourceRecordId) => ({ sourceRecordId, classification: "alreadyRepresented" })),
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (previewCalls === 1 ? thousandBatchPreview() : allRepresentedPreview) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
        // The retry's response is lost (fetch rejects) — the write outcome of
        // the retried batch is unknown to the panel.
        return Promise.reject(new Error("Failed to fetch"));
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2026");
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    await approveCurrentYear(mounted.container, "2026");
    // The lost retry must not drag the 1000 known-completed rows back into
    // uncertainty: exactly 1 row is unknown, never 1001.
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("1001 rows");
    expect(mounted.container.textContent).not.toContain("Done —");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    // The fresh preview classifies all 1001 as alreadyRepresented, but only the
    // 1 row that was uncertain may move to represented — the 1000 completed
    // rows are already counted as imported. 1000 + 1 = 1001 rows, exactly.
    expect(mounted.container.textContent).toContain("Done — 1000 imported");
    expect(mounted.container.textContent).toContain("1 already represented");
    expect(mounted.container.textContent).not.toContain("1001 already represented");
    expect(mounted.container.textContent).not.toContain("1000 already represented");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("FR5 P1: same start, last row still eligible after a lost retry — no false Done and no double-counted represented rows", async () => {
    // Alternate ending of the verdict's repro: the last row did NOT land, so
    // the fresh preview still lists it as eligible. The 1000 completed rows
    // must not be credited as represented a second time, and the year must not
    // read Done while the last row is still pending.
    const partialFailure = partialFailureBody({
      insertedCount: 1000, skippedCount: 0,
      completedSourceRecordIds: THOUSAND_IDS,
      unknownSourceRecordIds: [REMAINING_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }],
    });
    const lastStillEligiblePreview = previewBody({
      eligibleByYear: [{ year: "2026", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [REMAINING_ID] }],
      items: [
        ...THOUSAND_IDS.map((sourceRecordId) => ({ sourceRecordId, classification: "alreadyRepresented" })),
        { sourceRecordId: REMAINING_ID, classification: "safeMissing" },
      ],
    });
    const finalSuccess = approveSuccessBody({
      insertedCount: 1, completedSourceRecordIds: [REMAINING_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (previewCalls === 1 ? thousandBatchPreview() : lastStillEligiblePreview) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
        if (approveCalls === 2) return Promise.reject(new Error("Failed to fetch"));
        return Promise.resolve({ ok: true, json: async () => finalSuccess });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2026");
    await approveCurrentYear(mounted.container, "2026");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    // The last row cleared uncertainty as known-not-imported (it is eligible in
    // the new batch); the 1000 completed rows were never uncertain, so the
    // preview's alreadyRepresented classifications must not credit them again.
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(mounted.container.textContent).not.toContain("1000 already represented");
    expect(mounted.container.textContent).not.toContain("Done —");
    expect(mounted.container.textContent).toContain("Previously imported 1000");
    expect(findButtonByText(mounted.container, "Approve 2026").disabled).toBe(false);
    await approveCurrentYear(mounted.container, "2026");
    expect(mounted.container.textContent).toContain("Done — 1001 imported");
    expect(mounted.container.textContent).not.toContain("already represented");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("FR5 P1: overlapping RPC skip receipts do not add to the unique represented headline", async () => {
    // Two attempts that each skip the same row as already present: the
    // per-attempt skippedCount sums to 3, but there are only 2 rows in the
    // world — summing attempts into the unique represented headline would
    // report 3 represented rows for a 2-row batch. Skip attempts are shown
    // separately instead.
    const firstSuccess = approveSuccessBody({
      insertedCount: 1, skippedCount: 1,
      completedSourceRecordIds: ["1:none", "2:none"],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 2, insertedCount: 1, skippedCount: 1 }],
    });
    const retrySuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 2,
      completedSourceRecordIds: ["1:none", "2:none"],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 2, insertedCount: 0, skippedCount: 2 }],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["1:none", "2:none"] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (approveCalls === 1 ? firstSuccess : retrySuccess) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).toContain("1 row skipped as already present");
    expect(mounted.container.textContent).not.toContain("already represented");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    // 1 confirmed insert + 3 skip attempts across the two calls — never "3
    // already represented" for a 2-row batch.
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).toContain("3 rows skipped as already present");
    expect(mounted.container.textContent).not.toContain("already represented");
    expect(mounted.container.textContent).not.toContain("3 already represented");
  });

  it("FR5 P1: a represented row that later completes leaves the represented list", async () => {
    // The represented ID union must subtract newly completed IDs: a row the
    // first attempt reported as alreadyRepresented, then a later attempt
    // actually inserts, is imported — not imported AND represented.
    const firstSuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "alreadyRepresented", reason: "Already recorded." }],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    const secondSuccess = approveSuccessBody({
      insertedCount: 1, skippedCount: 0,
      completedSourceRecordIds: [R1_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (approveCalls === 1 ? firstSuccess : secondSuccess) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Done — 0 imported");
    expect(mounted.container.textContent).toContain("1 already represented");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).not.toContain("already represented");
  });

  it("FR5: a prior rejected row retried in an unknown chunk moves to uncertain explicitly instead of vanishing", async () => {
    // The verdict's defensive condition on recordPartialFailure: a previously
    // rejected row retried in a chunk that never ran drops from the rejected
    // list — acceptable only as an explicit transition to uncertain. Here the
    // partial response carries no row IDs at all (unknownCount only), so the
    // transition must come from the panel's own bookkeeping, not the receipt.
    const firstSuccess = approveSuccessBody({
      insertedCount: 1, skippedCount: 0,
      rejected: [{ sourceRecordId: B_ID, outcome: "rejected", reason: "Conflicts with a recorded row." }],
      completedSourceRecordIds: [R1_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    const retryPartialFailure = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [],
      unknownCount: 1,
      chunkReceipts: [],
    });
    const reconcilingPreview = previewBody({
      eligibleByYear: [],
      items: [{ sourceRecordId: B_ID, classification: "alreadyRepresented" }],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID, B_ID] }] }) });
        if (previewCalls === 2) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [B_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => reconcilingPreview });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: true, json: async () => firstSuccess });
        return Promise.resolve({ ok: false, status: 500, json: async () => retryPartialFailure });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Imported 1 — 1 not imported");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    // The conflict row left the rejected list when its retry chunk never ran —
    // it is uncertain now (the receipt named no IDs), not silently resolved.
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("Conflicts with a recorded row.");
    expect(mounted.container.textContent).not.toContain("Done —");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(3);
    // A fresh preview that calls the row alreadyRepresented can only reconcile
    // it if the panel kept it uncertain — it must surface as represented now.
    expect(mounted.container.textContent).toContain("1 already represented");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("FR5: a cutoff-excluded row in an approval response stays uncertain, never not-imported", async () => {
    // The route's new structured outcome "excludedByCutoff": the row was
    // excluded by the selected cutoff, which is a filter — not evidence it was
    // never imported. An uncertain row that comes back excluded stays
    // uncertain on the approval path, exactly as the preview path already
    // keeps skippedByCutoff rows uncertain.
    const cutoffExcludedSuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "excludedByCutoff", reason: "Transaction date 2026-08-20 is on or before the selected import cutoff 2026-08-23; excluded by the selected cutoff." }],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: true, json: async () => cutoffExcludedSuccess });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("1 not imported");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("FR5 P1.2c follow-up: a row that flips to cutoff-excluded between a partial failure and a fresh preview stays uncertain", async () => {
    // The dedicated cutoff-change regression FR4 left untested: the operator
    // moves the cutoff later after a partial failure, so the fresh preview
    // classifies the uncertain row as skippedByCutoff. Exclusion by the
    // cutoff is not evidence of non-import — the row stays uncertain, the
    // year never reads Done, and it is never labelled not-imported.
    const partialFailure = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [R1_ID],
      chunkReceipts: [],
    });
    const cutoffMovedPreview = previewBody({
      eligibleByYear: [],
      items: [{ sourceRecordId: R1_ID, classification: "skippedByCutoff" }],
    });
    let previewCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => cutoffMovedPreview });
      }
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("1 not imported");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("FR6 P1: a prior rejected row corrected by the provider, approved, response lost — moves to uncertain and a fresh preview reconciles it as represented", async () => {
    // The FR5 verdict's exact repro: the row conflicts on the first approval
    // (outcome rejected); the provider corrects it, a fresh preview lists it
    // eligible, the approval writes it, the HTTP response is lost. The row
    // must move rejected -> uncertain on the lost response — not stay
    // "not imported" forever while the preview calls it represented — and a
    // fresh preview that classifies it alreadyRepresented then credits it as
    // represented with no confirmed insert attribution.
    const conflictSuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "rejected", reason: "Conflicts with a recorded row." }],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    const representedPreview = previewBody({
      eligibleByYear: [],
      items: [{ sourceRecordId: R1_ID, classification: "alreadyRepresented" }],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
        if (previewCalls === 2) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => representedPreview });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: true, json: async () => conflictSuccess });
        // The retry's response is lost (fetch rejects) — the write outcome of
        // the corrected row is unknown to the panel.
        return Promise.reject(new Error("Failed to fetch"));
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Imported 0 — 1 not imported");
    expect(mounted.container.textContent).toContain("Conflicts with a recorded row.");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    // The lost retry moved the previously rejected row to uncertain instead
    // of leaving it "not imported" — the rejection reason is gone.
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("Conflicts with a recorded row.");
    expect(mounted.container.textContent).not.toContain("1 not imported");
    expect(mounted.container.textContent).not.toContain("Done —");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(3);
    // The fresh preview classifies the row alreadyRepresented: 0 not imported,
    // 1 represented, no confirmed insert attribution.
    expect(mounted.container.textContent).toContain("Done — 0 imported");
    expect(mounted.container.textContent).toContain("1 already represented");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(mounted.container.textContent).not.toContain("not imported");
  });

  it("FR6 P1: same start, row still eligible after the lost response — retries to a real insert", async () => {
    // Alternate ending of the verdict's repro: the corrected row did NOT land,
    // so the fresh preview still lists it as eligible. It clears uncertainty
    // as known-not-imported, and the retry inserts it for real.
    const conflictSuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "rejected", reason: "Conflicts with a recorded row." }],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    const finalSuccess = approveSuccessBody({
      insertedCount: 1, skippedCount: 0,
      completedSourceRecordIds: [R1_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
        if (previewCalls === 2) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }], items: [{ sourceRecordId: R1_ID, classification: "safeMissing" }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: true, json: async () => conflictSuccess });
        if (approveCalls === 2) return Promise.reject(new Error("Failed to fetch"));
        return Promise.resolve({ ok: true, json: async () => finalSuccess });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(3);
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(mounted.container.textContent).toContain("Previously imported 0");
    expect(findButtonByText(mounted.container, "Approve 2019").disabled).toBe(false);
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).not.toContain("already represented");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });

  it("FR6 P1: a rejected row the ambiguous retry did not request stays rejected", async () => {
    // Only previously rejected IDs actually requested by the ambiguous retry
    // move to uncertain. A second rejected row the retry never requested —
    // still held back from the batch plan — keeps its known outcome.
    const twoRejections = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [
        { sourceRecordId: R1_ID, outcome: "rejected", reason: "Conflicts with a recorded row." },
        { sourceRecordId: B_ID, outcome: "rejected", reason: "Held back for manual review." },
      ],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID, B_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: true, json: async () => twoRejections });
        return Promise.reject(new Error("Failed to fetch"));
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Imported 0 — 2 not imported");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    // The requested row left the rejected list; the unrequested one did not.
    expect(mounted.container.textContent).not.toContain("Conflicts with a recorded row.");
    expect(mounted.container.textContent).toContain("Held back for manual review.");
  });

  it("FR6: a cutoff-excluded row with prior completed proof stays resolved on the success path, never uncertain", async () => {
    // A later filter must not undo a known successful historical receipt: the
    // row completed in the first attempt and the retry reports it
    // excludedByCutoff (the cutoff moved). It stays imported, never uncertain.
    const firstSuccess = approveSuccessBody({
      insertedCount: 1, skippedCount: 0,
      completedSourceRecordIds: [R1_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    const cutoffExcludedSuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "excludedByCutoff", reason: "Transaction date 2026-08-20 is on or before the selected import cutoff 2026-08-23; excluded by the selected cutoff." }],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        return Promise.resolve({ ok: true, json: async () => (approveCalls === 1 ? firstSuccess : cutoffExcludedSuccess) });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Done — 1 imported");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
    expect(mounted.container.textContent).not.toContain("not imported");
  });

  it("FR6: a partial failure that reports a previously completed row as cutoff-excluded does not make it uncertain", async () => {
    // Same transition rule on the partial-receipt path: the first attempt
    // commits R1 and leaves R2 unknown; the retry reports R1 excludedByCutoff
    // while its chunk for R2 fails. Only R2 is uncertain — R1 stays imported.
    const firstPartial = partialFailureBody({
      insertedCount: 1, skippedCount: 0,
      completedSourceRecordIds: [R1_ID],
      unknownSourceRecordIds: [R2_ID],
      chunkReceipts: [{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }],
    });
    const retryPartial = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "excludedByCutoff", reason: "Transaction date 2026-08-20 is on or before the selected import cutoff 2026-08-23; excluded by the selected cutoff." }],
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [R2_ID],
      chunkReceipts: [],
    });
    let previewCalls = 0;
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) {
        previewCalls += 1;
        if (previewCalls === 1) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID, R2_ID] }] }) });
        return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 2, incomeCents: 200000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID, R2_ID] }] }) });
      }
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, status: 500, json: async () => firstPartial });
        return Promise.resolve({ ok: false, status: 500, json: async () => retryPartial });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Previously imported 1");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run fresh preview"));
    expect(previewCalls).toBe(2);
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Previously imported 1");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("2 rows");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("FR6: an invalid-date refusal preserves prior uncertainty instead of clearing it", async () => {
    // The nonblocking parallel improvement: an invalid-date outcome is a
    // current-attempt refusal, but it cannot prove absence for a row that was
    // already uncertain — the row stays uncertain until a fresh preview
    // classifies it authoritatively.
    const partialFailure = partialFailureBody({
      insertedCount: 0, skippedCount: 0,
      completedSourceRecordIds: [],
      unknownSourceRecordIds: [R1_ID],
      chunkReceipts: [],
    });
    const invalidDateSuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "invalidDate", reason: "This row has a missing or invalid transaction date and cannot be approved." }],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    let approveCalls = 0;
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
      if (href.includes("rentec-financial-history-import-approve")) {
        approveCalls += 1;
        if (approveCalls === 1) return Promise.resolve({ ok: false, status: 500, json: async () => partialFailure });
        return Promise.resolve({ ok: true, json: async () => invalidDateSuccess });
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("1 row from an interrupted attempt has an unknown outcome");
    expect(mounted.container.textContent).not.toContain("1 not imported");
    expect(mounted.container.textContent).not.toContain("Done —");
  });

  it("FR6: an invalid-date refusal for a row never uncertain before is a current-attempt refusal, not uncertainty", async () => {
    // The other half of the parallel improvement: a fresh row refused for an
    // invalid date is "not imported" for this attempt — the refusal is
    // acceptable, and nothing was uncertain to preserve.
    const invalidDateSuccess = approveSuccessBody({
      insertedCount: 0, skippedCount: 0,
      rejected: [{ sourceRecordId: R1_ID, outcome: "invalidDate", reason: "This row has a missing or invalid transaction date and cannot be approved." }],
      completedSourceRecordIds: [],
      chunkReceipts: [],
    });
    const fetchMock = vi.fn((url) => {
      const href = String(url);
      if (href.includes("rentec-financial-history-import-preview")) return Promise.resolve({ ok: true, json: async () => previewBody({ eligibleByYear: [{ year: "2019", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: [R1_ID] }] }) });
      if (href.includes("rentec-financial-history-import-approve")) return Promise.resolve({ ok: true, json: async () => invalidDateSuccess });
      throw new Error(`Unexpected fetch: ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mounted = mountPanel(<RentecFinancialHistoryImportPanel />);
    await flush();
    await clickButtonAndFlush(findButtonByText(mounted.container, "Run preview"));
    await approveCurrentYear(mounted.container, "2019");
    expect(mounted.container.textContent).toContain("Imported 0 — 1 not imported");
    expect(mounted.container.textContent).not.toContain("unknown outcome");
  });
});
