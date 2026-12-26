import { afterEach, describe, expect, it, vi } from "vitest";
import { applyProgressRollback, createProgressPatchQueue } from "./progressPatchQueue";

describe("progressPatchQueue (#894)", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("retries a 404 (row not synced yet) and then confirms", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const queue = createProgressPatchQueue({
      send: async () => { attempts += 1; return attempts < 3 ? { ok: false, status: 404 } : { ok: true, status: 200 }; },
    });
    const drained = queue.enqueue("A1", { actualStart: "2026-02-03" });
    await vi.advanceTimersByTimeAsync(3000);
    await expect(drained).resolves.toBe(true);
    expect(attempts).toBe(3);
  });

  it("a persistent 404 fails honestly after the retries, rolling back the field", async () => {
    vi.useFakeTimers();
    const failures = [];
    const queue = createProgressPatchQueue({
      send: async () => ({ ok: false, status: 404 }),
      onFailure: (taskCode, rollback) => failures.push([taskCode, rollback]),
    });
    const drained = queue.enqueue("A1", { actualStart: "2026-02-03" });
    await vi.advanceTimersByTimeAsync(3000);
    await expect(drained).resolves.toBe(false);
    expect(failures).toEqual([["A1", { actualStart: { confirmed: false, value: undefined } }]]);
    expect(applyProgressRollback({ actualStart: "2026-02-03", actualFinish: "2026-02-10" }, failures[0][1]))
      .toEqual({ actualFinish: "2026-02-10" });
  });

  it("coalesces queued edits latest-per-field and rolls back to confirmed values", async () => {
    const sent = [];
    const resolvers = [];
    const failures = [];
    const queue = createProgressPatchQueue({
      send: (taskCode, patch) => { sent.push(patch); return new Promise((r) => resolvers.push(r)); },
      onFailure: (taskCode, rollback) => failures.push(rollback),
    });
    const first = queue.enqueue("A1", { actualStart: "2026-02-03" });
    resolvers[0]({ ok: true, status: 200 });
    await expect(first).resolves.toBe(true);

    const second = queue.enqueue("A1", { actualStart: "2026-02-04" });
    queue.enqueue("A1", { actualFinish: "2026-02-10" });
    queue.enqueue("A1", { actualFinish: "2026-02-11" });
    expect(sent).toHaveLength(2); // one in flight, the rest coalesced
    resolvers[1]({ ok: false, status: 500 });
    await Promise.resolve(); await Promise.resolve();
    expect(sent[2]).toEqual({ actualFinish: "2026-02-11" });
    // Failed start reverts to the confirmed 2026-02-03, not to nothing.
    expect(failures).toEqual([{ actualStart: { confirmed: true, value: "2026-02-03" } }]);
    resolvers[2]({ ok: true, status: 200 });
    await expect(second).resolves.toBe(false); // drain had a failure
  });
});
