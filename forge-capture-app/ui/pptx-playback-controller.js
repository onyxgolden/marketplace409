// FORGE Capture — narration "listen and judge" take playback controller
// (ui/pptx-playback-controller.js, ES module).
//
// Fix round 31 (P2, FR30 review): one-player-at-a-time narration take
// playback with a generation guard on every async completion -- the
// same pattern `preview-controller.js` already established for capture
// preview loads, applied to `pptx-create-video.js`'s `onPlayPauseStep`.
//
// The FR30 review's exact counterexamples this closes:
// - Two uncached Play clicks on different steps could both await with
//   no active player; the second completion replaced the single
//   `currentAudio` without pausing the first, which kept playing out
//   of reach.
// - A read resolving after the project list/another project opened
//   could reinsert old bytes into the (by-then-reset) cache map and
//   start playback in the wrong project -- cache keys carried no
//   project identity at all.
// - Nothing re-checked currency between the IPC await and
//   `audio.play()` itself, so navigating away WHILE playback was
//   starting left a stale take audible.
//
// Fix round 32 (P1/P2, FR31 review): two gaps in that generation guard
// itself:
// - `stop()` only paused/dropped `current` -- it never bumped
//   `generation`. The Back/view-exit handler calls `stop()` while the
//   PROJECT stays open (`isProjectStillOpen()` keeps returning true),
//   so a pending IPC read or a pending `audio.play()` that started
//   before the exit could still pass `isCurrent()` after it and
//   install/play audio on a surface the user had already left. `stop()`
//   now bumps `generation` too, so every in-flight request started
//   before it is invalidated exactly like a project close -- the
//   cached URL map is untouched, per the design rule below.
// - The `play`/`pause`/`ended`/`error` listeners called their UI
//   callback unconditionally, keyed only to the closure that created
//   them -- a superseded or stopped Audio object delivering one of
//   these natively (often asynchronously) after a newer request or a
//   stop() could still mutate live UI state. Every listener now checks
//   that its own Audio instance is still `current` before calling its
//   callback.
//
// Design rules (mirrors preview-controller.js):
// - Every `playOrPause` call captures a generation AND the owning
//   project id (via `isProjectStillOpen`) at start, and re-checks BOTH
//   after every await. A stale completion is dropped silently -- never
//   cached, never installed as the current player.
// - `stop()` pauses and drops the current player AND invalidates every
//   in-flight generation, without touching the cache (leaving the
//   narration view, switching steps within the same project).
// - `reset()` stops, revokes every cached take URL, and bumps the
//   generation again (project close/switch) -- a stale resolve from
//   before reset can never reinsert bytes into the map a new project
//   now uses.
// - Cache keys carry the owning project id, never just step+attempt,
//   so two different projects can never collide under the same key.
// - Cached bytes are never served without first going through the
//   injected `invoke` at least once per key -- this controller adds no
//   second access path around the IPC command's own take-access
//   authority (`pptx_video_read_narration_take`).
// - A media event listener only acts while its Audio is still
//   identically `current` -- a delayed/superseded native event can
//   never reach the UI callbacks.

/**
 * @param {object} deps
 * @param {(projectId: string, stepId: string, attemptId: string) => Promise<string>} deps.invoke
 *   Resolves to a playable URL for the take (production wraps the real
 *   `pptx_video_read_narration_take` IPC call + `Blob`/
 *   `URL.createObjectURL`; tests inject a fake with controllable
 *   pending promises).
 * @param {(url: string) => { play(): Promise<void>, pause(): void, paused: boolean,
 *   addEventListener(type: string, fn: Function): void }} deps.createAudio
 *   Production wires `(url) => new Audio(url)`; tests inject a fake
 *   recording play/pause calls.
 * @param {(url: string) => void} deps.revokeObjectURL
 */
