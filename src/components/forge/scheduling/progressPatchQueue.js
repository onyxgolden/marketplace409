// Per-activity sequencing for progress-field PATCHes (percentComplete /
// actualStart / actualFinish), shared by ActivitiesPage and SchedulingBoard
// (#894 fix-forward; same mechanism shape as #892's ActivitiesPage queue).
//
// Why: these fields bypass the board-jsonb autosave and PATCH schedule_blocks
// directly. Firing one PATCH per edit with no ordering lets two in-flight
// writes commit out of order (older value persisted under the newer
// optimistic one), and a whole-row rollback on a delayed failure visually
// erases a sibling edit that already succeeded. This queue guarantees:
//   - at most one PATCH in flight per taskCode; edits persist in edit order;
//   - edits made while a PATCH is in flight coalesce into one follow-up
//     PATCH carrying the latest value per field;
//   - a failed PATCH rolls back only its own fields that no newer queued
//     edit supersedes, to their last server-confirmed values;
//   - callers learn the outcome only when the queue drains, so a plain-words
//     "Saved" never claims a superseded intermediate state.
// A 404 is retried briefly: a just-added activity's schedule_blocks row is
// created by the debounced board autosave sync, so a date edit made in that
// window PATCHes a row that does not exist yet. Retrying lets that edit land
// instead of rolling back; a row that never appears still fails honestly.
const NOT_FOUND_RETRY_DELAYS_MS = [700, 1400];

export function createProgressPatchQueue({ send, onConfirmed, onFailure, onDrained }) {
  const queues = {};

  async function sendWithNotFoundRetry(taskCode, patch, meta) {
    for (let attempt = 0; ; attempt += 1) {
      const response = await send(taskCode, patch, meta);
      if (response?.status !== 404 || attempt >= NOT_FOUND_RETRY_DELAYS_MS.length) return response;
      await new Promise((resolve) => setTimeout(resolve, NOT_FOUND_RETRY_DELAYS_MS[attempt]));
    }
  }

  function enqueue(taskCode, patch, meta) {
    if (!queues[taskCode]) {
      queues[taskCode] = { inFlight: false, pending: null, confirmed: {}, waiters: [], hadFailure: false, meta: null };
    }
    const queue = queues[taskCode];
    queue.pending = { ...queue.pending, ...patch };
    if (meta !== undefined) queue.meta = meta;
    const drained = new Promise((resolve) => queue.waiters.push(resolve));
    if (queue.inFlight) return drained;
    queue.inFlight = true;
    queue.hadFailure = false;
    (async () => {
      while (queue.pending) {
        const sending = queue.pending;
        queue.pending = null;
        try {
          const response = await sendWithNotFoundRetry(taskCode, sending, queue.meta);
          if (!response?.ok) throw new Error("Unable to update progress");
          queue.confirmed = { ...queue.confirmed, ...sending };
          onConfirmed?.(taskCode, sending, queue.meta);
        } catch {
          queue.hadFailure = true;
          // Roll back only the failed fields no newer queued edit supersedes,
          // to last confirmed values; queued edits and sibling fields stand.
          const superseded = queue.pending || {};
          const rollback = {};
          for (const field of Object.keys(sending)) {
            if (field in superseded) continue;
            rollback[field] = field in queue.confirmed
              ? { confirmed: true, value: queue.confirmed[field] }
              : { confirmed: false, value: undefined };
          }
          onFailure?.(taskCode, rollback, queue.meta);
        }
      }
      queue.inFlight = false;
      const ok = !queue.hadFailure;
      const waiters = queue.waiters;
      queue.waiters = [];
      onDrained?.(taskCode, { ok, hadFailure: queue.hadFailure }, queue.meta);
      for (const resolve of waiters) resolve(ok);
    })();
    return drained;
  }

  return { enqueue };
}

// Applies a queue rollback ({ field: { confirmed, value } }) to one row's
// override object: confirmed fields revert to their confirmed value,
// never-confirmed fields drop out so the board's loaded value shows again.
export function applyProgressRollback(override, rollback) {
  const next = { ...override };
  for (const [field, entry] of Object.entries(rollback)) {
    if (entry.confirmed) next[field] = entry.value;
    else delete next[field];
  }
  return next;
}
