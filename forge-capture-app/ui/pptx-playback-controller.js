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
// Design rules (mirrors preview-controller.js):
// - Every `playOrPause` call captures a generation AND the owning
//   project id (via `isProjectStillOpen`) at start, and re-checks BOTH
//   after every await. A stale completion is dropped silently -- never
//   cached, never installed as the current player.
// - `stop()` pauses and drops the current player without touching the
//   cache (leaving the narration view, switching steps within the same
//   project).
// - `reset()` stops, revokes every cached take URL, and bumps the
//   generation (project close/switch) -- a stale resolve from before
//   reset can never reinsert bytes into the map a new project now uses.
// - Cache keys carry the owning project id, never just step+attempt,
//   so two different projects can never collide under the same key.
// - Cached bytes are never served without first going through the
//   injected `invoke` at least once per key -- this controller adds no
//   second access path around the IPC command's own take-access
//   authority (`pptx_video_read_narration_take`).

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

  /** Pause and drop the current player, if any. Never touches the
   * cache -- safe to call on every step switch within the same
   * project. */
  function stop() {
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
    audio.addEventListener("play", () => onPlay && onPlay(audio));
    audio.addEventListener("pause", () => onPause && onPause(audio));
    audio.addEventListener("ended", () => onEnded && onEnded(audio));
    audio.addEventListener("error", () => onError && onError(audio));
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