export function createTakePlaybackController({ invoke, createAudio, revokeObjectURL }) {
  let cache = new Map(); // "projectId\0stepId\0attemptId" -> URL string
  let current = null; // { audio, key } | null
  let generation = 0;

  function cacheKey(projectId, stepId, attemptId) {
    return `${projectId}\u0000${stepId}\u0000${attemptId}`;
  }

  /** Pause and drop the current player, if any, and invalidate every
   * in-flight generation (fix round 32, P1: a pending IPC read or a
   * pending audio.play() started before this call must never
   * complete into "current" after it). Never touches the cache --
   * safe to call on every step switch, or on view-exit, within the
   * same project. */
  function stop() {
    generation++;
    if (current) {
      try {
        current.audio.pause();
      } catch {
        /* already gone; nothing left to stop */
      }
    }
    current = null;
  }

  /** Stop, then revoke and drop every cached take URL, and invalidate
   * every in-flight request. Call on project close/switch. */
  function reset() {
    stop();
    generation++;
    for (const url of cache.values()) revokeObjectURL(url);
    cache = new Map();
  }

  /** Whether this exact (project, step, attempt) is the one currently
   * playing (not merely paused-but-loaded). */
  function isPlaying(projectId, stepId, attemptId) {
    return (
      !!current &&
      current.key === cacheKey(projectId, stepId, attemptId) &&
      !current.audio.paused
    );
  }

  /**
   * Toggles play/pause for one take. `isProjectStillOpen` is
   * re-checked after every await; when it (or a newer `playOrPause`
   * call) invalidates this request, the response is dropped:
   * - after the IPC read but before caching: the URL is revoked and
   *   discarded without ever being cached.
   * - after `audio.play()` resolves (playback itself was starting when
   *   the request went stale): the player is paused and dropped, but
   *   its URL stays cached -- the bytes are legitimate, just not
   *   playing right now.
   *
   * @returns {Promise<"paused"|"played"|"ignored-stale"|"error">}
   */
  async function playOrPause({
    projectId,
    stepId,
    attemptId,
    isProjectStillOpen,
    onPlay,
    onPause,
    onEnded,
    onError,
  }) {
    const key = cacheKey(projectId, stepId, attemptId);
    if (current && current.key === key && !current.audio.paused) {
      current.audio.pause();
      return "paused";
    }
    // Starting a different take (or restarting this one after it
    // finished/errored): pause+drop whatever else is currently
    // playing first, so two players are never live at once.
    stop();
    const gen = ++generation;
    const isCurrent = () => gen === generation && isProjectStillOpen();

    let url = cache.get(key);
    if (!url) {
      try {
        url = await invoke(projectId, stepId, attemptId);
      } catch (e) {
        if (!isCurrent()) return "ignored-stale";
        if (onError) onError(e);
        return "error";
      }
      if (!isCurrent()) {
        // Stale between the IPC read resolving and caching it (a
        // navigation or a superseding click landed mid-await): this URL
        // was never cached and nothing else can be holding it, so it
        // must be revoked here or it leaks.
        revokeObjectURL(url);
        return "ignored-stale";
      }
      cache.set(key, url);
    }

    const audio = createAudio(url);
    // Fix round 32 (P2, FR31 review): gate every native media event on
    // this exact Audio instance still being the live `current` player
    // -- a superseded (new request started) or stopped (stop()/reset()
    // called) player can still deliver one of these, often
    // asynchronously, and must never be allowed to mutate UI state it
    // no longer owns.
    const isLive = () => !!current && current.audio === audio;
    audio.addEventListener("play", () => isLive() && onPlay && onPlay(audio));
    audio.addEventListener("pause", () => isLive() && onPause && onPause(audio));
    audio.addEventListener("ended", () => isLive() && onEnded && onEnded(audio));
    audio.addEventListener("error", () => isLive() && onError && onError(audio));
    current = { audio, key };
    try {
      await audio.play();
    } catch (e) {
      if (current && current.audio === audio) current = null;
      if (!isCurrent()) return "ignored-stale";
      if (onError) onError(e);
      return "error";
    }
    if (!isCurrent()) {
      // Navigated/switched while playback itself was starting -- never
      // leave a stale take audible in the new context.
      audio.pause();
      if (current && current.audio === audio) current = null;
      return "ignored-stale";
    }
    return "played";
  }

  return { playOrPause, stop, reset, isPlaying };
}
