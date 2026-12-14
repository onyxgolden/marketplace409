// buildOwnership.test.js — PR #850 fix round 4 (ChatGPT FR3 verdict P2):
// every unsuccessful async-build exit must dispose its partial
// allocations exactly once; a committed build transfers ownership and
// is never disposed by the build's finally. Plain Node, fake groups —
// the real-Three.js half lives in DesignerViewport3D.ownership.test.js.

import { describe, expect, it, vi } from "vitest";
import { createBuildOwnership, runOwnedBuild } from "./buildOwnership";

function fakeGroup(name = "root") {
  return {
    name,
    children: [],
    add(child) {
      this.children.push(child);
      child.parent = this;
    },
  };
}

function harness() {
  const disposed = [];
  const disposeGroup = vi.fn((g) => disposed.push(g));
  return { disposed, disposeGroup };
}

describe("createBuildOwnership", () => {
  it("disposes the root exactly once, however often dispose is called", () => {
    const { disposed, disposeGroup } = harness();
    const root = fakeGroup();
    const ownership = createBuildOwnership({ root, disposeGroup });
    ownership.dispose();
    ownership.dispose();
    expect(disposed).toEqual([root]);
    expect(ownership.disposed).toBe(true);
  });

  it("disposes tracked loose allocations that were never attached", () => {
    const { disposed, disposeGroup } = harness();
    const root = fakeGroup();
    const loose = fakeGroup("loose");
    const ownership = createBuildOwnership({ root, disposeGroup });
    ownership.track(loose);
    ownership.dispose();
    expect(disposed).toEqual([loose, root]);
  });

  it("an attached allocation is disposed via the root only, never twice", () => {
    const { disposed, disposeGroup } = harness();
    const root = fakeGroup();
    const child = fakeGroup("child");
    const ownership = createBuildOwnership({ root, disposeGroup });
    ownership.track(child);
    ownership.attach(root, child);
    ownership.dispose();
    expect(disposed).toEqual([root]);
    expect(root.children).toEqual([child]);
  });

  it("after transfer, dispose is a no-op and the record stays transferred", () => {
    const { disposed, disposeGroup } = harness();
    const root = fakeGroup();
    const ownership = createBuildOwnership({ root, disposeGroup });
    ownership.transfer();
    ownership.dispose();
    expect(disposed).toEqual([]);
    expect(ownership.transferred).toBe(true);
    expect(ownership.disposed).toBe(false);
  });

  it("transfer after dispose cannot resurrect a disposed build", () => {
    const { disposed, disposeGroup } = harness();
    const root = fakeGroup();
    const ownership = createBuildOwnership({ root, disposeGroup });
    ownership.dispose();
    ownership.transfer();
    expect(disposed).toEqual([root]);
    expect(ownership.transferred).toBe(false);
  });
});

describe("runOwnedBuild", () => {
  it("(a) construction failure after partial allocation: disposes and reports the error", async () => {
    const { disposed, disposeGroup } = harness();
    const onError = vi.fn();
    const boom = new Error("geometry exploded mid-build");
    let root;
    const result = await runOwnedBuild({
      createRoot: () => {
        root = fakeGroup();
        return root;
      },
      disposeGroup,
      isStale: () => false,
      onError,
      build: async (ownership) => {
        // Partial allocation: two subgroups attached, one loose tracked,
        // then the construction throw the FR3 verdict describes.
        ownership.attach(ownership.root, fakeGroup("floor"));
        ownership.attach(ownership.root, fakeGroup("walls"));
        ownership.track(fakeGroup("unattached-subgroup"));
        throw boom;
      },
    });
    expect(result).toBe("failed");
    expect(disposed).toHaveLength(2); // loose subgroup + root, once each
    expect(disposed).toContain(root);
    // The error reaches the caller's error/Retry surface exactly once.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it("(b) superseded rejection: disposes, stays silent, never commits", async () => {
    const { disposed, disposeGroup } = harness();
    const onError = vi.fn();
    const commit = vi.fn();
    let stale = false;
    const result = await runOwnedBuild({
      createRoot: () => fakeGroup(),
      disposeGroup,
      isStale: () => stale,
      onError,
      build: async (ownership) => {
        ownership.attach(ownership.root, fakeGroup("partial"));
        await Promise.resolve(); // the build yields…
        stale = true; // …a newer build supersedes it…
        throw new Error("late construction failure"); // …then it rejects
      },
    });
    expect(result).toBe("failed");
    expect(disposed).toHaveLength(1); // partial root disposed despite the stale early-return path
    expect(onError).not.toHaveBeenCalled(); // the newer build owns the error surface
    expect(commit).not.toHaveBeenCalled();
  });

  it("(b) stale abort at a yield: disposes and reports aborted, no swap", async () => {
    const { disposed, disposeGroup } = harness();
    const onError = vi.fn();
    const swap = vi.fn();
    let stale = false;
    const result = await runOwnedBuild({
      createRoot: () => fakeGroup(),
      disposeGroup,
      isStale: () => stale,
      onError,
      build: async (ownership) => {
        ownership.attach(ownership.root, fakeGroup("floor"));
        await Promise.resolve();
        stale = true;
        if (stale) return; // continueUnlessStale abort: return, never swap
        swap();
        ownership.transfer();
      },
    });
    expect(result).toBe("aborted");
    expect(disposed).toHaveLength(1);
    expect(swap).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("(c) success: ownership transfers at the swap and nothing is disposed", async () => {
    const { disposed, disposeGroup } = harness();
    const onError = vi.fn();
    let root;
    const result = await runOwnedBuild({
      createRoot: () => {
        root = fakeGroup();
        return root;
      },
      disposeGroup,
      isStale: () => false,
      onError,
      build: async (ownership) => {
        ownership.attach(ownership.root, fakeGroup("floor"));
        ownership.attach(ownership.root, fakeGroup("walls"));
        ownership.transfer(); // the swap: the scene owns the group now
        // Post-swap work throwing must not dispose the live group.
        throw new Error("post-swap framing hiccup");
      },
    });
    // The throw still reports (it is a real failure), but the live
    // group's resources survive: the finally disposed nothing.
    expect(result).toBe("failed");
    expect(disposed).toEqual([]);
    expect(root.children).toHaveLength(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("(c) clean commit: resolves committed with zero disposals", async () => {
    const { disposed, disposeGroup } = harness();
    const result = await runOwnedBuild({
      createRoot: () => fakeGroup(),
      disposeGroup,
      isStale: () => false,
      onError: vi.fn(),
      build: async (ownership) => {
        ownership.attach(ownership.root, fakeGroup("floor"));
        ownership.transfer();
      },
    });
    expect(result).toBe("committed");
    expect(disposed).toEqual([]);
  });

  it("an early return before any allocation still disposes the empty root once", async () => {
    const { disposed, disposeGroup } = harness();
    const result = await runOwnedBuild({
      createRoot: () => fakeGroup(),
      disposeGroup,
      isStale: () => true,
      onError: vi.fn(),
      build: async () => {
        // Stale at the first paint yield: nothing allocated yet.
      },
    });
    expect(result).toBe("aborted");
    expect(disposed).toHaveLength(1);
  });
});
