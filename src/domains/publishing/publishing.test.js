import { describe, expect, it } from "vitest";
import {
  deriveExcerpt, readingTimeMinutes, renderMarkdown, slugify,
  validateAuthorInput, validatePostInput, validateTagInput,
  withCounts, withReadingTime,
} from "./publishing";

describe("slugify", () => {
  it("derives clean slugs", () => {
    expect(slugify("Hello, FORGE World!")).toBe("hello-forge-world");
    expect(slugify("  Café — Q1  ")).toBe("cafe-q1");
    expect(slugify("!!!")).toBe("");
  });
});

describe("validatePostInput", () => {
  it("creates a draft with derived slug and null published_at", () => {
    const { ok, value } = validatePostInput({ title: "First Post", bodyMarkdown: "Hi" });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      title: "First Post", slug: "first-post", kind: "post",
      status: "draft", published_at: null, visibility: "public",
    });
  });

  it("published defaults published_at to now; scheduled requires a date", () => {
    const now = new Date("2026-12-26T12:00:00Z");
    expect(validatePostInput({ title: "A", status: "published" }, { now })
      .value.published_at).toBe("2026-12-26T12:00:00.000Z");
    const scheduled = validatePostInput({ title: "A", status: "scheduled" }, { now });
    expect(scheduled.ok).toBe(false);
    expect(scheduled.errors.publishedAt).toMatch(/Pick the date/);
    expect(validatePostInput(
      { title: "A", status: "scheduled", publishedAt: "2027-01-01T09:00:00Z" }, { now },
    ).value.published_at).toBe("2027-01-01T09:00:00.000Z");
  });

  it("PATCH back to draft clears published_at against existing row", () => {
    const existing = { title: "A", status: "published", published_at: "2026-12-01T00:00:00Z" };
    const { value } = validatePostInput({ status: "draft" }, { partial: true, existing });
    expect(value.published_at).toBeNull();
  });

  it("refuses bad slug, kind, visibility, and non-http image", () => {
    const { ok, errors } = validatePostInput({
      title: "A", slug: "Bad Slug!", kind: "essay",
      visibility: "secret", featureImageUrl: "javascript:alert(1)",
    });
    expect(ok).toBe(false);
    expect(Object.keys(errors).sort()).toEqual(
      ["featureImageUrl", "kind", "slug", "visibility"]);
  });

  it("dedupes tag/author id lists and refuses non-lists", () => {
    expect(validatePostInput({ title: "A", tagIds: ["t1", "t1", " t2 "] })
      .value.tagIds).toEqual(["t1", "t2"]);
    expect(validatePostInput({ title: "A", authorIds: "a1" }).ok).toBe(false);
  });
});

describe("validateTagInput / validateAuthorInput", () => {
  it("tag derives slug, validates color", () => {
    expect(validateTagInput({ name: "Owner Tips" }).value.slug).toBe("owner-tips");
    expect(validateTagInput({ name: "X", color: "red" }).ok).toBe(false);
    expect(validateTagInput({ name: "X", color: "#1a2b3c" }).value.color).toBe("#1a2b3c");
  });

  it("author requires name, validates email", () => {
    expect(validateAuthorInput({}).ok).toBe(false);
    expect(validateAuthorInput({ displayName: "Jason Morgan" }).value.slug)
      .toBe("jason-morgan");
    expect(validateAuthorInput({ displayName: "J", email: "nope" }).ok).toBe(false);
  });
});

describe("reading time + excerpt", () => {
  it("derives both from markdown", () => {
    expect(readingTimeMinutes("one two three")).toBe(1);
    expect(readingTimeMinutes("word ".repeat(401))).toBe(3);
    expect(deriveExcerpt("# Title\n\n**Bold** [link](https://x.test) text"))
      .toBe("Title Bold link text");
  });
});

describe("renderMarkdown", () => {
  it("renders the safe subset", () => {
    const html = renderMarkdown("# Hi\n\nSome **bold** and *em* and `code`.\n\n- one\n- two\n\n> quote");
    expect(html).toContain("<h1>Hi</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<li>one</li>");
    expect(html).toContain("<blockquote>quote</blockquote>");
  });

  it("escapes raw HTML and refuses javascript: links", () => {
    const html = renderMarkdown("<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n[ok](https://example.com)");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('<a href="https://example.com"');
  });
});

describe("assignments + counts", () => {
  it("keeps snapshot assignment ids verbatim, adds reading time, counts", () => {
    // tag_ids/author_ids arrive inside the snapshot (#953); JS must
    // not re-join them from separately fetched link rows.
    const posts = [{
      id: "p1", body_markdown: "hello world",
      tag_ids: ["t1"], author_ids: ["a1", "a2"],
    }];
    const postTags = [{ post_id: "p1", tag_id: "t1" }];
    const [post] = withReadingTime(posts);
    expect(post.tag_ids).toEqual(["t1"]);
    expect(post.author_ids).toEqual(["a1", "a2"]);
    expect(post.reading_time_minutes).toBe(1);
    expect(withCounts([{ id: "t1" }, { id: "t2" }], postTags, "tag_id")
      .map((tag) => tag.post_count)).toEqual([1, 0]);
  });
});
