// Tests for the FR2 preview gate (PR #873 P1.3): the local
// convertFileSrc preview is a managed-output consumer, not exempt —
// it may only show a path the backend gate returned for the exact
// job, and revocation clears it. No real DOM, no Tauri: fake elements
// + controllable invoke, following preview-controller.test.js.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  renderNarrationPreview,
  renderNarrationControls,
} from "../narration.js";

function makeFakeEl(tag = "div") {
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    textContent: "",
    className: "",
    value: "",
    disabled: false,
    style: {},
    src: null,
    _innerHTML: "",
    _handlers: {},
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(v) {
      this.children = [];
      this._innerHTML = v;
    },
    get options() {
      return this.children.filter((c) => c.tagName === "OPTION");
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      (this._handlers[type] ??= []).push(fn);
    },
    setAttribute() {},
    removeAttribute() {},
  };
  return el;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

async function click(el) {
  const handlers = el._handlers.click || [];
  for (const fn of handlers) await fn();
  await flush();
}

function findVideos(el) {
  const out = [];
  const walk = (node) => {
    if (node.tagName === "VIDEO") out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(el);
  return out;
}

function findNotes(el) {
  const out = [];
  const walk = (node) => {
    if (node.tagName === "P" && node.className === "hint") out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(el);
  return out;
}

const JOB_ID = "narr-0123456789abcdef";

function doneResult() {
  return {
    job_id: JOB_ID,
    status: "done",
    segments: [{ step_id: "step-1", duration_sec: 5, audio_file: "seg.wav" }],
    render: {
      output_file: "output.mp4",
      output_bytes: 1234,
    },
    resources: {},
  };
}

describe("renderNarrationPreview gate", () => {
  it("uses the gate-returned path, never the result's stale path", async () => {
    const jobResultEl = makeFakeEl();
    const calls = [];
    const invoke = async (cmd, args) => {
      calls.push({ cmd, args });
      return "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    expect(calls).toEqual([
      { cmd: "narration_preview_output", args: { jobId: JOB_ID } },
    ]);
    const videos = findVideos(jobResultEl);
    expect(videos).toHaveLength(1);
    expect(videos[0].src).toBe(
      "asset:///abs/narration/jobs/narr-0123456789abcdef/output.mp4",
    );
    // The stale bare name from the result never becomes a video src.
    expect(videos[0].src).not.toBe("asset://output.mp4");
  });

  it("denied preview shows a note and no video; the path stays text-only", async () => {
    const jobResultEl = makeFakeEl();
    const invoke = async () => {
      throw new Error("managed-output access denied for (job, narr-0123456789abcdef)");
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    expect(findVideos(jobResultEl)).toHaveLength(0);
    const notes = findNotes(jobResultEl);
    expect(notes.length).toBeGreaterThanOrEqual(1);
    expect(notes[0].textContent).toMatch(/unavailable/i);
    // The output file name is still shown as text (honest fallback).
    expect(
      jobResultEl.children.some(
        (c) => c.tagName === "P" && c.textContent.includes("output.mp4"),
      ),
    ).toBe(true);
  });

  it("a non-string gate return shows a note and no video", async () => {
    const jobResultEl = makeFakeEl();
    const invoke = async () => null;
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(findNotes(jobResultEl).length).toBeGreaterThanOrEqual(1);
  });

  it("convertFileSrc unavailable shows a note and no video", async () => {
    const jobResultEl = makeFakeEl();
    const invoke = async () => "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: () => null,
    });
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(findNotes(jobResultEl).length).toBeGreaterThanOrEqual(1);
  });

  it("no output_file appends nothing and never calls the gate", async () => {
    const jobResultEl = makeFakeEl();
    let called = 0;
    const invoke = async () => {
      called++;
      return "/abs/x.mp4";
    };
    const result = doneResult();
    result.render = {};
    await renderNarrationPreview(jobResultEl, result, {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    expect(called).toBe(0);
    expect(jobResultEl.children).toHaveLength(0);
  });
});

describe("revocation clears the preview (controls integration)", () => {
  let savedDocument;
  let savedWindow;

  beforeEach(() => {
    savedDocument = globalThis.document;
    savedWindow = globalThis.window;
    globalThis.document = { createElement: (tag) => makeFakeEl(tag) };
    globalThis.window = {
      confirm: () => true,
      prompt: () => "test reason",
      __TAURI_INTERNALS__: { convertFileSrc: (p) => `asset://${p}` },
    };
  });

  afterEach(() => {
    if (savedDocument === undefined) delete globalThis.document;
    else globalThis.document = savedDocument;
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  });

  it("a successful revoke clears the rendered preview and disables acceptance", async () => {
    const ids = [
      "narration-root", "narration-presenter", "narration-presenter-status",
      "narration-consent-detail", "narration-revoke", "narration-revoke-status",
      "narration-consent-status", "narration-capture-path",
      "narration-capture-duration", "narration-segments-body",
      "narration-script-status", "narration-create-job", "narration-job-status",
      "narration-job-result", "narration-record-acceptance",
      "narration-acceptance-status", "narration-jobs", "narration-jobs-status",
      "narration-refresh-jobs", "narration-refresh-presenters",
      "narration-consent-id", "narration-consent-name",
      "narration-consent-artifact", "narration-consent-recorded-at",
      "narration-consent-reviewed-by", "narration-register-consent",
      "narration-add-step", "narration-presenter-decision",
      "narration-presenter-by", "narration-reviewer-decision",
      "narration-reviewer-by", "narration-acceptance-notes",
    ];
    const els = {};
    for (const id of ids) els[id] = makeFakeEl();
    els["narration-presenter"].value = "tyler-welch";
    els["narration-record-acceptance"].disabled = true;
    const container = {
      innerHTML: "",
      dataset: {},
      querySelector(sel) {
        return els[sel.slice(1)] || null;
      },
    };
    const calls = [];
    const invoke = async (cmd, args) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case "narration_root_path":
          return "/fake/narration";
        case "narration_list_presenters":
          return [{ presenter_id: "tyler-welch", display_name: "Tyler Welch" }];
        case "narration_get_presenter":
          return { receipt: { status: "active" }, enrollment: { status: "active" } };
        case "narration_list_jobs":
          return [{ jobId: JOB_ID, presenterId: "tyler-welch", status: "done" }];
        case "narration_create_job":
          return { jobId: JOB_ID, status: "created" };
        case "narration_poll_job":
          return { status: "done", result: doneResult() };
        case "narration_preview_output":
          return "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
        case "narration_revoke_consent":
          return {
            revoked_at: "2026-12-01T00:00:00Z",
            deleted_assets: [],
            blocked_jobs: [],
            unpublished_outputs: [JOB_ID],
          };
        default:
          throw new Error(`unexpected invoke ${cmd}`);
      }
    };
    const controls = renderNarrationControls(container, { invoke });
    await flush();
    await flush();

    // Fill the script (step text + capture path + duration) and
    // create the job: the create flow polls to done and renders the
    // result + the gated preview.
    const segmentsBody = els["narration-segments-body"];
    const textInput = segmentsBody.children[0].children[1].children[0];
    textInput.value = "Open the valve slowly.";
    for (const fn of textInput._handlers.input || []) fn();
    els["narration-capture-path"].value = "/fake/capture.mp4";
    els["narration-capture-duration"].value = "10";
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    const jobResultEl = els["narration-job-result"];
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(els["narration-record-acceptance"].disabled).toBe(false);

    // Revoke the presenter: the preview must be cleared (a stale
    // path must never survive revocation) and acceptance disabled.
    await click(els["narration-revoke"]);
    await flush();
    expect(calls.some((c) => c.cmd === "narration_revoke_consent")).toBe(true);
    expect(jobResultEl.children).toHaveLength(0);
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    controls.dispose();
  });
});
