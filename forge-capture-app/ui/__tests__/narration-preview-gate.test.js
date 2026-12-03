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
    _parent: null,
    _removed: false,
    _paused: false,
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
      child._parent = this;
      this.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      (this._handlers[type] ??= []).push(fn);
    },
    setAttribute() {},
    removeAttribute(name) {
      // Faithful DOM behavior: dropping the src actually unloads
      // the media (a no-op here would let a "cleared" video keep
      // playing from its old source).
      if (name === "src") this.src = "";
    },
    load() {
      this._loadCalls = (this._loadCalls || 0) + 1;
    },
    remove() {
      this._removed = true;
      if (this._parent) {
        const at = this._parent.children.indexOf(this);
        if (at >= 0) this._parent.children.splice(at, 1);
      }
    },
    pause() {
      this._paused = true;
    },
    get paused() {
      return this._paused;
    },
    play() {
      this._paused = false;
      this._playCalls = (this._playCalls || 0) + 1;
      this.dispatch("play");
    },
    dispatch(type) {
      for (const fn of this._handlers[type] || []) fn();
    },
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

// --- FR3: P1.2 stale asynchronous preview authorization ----------------------

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fireClick(el) {
  const handlers = el._handlers.click || [];
  return (async () => {
    for (const fn of handlers) await fn();
  })();
}

