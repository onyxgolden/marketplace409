// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PublishingScreen from "./PublishingScreen";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;

async function render() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<PublishingScreen />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  clearSWRCache();
  vi.stubGlobal("fetch", vi.fn(async (path) => {
    const payloads = {
      "/api/forge/publishing/posts": {
        success: true,
        posts: [{
          id: "p1", title: "Hello FORGE", slug: "hello-forge", kind: "post",
          status: "draft", visibility: "public", reading_time_minutes: 1,
          body_markdown: "# Hi", tag_ids: [], author_ids: [],
        }],
      },
      "/api/forge/publishing/tags": { success: true, tags: [] },
      "/api/forge/publishing/authors": { success: true, authors: [] },
    };
    return {
      ok: true, status: 200,
      json: async () => payloads[path] || { success: true },
    };
  }));
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

describe("PublishingScreen", () => {
  it("shows editor, preview, tabs, and existing posts", async () => {
    await render();
    expect(container.textContent).toContain("Publishing");
    expect(container.textContent).toContain("Nothing is public yet");
    expect(container.textContent).toContain("Hello FORGE");
    expect(container.textContent).toContain("Preview");
    const tabs = [...container.querySelectorAll('[role="tab"]')]
      .map((tab) => tab.textContent);
    expect(tabs).toEqual(["Posts", "Tags", "Authors"]);
    const buttons = [...container.querySelectorAll("button")]
      .map((button) => button.textContent);
    expect(buttons).toContain("Save post");
    expect(buttons).toContain("Edit");
    expect(buttons).toContain("Delete");
  });

  it("shows plain-words not-applied state pre-migration", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false, status: 503,
      json: async () => ({
        error: "Publishing is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    await render();
    expect(container.textContent).toContain("has not been applied");
    expect(container.textContent).not.toContain("Save post");
  });
});
