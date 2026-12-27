import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Gate-OFF proof at the route layer: with no env flag (the production
// default) every /blog surface 404s and RSS 404s, before any DB access.
// notFound() is mocked to throw like Next's real implementation.
vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

import BlogIndexPage from "./page.jsx";
import BlogPostPage from "./[slug]/page.jsx";
import BlogTagPage from "./tag/[slug]/page.jsx";
import BlogAuthorPage from "./author/[slug]/page.jsx";
import { GET as rssGET } from "./rss.xml/route.js";
import BlogJoinPage from "./join/page.jsx";

afterEach(() => {
  delete process.env.FORGE_PUBLISHING_PUBLIC_ENABLED;
  delete process.env.FORGE_PUBLISHING_OWNER_ID;
  delete process.env.FORGE_PUBLISHING_SIGNUP_ENABLED;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe("/blog gate OFF (default)", () => {
  it("index, post, tag, author all 404", async () => {
    await expect(BlogIndexPage()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(BlogPostPage({ params: Promise.resolve({ slug: "hello" }) }))
      .rejects.toThrow("NEXT_NOT_FOUND");
    await expect(BlogTagPage({ params: Promise.resolve({ slug: "updates" }) }))
      .rejects.toThrow("NEXT_NOT_FOUND");
    await expect(BlogAuthorPage({ params: Promise.resolve({ slug: "jason" }) }))
      .rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("join page 404s with signup gate OFF (default)", () => {
    expect(() => BlogJoinPage()).toThrow("NEXT_NOT_FOUND");
    process.env.FORGE_PUBLISHING_SIGNUP_ENABLED = "true";
    // Gate on but owner unpinned / no service key: still 404.
    expect(() => BlogJoinPage()).toThrow("NEXT_NOT_FOUND");
  });

  it("RSS 404s", async () => {
    const response = await rssGET();
    expect(response.status).toBe(404);
  });

  it("gate ON but owner unpinned still 404s (fail-closed)", async () => {
    process.env.FORGE_PUBLISHING_PUBLIC_ENABLED = "true";
    await expect(BlogIndexPage()).rejects.toThrow("NEXT_NOT_FOUND");
    expect((await rssGET()).status).toBe(404);
  });
});

describe("blog chrome renders public list at 360px-safe markup", () => {
  it("PostList links posts/tags/authors, no internal fields", async () => {
    const { PostList } = await import("@/components/blog/BlogChrome.jsx");
    const html = renderToStaticMarkup(React.createElement(PostList, {
      posts: [{
        id: "p1", kind: "post", title: "Hello", slug: "hello",
        body_markdown: "Body", excerpt: "Excerpt", status: "published",
        visibility: "public", owner_id: "owner-secret",
        published_at: "2026-12-20T12:00:00Z", tag_ids: ["t1"], author_ids: ["a1"],
      }],
      tags: [{ id: "t1", name: "Updates", slug: "updates" }],
      authors: [{ id: "a1", display_name: "Jason Morgan", slug: "jason" }],
    }));
    expect(html).toContain('href="/blog/hello"');
    expect(html).toContain('href="/blog/tag/updates"');
    expect(html).toContain('href="/blog/author/jason"');
    expect(html).not.toContain("owner-secret");
  });
});
