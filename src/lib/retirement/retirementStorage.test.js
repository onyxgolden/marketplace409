/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import {
  RETIREMENT_STORAGE_BASE_KEYS,
  clearRetirementStorage,
  loadRetirementState,
  retirementStorageKey,
  saveRetirementState,
} from "./retirementStorage.js";

const sanitize = (parsed) => ({ value: parsed?.value ?? "default" });

beforeEach(() => {
  window.localStorage.clear();
});

describe("retirementStorage identity isolation (#930/#931 fix-forward)", () => {
  it("covers every retirement key found in the audit, including Slice F expense audit", () => {
    expect(RETIREMENT_STORAGE_BASE_KEYS).toEqual([
      "forge:retirement-card:v1",
      "forge:retirement-irmaa:v1",
      "forge:retirement-roth:v1",
      "forge:retirement-expense-audit:v1",
    ]);
  });

  it("two accounts on the same browser never read each other's inputs, for every key", () => {
    for (const baseKey of RETIREMENT_STORAGE_BASE_KEYS) {
      saveRetirementState(baseKey, "user-a", { value: `a-${baseKey}` });
      // B signs in on the same origin/profile: B gets defaults, not A's data.
      expect(loadRetirementState(baseKey, "user-b", sanitize)).toEqual({ value: "default" });
      saveRetirementState(baseKey, "user-b", { value: `b-${baseKey}` });
      expect(loadRetirementState(baseKey, "user-a", sanitize)).toEqual({ value: `a-${baseKey}` });
      expect(loadRetirementState(baseKey, "user-b", sanitize)).toEqual({ value: `b-${baseKey}` });
      // The legacy global key is never written.
      expect(window.localStorage.getItem(baseKey)).toBeNull();
    }
  });

  it("no identity: nothing loads and nothing is written (no pre-auth hydration/persistence)", () => {
    const baseKey = RETIREMENT_STORAGE_BASE_KEYS[1];
    saveRetirementState(baseKey, "user-a", { value: "a-secret" });
    expect(loadRetirementState(baseKey, null, sanitize)).toEqual({ value: "default" });
    expect(loadRetirementState(baseKey, undefined, sanitize)).toEqual({ value: "default" });
    expect(loadRetirementState(baseKey, "", sanitize)).toEqual({ value: "default" });

    saveRetirementState(baseKey, null, { value: "pre-auth-edit" });
    const keys = Object.keys(window.localStorage);
    expect(keys).toEqual([retirementStorageKey(baseKey, "user-a")]);
    expect(loadRetirementState(baseKey, "user-a", sanitize)).toEqual({ value: "a-secret" });
  });

  it("legacy global keys are purged on sight and never adopted into an account", () => {
    for (const baseKey of RETIREMENT_STORAGE_BASE_KEYS) {
      window.localStorage.setItem(baseKey, JSON.stringify({ value: "legacy-secret" }));
    }
    for (const baseKey of RETIREMENT_STORAGE_BASE_KEYS) {
      expect(loadRetirementState(baseKey, "user-a", sanitize)).toEqual({ value: "default" });
      expect(window.localStorage.getItem(baseKey)).toBeNull();
    }
  });

  it("clearRetirementStorage wipes every identity and legacy key, leaves unrelated keys", () => {
    for (const baseKey of RETIREMENT_STORAGE_BASE_KEYS) {
      saveRetirementState(baseKey, "user-a", { value: "a" });
      saveRetirementState(baseKey, "user-b", { value: "b" });
      window.localStorage.setItem(baseKey, JSON.stringify({ value: "legacy" }));
    }
    window.localStorage.setItem("forge:budget:bootstrap-dismissed", "{}");
    window.localStorage.setItem("theme", "dark");

    clearRetirementStorage();

    expect(Object.keys(window.localStorage).sort()).toEqual([
      "forge:budget:bootstrap-dismissed",
      "theme",
    ]);
  });

  it("corrupt stored JSON falls back to defaults for that identity only", () => {
    const baseKey = RETIREMENT_STORAGE_BASE_KEYS[2];
    window.localStorage.setItem(retirementStorageKey(baseKey, "user-a"), "{not json");
    saveRetirementState(baseKey, "user-b", { value: "b" });
    expect(loadRetirementState(baseKey, "user-a", sanitize)).toEqual({ value: "default" });
    expect(loadRetirementState(baseKey, "user-b", sanitize)).toEqual({ value: "b" });
  });
});
