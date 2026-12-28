// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIdentityBoundPersistedState } from "./useIdentityBoundPersistedState.js";
import { setCacheIdentity } from "./swrCache.js";
import {
  clearRetirementStorage,
  retirementStorageKey,
} from "@/lib/retirement/retirementStorage.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BASE_KEY = "forge:retirement-irmaa:v1";
const sanitize = (parsed) => ({ value: parsed?.value ?? "default", note: parsed?.note ?? "" });

let container;
let root;
let lastUpdateResult;

function Probe() {
  const [persisted, update] = useIdentityBoundPersistedState(BASE_KEY, sanitize);
  return (
    <div>
      <span>{persisted.value}</span>
      <button
        type="button"
        onClick={() => {
          lastUpdateResult = update({ note: "edited" });
        }}
      >
        edit-note
      </button>
    </div>
  );
}

function seed(identity, value) {
  window.localStorage.setItem(retirementStorageKey(BASE_KEY, identity), JSON.stringify({ value }));
}

beforeEach(() => {
  window.localStorage.clear();
  lastUpdateResult = undefined;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  act(() => setCacheIdentity(null));
  container.remove();
  vi.restoreAllMocks();
});

function render() {
  act(() => {
    root.render(<Probe />);
  });
}

describe("useIdentityBoundPersistedState identity lifecycle (#943 fix-forward)", () => {
  it("A -> sign-out (null) -> A without edits does not resurrect or re-persist purged state", () => {
    seed("user-a", "a-secret");
    act(() => setCacheIdentity("user-a"));
    render();
    expect(container.textContent).toContain("a-secret");

    // Sign-out path: storage wiped, identity dropped, section stays mounted.
    act(() => {
      clearRetirementStorage();
      setCacheIdentity(null);
    });
    expect(container.textContent).toContain("default");
    expect(container.textContent).not.toContain("a-secret");

    // Same account signs back in with no intervening planner edit: the
    // purged inputs must stay purged, in memory and on disk.
    act(() => setCacheIdentity("user-a"));
    expect(container.textContent).toContain("default");
    expect(container.textContent).not.toContain("a-secret");
    // Nothing was written back on switch/return: the purged key stays gone.
    expect(window.localStorage.getItem(retirementStorageKey(BASE_KEY, "user-a"))).toBeNull();
  });

  it("A -> B -> A without edits does not resurrect A's purged state", () => {
    seed("user-a", "a-secret");
    act(() => setCacheIdentity("user-a"));
    render();
    expect(container.textContent).toContain("a-secret");

    // Identity-switch path in SWRIdentityBridge: wipe first, then switch.
    act(() => {
      clearRetirementStorage();
      setCacheIdentity("user-b");
    });
    expect(container.textContent).not.toContain("a-secret");

    act(() => {
      clearRetirementStorage();
      setCacheIdentity("user-a");
    });
    expect(container.textContent).toContain("default");
    expect(container.textContent).not.toContain("a-secret");
    // Nothing was written back on switch/return: the purged key stays gone.
    expect(window.localStorage.getItem(retirementStorageKey(BASE_KEY, "user-a"))).toBeNull();
  });

  it("session expiry (identity -> null, no sign-out helper) drops mounted state", () => {
    seed("user-a", "a-secret");
    act(() => setCacheIdentity("user-a"));
    render();
    expect(container.textContent).toContain("a-secret");

    act(() => {
      clearRetirementStorage();
      setCacheIdentity(null);
    });
    expect(container.textContent).not.toContain("a-secret");
    // An edit while signed out must not write anything under A's key.
    const edit = [...container.querySelectorAll("button")].find((b) => b.textContent === "edit-note");
    act(() => edit.click());
    expect(lastUpdateResult).toBe(false);
    expect(window.localStorage.getItem(retirementStorageKey(BASE_KEY, "user-a"))).toBeNull();
  });

  it("update reports the actual write result: saved, pre-auth, and storage-denied", () => {
    seed("user-a", "a-value");
    act(() => setCacheIdentity("user-a"));
    render();
    const edit = () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "edit-note");

    act(() => edit().click());
    expect(lastUpdateResult).toBe(true);
    expect(
      JSON.parse(window.localStorage.getItem(retirementStorageKey(BASE_KEY, "user-a"))),
    ).toEqual({ value: "a-value", note: "edited" });

    // Storage denied (private mode / quota): the write result is false, so
    // callers cannot announce "Saved".
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    act(() => edit().click());
    expect(lastUpdateResult).toBe(false);
    vi.restoreAllMocks();

    // Pre-auth: in-memory only, result false, nothing attributed to anyone.
    act(() => setCacheIdentity(null));
    act(() => edit().click());
    expect(lastUpdateResult).toBe(false);
  });

  it("cross-tab purge (storage event removing this identity's key) drops mounted state", () => {
    seed("user-a", "a-secret");
    act(() => setCacheIdentity("user-a"));
    render();
    expect(container.textContent).toContain("a-secret");

    // Another tab signs out: it removes the key; this tab only gets the
    // storage event (identity here has not changed yet).
    const key = retirementStorageKey(BASE_KEY, "user-a");
    window.localStorage.removeItem(key);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key, oldValue: JSON.stringify({ value: "a-secret" }), newValue: null }),
      );
    });
    expect(container.textContent).toContain("default");
    expect(container.textContent).not.toContain("a-secret");

    // A later edit in this stale tab builds on defaults, never resurrecting
    // the purged value into storage.
    const edit = [...container.querySelectorAll("button")].find((b) => b.textContent === "edit-note");
    act(() => edit.click());
    expect(
      JSON.parse(window.localStorage.getItem(retirementStorageKey(BASE_KEY, "user-a"))),
    ).toEqual({ value: "default", note: "edited" });
  });

  it("cross-tab clear() (storage event with null key) drops mounted state", () => {
    seed("user-a", "a-secret");
    act(() => setCacheIdentity("user-a"));
    render();
    expect(container.textContent).toContain("a-secret");

    window.localStorage.clear();
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null, oldValue: null, newValue: null }));
    });
    expect(container.textContent).not.toContain("a-secret");
  });
});
