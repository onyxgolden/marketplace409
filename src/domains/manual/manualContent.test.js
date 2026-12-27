import { describe, expect, it } from "vitest";

import { MANUAL_CHAPTERS, MANUAL_VERSION, searchManualChapters } from "./manualContent.js";

describe("manual content", () => {
  it("ships versioned chapters covering the core controls topics", () => {
    expect(MANUAL_VERSION).toBeTruthy();
    const ids = MANUAL_CHAPTERS.map((chapter) => chapter.id);
    expect(ids).toContain("fel-gates");
    expect(ids).toContain("schedule-development");
    expect(ids).toContain("schedule-checks");
    expect(ids).toContain("updating-progress");
    expect(ids).toContain("s-curves");
    expect(ids).toContain("activity-coding");
    expect(ids).toContain("reporting-lookahead");
    expect(ids).toContain("work-packaging");
    for (const chapter of MANUAL_CHAPTERS) {
      expect(chapter.title).toBeTruthy();
      expect(chapter.sections.length).toBeGreaterThan(0);
    }
  });

  it("search returns every chapter for an empty query", () => {
    expect(searchManualChapters("")).toHaveLength(MANUAL_CHAPTERS.length);
    expect(searchManualChapters("   ")).toHaveLength(MANUAL_CHAPTERS.length);
  });

  it("search matches chapter text case-insensitively", () => {
    const hits = searchManualChapters("S-CURVE");
    expect(hits.map((chapter) => chapter.id)).toContain("s-curves");
  });

  it("search requires every word to match", () => {
    const hits = searchManualChapters("float zzznotaword");
    expect(hits).toHaveLength(0);
  });
});