describe("FR3 preview generation binding (P1.2)", () => {
  it("a deferred gate resolving after invalidation appends no video", async () => {
    const jobResultEl = makeFakeEl();
    const gate = deferred();
    let current = true;
    const p = renderNarrationPreview(jobResultEl, doneResult(), {
      invoke: () => gate.promise,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
      isCurrent: () => current,
    });
    await flush();
    // Job switched / consent revoked while the gate was in flight.
    current = false;
    gate.resolve("/abs/narration/jobs/narr-0123456789abcdef/output.mp4");
    await p;
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("an earlier job's late gate response never attaches to the newer job", async () => {
    const jobResultEl = makeFakeEl();
    const gateA = deferred();
    let currentA = true;
    const pA = renderNarrationPreview(jobResultEl, doneResult(), {
      invoke: () => gateA.promise,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
      isCurrent: () => currentA,
    });
    await flush();
    // Job switch: A's request is stale; B renders immediately.
    currentA = false;
    const resultB = doneResult();
    resultB.job_id = "narr-aaaaaaaaaaaaaaaa";
    await renderNarrationPreview(jobResultEl, resultB, {
      invoke: async () => "/abs/other/output.mp4",
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
      isCurrent: () => true,
    });
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(findVideos(jobResultEl)[0].src).toBe("asset:///abs/other/output.mp4");
    gateA.resolve("/abs/narration/jobs/narr-0123456789abcdef/output.mp4");
    await pA;
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(findVideos(jobResultEl)[0].src).toBe("asset:///abs/other/output.mp4");
  });

  it("a denied preview pauses and removes an existing video and never sends the user to an external player", async () => {
    const jobResultEl = makeFakeEl();
    const stale = makeFakeEl("video");
    jobResultEl.appendChild(stale);
    const invoke = async () => {
      throw new Error("managed-output access denied for (job, narr-0123456789abcdef)");
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(stale._paused).toBe(true);
    const notes = findNotes(jobResultEl);
    expect(notes.length).toBeGreaterThanOrEqual(1);
    for (const n of notes) expect(n.textContent).not.toMatch(/video player/i);
  });

  it("a non-string gate return also clears an existing video without an external-player instruction", async () => {
    const jobResultEl = makeFakeEl();
    const stale = makeFakeEl("video");
    jobResultEl.appendChild(stale);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke: async () => null,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(stale._paused).toBe(true);
    for (const n of findNotes(jobResultEl)) {
      expect(n.textContent).not.toMatch(/video player/i);
    }
  });

  it("playback revalidates the gate; a denial pauses and removes the video", async () => {
    const jobResultEl = makeFakeEl();
    let gateCalls = 0;
    let allow = true;
    const invoke = async (cmd, args) => {
      gateCalls++;
      expect(cmd).toBe("narration_preview_output");
      expect(args).toEqual({ jobId: JOB_ID });
      if (!allow) throw new Error("managed-output access denied");
      return "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    const videos = findVideos(jobResultEl);
    expect(videos).toHaveLength(1);
    // External consent change: the gate now denies.
    allow = false;
    videos[0].dispatch("play");
    await flush();
    expect(videos[0]._paused).toBe(true);
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(gateCalls).toBe(2);
    expect(
      findNotes(jobResultEl).some((n) =>
        /no longer available/i.test(n.textContent),
      ),
    ).toBe(true);
  });

  it("playback revalidation keeps the video when the gate still allows", async () => {
    const jobResultEl = makeFakeEl();
    let gateCalls = 0;
    const invoke = async () => {
      gateCalls++;
      return "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement: (tag) => makeFakeEl(tag),
      previewSrcForPath: (p) => `asset://${p}`,
    });
    expect(findVideos(jobResultEl)).toHaveLength(1);
    findVideos(jobResultEl)[0].dispatch("play");
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(gateCalls).toBe(2);
  });
});

describe("FR3 controls integration (P1.2)", () => {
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

  const CONTROL_IDS = [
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

  function mountControls(invoke) {
    const els = {};
    for (const id of CONTROL_IDS) els[id] = makeFakeEl();
    els["narration-presenter"].value = "tyler-welch";
    els["narration-record-acceptance"].disabled = true;
    const container = {
      innerHTML: "",
      dataset: {},
      querySelector(sel) {
        return els[sel.slice(1)] || null;
      },
    };
    const controls = renderNarrationControls(container, { invoke });
    return { els, container, controls };
  }

  function baseInvoke(overrides = {}) {
    const calls = [];
    const invoke = async (cmd, args) => {
      calls.push({ cmd, args });
      if (overrides[cmd]) return overrides[cmd](args);
      switch (cmd) {
        case "narration_root_path":
          return "/fake/narration";
        case "narration_list_presenters":
          return [{ presenter_id: "tyler-welch", display_name: "Tyler Welch" }];
        case "narration_get_presenter":
          return { receipt: { status: "active" }, enrollment: { status: "active" } };
        case "narration_list_jobs":
          return [];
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
    return { invoke, calls };
  }

  function fillScript(els) {
    const segmentsBody = els["narration-segments-body"];
    const textInput = segmentsBody.children[0].children[1].children[0];
    textInput.value = "Open the valve slowly.";
    for (const fn of textInput._handlers.input || []) fn();
    els["narration-capture-path"].value = "/fake/capture.mp4";
    els["narration-capture-duration"].value = "10";
  }

  it("revocation invalidates the preview synchronously, before the backend answers", async () => {
    const revoke = deferred();
    const { invoke } = baseInvoke({
      narration_revoke_consent: () => revoke.promise,
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    const jobResultEl = els["narration-job-result"];
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(els["narration-record-acceptance"].disabled).toBe(false);
    // Fire the revoke click without awaiting: the backend is deferred.
    const revokeClick = fireClick(els["narration-revoke"]);
    await flush();
    // Already invalidated, before the backend answered.
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(jobResultEl.children).toHaveLength(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    revoke.resolve({
      revoked_at: "2026-12-01T00:00:00Z",
      deleted_assets: [],
      blocked_jobs: [],
      unpublished_outputs: [JOB_ID],
    });
    await revokeClick;
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(0);
    controls.dispose();
  });

  it("a failed revocation still clears the preview (partial failure is fail-closed)", async () => {
    const { invoke } = baseInvoke({
      narration_revoke_consent: async () => {
        throw new Error("revocation partially failed");
      },
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    const jobResultEl = els["narration-job-result"];
    expect(findVideos(jobResultEl)).toHaveLength(1);
    await click(els["narration-revoke"]);
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(jobResultEl.children).toHaveLength(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    expect(els["narration-revoke-status"].textContent).toMatch(/could not revoke/i);
    controls.dispose();
  });

  it("a preview gate resolving after revocation appends no video", async () => {
    const gate = deferred();
    const { invoke } = baseInvoke({
      narration_preview_output: () => gate.promise,
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    // Fire the create click without awaiting: its preview gate is deferred.
    const createClick = fireClick(els["narration-create-job"]);
    await flush();
    await flush();
    await click(els["narration-revoke"]);
    await flush();
    // The stale gate resolves after the revocation: nothing may append.
    gate.resolve("/abs/narration/jobs/narr-0123456789abcdef/output.mp4");
    await createClick;
    await flush();
    await flush();
    expect(findVideos(els["narration-job-result"])).toHaveLength(0);
    controls.dispose();
  });

  it("an out-of-order poll result is discarded after a job switch", async () => {
    const pollA = deferred();
    const jobB = "narr-bbbbbbbbbbbbbbbb";
    const created = [];
    const { invoke } = baseInvoke({
      narration_create_job: () => {
        const id = created.length === 0 ? JOB_ID : jobB;
        created.push(id);
        return { jobId: id, status: "created" };
      },
      narration_poll_job: ({ jobId }) => {
        if (jobId === JOB_ID) return pollA.promise;
        const resultB = doneResult();
        resultB.job_id = jobB;
        return { status: "done", result: resultB };
      },
      narration_preview_output: ({ jobId }) =>
        `/abs/narration/jobs/${jobId}/output.mp4`,
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    // First create: its poll is deferred.
    const createA = fireClick(els["narration-create-job"]);
    await flush();
    await flush();
    // Second create (job B): its poll resolves done immediately.
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    const jobResultEl = els["narration-job-result"];
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(findVideos(jobResultEl)[0].src).toBe(
      `asset:///abs/narration/jobs/${jobB}/output.mp4`,
    );
    // A's deferred poll now resolves as done — it must be discarded.
    pollA.resolve({ status: "done", result: doneResult() });
    await createA;
    await flush();
    await flush();
    const videos = findVideos(jobResultEl);
    expect(videos).toHaveLength(1);
    expect(videos[0].src).toBe(
      `asset:///abs/narration/jobs/${jobB}/output.mp4`,
    );
    controls.dispose();
  });
});

// --- FR4: P1.2 play authorization and poll invalidation -------------------
//
// P1.2: the play handler started the async gate without pausing first, so
// revoked media could play during the whole IPC wait; and revocation did
// not invalidate pollEpoch, so pending polls could create a fresh render
// during revoke and stale continuations could enable acceptance or append
// metadata after revoke / job switch / dispose.

describe("FR4 play authorization and poll invalidation (P1.2)", () => {
  const OUT = "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
  const createElement = (tag) => makeFakeEl(tag);
  const previewSrcForPath = (p) => `asset://${p}`;

  it("play pauses synchronously and a denied gate never resumes playback", async () => {
    const jobResultEl = makeFakeEl();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
    });
    const [video] = findVideos(jobResultEl);
    expect(video).toBeDefined();
    gate = deferred();
    video._paused = false; // simulate the media starting to play
    video.dispatch("play");
    // The pause must already have happened synchronously, before the
    // gate promise resolves; nothing may play while authorization is
    // still pending.
    expect(video._paused).toBe(true);
    expect(video._playCalls || 0).toBe(0);
    await gate.reject(new Error("denied"));
    await flush();
    await flush();
    expect(video._playCalls || 0).toBe(0);
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("play resumes only after a matching authorization; a changed path denies", async () => {
    const jobResultEl = makeFakeEl();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video._paused = false;
    video.dispatch("play");
    expect(video._paused).toBe(true);
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(findVideos(jobResultEl)).toHaveLength(1);
    // A second play whose gate returns a DIFFERENT path must deny and
    // remove the video; the stale resume must never happen.
    gate = deferred();
    video.dispatch("play");
    expect(video._paused).toBe(true);
    await gate.resolve("/abs/narration/jobs/narr-OTHER/output.mp4");
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("continuous playback rechecks and revokes after the window; inside the window no re-gate", async () => {
    const jobResultEl = makeFakeEl();
    let fakeNow = 1_000_000;
    let allow = true;
    let gateCalls = 0;
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke: async () => {
        gateCalls += 1;
        if (!allow) throw new Error("denied");
        return OUT;
      },
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      now: () => fakeNow,
    });
    const [video] = findVideos(jobResultEl);
    video.dispatch("play");
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    // Inside the recheck window a timeupdate must not re-gate.
    fakeNow += 1_000;
    video.dispatch("timeupdate");
    await flush();
    expect(gateCalls).toBe(2);
    expect(findVideos(jobResultEl)).toHaveLength(1);
    // Consent revoked; after the window the next timeupdate must deny
    // and clear the media.
    allow = false;
    fakeNow += 60_000;
    video.dispatch("timeupdate");
    await flush();
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("continuous playback recheck keeps the video while still authorized", async () => {
    const jobResultEl = makeFakeEl();
    let fakeNow = 1_000_000;
    let gateCalls = 0;
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke: async () => {
        gateCalls += 1;
        return OUT;
      },
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      now: () => fakeNow,
    });
    const [video] = findVideos(jobResultEl);
    video.dispatch("play");
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    fakeNow += 60_000;
    video.dispatch("timeupdate");
    await flush();
    await flush();
    expect(gateCalls).toBe(3);
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(video._paused).toBe(false);
  });
});

describe("FR4 controls integration (P1.2)", () => {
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

  const CONTROL_IDS = [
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

  function mountControls(invoke) {
    const els = {};
    for (const id of CONTROL_IDS) els[id] = makeFakeEl();
    els["narration-presenter"].value = "tyler-welch";
    els["narration-record-acceptance"].disabled = true;
    const container = {
      innerHTML: "",
      dataset: {},
      querySelector(sel) {
        return els[sel.slice(1)] || null;
      },
    };
    const controls = renderNarrationControls(container, { invoke });
    return { els, container, controls };
  }

  function baseInvoke(overrides = {}) {
    const calls = [];
    const invoke = async (cmd, args) => {
      calls.push({ cmd, args });
      if (overrides[cmd]) return overrides[cmd](args);
      switch (cmd) {
        case "narration_root_path":
          return "/fake/narration";
        case "narration_list_presenters":
          return [{ presenter_id: "tyler-welch", display_name: "Tyler Welch" }];
        case "narration_get_presenter":
          return { receipt: { status: "active" }, enrollment: { status: "active" } };
        case "narration_list_jobs":
          return [];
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
    return { invoke, calls };
  }

  function fillScript(els) {
    const segmentsBody = els["narration-segments-body"];
    const textInput = segmentsBody.children[0].children[1].children[0];
    textInput.value = "Open the valve slowly.";
    for (const fn of textInput._handlers.input || []) fn();
    els["narration-capture-path"].value = "/fake/capture.mp4";
    els["narration-capture-duration"].value = "10";
  }

  // The jobs-list Poll button for the single listed job (li children:
  // name span, state span, Poll button).
  function pollButton(els) {
    return els["narration-jobs"].children[0].children[2];
  }

  it("pending poll discarded after revocation; acceptance stays disabled", async () => {
    const poll = deferred();
    const { invoke } = baseInvoke({
      narration_poll_job: () => poll.promise,
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    const createClick = fireClick(els["narration-create-job"]);
    await flush();
    await flush();
    // The create flow is suspended on the deferred poll; revoke now.
    await click(els["narration-revoke"]);
    // The poll finally resolves done -- it must create nothing.
    await poll.resolve({ status: "done", result: doneResult() });
    await createClick;
    await flush();
    await flush();
    expect(els["narration-job-result"].children.length).toBe(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    controls.dispose();
  });

  it("stale render during revoke appends no metadata and enables nothing", async () => {
    const gate = deferred();
    const { invoke } = baseInvoke({
      narration_preview_output: () => gate.promise,
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    const createClick = fireClick(els["narration-create-job"]);
    await flush();
    await flush();
    // The render is suspended on the deferred preview gate; revoke now.
    await click(els["narration-revoke"]);
    await gate.resolve("/abs/narration/jobs/narr-0123456789abcdef/output.mp4");
    await createClick;
    await flush();
    await flush();
    expect(els["narration-job-result"].children.length).toBe(0);
    expect(findNotes(els["narration-job-result"])).toHaveLength(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    controls.dispose();
  });

  it("job switch during render appends no stale metadata", async () => {
    const gateA = deferred();
    const pollA = deferred();
    const jobB = "narr-bbbbbbbbbbbbbbbb";
    let created = 0;
    const { invoke } = baseInvoke({
      narration_create_job: () => {
        created += 1;
        return { jobId: created === 1 ? JOB_ID : jobB, status: "created" };
      },
      narration_poll_job: ({ jobId }) => {
        if (jobId === JOB_ID) return pollA.promise;
        const resultB = doneResult();
        resultB.job_id = jobB;
        return { status: "done", result: resultB };
      },
      narration_preview_output: ({ jobId }) => {
        if (jobId === JOB_ID) return gateA.promise;
        return `/abs/narration/jobs/${jobId}/output.mp4`;
      },
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    const clickA = fireClick(els["narration-create-job"]);
    await flush();
    await flush();
    await pollA.resolve({ status: "done", result: doneResult() });
    await flush();
    await flush();
    // Job A's render is suspended on its deferred gate; start job B.
    const clickB = fireClick(els["narration-create-job"]);
    await flush();
    await flush();
    await clickB;
    await flush();
    await flush();
    // Job B has rendered (exactly one save note); now A's stale gate
    // resolves -- it must append nothing.
    await gateA.resolve("/abs/narration/jobs/narr-0123456789abcdef/output.mp4");
    await clickA;
    await flush();
    await flush();
    expect(findNotes(els["narration-job-result"])).toHaveLength(1);
    controls.dispose();
  });

  it("poll button refresh pauses old media on re-render", async () => {
    const { invoke } = baseInvoke({
      narration_list_jobs: () => [
        { jobId: JOB_ID, presenterId: "tyler-welch", status: "done" },
      ],
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    await flush();
    const [video] = findVideos(els["narration-job-result"]);
    expect(video).toBeDefined();
    video._paused = false; // playing
    // Refresh via the jobs-list Poll button: the re-render must pause
    // the old media before clearing it.
    await click(pollButton(els));
    await flush();
    await flush();
    expect(video._paused).toBe(true);
    controls.dispose();
  });

  it("poll button is stale after revoke", async () => {
    let pollImpl = () => ({ status: "done", result: doneResult() });
    const pollDeferred = deferred();
    const { invoke } = baseInvoke({
      narration_list_jobs: () => [
        { jobId: JOB_ID, presenterId: "tyler-welch", status: "done" },
      ],
      narration_poll_job: (args) => pollImpl(args),
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    await flush();
    expect(findVideos(els["narration-job-result"])).toHaveLength(1);
    expect(els["narration-record-acceptance"].disabled).toBe(false);
    pollImpl = () => pollDeferred.promise;
    const pollClick = fireClick(pollButton(els));
    await flush();
    await click(els["narration-revoke"]);
    await pollDeferred.resolve({ status: "done", result: doneResult() });
    await pollClick;
    await flush();
    await flush();
    expect(els["narration-job-result"].children.length).toBe(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    controls.dispose();
  });

  it("new poll during revoke is blocked", async () => {
    const revoke = deferred();
    const { invoke } = baseInvoke({
      narration_list_jobs: () => [
        { jobId: JOB_ID, presenterId: "tyler-welch", status: "done" },
      ],
      narration_revoke_consent: () => revoke.promise,
    });
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    await flush();
    expect(findVideos(els["narration-job-result"])).toHaveLength(1);
    const revokeClick = fireClick(els["narration-revoke"]);
    await flush();
    // Revocation is in flight; a poll started now must be discarded.
    await click(pollButton(els));
    await flush();
    await flush();
    expect(els["narration-job-result"].children.length).toBe(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    await revoke.resolve({
      revoked_at: "2026-12-01T00:00:00Z",
      deleted_assets: [],
      blocked_jobs: [],
      unpublished_outputs: [JOB_ID],
    });
    await revokeClick;
    await flush();
    expect(els["narration-job-result"].children.length).toBe(0);
    expect(els["narration-record-acceptance"].disabled).toBe(true);
    controls.dispose();
  });
});

// --- FR5: P1.1 playback reentry bypass and unbounded pending --------
// --- authorization ----------------------------------------------------

// A controllable timer: the play-authorization lease is driven by
// deps.setTimeout/clearTimeout so a hung gate can be expired
// deterministically, without real waits.
function makeManualTimers() {
  const pending = new Map();
  let nextId = 1;
  return {
    setTimeout: (fn) => {
      const id = nextId++;
      pending.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      pending.delete(id);
    },
    fireAll: () => {
      for (const [id, fn] of [...pending]) {
        pending.delete(id);
        fn();
      }
    },
    pendingCount: () => pending.size,
  };
}

describe("FR5 play authorization lease and reentry (P1.1)", () => {
  const OUT = "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
  const createElement = (tag) => makeFakeEl(tag);
  const previewSrcForPath = (p) => `asset://${p}`;

  it("repeated play during a deferred gate stays paused and starts only one gate", async () => {
    const jobResultEl = makeFakeEl();
    let gate = null;
    let gateCalls = 0;
    const invoke = async () => {
      gateCalls += 1;
      return gate ? gate.promise : OUT;
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
    });
    const [video] = findVideos(jobResultEl);
    expect(video).toBeDefined();
    expect(gateCalls).toBe(1); // render-time gate only
    gate = deferred();
    // First press: pause synchronously, gate starts.
    video._paused = false;
    video.dispatch("play");
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(2);
    // Second press while the gate is still pending: it must ALSO
    // pause (the FR4 defect returned before pausing, so the video
    // played unauthorized) and must NOT start a second gate.
    video._paused = false; // simulate the media starting again
    video.dispatch("play");
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(2);
    // Denial clears the video; the authorized resume never fires.
    await gate.reject(new Error("denied"));
    await flush();
    await flush();
    expect(video._playCalls || 0).toBe(0);
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("hung recheck clears the video at the lease deadline; a late allow never resumes", async () => {
    const jobResultEl = makeFakeEl();
    let fakeNow = 1_000_000;
    const timers = makeManualTimers();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      now: () => fakeNow,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    const [video] = findVideos(jobResultEl);
    // Authorize the first play so the video is playing.
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    // Past the recheck window: the next timeupdate must PAUSE at
    // expiry (never leave the video playing while a recheck is
    // pending) and start the recheck gate.
    fakeNow += 60_000;
    gate = deferred(); // the hung recheck gate: never resolved yet
    video.dispatch("timeupdate");
    expect(video._paused).toBe(true);
    expect(timers.pendingCount()).toBe(1);
    // The lease expires while the gate is still hung: the video is
    // cleared (denial), not left paused-but-playable forever.
    timers.fireAll();
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(video.src).toBe("");
    const playCallsAfterLease = video._playCalls || 0;
    // The hung gate finally answers "allow" — too late: the
    // authorization is stale and must never resume the video.
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls || 0).toBe(playCallsAfterLease);
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("stale authorized resume after revoke never plays", async () => {
    const jobResultEl = makeFakeEl();
    let current = true;
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => current,
    });
    const [video] = findVideos(jobResultEl);
    // The authorized resume is issued, but the play event has not
    // fired yet (a real browser fires it asynchronously): stub
    // play() so it records the call without dispatching.
    video.play = function () {
      this._playCalls = (this._playCalls || 0) + 1;
    };
    gate = deferred();
    video._paused = false;
    video.dispatch("play");
    expect(video._paused).toBe(true);
    await gate.resolve(OUT);
    await flush();
    await flush();
    // The gate authorized, but the resume has not been consumed.
    expect(video._playCalls).toBe(1);
    // Revocation lands before the play event fires.
    current = false;
    video.dispatch("play");
    // The stale one-shot resume must not play a revoked video: it
    // is cleared instead.
    expect(video._playCalls).toBe(1);
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(video.src).toBe("");
  });

  it("resume during a pending recheck plays once the recheck allows", async () => {
    const jobResultEl = makeFakeEl();
    let fakeNow = 1_000_000;
    let gate = null;
    let gateCalls = 0;
    const invoke = async () => {
      gateCalls += 1;
      return gate ? gate.promise : OUT;
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      now: () => fakeNow,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    // Past the window the recheck starts and pauses at expiry.
    fakeNow += 60_000;
    gate = deferred();
    video.dispatch("timeupdate");
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(3);
    // The user presses play while the recheck is pending: the
    // press must pause (stay paused) and must NOT start a second
    // gate — but once the recheck allows, playback resumes.
    video._paused = false; // simulate the media starting again
    video.dispatch("play");
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(3);
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(2);
    expect(video._paused).toBe(false);
    expect(findVideos(jobResultEl)).toHaveLength(1);
  });

  it("background pause then resume re-gates; a denied gate never resumes", async () => {
    const jobResultEl = makeFakeEl();
    let fakeNow = 1_000_000;
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      now: () => fakeNow,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    // Backgrounded: the user (or the browser) pauses the video.
    video.pause();
    expect(video._paused).toBe(true);
    // Well past the authorization window, the user resumes: the
    // stale lease must not authorize playback — the play re-gates.
    fakeNow += 60_000;
    gate = deferred();
    video.play();
    expect(video._paused).toBe(true);
    // The user's own resume press is the second play() call; the
    // denial must not cause any further playback.
    const callsAfterResume = video._playCalls;
    await gate.reject(new Error("denied"));
    await flush();
    await flush();
    expect(video._playCalls).toBe(callsAfterResume);
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });
});

// --- FR6: P1.1 active lease enforcement and visibility ------------
// --- handling --------------------------------------------------------

// A controllable document for visibilitychange: the active-lease
// expiry must be enforced when the page is backgrounded and when
// it returns to view, without relying on timeupdate events.
function makeFakeDocument() {
  const doc = {
    hidden: false,
    _handlers: {},
    addEventListener(type, fn) {
      (this._handlers[type] ??= []).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._handlers[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    dispatch(type) {
      for (const fn of this._handlers[type] || []) fn();
    },
  };
  return doc;
}

describe("FR6 active lease enforcement and visibility (P1.1)", () => {
  const OUT = "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
  const createElement = (tag) => makeFakeEl(tag);
  const previewSrcForPath = (p) => `asset://${p}`;

  it("active playback expires without any timeupdate (independent timer)", async () => {
    const jobResultEl = makeFakeEl();
    let fakeMono = 1_000_000;
    const timers = makeManualTimers();
    let gate = null;
    let gateCalls = 0;
    const invoke = async () => {
      gateCalls += 1;
      return gate ? gate.promise : OUT;
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    const [video] = findVideos(jobResultEl);
    // Authorize the first play: the active lease is now armed on
    // its own timer, independent of timeupdate.
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    expect(timers.pendingCount()).toBe(1);
    // No timeupdate is ever dispatched: the active timer alone
    // must expire the lease, pause, and start a recheck gate.
    fakeMono += 60_000;
    gate = deferred();
    timers.fireAll();
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(3);
    expect(timers.pendingCount()).toBe(1); // the pending recheck lease
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(2);
    expect(video._paused).toBe(false);
    expect(findVideos(jobResultEl)).toHaveLength(1);
  });

  it("late IPC answer after the pending deadline is discarded even when the timer is delayed", async () => {
    const jobResultEl = makeFakeEl();
    let fakeMono = 1_000_000;
    const timers = makeManualTimers();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    expect(video._paused).toBe(true);
    // The monotonic clock runs past the pending deadline while the
    // lease timer itself has NOT fired (a delayed timer callback):
    // the answer that arrives now is late and must never resume.
    fakeMono += 60_000;
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls || 0).toBe(0);
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(video.src).toBe("");
  });

  it("backward wall-clock jump does not extend the active lease", async () => {
    const jobResultEl = makeFakeEl();
    let fakeWall = 1_000_000;
    let fakeMono = 1_000_000;
    let allow = true;
    let gateCalls = 0;
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke: async () => {
        gateCalls += 1;
        if (!allow) throw new Error("denied");
        return OUT;
      },
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      now: () => fakeWall,
      monotonicNow: () => fakeMono,
    });
    const [video] = findVideos(jobResultEl);
    video.dispatch("play");
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    // The wall clock jumps BACKWARD while the monotonic clock runs
    // past the active deadline: authorization must still expire —
    // a wall-clock difference must never extend it.
    fakeWall = 500_000;
    fakeMono += 60_000;
    allow = false;
    video.dispatch("timeupdate");
    await flush();
    await flush();
    expect(gateCalls).toBe(3);
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("hiding the page pauses playback", async () => {
    const jobResultEl = makeFakeEl();
    const doc = makeFakeDocument();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      document: doc,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    // Backgrounded: a possibly-revoked file must not keep playing
    // unseen — the video pauses; the next play re-gates.
    doc.hidden = true;
    doc.dispatch("visibilitychange");
    expect(video._paused).toBe(true);
  });

  it("returning to a visible page with an expired lease re-gates", async () => {
    const jobResultEl = makeFakeEl();
    let fakeMono = 1_000_000;
    const doc = makeFakeDocument();
    let gate = null;
    let gateCalls = 0;
    const invoke = async () => {
      gateCalls += 1;
      return gate ? gate.promise : OUT;
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
      document: doc,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    // The lease expires while the video is playing; a
    // visibilitychange on return must re-gate immediately rather
    // than waiting for the next timeupdate.
    fakeMono += 60_000;
    gate = deferred();
    doc.hidden = false;
    doc.dispatch("visibilitychange");
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(3);
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(2);
    expect(findVideos(jobResultEl)).toHaveLength(1);
  });

  it("resume after backgrounding past the window re-gates; a denial never resumes", async () => {
    const jobResultEl = makeFakeEl();
    let fakeMono = 1_000_000;
    const doc = makeFakeDocument();
    let gate = null;
    let gateCalls = 0;
    const invoke = async () => {
      gateCalls += 1;
      return gate ? gate.promise : OUT;
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
      document: doc,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    // Backgrounded: paused. Well past the window, the user returns
    // and resumes: the stale lease must not authorize playback.
    doc.hidden = true;
    doc.dispatch("visibilitychange");
    expect(video._paused).toBe(true);
    fakeMono += 60_000;
    doc.hidden = false;
    doc.dispatch("visibilitychange");
    gate = deferred();
    video.play();
    expect(video._paused).toBe(true);
    const callsAfterResume = video._playCalls;
    await gate.reject(new Error("denied"));
    await flush();
    await flush();
    expect(video._playCalls).toBe(callsAfterResume);
    expect(findVideos(jobResultEl)).toHaveLength(0);
  });

  it("stale one-shot resume after the active deadline never plays", async () => {
    const jobResultEl = makeFakeEl();
    let fakeMono = 1_000_000;
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
    });
    const [video] = findVideos(jobResultEl);
    // The authorized resume is issued, but the play event has not
    // fired yet: stub play() so it records the call without
    // dispatching.
    video.play = function () {
      this._playCalls = (this._playCalls || 0) + 1;
    };
    gate = deferred();
    video._paused = false;
    video.dispatch("play");
    expect(video._paused).toBe(true);
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    // The active lease expires before the play event fires: the
    // token is stale and must clear the video instead of playing.
    fakeMono += 60_000;
    video.dispatch("play");
    expect(video._playCalls).toBe(1);
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(video.src).toBe("");
  });

  it("play during an active-expiry recheck stays paused and starts only one gate", async () => {
    const jobResultEl = makeFakeEl();
    let fakeMono = 1_000_000;
    const timers = makeManualTimers();
    let gate = null;
    let gateCalls = 0;
    const invoke = async () => {
      gateCalls += 1;
      return gate ? gate.promise : OUT;
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    // The active timer expires the lease and starts the recheck.
    fakeMono += 60_000;
    gate = deferred();
    timers.fireAll();
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(3);
    // A press while the recheck is pending must pause (stay
    // paused) and must NOT start a second gate — but once the
    // recheck allows, playback resumes.
    video._paused = false; // simulate the media starting again
    video.dispatch("play");
    expect(video._paused).toBe(true);
    expect(gateCalls).toBe(3);
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(2);
    expect(video._paused).toBe(false);
    expect(findVideos(jobResultEl)).toHaveLength(1);
  });
});

// --- FR7: P1.3 visibility race ----------------------------------------
// Hiding the page must invalidate the pending authorization, not
// just pause: a gate that answers while hidden must never resume
// playback unseen, and returning to view must re-prove before any
// user playback. The visibility listener and timers are removed
// on denial and on replacement.

describe("FR7 visibility race (P1.3)", () => {
  const OUT = "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
  const createElement = (tag) => makeFakeEl(tag);
  const previewSrcForPath = (p) => `asset://${p}`;

  async function authorizedPreview({ doc, timers } = {}) {
    const jobResultEl = makeFakeEl();
    let fakeMono = 1_000_000;
    const t = timers || makeManualTimers();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    const api = {
      jobResultEl,
      get fakeMono() {
        return fakeMono;
      },
      set fakeMono(v) {
        fakeMono = v;
      },
      timers: t,
      invoke,
      setGate(d) {
        gate = d;
      },
      getGate() {
        return gate;
      },
    };
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
      setTimeout: t.setTimeout,
      clearTimeout: t.clearTimeout,
      document: doc,
    });
    const [video] = findVideos(jobResultEl);
    api.video = video;
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    return api;
  }

  it("deferred allow after hide never resumes playback", async () => {
    const doc = makeFakeDocument();
    const api = await authorizedPreview({ doc });
    const { video } = api;
    // A recheck gate starts, then the page hides before it
    // answers: the deferred allow must be discarded, never
    // applied to the hidden video.
    api.fakeMono += 60_000;
    api.setGate(deferred());
    video.dispatch("timeupdate");
    expect(video._paused).toBe(true);
    doc.hidden = true;
    doc.dispatch("visibilitychange");
    await api.getGate().resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(true);
    expect(findVideos(api.jobResultEl)).toHaveLength(1);
  });

  it("hide during an active recheck discards the gate; visible return needs fresh proof", async () => {
    const doc = makeFakeDocument();
    const api = await authorizedPreview({ doc });
    const { video } = api;
    // Recheck gate pending, then hide: its allow is discarded.
    api.fakeMono += 60_000;
    api.setGate(deferred());
    video.dispatch("timeupdate");
    expect(video._paused).toBe(true);
    doc.hidden = true;
    doc.dispatch("visibilitychange");
    await api.getGate().resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(true);
    // Visible again: nothing plays on its own — the video stays
    // paused until the user presses play, and that press gates
    // fresh before any playback.
    doc.hidden = false;
    doc.dispatch("visibilitychange");
    expect(video._paused).toBe(true);
    expect(video._playCalls).toBe(1);
    api.setGate(deferred());
    video.dispatch("play");
    expect(video._paused).toBe(true);
    await api.getGate().resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(2);
    expect(video._paused).toBe(false);
    expect(findVideos(api.jobResultEl)).toHaveLength(1);
  });

  it("denial removes the visibility listener and all timers", async () => {
    const jobResultEl = makeFakeEl();
    const doc = makeFakeDocument();
    const timers = makeManualTimers();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => 1_000_000,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      document: doc,
    });
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
    const [video] = findVideos(jobResultEl);
    gate = deferred();
    video.dispatch("play");
    await gate.reject(new Error("denied"));
    await flush();
    await flush();
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect((doc._handlers.visibilitychange || []).length).toBe(0);
    expect(timers.pendingCount()).toBe(0);
  });

  it("a replacement render detaches the previous visibility listener", async () => {
    const jobResultEl = makeFakeEl();
    const doc = makeFakeDocument();
    const invoke = async () => OUT;
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      document: doc,
    });
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      document: doc,
    });
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
  });
});

// --- FR8: P1 residual — stale preview listener ownership ------------
// A stale preview's late denial/timeout must never detach a newer
// preview's visibility guard: listener removal is bound to the
// exact preview instance, and replacement/disposal synchronously
// invalidates the old preview (sequence, timers, media source).
// No redesign of the accepted lease.

describe("FR8 stale preview listener ownership (P1 residual)", () => {
  const OUT = "/abs/narration/jobs/narr-0123456789abcdef/output.mp4";
  const createElement = (tag) => makeFakeEl(tag);
  const previewSrcForPath = (p) => `asset://${p}`;

  // Render one preview into `jobResultEl` and authorize it with a
  // single successful play. Later gates stay controllable through
  // the returned gate slot; the caller advances the fake monotonic
  // clock to force rechecks. `isCurrent` is stubbed true for both
  // previews, so the ONLY protection in these tests is listener
  // ownership / synchronous disposal — exactly what the verdict
  // requires.
  async function renderAuthorized(jobResultEl, { doc, timers, mono } = {}) {
    let fakeMono = mono ?? 1_000_000;
    const t = timers || makeManualTimers();
    let gate = null;
    const invoke = async () => (gate ? gate.promise : OUT);
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      monotonicNow: () => fakeMono,
      setTimeout: t.setTimeout,
      clearTimeout: t.clearTimeout,
      document: doc,
    });
    const videos = findVideos(jobResultEl);
    const video = videos[videos.length - 1];
    gate = deferred();
    video.dispatch("play");
    await gate.resolve(OUT);
    await flush();
    await flush();
    expect(video._playCalls).toBe(1);
    expect(video._paused).toBe(false);
    return {
      video,
      timers: t,
      get fakeMono() {
        return fakeMono;
      },
      set fakeMono(v) {
        fakeMono = v;
      },
      setGate(d) {
        gate = d;
      },
      getGate() {
        return gate;
      },
    };
  }

  // Start a deferred recheck gate on an authorized preview (the
  // clock is advanced past its active deadline first).
  function startRecheck(api) {
    api.fakeMono += 60_000;
    api.setGate(deferred());
    api.video.dispatch("timeupdate");
    expect(api.video._paused).toBe(true);
  }

  it("a stale preview's deferred rejection after replacement leaves the new listener in place", async () => {
    const doc = makeFakeDocument();
    const jobResultEl = makeFakeEl();
    const a = await renderAuthorized(jobResultEl, { doc });
    startRecheck(a);
    const b = await renderAuthorized(jobResultEl, { doc });
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
    // The stale gate now rejects: its denial must not touch the
    // new preview's listener or video.
    await a.getGate().reject(new Error("denied"));
    await flush();
    await flush();
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(findVideos(jobResultEl)[0]).toBe(b.video);
    expect(b.video._paused).toBe(false);
    expect(b.video._playCalls).toBe(1);
    expect(b.video.src).toContain("output.mp4");
  });

  it("a stale preview's lease timeout after replacement leaves the new listener in place", async () => {
    const doc = makeFakeDocument();
    const jobResultEl = makeFakeEl();
    const a = await renderAuthorized(jobResultEl, { doc });
    startRecheck(a);
    const b = await renderAuthorized(jobResultEl, { doc });
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
    // Firing the old preview's timers must be a no-op now: its
    // lease was cleared when the replacement disposed it.
    a.timers.fireAll();
    await flush();
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(findVideos(jobResultEl)[0]).toBe(b.video);
    expect(b.video._paused).toBe(false);
    expect(b.video._playCalls).toBe(1);
  });

  it("hide the new preview while its gate is pending: no hidden resume and the listener survives a stale rejection", async () => {
    const doc = makeFakeDocument();
    const jobResultEl = makeFakeEl();
    const a = await renderAuthorized(jobResultEl, { doc });
    startRecheck(a);
    const b = await renderAuthorized(jobResultEl, { doc });
    // The new preview's own recheck gate is pending when the page hides.
    startRecheck(b);
    doc.hidden = true;
    doc.dispatch("visibilitychange");
    expect(b.video._paused).toBe(true);
    // The stale preview's gate now rejects: it must not remove the
    // new preview's guard.
    await a.getGate().reject(new Error("denied"));
    await flush();
    await flush();
    expect((doc._handlers.visibilitychange || []).length).toBe(1);
    // The new preview's own deferred allow arrives while hidden:
    // discarded, never applied.
    await b.getGate().resolve(OUT);
    await flush();
    await flush();
    expect(b.video._playCalls).toBe(1);
    expect(b.video._paused).toBe(true);
    // Visible again: nothing plays on its own, and the guard still
    // works — the next user press gates fresh before any playback.
    doc.hidden = false;
    doc.dispatch("visibilitychange");
    expect(b.video._paused).toBe(true);
    expect(b.video._playCalls).toBe(1);
    b.setGate(deferred());
    b.video.dispatch("play");
    expect(b.video._paused).toBe(true);
    await b.getGate().resolve(OUT);
    await flush();
    await flush();
    expect(b.video._playCalls).toBe(2);
    expect(b.video._paused).toBe(false);
    expect(findVideos(jobResultEl)).toHaveLength(1);
  });

  it("replacement synchronously disposes the old preview: its timers are cleared and its media source is removed", async () => {
    const doc = makeFakeDocument();
    const jobResultEl = makeFakeEl();
    const a = await renderAuthorized(jobResultEl, { doc });
    expect(a.timers.pendingCount()).toBe(1); // the active-expiry timer
    await renderNarrationPreview(jobResultEl, doneResult(), {
      invoke: async () => OUT,
      createElement,
      previewSrcForPath,
      isCurrent: () => true,
      document: doc,
    });
    expect(a.timers.pendingCount()).toBe(0);
    expect(findVideos(jobResultEl)).toHaveLength(1);
    expect(a.video.src).toBe("");
    expect(a.video._removed).toBe(true);
  });

  it("revocation through controls disposes the preview listener and clears the video", async () => {
    const savedDocument = globalThis.document;
    const savedWindow = globalThis.window;
    const doc = makeFakeDocument();
    doc.createElement = (tag) => makeFakeEl(tag);
    globalThis.document = doc;
    globalThis.window = {
      confirm: () => true,
      prompt: () => "test reason",
      __TAURI_INTERNALS__: { convertFileSrc: (p) => `asset://${p}` },
    };
    try {
      const CONTROL_IDS = [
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
      for (const id of CONTROL_IDS) els[id] = makeFakeEl();
      els["narration-presenter"].value = "tyler-welch";
      els["narration-record-acceptance"].disabled = true;
      const container = {
        innerHTML: "",
        dataset: {},
        querySelector(sel) {
          return els[sel.slice(1)] || null;
        },
      };
      const invoke = async (cmd) => {
        switch (cmd) {
          case "narration_root_path":
            return "/fake/narration";
          case "narration_list_presenters":
            return [{ presenter_id: "tyler-welch", display_name: "Tyler Welch" }];
          case "narration_get_presenter":
            return { receipt: { status: "active" }, enrollment: { status: "active" } };
          case "narration_list_jobs":
            return [];
          case "narration_create_job":
            return { jobId: JOB_ID, status: "created" };
          case "narration_poll_job":
            return { status: "done", result: doneResult() };
          case "narration_preview_output":
            return OUT;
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
      const videos = findVideos(jobResultEl);
      expect(videos).toHaveLength(1);
      const [video] = videos;
      expect((doc._handlers.visibilitychange || []).length).toBe(1);
      await click(els["narration-revoke"]);
      await flush();
      // Disposal through invalidatePreview removes the listener
      // and the video, and clears its source.
      expect((doc._handlers.visibilitychange || []).length).toBe(0);
      expect(findVideos(jobResultEl)).toHaveLength(0);
      expect(video.src).toBe("");
      controls.dispose();
    } finally {
      if (savedDocument === undefined) delete globalThis.document;
      else globalThis.document = savedDocument;
      if (savedWindow === undefined) delete globalThis.window;
      else globalThis.window = savedWindow;
    }
  });
});

describe("FR5 controls integration (P1.1)", () => {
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

  const CONTROL_IDS = [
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

  function mountControls(invoke) {
    const els = {};
    for (const id of CONTROL_IDS) els[id] = makeFakeEl();
    els["narration-presenter"].value = "tyler-welch";
    els["narration-record-acceptance"].disabled = true;
    const container = {
      innerHTML: "",
      dataset: {},
      querySelector(sel) {
        return els[sel.slice(1)] || null;
      },
    };
    const controls = renderNarrationControls(container, { invoke });
    return { els, container, controls };
  }

  function baseInvoke(overrides = {}) {
    const invoke = async (cmd, args) => {
      if (overrides[cmd]) return overrides[cmd](args);
      switch (cmd) {
        case "narration_root_path":
          return "/fake/narration";
        case "narration_list_presenters":
          return [{ presenter_id: "tyler-welch", display_name: "Tyler Welch" }];
        case "narration_get_presenter":
          return { receipt: { status: "active" }, enrollment: { status: "active" } };
        case "narration_list_jobs":
          return [];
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
    return { invoke };
  }

  function fillScript(els) {
    const segmentsBody = els["narration-segments-body"];
    const textInput = segmentsBody.children[0].children[1].children[0];
    textInput.value = "Open the valve slowly.";
    for (const fn of textInput._handlers.input || []) fn();
    els["narration-capture-path"].value = "/fake/capture.mp4";
    els["narration-capture-duration"].value = "10";
  }

  it("revocation clears the video source, not just the element", async () => {
    const { invoke } = baseInvoke();
    const { els, controls } = mountControls(invoke);
    await flush();
    await flush();
    fillScript(els);
    await click(els["narration-create-job"]);
    await flush();
    await flush();
    const jobResultEl = els["narration-job-result"];
    const videos = findVideos(jobResultEl);
    expect(videos).toHaveLength(1);
    const [video] = videos;
    expect(video.src).toContain("output.mp4");
    await click(els["narration-revoke"]);
    await flush();
    // The video is detached AND its source is cleared: a revoked
    // file must have no playable source left behind (FR4's
    // invalidatePreview only paused/detached).
    expect(findVideos(jobResultEl)).toHaveLength(0);
    expect(video.src).toBe("");
    expect(video._loadCalls || 0).toBeGreaterThanOrEqual(1);
    controls.dispose();
  });
});
