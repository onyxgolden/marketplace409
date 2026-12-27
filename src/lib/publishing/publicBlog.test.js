import { describe, expect, it, vi } from "vitest";
import { loadPublicBlog, publicBlogConfig } from "./publicBlog";

const ON = {
  FORGE_PUBLISHING_PUBLIC_ENABLED: "true",
  FORGE_PUBLISHING_OWNER_ID: "owner-1",
  NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "publishable",
};
const past = new Date(Date.now() - 86400000).toISOString();
const bundle = {
  posts: [
    {
      id: "p1", kind: "post", title: "Public", slug: "public",
      status: "published", visibility: "public", published_at: past,
      tag_ids: ["t1"], author_ids: ["a1"],
    },
    // Even if the RPC regressed, the JS re-filter must drop these.
    {
      id: "p2", kind: "post", title: "SECRET DRAFT", slug: "draft",
      status: "draft", visibility: "public", published_at: null,
      tag_ids: ["t2"], author_ids: ["a2"],
    },
    {
      id: "p3", kind: "post", title: "SECRET MEMBERS", slug: "members",
      status: "published", visibility: "members", published_at: past,
      tag_ids: [], author_ids: [],
    },
  ],
  tags: [
    { id: "t1", name: "Updates", slug: "updates" },
    { id: "t2", name: "Draft Tag", slug: "draft-tag" },
  ],
  authors: [
    { id: "a1", display_name: "Jason", slug: "jason" },
    { id: "a2", display_name: "Drafty", slug: "drafty" },
  ],
};
const clientReturning = (result) => () => ({
  rpc: vi.fn(async () => result),
});

describe("publicBlogConfig (fail-closed)", () => {
  it("gate off, unpinned owner, or missing env all mean no blog", () => {
    expect(publicBlogConfig({})).toBeNull();
    expect(publicBlogConfig({ ...ON, FORGE_PUBLISHING_PUBLIC_ENABLED: "false" })).toBeNull();
    expect(publicBlogConfig({ ...ON, FORGE_PUBLISHING_OWNER_ID: "  " })).toBeNull();
    expect(publicBlogConfig({ ...ON, NEXT_PUBLIC_SUPABASE_URL: "" })).toBeNull();
    expect(publicBlogConfig(ON)?.ownerId).toBe("owner-1");
  });
});

describe("loadPublicBlog", () => {
  it("gate off never touches the database", async () => {
    const factory = vi.fn(() => { throw new Error("must not be called"); });
    expect(await loadPublicBlog({}, factory)).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it("re-filters a regressed bundle: drafts/members and their tags/authors drop", async () => {
    const blog = await loadPublicBlog(ON, clientReturning({ data: bundle, error: null }));
    expect(blog.posts.map((post) => post.slug)).toEqual(["public"]);
    expect(blog.tags.map((tag) => tag.slug)).toEqual(["updates"]);
    expect(blog.authors.map((author) => author.slug)).toEqual(["jason"]);
    expect(JSON.stringify(blog)).not.toContain("SECRET");
  });

  it("RPC error (migration not applied) and throws both fail closed", async () => {
    expect(await loadPublicBlog(ON, clientReturning({
      data: null, error: { code: "PGRST202" },
    }))).toBeNull();
    expect(await loadPublicBlog(ON, () => ({
      rpc: async () => { throw new Error("boom"); },
    }))).toBeNull();
  });
});
