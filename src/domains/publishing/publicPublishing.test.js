import { describe, expect, it } from "vitest";
import {
  BLOG_BASE_URL, buildRssFeed, filterPublicPosts, isPublicGateEnabled,
  isPubliclyVisible, postJsonLd, postMetadata, publicPostView,
  sitemapBlogEntries,
} from "./publicPublishing";

const NOW = new Date("2026-12-26T18:00:00Z");
const base = {
  id: "p1", owner_id: "owner-secret", kind: "post", title: "Hello & <World>",
  slug: "hello", body_markdown: "# Hi\n\nBody **bold**.", excerpt: null,
  feature_image_url: null, status: "published", visibility: "public",
  published_at: "2026-12-20T12:00:00Z", meta_title: null,
  meta_description: null, canonical_url: null, og_image_url: null,
  created_at: "2026-12-19T12:00:00Z", updated_at: "2026-12-21T12:00:00Z",
  tag_ids: ["t1"], author_ids: ["a1"],
};
const variant = (patch) => ({ ...base, ...patch });

describe("public gate", () => {
  it("is OFF unless exactly 'true'", () => {
    expect(isPublicGateEnabled({})).toBe(false);
    expect(isPublicGateEnabled({ FORGE_PUBLISHING_PUBLIC_ENABLED: "1" })).toBe(false);
    expect(isPublicGateEnabled({ FORGE_PUBLISHING_PUBLIC_ENABLED: "TRUE" })).toBe(false);
    expect(isPublicGateEnabled({ FORGE_PUBLISHING_PUBLIC_ENABLED: "true" })).toBe(true);
  });
});

describe("visibility (draft/scheduled/members leak guard)", () => {
  it("only published + public + published_at in the past is visible", () => {
    expect(isPubliclyVisible(base, NOW)).toBe(true);
    expect(isPubliclyVisible(variant({ status: "draft", published_at: null }), NOW)).toBe(false);
    expect(isPubliclyVisible(variant({
      status: "scheduled", published_at: "2026-12-27T12:00:00Z",
    }), NOW)).toBe(false);
    // Scheduled time passed but status never flipped: still not public.
    expect(isPubliclyVisible(variant({
      status: "scheduled", published_at: "2026-12-25T12:00:00Z",
    }), NOW)).toBe(false);
    // Published status with a future date must not leak early.
    expect(isPubliclyVisible(variant({ published_at: "2027-01-01T00:00:00Z" }), NOW)).toBe(false);
    expect(isPubliclyVisible(variant({ visibility: "members" }), NOW)).toBe(false);
    expect(isPubliclyVisible(variant({ visibility: "paid" }), NOW)).toBe(false);
    expect(isPubliclyVisible(variant({ published_at: null }), NOW)).toBe(false);
    expect(isPubliclyVisible(null, NOW)).toBe(false);
  });

  it("filter drops every non-public row and sorts newest first", () => {
    const older = variant({ id: "p0", slug: "older", published_at: "2026-12-01T00:00:00Z" });
    const rows = [
      older, variant({ id: "d", slug: "draft", status: "draft", published_at: null }),
      base, variant({ id: "m", slug: "members", visibility: "members" }),
    ];
    expect(filterPublicPosts(rows, NOW).map((p) => p.slug)).toEqual(["hello", "older"]);
  });
});

describe("public view + metadata", () => {
  it("strips owner/internal fields, derives excerpt and reading time", () => {
    const view = publicPostView(base);
    expect(view.owner_id).toBeUndefined();
    expect(view.status).toBeUndefined();
    expect(view.visibility).toBeUndefined();
    expect(view.excerpt).toContain("Hi");
    expect(view.reading_time_minutes).toBe(1);
    expect(view.url).toBe(`${BLOG_BASE_URL}/blog/hello`);
  });

  it("metadata uses meta fields, canonical, OG, article times", () => {
    const meta = postMetadata(variant({
      meta_title: "Meta T", meta_description: "Meta D",
      og_image_url: "https://cdn.example.com/og.png",
    }));
    expect(meta.title).toBe("Meta T");
    expect(meta.description).toBe("Meta D");
    expect(meta.alternates.canonical).toBe(`${BLOG_BASE_URL}/blog/hello`);
    expect(meta.openGraph.type).toBe("article");
    expect(meta.openGraph.publishedTime).toBe("2026-12-20T12:00:00Z");
    expect(meta.openGraph.images[0].url).toBe("https://cdn.example.com/og.png");
    const fallback = postMetadata(base);
    expect(fallback.title).toBe("Hello & <World>");
    expect(fallback.description).toContain("Hi");
  });

  it("JSON-LD is BlogPosting with authors, no owner id", () => {
    const ld = postJsonLd(base, [{ display_name: "Jason Morgan", slug: "jason" }]);
    expect(ld["@type"]).toBe("BlogPosting");
    expect(ld.author[0].name).toBe("Jason Morgan");
    expect(JSON.stringify(ld)).not.toContain("owner-secret");
  });
});

describe("RSS + sitemap", () => {
  const tags = [{ id: "t1", name: "Updates", slug: "updates" }];
  const authors = [{ id: "a1", display_name: "Jason Morgan", slug: "jason" }];

  it("RSS contains only public posts, XML-escaped, with guid/pubDate", () => {
    const xml = buildRssFeed([
      base,
      variant({ id: "d", slug: "secret-draft", status: "draft", published_at: null, title: "SECRET" }),
      variant({ id: "m", slug: "members-only", visibility: "members", title: "MEMBERS" }),
      variant({ id: "pg", slug: "about", kind: "page", title: "About" }),
    ], { tags, authors, now: NOW });
    expect(xml).toContain("<rss version=\"2.0\"");
    expect(xml).toContain("Hello &amp; &lt;World&gt;");
    expect(xml).toContain(`${BLOG_BASE_URL}/blog/hello`);
    expect(xml).toContain("<pubDate>");
    expect(xml).not.toContain("SECRET");
    expect(xml).not.toContain("MEMBERS");
    expect(xml).not.toContain("/blog/about"); // pages are not feed items
  });

  it("sitemap entries cover index, posts, pages, tags, authors -- public only", () => {
    const entries = sitemapBlogEntries([
      base,
      variant({ id: "pg", slug: "about", kind: "page", title: "About" }),
      variant({ id: "d", slug: "draft", status: "draft", published_at: null }),
    ], { tags, authors, now: NOW });
    const urls = entries.map((e) => e.url);
    expect(urls).toContain(`${BLOG_BASE_URL}/blog`);
    expect(urls).toContain(`${BLOG_BASE_URL}/blog/hello`);
    expect(urls).toContain(`${BLOG_BASE_URL}/blog/about`);
    expect(urls).toContain(`${BLOG_BASE_URL}/blog/tag/updates`);
    expect(urls).toContain(`${BLOG_BASE_URL}/blog/author/jason`);
    expect(urls.join(" ")).not.toContain("draft");
  });
});
