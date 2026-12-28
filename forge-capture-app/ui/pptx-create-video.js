// FORGE Capture — PPTX-to-video Slice 1 panel, DOM half (pptx-create-video.js).
//
// ES module (no bundler): loaded via <script type="module"> in index.html.
// Owns the DOM and the Tauri commands this slice adds:
//   - pptx_video_begin_upload / append_chunk / finish_upload / cancel_upload
//   - pptx_video_list_projects / get_project / save_project
//   - pptx_video_save_thumb / read_thumb / rename_project / delete_project
// All pure logic lives in pptx-import-core.js, pptx-extract-core.js,
// pptx-render-core.js and pptx-project-core.js and is unit-tested under
// vitest with no DOM.
//
// Slices 1–3: import a .pptx, preview its slides, pick which slides go
// in, save that as a project, draft narration, and synthesize narration
// audio per step (fix round 7: the production synthesis handler lives
// in pptx-narration-handlers.js). No video assembly, no export yet.
//
// The webview never fetches anything: parsing and rendering run locally
// (Pagus bundle + fflate, vendored under ui/vendor/), and the deck bytes
// travel to the backend only as invoke chunks.

import { mapPackageWarnings, validateAndExtractPptx, PptxReject } from "./pptx-import-core.js";
import { extractSlideNotes, extractSlideText } from "./pptx-extract-core.js";
import { renderPresentation } from "./pptx-render-core.js";
import {
  createProjectManifest,
  clearSlideSelection,
  dedupeWarnings,
  projectDeletePlan,
  renameProject,
  selectAllSlides,
  selectedSlides,
  setSlideSelected,
  slideIdForIndex,
  validateProjectManifest,
  validateProjectTitle,
} from "./pptx-project-core.js";
import {
  AUDIO_PROVENANCE,
  NARRATION_SOURCE,
  STEP_KIND,
  applyGeneratedDraft,
  audioProvenance,
  audioProvenanceLabel,
  buildInitialSteps,
  canRestorePreviousAudio,
  canRevertStep,
  findStep,
  hasUnsavedEditsSinceGeneration,
  isAudioStale,
  markGenerationFailed,
  requestRegenerate,
  restorePreviousAudio,
  revertStepToOriginal,
  setInitialSteps,
  setStepText,
  stepsPendingGeneration,
  undoStepEdit,
} from "./pptx-narration-core.js";
import { createPptxSynthesisHandler } from "./pptx-narration-handlers.js";
import { createTakePlaybackController } from "./pptx-playback-controller.js";

const NARRATION_SOURCE_LABEL = {
  [NARRATION_SOURCE.SPEAKER_NOTES]: "Speaker notes",
  [NARRATION_SOURCE.LOCAL_MODEL_DRAFT]: "AI draft",
  [NARRATION_SOURCE.MANUAL]: "Manual",
};

const CHUNK_BYTES = 1024 * 1024; // 1 MiB, same as the media upload path.

function defaultInvoke(cmd, args) {
  return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

/** Plain-words message for an import/render failure. */
export function describePptxFailure(error) {
  if (error && error.name === "PptxReject") return error.message;
  if (error && error.name === "AbortError") return "Import was cancelled.";
  if (error instanceof Error) return error.message;
  return "Something went wrong while reading that file.";
}

/** File name without its extension, for the default project title. */
export function titleFromFileName(fileName) {
  return fileName.replace(/\.pptx?$/i, "").trim() || "Untitled video project";
}

/**
 * Mount the Create-video panel.
 * @param {object} deps — { invoke, root } — all optional; production
 *   defaults (real Tauri invoke, #pptx-create-video-mount) are used
 *   otherwise. Tests pass a fake invoke + a detached root element.
 */
export function mountPptxCreateVideo(deps = {}) {
  const invoke = deps.invoke || defaultInvoke;
  const root = deps.root || document.getElementById("pptx-create-video-mount");
  if (!root) return null;

  let manifest = null; // the open project's PptxVideoProjectV1, or null
  let thumbUrls = new Map(); // slide id -> blob: URL for the card picture
  // Fix round 30 (P2) / fix round 31 (P2, FR30 review): Review-narration
  // playback. One-player-at-a-time, generation-guarded lifecycle lives in
  // the extracted, independently-tested `pptx-playback-controller.js` --
  // see that module's header for the exact races this closes. Cache keys
  // carry `manifest.id` (the OWNING project at request time), never just
  // step+attempt, so two different projects' same-shaped keys can never
  // collide.
  const playback = createTakePlaybackController({
    invoke: async (projectId, stepId, attemptId) => {
      const bytes = await invoke("pptx_video_read_narration_take", {
        projectId,
        stepId,
        attemptId,
      });
      const blob = new Blob([new Uint8Array(bytes)], { type: "audio/wav" });
      return URL.createObjectURL(blob);
    },
    createAudio: (url) => new Audio(url),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
  });
  let busy = false;
  let currentAbort = null; // AbortController for the in-flight import, if any
  // Fix round 7 (integrated review, P1 request correlation): the
  // production synthesis handler for the open project, created when the
  // narration view opens and disposed when it closes. Null outside the
  // narration view (no listener, no dispatch possible there).
  let synthesisHandler = null;
  let synthesisVoices = []; // last `pptx_video_list_voices` result
  // Handler-driven manifest changes (started event, result, cancel)
  // arrive asynchronously and can land while another save is still in
  // flight — serialize them so an older revision can never overwrite a
  // newer one on disk.
  let saveQueue = Promise.resolve();

  root.innerHTML = `
    <div class="pptx-panel">
      <p class="pptx-intro">Turn a PowerPoint into a video project. Pick the slides, and later steps will add the narration and the video itself.</p>
      <div id="pptx-status" class="status" role="status" aria-live="polite"></div>
      <div id="pptx-list-view">
        <div id="pptx-dropzone" class="pptx-dropzone" tabindex="0" role="button" aria-label="Choose a PowerPoint file">
          <p><strong>Drop a PowerPoint here</strong> or <button type="button" id="pptx-browse" class="primary-btn">Choose a file</button></p>
          <p class="pptx-hint">.pptx files up to 100 MB. Old .ppt files are turned away with a plain message — save them as .pptx in PowerPoint first.</p>
          <input type="file" id="pptx-file" accept=".pptx,.ppt" hidden />
        </div>
        <label class="pptx-rights">
          <input type="checkbox" id="pptx-rights" />
          <span>I own this presentation or have permission to process it.</span>
        </label>
        <div id="pptx-progress" hidden>
          <progress id="pptx-progress-bar" max="100" value="0"></progress>
          <span id="pptx-progress-text"></span>
          <button type="button" id="pptx-cancel" class="ghost-btn small">Cancel</button>
        </div>
        <h3>Your video projects</h3>
        <ul id="pptx-project-list" class="pptx-project-list"></ul>
        <p id="pptx-no-projects" class="pptx-hint" hidden>No video projects yet — import a PowerPoint to start one.</p>
      </div>
      <div id="pptx-project-view" hidden>
        <div class="row pptx-project-head">
          <button type="button" id="pptx-back" class="ghost-btn">← Back to projects</button>
          <span class="pptx-project-count" id="pptx-project-count"></span>
        </div>
        <div class="row pptx-rename-row">
          <label class="field">Project name
            <input type="text" id="pptx-title" maxlength="200" />
          </label>
          <button type="button" id="pptx-rename" class="primary-btn">Save name</button>
        </div>
        <div class="row pptx-select-row">
          <button type="button" id="pptx-select-all" class="ghost-btn small">Select all</button>
          <button type="button" id="pptx-clear" class="ghost-btn small">Clear selection</button>
          <span id="pptx-selection-count" class="pptx-hint"></span>
        </div>
        <div id="pptx-warnings" class="pptx-warnings" hidden></div>
        <div id="pptx-slide-grid" class="pptx-slide-grid"></div>
        <div class="row pptx-narration-row">
          <button type="button" id="pptx-review-narration" class="primary-btn">Review narration →</button>
        </div>
        <div class="row pptx-danger-row">
          <button type="button" id="pptx-delete" class="ghost-btn">Delete this project…</button>
        </div>
        <p class="pptx-hint">Narration audio can be synthesized per step above; video export comes in a later step.</p>
      </div>
      <div id="pptx-narration-view" hidden>
        <div class="row pptx-project-head">
          <button type="button" id="pptx-narration-back" class="ghost-btn">← Back to project</button>
          <span id="pptx-narration-status" class="pptx-hint" role="status" aria-live="polite"></span>
        </div>
        <p class="pptx-intro">Cover, one paragraph per slide, and an ending — all editable. Pick a voice, then synthesize audio per step.</p>
        <div class="row pptx-narration-voice-row">
          <label for="pptx-narration-voice">Voice</label>
          <select id="pptx-narration-voice" aria-label="Voice for narration synthesis"></select>
          <span id="pptx-narration-voice-hint" class="pptx-hint"></span>
        </div>
        <ol id="pptx-narration-steps" class="pptx-narration-steps"></ol>
      </div>
    </div>`;

  const $ = (id) => root.querySelector(`#${id}`);
  const statusEl = $("pptx-status");
  const listView = $("pptx-list-view");
  const projectView = $("pptx-project-view");
  const narrationView = $("pptx-narration-view");

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = "status" + (kind ? " " + kind : "");
  }

  const RIGHTS_MESSAGE =
    "Tick the box first — confirm you own this presentation or have permission to process it.";

  /**
   * The rights acknowledgement is a deliberate per-import action (brief
   * §7): no import — drop or browse — starts until the box is ticked,
   * and the box unticks itself as the import begins, so every file
   * needs a fresh tick. It is never pre-ticked and never explanatory
   * copy alone.
   */
  function rightsAccepted() {
    return $("pptx-rights").checked;
  }

  function requireRights() {
    if (rightsAccepted()) return true;
    setStatus(RIGHTS_MESSAGE, "error");
    return false;
  }

  function setProgress(fraction, text) {
    $("pptx-progress").hidden = false;
    $("pptx-progress-bar").value = Math.round(fraction * 100);
    $("pptx-progress-text").textContent = text;
  }

  function hideProgress() {
    $("pptx-progress").hidden = true;
    $("pptx-progress-bar").value = 0;
  }

  function showList() {
    playback.reset();
    manifest = null;
    for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
    thumbUrls = new Map();
    projectView.hidden = true;
    narrationView.hidden = true;
    listView.hidden = false;
  }

  async function refreshList() {
    let projects = [];
    try {
      projects = await invoke("pptx_video_list_projects");
    } catch (e) {
      setStatus(`Could not list your video projects: ${describePptxFailure(e)}`, "error");
      return;
    }
    const list = $("pptx-project-list");
    list.innerHTML = "";
    $("pptx-no-projects").hidden = projects.length > 0;
    for (const project of projects) {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "pptx-project-item";
      button.textContent = `${project.title} — ${project.slideCount} slides`;
      button.addEventListener("click", () => openProject(project.projectId));
      li.appendChild(button);
      list.appendChild(li);
    }
  }

  // -- Import ---------------------------------------------------------------

  async function importFile(file) {
    if (busy) return;
    if (!requireRights()) return;
    $("pptx-rights").checked = false; // one tick covers one import only
    busy = true;
    hideProgress();
    setStatus(`Reading ${file.name}…`);
    let uploadId = null;
    const abort = new AbortController();
    currentAbort = abort;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      setProgress(0.05, "Checking the file…");
      const pkg = await validateAndExtractPptx(bytes, { signal: abort.signal });
      // Package warnings belong to slides (or to the project when no
      // slide owns them) — they are persisted with the project, not
      // just logged.
      const { bySlide: mediaWarningsBySlide, project: projectWarnings } = mapPackageWarnings(pkg);
      if (pkg.warnings.length > 0) {
        console.info("pptx import warnings", pkg.warnings);
      }
      setProgress(0.2, "Reading slide text and speaker notes…");
      const slideRecords = pkg.slideParts.map((part, i) => {
        const text = extractSlideText(pkg, part.partPath);
        const notes = extractSlideNotes(pkg, part.partPath);
        return {
          id: slideIdForIndex(i),
          index: i,
          partPath: part.partPath,
          title: text.title,
          text: text.paragraphs,
          speakerNotes: notes.notes,
          selected: true,
          render: null,
          warnings: [...text.warnings, ...notes.warnings, ...(mediaWarningsBySlide.get(i) || [])],
        };
      });
      setProgress(0.35, "Drawing slide pictures…");
      const rendered = await renderPresentation(pkg, { signal: abort.signal });
      // Renderer warnings (e.g. font substitution) are per-slide: merge
      // them into the slide records before the manifest is built, so
      // they are saved and shown on import and on reopen.
      for (let i = 0; i < rendered.slides.length; i += 1) {
        slideRecords[i].warnings = dedupeWarnings([
          ...slideRecords[i].warnings,
          ...rendered.slides[i].warnings,
        ]);
      }
      setProgress(0.55, "Saving your file…");
      const upload = await uploadDeck(invoke, bytes, file.name, abort.signal, (done, total) => {
        setProgress(0.55 + 0.2 * (done / total), `Saving your file… ${done} of ${total} bytes`);
      });
      uploadId = upload.projectId;
      const project = createProjectManifest({
        id: upload.projectId,
        title: titleFromFileName(file.name),
        source: {
          fileName: file.name,
          sha256: upload.sha256,
          sizeBytes: upload.sizeBytes,
          slideWidthPt: pkg.slideSize.widthPt,
          slideHeightPt: pkg.slideSize.heightPt,
          slideCount: pkg.slideParts.length,
        },
        slides: slideRecords,
        warnings: projectWarnings,
      });
      setProgress(0.8, "Saving slide pictures…");
      // Thumbnails are the rendered SVGs themselves, not PNG rasters:
      // Pagus draws all slide text inside <foreignObject>, and Chromium
      // taints any canvas an SVG-with-foreignObject is drawn onto, so
      // canvas.toBlob() throws for every real slide. The SVG displays
      // directly in an <img> (no script execution there) and is the
      // faithful thumbnail. PNG rasterization is a Slice 4 problem.
      for (let i = 0; i < rendered.slides.length; i += 1) {
        if (abort.signal.aborted) {
          throw new DOMException("Import was cancelled.", "AbortError");
        }
        const slide = rendered.slides[i];
        const svgBytes = new TextEncoder().encode(slide.svg);
        const thumbSha = await invoke("pptx_video_save_thumb", {
          projectId: upload.projectId,
          slideIndex: i,
          thumbBytes: Array.from(svgBytes),
        });
        project.slides[i].render = { thumbSha256: thumbSha, renderSha256: slide.sha256 };
        project.slides[i].thumbPath = `thumbs/slide-${String(i + 1).padStart(4, "0")}.svg`;
        setProgress(0.8 + 0.2 * ((i + 1) / rendered.slides.length), `Saving slide pictures… ${i + 1} of ${rendered.slides.length}`);
      }
      const errors = validateProjectManifest(project);
      if (errors.length > 0) throw new Error(errors.join(" "));
      await invoke("pptx_video_save_project", {
        projectId: upload.projectId,
        manifestJson: JSON.stringify(project),
      });
      uploadId = null; // saved: the project now owns the upload
      hideProgress();
      manifest = project;
      await openProjectView(project, rendered);
      const withNotes = project.slides.filter((s) => s.speakerNotes.length > 0).length;
      setStatus(
        `Saved — “${project.title}” is ready. ${project.slides.length} slides, ${withNotes} with speaker notes. Pick the slides for your video below.`,
        "ok",
      );
    } catch (e) {
      hideProgress();
      if (uploadId) {
        // The upload finished before the failure: the project folder
        // already exists (source deck, no manifest). Cancel only clears
        // the in-flight upload, so remove the folder instead — otherwise
        // a failed import leaves a partial project on disk.
        try {
          await invoke("pptx_video_delete_project", { projectId: uploadId });
        } catch {
          try {
            await invoke("pptx_video_cancel_upload", { uploadId });
          } catch {
            /* best effort — a failed import must leave nothing behind */
          }
        }
      }
      setStatus(`Could not import that file: ${describePptxFailure(e)}`, "error");
    } finally {
      currentAbort = null;
      busy = false;
    }
  }

  async function uploadDeck(invokeFn, bytes, fileName, signal, onProgress) {
    const uploadId = await invokeFn("pptx_video_begin_upload", {
      dto: { fileName, totalBytes: bytes.length },
    });
    try {
      for (let off = 0; off < bytes.length; off += CHUNK_BYTES) {
        if (signal && signal.aborted) {
          throw new DOMException("Import was cancelled.", "AbortError");
        }
        const chunk = bytes.subarray(off, off + CHUNK_BYTES);
        await invokeFn("pptx_video_append_chunk", {
          dto: { uploadId, offset: off, bytes: Array.from(chunk) },
        });
        if (onProgress) onProgress(Math.min(bytes.length, off + chunk.length), bytes.length);
      }
      return await invokeFn("pptx_video_finish_upload", { uploadId });
    } catch (e) {
      try {
        await invokeFn("pptx_video_cancel_upload", { uploadId });
      } catch {
        /* best effort */
      }
      throw e;
    }
  }

  // -- Project view -----------------------------------------------------------

  async function openProject(projectId) {
    setStatus("Opening…");
    try {
      const json = await invoke("pptx_video_get_project", { projectId });
      const project = JSON.parse(json);
      const errors = validateProjectManifest(project);
      if (errors.length > 0) throw new Error(errors.join(" "));
      manifest = project;
      await openProjectView(project, null);
      setStatus(`Opened “${project.title}”.`, "ok");
    } catch (e) {
      setStatus(`Could not open that project: ${describePptxFailure(e)}`, "error");
    }
  }

  async function openProjectView(project, rendered) {
    listView.hidden = true;
    narrationView.hidden = true;
    projectView.hidden = false;
    $("pptx-title").value = project.title;
    $("pptx-project-count").textContent = `${project.slides.length} slides`;
    renderWarnings(project);
    const grid = $("pptx-slide-grid");
    grid.innerHTML = "";
    for (let i = 0; i < project.slides.length; i += 1) {
      const slide = project.slides[i];
      const card = document.createElement("article");
      card.className = "pptx-slide-card";
      const img = document.createElement("img");
      img.alt = `Slide ${i + 1}: ${slide.title || "untitled"}`;
      img.className = "pptx-thumb";
      if (rendered) {
        // Fresh import: reuse the rendered SVG as the card picture until
        // the saved PNG is read back; the PNG is the stored thumbnail.
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rendered.slides[i].svg)}`;
      } else {
        img.src = "";
        loadThumb(project.id, i).then((url) => {
          if (url) img.src = url;
        });
      }
      const label = document.createElement("label");
      label.className = "pptx-slide-check";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = slide.selected;
      checkbox.setAttribute("aria-label", `Include slide ${i + 1} in the video`);
      checkbox.addEventListener("change", () => onToggleSlide(slide.id, checkbox.checked));
      const checkText = document.createElement("span");
      checkText.textContent = `Slide ${i + 1} — ${slide.title || "untitled"}`;
      label.append(checkbox, checkText);
      const notes = document.createElement("p");
      notes.className = "pptx-notes";
      notes.textContent = slide.speakerNotes
        ? slide.speakerNotes.slice(0, 160) + (slide.speakerNotes.length > 160 ? "…" : "")
        : "No speaker notes on this slide.";
      const warnings = document.createElement("p");
      warnings.className = "pptx-hint";
      warnings.textContent = slide.warnings.map((w) => w.message).join(" ");
      card.append(img, label, notes, warnings);
      grid.appendChild(card);
    }
    updateSelectionCount();
  }

  async function loadThumb(projectId, index) {
    try {
      const bytes = await invoke("pptx_video_read_thumb", { projectId, slideIndex: index });
      const slide = manifest && manifest.slides[index];
      const type = slide && slide.thumbPath && slide.thumbPath.endsWith(".png")
        ? "image/png"
        : "image/svg+xml";
      const blob = new Blob([new Uint8Array(bytes)], { type });
      const url = URL.createObjectURL(blob);
      thumbUrls.set(`slide-${index + 1}`, url);
      return url;
    } catch {
      return null;
    }
  }

  function renderWarnings(project) {
    const box = $("pptx-warnings");
    // Project-level warnings first, then per-slide warnings; the same
    // font warning is reported for every slide, so dedupe by content.
    const all = dedupeWarnings([
      ...(project.warnings || []),
      ...project.slides.flatMap((s) => s.warnings),
    ]);
    if (all.length === 0) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = "";
    const heading = document.createElement("strong");
    heading.textContent = "A few things to know about this deck:";
    box.appendChild(heading);
    const list = document.createElement("ul");
    for (const warning of all) {
      const li = document.createElement("li");
      li.textContent = warning.message;
      list.appendChild(li);
    }
    box.appendChild(list);
  }

  function updateSelectionCount() {
    if (!manifest) return;
    const selected = selectedSlides(manifest).length;
    $("pptx-selection-count").textContent = `${selected} of ${manifest.slides.length} slides selected for the video.`;
  }

  /** Persists one manifest object — the live `manifest` by default,
   * or an explicit object for a settlement that belongs to a project
   * the panel has already left (fix round 9: `onAbandonedManifest`
   * below). The live `manifest` variable is never touched here, so
   * saving a settled old-project manifest can never clobber the
   * project now open. */
  async function saveManifestObject(manifestObject, statusText) {
    try {
      const errors = validateProjectManifest(manifestObject);
      if (errors.length > 0) throw new Error(errors.join(" "));
      await invoke("pptx_video_save_project", {
        projectId: manifestObject.id,
        manifestJson: JSON.stringify(manifestObject),
      });
      setStatus(statusText, "ok");
    } catch (e) {
      setStatus(`Could not save: ${describePptxFailure(e)}`, "error");
    }
  }

  async function saveManifest(statusText) {
    await saveManifestObject(manifest, statusText);
  }

  async function onToggleSlide(slideId, checked) {
    if (!manifest) return;
    try {
      manifest = setSlideSelected(manifest, slideId, checked);
    } catch (e) {
      // Deselecting the last slide is refused — restore the checkbox.
      setStatus(describePptxFailure(e), "error");
      await openProjectView(manifest, null);
      return;
    }
    updateSelectionCount();
    await saveManifest(
      `Selection saved — ${selectedSlides(manifest).length} of ${manifest.slides.length} slides will be in your video.`,
    );
  }

  async function onSelectAll() {
    if (!manifest) return;
    manifest = selectAllSlides(manifest);
    await openProjectView(manifest, null);
    updateSelectionCount();
    await saveManifest(`Selection saved — all ${manifest.slides.length} slides will be in your video.`);
  }

  async function onClear() {
    if (!manifest) return;
    manifest = clearSlideSelection(manifest);
    await openProjectView(manifest, null);
    updateSelectionCount();
    await saveManifest("Selection saved — only the first slide is selected.");
  }

  async function onRename() {
    if (!manifest) return;
    const title = $("pptx-title").value;
    const error = validateProjectTitle(title);
    if (error) {
      setStatus(error, "error");
      return;
    }
    try {
      const summary = await invoke("pptx_video_rename_project", { projectId: manifest.id, title });
      manifest = renameProject(manifest, title);
      $("pptx-title").value = summary.title;
      setStatus(`Saved — the project is now called “${summary.title}”.`, "ok");
      await refreshList();
    } catch (e) {
      setStatus(`Could not rename: ${describePptxFailure(e)}`, "error");
    }
  }

  async function onDelete() {
    if (!manifest) return;
    const title = manifest.title;
    const plan = projectDeletePlan(manifest);
    const ok = window.confirm(
      `Delete “${title}”?\n\nThis removes ${plan.removes[0]}. ${plan.keeps[0][0].toUpperCase() + plan.keeps[0].slice(1)} stays where it is.`,
    );
    if (!ok) return;
    try {
      await invoke("pptx_video_delete_project", { projectId: manifest.id });
      showList();
      await refreshList();
      setStatus(`Deleted — “${title}” is gone. Your original PowerPoint file was not touched.`, "ok");
    } catch (e) {
      setStatus(`Could not delete: ${describePptxFailure(e)}`, "error");
    }
  }

  // -- Narration review (Slice 2) --------------------------------------------

  function setNarrationStatus(text) {
    $("pptx-narration-status").textContent = text || "";
  }

  function slideForStep(step) {
    return manifest.slides.find((s) => s.id === step.slideId) || null;
  }

  function renderNarrationSteps() {
    const list = $("pptx-narration-steps");
    // Preserve an in-progress edit: an async synthesis event can land
    // while the user is typing in another step's textarea, and rebuilding
    // the list would otherwise wipe keystrokes not yet committed (the
    // textarea only commits on change). Synthesis events never touch
    // `currentText`, so restoring the DOM value afterward is safe.
    const active = document.activeElement;
    const focusedEdit =
      active && active.tagName === "TEXTAREA" && list.contains(active)
        ? {
            stepId: active.closest("li")?.dataset.stepId,
            value: active.value,
            start: active.selectionStart,
            end: active.selectionEnd,
          }
        : null;
    list.innerHTML = "";
    for (const step of manifest.steps) {
      const li = document.createElement("li");
      li.className = "pptx-narration-step";
      li.dataset.stepId = step.id;

      const head = document.createElement("div");
      head.className = "pptx-narration-step-head";
      const title = document.createElement("strong");
      title.textContent = step.title;
      const sourceTag = document.createElement("span");
      sourceTag.className = "pptx-source-tag";
      sourceTag.textContent = step.needsGeneration
        ? "Drafting…"
        : NARRATION_SOURCE_LABEL[step.sourceKind] || step.sourceKind;
      head.append(title, sourceTag);

      const textarea = document.createElement("textarea");
      textarea.className = "pptx-narration-text";
      textarea.rows = 4;
      textarea.value = step.currentText;
      textarea.disabled = step.needsGeneration;
      textarea.setAttribute("aria-label", `Narration for ${step.title}`);
      textarea.addEventListener("change", () => onEditStepText(step.id, textarea.value));

      const actions = document.createElement("div");
      actions.className = "row pptx-narration-step-actions";
      if (step.sourceKind === NARRATION_SOURCE.LOCAL_MODEL_DRAFT && !step.needsGeneration) {
        const regenBtn = document.createElement("button");
        regenBtn.type = "button";
        regenBtn.className = "ghost-btn small";
        regenBtn.textContent = "Regenerate";
        regenBtn.addEventListener("click", () => onRegenerateStep(step.id));
        actions.appendChild(regenBtn);
      }
      if (step.previousText !== null) {
        const undoBtn = document.createElement("button");
        undoBtn.type = "button";
        undoBtn.className = "ghost-btn small";
        undoBtn.textContent = "Undo";
        undoBtn.addEventListener("click", () => onUndoStep(step.id));
        actions.appendChild(undoBtn);
      }
      if (canRevertStep(step)) {
        const revertBtn = document.createElement("button");
        revertBtn.type = "button";
        revertBtn.className = "ghost-btn small";
        revertBtn.textContent = step.sourceKind === NARRATION_SOURCE.SPEAKER_NOTES ? "Revert to speaker notes" : "Revert to AI draft";
        revertBtn.addEventListener("click", () => onRevertStep(step.id));
        actions.appendChild(revertBtn);
      }
      // Fix round 7 (integrated review, P1 request correlation): the
      // per-step synthesis controls. Synthesize is disabled while a
      // request for this step is in flight (the handler owns that
      // request's token until its terminal outcome lands), while the
      // step has no text, and while no voice is selected — the handler
      // itself also refuses those dispatches, so the button state is a
      // convenience, never the enforcement.
      const inFlight = step.synthesisRequestToken !== null;
      const synthBtn = document.createElement("button");
      synthBtn.type = "button";
      synthBtn.className = "ghost-btn small";
      synthBtn.textContent = step.audio ? "Regenerate audio" : "Synthesize";
      synthBtn.disabled = inFlight || step.currentText.trim().length === 0 || !selectedVoice();
      synthBtn.addEventListener("click", () => onSynthesizeStep(step.id));
      actions.appendChild(synthBtn);
      if (inFlight) {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "ghost-btn small";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", () => onCancelSynthesisStep(step.id));
        actions.appendChild(cancelBtn);
      }
      // Fix round 30 (P2): listen-and-judge needs something to click —
      // the staged take itself, not a workaround (opening the WAV file
      // from disk outside the app, per results/claude/
      // pr872-narration-staging-dec17.md Finding 3). Available whenever
      // a take exists, including a stale one (judging whether a stale
      // take still sounds right is a legitimate use, not an error state).
      if (step.audio) {
        const playBtn = document.createElement("button");
        playBtn.type = "button";
        playBtn.className = "ghost-btn small";
        // `data-*` identity, not the captured element itself: fix round
        // 31 (P2) re-queries the live button by this key from every
        // playback callback, since this list is rebuilt from scratch
        // (`list.innerHTML = ""` above) and a captured reference can go
        // stale mid-playback.
        playBtn.dataset.playStepId = step.id;
        playBtn.dataset.playAttemptId = step.audio.attemptId;
        playBtn.textContent = playback.isPlaying(manifest.id, step.id, step.audio.attemptId)
          ? "Pause"
          : "Play";
        playBtn.addEventListener("click", () => onPlayPauseStep(step, playBtn));
        actions.appendChild(playBtn);
        // Dec 20 staged-audio guard: provenance beside Play, so a take
        // staged outside the app (or one whose source was never
        // recorded) is visibly different from in-app synthesis BEFORE
        // anyone clicks Regenerate audio over it.
        const provenanceTag = document.createElement("span");
        provenanceTag.className = "pptx-source-tag";
        provenanceTag.textContent = audioProvenanceLabel(step.audio);
        actions.appendChild(provenanceTag);
      }
      // Dec 20 guard: one-click restore of the take a confirmed
      // regenerate displaced. Disabled while a synthesis is in flight
      // (the core refuses then too — its completion would land on top
      // of the restored take).
      if (canRestorePreviousAudio(step)) {
        const restoreBtn = document.createElement("button");
        restoreBtn.type = "button";
        restoreBtn.className = "ghost-btn small";
        restoreBtn.textContent = `Restore previous take (${audioProvenanceLabel(step.previousAudio).toLowerCase()})`;
        restoreBtn.disabled = inFlight;
        restoreBtn.addEventListener("click", () => onRestorePreviousAudio(step.id));
        actions.appendChild(restoreBtn);
      }

      const statusP = document.createElement("p");
      statusP.className = "pptx-hint";
      if (inFlight) {
        statusP.textContent = "Synthesizing…";
      } else if (step.audio) {
        statusP.textContent = `Audio ready — ${audioProvenanceLabel(step.audio).toLowerCase()}, ${step.audio.durationSec}s${
          step.audio.presenterId ? `, voice ${step.audio.presenterId}` : ""
        }${isAudioStale(step) ? " (stale — the text or voice changed since this take)" : ""}`;
      }

      const errorP = document.createElement("p");
      errorP.className = "pptx-hint";
      if (step.synthesisError) errorP.textContent = step.synthesisError;
      else if (step.generationError) errorP.textContent = step.generationError;

      li.append(head, textarea, actions, statusP, errorP);
      list.appendChild(li);
    }
    if (focusedEdit) {
      const li = list.querySelector(`li[data-step-id="${focusedEdit.stepId}"]`);
      const ta = li?.querySelector("textarea");
      if (ta) {
        ta.value = focusedEdit.value;
        ta.focus();
        try {
          ta.setSelectionRange(focusedEdit.start, focusedEdit.end);
        } catch {
          /* selection restore is best effort */
        }
      }
    }
  }

  async function onEditStepText(stepId, text) {
    manifest = setStepText(manifest, stepId, text);
    renderNarrationSteps();
    await saveManifest("Narration saved.");
  }

  async function onUndoStep(stepId) {
    manifest = undoStepEdit(manifest, stepId);
    renderNarrationSteps();
    await saveManifest("Undid the last edit.");
  }

  async function onRevertStep(stepId) {
    manifest = revertStepToOriginal(manifest, stepId);
    renderNarrationSteps();
    await saveManifest("Reverted to the original draft.");
  }

  async function onRegenerateStep(stepId) {
    const step = findStep(manifest, stepId);
    if (hasUnsavedEditsSinceGeneration(step)) {
      const ok = window.confirm(`“${step.title}” has edits you made after the last draft. Regenerating replaces your current text with a brand new AI draft. Continue?`);
      if (!ok) return;
    }
    manifest = requestRegenerate(manifest, stepId);
    renderNarrationSteps();
    await saveManifest("Regenerating…");
    await generatePendingDrafts();
  }

  /** Runs the local model for every step still marked `needsGeneration`,
   * one at a time (one llama-cli process per slide — brief has no
   * batching requirement, and sequential keeps CPU load and error
   * attribution simple). Each result is applied and saved as it
   * completes, and the list re-renders progressively rather than all at
   * once at the end, so the user sees drafts arrive. */
  async function generatePendingDrafts() {
    let pending = stepsPendingGeneration(manifest);
    if (pending.length === 0) return;
    setNarrationStatus(`Drafting ${pending.length} slide${pending.length === 1 ? "" : "s"}…`);
    for (const step of pending) {
      const slide = slideForStep(step);
      try {
        const draft = await invoke("pptx_video_generate_narration_draft", {
          dto: { slideTitle: slide?.title || step.title, slideText: (slide?.text || []).join("\n") },
        });
        manifest = applyGeneratedDraft(manifest, step.id, draft);
      } catch (e) {
        manifest = markGenerationFailed(manifest, step.id, describePptxFailure(e));
      }
      renderNarrationSteps();
      await saveManifest("Narration saved.");
    }
    setNarrationStatus("");
  }

  /** Queued save for handler-driven manifest changes (see `saveQueue`). */
  function saveManifestSoon(statusText) {
    saveQueue = saveQueue.then(() => saveManifest(statusText)).catch(() => {
      /* saveManifest never rejects; this only keeps the queue alive */
    });
    return saveQueue;
  }

  /** Queued save for a settled manifest that is NOT the live one
   * (fix round 9) — same queue as the live saves, so an abandoned
   * settlement for a left project is persisted in order and never
   * races a live save. */
  function saveManifestObjectSoon(manifestObject, statusText) {
    saveQueue = saveQueue.then(() => saveManifestObject(manifestObject, statusText)).catch(() => {
      /* saveManifestObject never rejects; this only keeps the queue alive */
    });
    return saveQueue;
  }

  /** The voice currently picked in the narration-view select, or "" when
   * none is available/selected. Read at click time (not cached), so a
   * voice that becomes unavailable is never synthesized with. */
  function selectedVoice() {
    const select = $("pptx-narration-voice");
    return select && !select.disabled ? select.value || "" : "";
  }

  /** Populates the narration-view voice select from
   * `pptx_video_list_voices` (fix round 7: the panel previously had no
   * voice UI at all). Unavailable voices are shown disabled with their
   * reason; with no available voice the select disables and every
   * Synthesize button with it. */
  async function loadNarrationVoices() {
    const select = $("pptx-narration-voice");
    const hint = $("pptx-narration-voice-hint");
    select.innerHTML = "";
    try {
      synthesisVoices = await invoke("pptx_video_list_voices");
    } catch (e) {
      synthesisVoices = [];
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "Could not list voices";
      select.appendChild(option);
      select.disabled = true;
      hint.textContent = describePptxFailure(e);
      return;
    }
    const available = synthesisVoices.filter((v) => v.available);
    if (available.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = synthesisVoices.length === 0 ? "No voices enrolled yet" : "No voices available";
      select.appendChild(option);
      select.disabled = true;
      hint.textContent =
        synthesisVoices.length === 0
          ? "Enroll a voice in the Narration tab before synthesizing."
          : synthesisVoices.map((v) => `${v.displayName}: ${v.unavailableReason || "unavailable"}`).join(" ");
      return;
    }
    select.disabled = false;
    for (const voice of synthesisVoices) {
      const option = document.createElement("option");
      option.value = voice.presenterId;
      option.textContent = voice.available
        ? voice.displayName
        : `${voice.displayName} (${voice.unavailableReason || "unavailable"})`;
      option.disabled = !voice.available;
      select.appendChild(option);
    }
    select.value = available[0].presenterId;
    hint.textContent = "";
  }

  /** Synthesizes one step with the selected voice. Fire-and-forget by
   * design: the handler applies the started event and the terminal
   * result through `onManifest` as they land (each saved via
   * `saveManifestSoon`); only a dispatch-time refusal (unknown step,
   * missing voice) surfaces here, as a status message. */
  function onSynthesizeStep(stepId) {
    if (!synthesisHandler) return;
    const voice = selectedVoice();
    if (!voice) {
      setNarrationStatus("Choose a voice before synthesizing.");
      return;
    }
    const step = findStep(manifest, stepId);
    if (step.synthesisRequestToken) return; // already in flight
    // Dec 20 staged-audio overwrite guard: regenerating over an
    // existing take requires explicit confirmation naming the
    // consequence — strongest for a take staged outside the app (or
    // one whose source was never recorded), which in-app synthesis
    // would otherwise silently replace. Cancelling is a true no-op:
    // nothing is dispatched and the take is untouched. The core
    // (`requestSynthesis`) refuses an unconfirmed overwrite too, so
    // this dialog is the user-facing half, not the only enforcement.
    let confirmOverwrite = false;
    if (step.audio) {
      const provenance = audioProvenance(step.audio);
      const source =
        provenance === AUDIO_PROVENANCE.EXTERNALLY_STAGED
          ? "Its current take was externally staged (made outside this app). Regenerating replaces that staged take with in-app synthesis."
          : provenance === AUDIO_PROVENANCE.UNKNOWN
            ? "Its current take's source is not recorded — it may have been staged outside this app. Regenerating may replace an externally staged take with in-app synthesis."
            : "Regenerating replaces its current synthesized take with a new one.";
      const ok = window.confirm(
        `“${step.title}” already has narration audio. ${source}\n\nThe current take is kept as the previous take and can be restored in one click. Continue?`,
      );
      if (!ok) return;
      confirmOverwrite = true;
    }
    synthesisHandler.synthesize(stepId, voice, { confirmOverwrite }).catch((e) => {
      setNarrationStatus(describePptxFailure(e));
    });
  }

  /** One-click restore of the displaced previous take (Dec 20 guard).
   * The core swaps audio/previousAudio, so restoring is itself
   * reversible; playback stops first because the take it may be
   * playing is about to stop being the step's current one. */
  async function onRestorePreviousAudio(stepId) {
    const step = findStep(manifest, stepId);
    if (step.synthesisRequestToken) return; // core refuses in flight too
    playback.stop();
    manifest = restorePreviousAudio(manifest, stepId);
    renderNarrationSteps();
    await saveManifest("Restored the previous take.");
  }

  function onCancelSynthesisStep(stepId) {
    if (!synthesisHandler) return;
    synthesisHandler.cancel(stepId);
  }

  /** The LIVE play button for (stepId, attemptId), re-queried fresh
   * every time rather than trusting a closure-captured element --
   * `renderNarrationSteps` rebuilds the step list from scratch
   * (`list.innerHTML = ""`), so a reference captured when playback
   * started can point at a detached node by the time an async
   * callback fires. Returns null if the step/button no longer exists
   * (step removed, or no longer has a take) -- callers must tolerate
   * that; there is nothing left to update. */
  function findPlayButton(stepId, attemptId) {
    const list = $("pptx-narration-steps");
    if (!list) return null;
    return list.querySelector(
      `button[data-play-step-id="${stepId}"][data-play-attempt-id="${attemptId}"]`,
    );
  }

  /** Play/pause the staged take for one step (fix round 30, P2; fix
   * round 31, P2, FR30 review). Only one take plays at a time; the
   * generation-guarded lifecycle (serialization, project-switch
   * invalidation, cache keyed by owning project, stale-response
   * drop at every await) lives in `pptx-playback-controller.js` --
   * see that module's header for the exact races this closes. The
   * WAV bytes come over IPC (`pptx_video_read_narration_take`, not a
   * direct file:// or asset:// URL — this app's CSP/capabilities
   * grant neither) and are cached as a blob: URL, which the window
   * CSP's `media-src 'self' blob:` does allow. */
  async function onPlayPauseStep(step, playBtn) {
    const audioInfo = step.audio;
    if (!audioInfo) return;
    const owningProjectId = manifest.id;
    const stepId = step.id;
    const attemptId = audioInfo.attemptId;
    if (!playback.isPlaying(owningProjectId, stepId, attemptId)) {
      // Only the "start a fresh/cached load" path needs a "Loading…"
      // placeholder; toggling pause on an already-playing take is
      // handled entirely by the `onPause` callback below.
      playBtn.disabled = true;
      playBtn.textContent = "Loading…";
    }
    const outcome = await playback.playOrPause({
      projectId: owningProjectId,
      stepId,
      attemptId,
      isProjectStillOpen: () => manifest !== null && manifest.id === owningProjectId,
      onPlay: () => {
        const btn = findPlayButton(stepId, attemptId);
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Pause";
        }
      },
      onPause: () => {
        const btn = findPlayButton(stepId, attemptId);
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Play";
        }
      },
      onEnded: () => {
        const btn = findPlayButton(stepId, attemptId);
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Play";
        }
      },
      onError: (e) => {
        const btn = findPlayButton(stepId, attemptId);
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Play";
        }
        setNarrationStatus(
          e instanceof Event
            ? "Could not play this take — the audio file may be missing or damaged."
            : `Could not play this take: ${describePptxFailure(e)}`,
        );
      },
    });
    // "ignored-stale": abandoned mid-flight (project closed/switched, or
    // superseded by a newer play request) -- nothing live to update.
    void outcome;
  }

  async function openNarrationView() {
    if (!manifest) return;
    projectView.hidden = true;
    narrationView.hidden = false;
    if (!manifest.steps || manifest.steps.length === 0) {
      manifest = setInitialSteps(manifest, buildInitialSteps(manifest));
      await saveManifest("Narration steps created.");
    }
    renderNarrationSteps();
    await generatePendingDrafts();
    // Fix round 7 (integrated review, P1 request correlation): the
    // production synthesis handler, created per project visit — its
    // started-event listener exists before any dispatch can happen.
    // Defaults to the real Tauri transport (raw internals); the
    // handler's manifest callbacks re-render and queue a save for every
    // outcome it applies.
    if (synthesisHandler) synthesisHandler.dispose();
    synthesisHandler = createPptxSynthesisHandler({
      projectId: manifest.id,
      getManifest: () => manifest,
      onManifest: (next) => {
        manifest = next;
        renderNarrationSteps();
        void saveManifestSoon("Narration saved.");
      },
      // Fix round 9 (FR8 review, P1 disposal-during-readiness-wait):
      // a request abandoned before dispatch whose project is no longer
      // live arrives here as a settled manifest object — persist it (so
      // its token is cleared in the project it belongs to) but never
      // adopt it as the live manifest.
      onAbandonedManifest: (settled) => {
        void saveManifestObjectSoon(settled, "Narration saved.");
      },
    });
    await loadNarrationVoices();
    renderNarrationSteps();
  }

  // -- Wiring ---------------------------------------------------------------

  $("pptx-browse").addEventListener("click", () => {
    if (!requireRights()) return;
    $("pptx-file").click();
  });
  $("pptx-file").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) importFile(file);
    event.target.value = "";
  });
  const dropzone = $("pptx-dropzone");
  dropzone.addEventListener("click", (event) => {
    if (event.target === dropzone) {
      if (!requireRights()) return;
      $("pptx-file").click();
    }
  });
  dropzone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!requireRights()) return;
      $("pptx-file").click();
    }
  });
  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropzone.classList.add("dragging");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragging"));
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("dragging");
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) importFile(file);
  });
  $("pptx-cancel").addEventListener("click", () => {
    if (currentAbort) currentAbort.abort();
  });
  $("pptx-back").addEventListener("click", async () => {
    showList();
    await refreshList();
  });
  $("pptx-select-all").addEventListener("click", onSelectAll);
  $("pptx-clear").addEventListener("click", onClear);
  $("pptx-rename").addEventListener("click", onRename);
  $("pptx-delete").addEventListener("click", onDelete);
  $("pptx-review-narration").addEventListener("click", openNarrationView);
  $("pptx-narration-back").addEventListener("click", async () => {
    // Fix round 31 (P2, FR30 review): leaving the narration view must
    // stop any playing take -- the cache stays (same project, cheap to
    // resume if the user comes back), only the live player is dropped.
    playback.stop();
    if (synthesisHandler) {
      synthesisHandler.dispose();
      synthesisHandler = null;
    }
    narrationView.hidden = true;
    projectView.hidden = false;
  });

  refreshList();
  return { root, refreshList, openProject, importFile };
}

// Auto-mount when loaded as a module script in the app page.
if (typeof document !== "undefined" && document.getElementById("pptx-create-video-mount")) {
  mountPptxCreateVideo();
}
