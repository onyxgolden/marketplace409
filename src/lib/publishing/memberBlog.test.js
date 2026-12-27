import { describe, expect, it, vi } from "vitest";
import { loadBlogForViewer, loadMemberBlog } from "./memberBlog";

const ON = {
  FORGE_PUBLISHING_PUBLIC_ENABLED: "true",
  FORGE_PUBLISHING_OWNER_ID: "owner-1",
  NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "publishable",
};
const past = new Date(Date.now() - 86400000).toISOString();
const memberBundle = {
  member: { name: "Member Person", status: "free" },
  posts: [
    {
      id: "p1", kind: "post", title: "Public", slug: "public",
      status: "published", visibility: "public", published_at: past,
      tag_ids: ["t1"], author_ids: [],
    },
    {
      id: "p2", kind: "post", title: "Members Post", slug: "members-post",
      status: "published", visibility: "members", published_at: past,
      tag_ids: ["t2"], author_ids: [],
    },
    // Even if the RPC regressed, the JS re-filter must drop these.
    {
      id: "p3", kind: "post", title: "SECRET PAID", slug: "paid",
      status: "published", visibility: "paid", published_at: past,
      tag_ids: ["t3"], author_ids: [],
    },
    {
      id: "p4", kind: "post", title: "SECRET DRAFT", slug: "draft",
      status: "draft", visibility: "members", published_at: null,
      tag_ids: [], author_ids: [],
    },
  ],
  tags: [
    { id: "t1", name: "Updates", slug: "updates" },
    { id: "t2", name: "Members", slug: "members" },
    { id: "t3", name: "Paid", slug: "paid" },
  ],
  authors: [],
};
const clientReturning = (result) => () => ({ rpc: vi.fn(async () => result) });

describe("loadMemberBlog (fail-closed)", () => {
  it("gate off never touches the database", async () => {
    const factory = vi.fn(() => { throw new Error("must not be called"); });
    expect(await loadMemberBlog({}, factory)).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it("proven member gets public+members; paid/draft and their tags drop", async () => {
    const blog = await loadMemberBlog(
      ON, clientReturning({ data: memberBundle, error: null }));
    expect(blog.member).toEqual({ name: "Member Person", status: "free" });
    expect(blog.posts.map((post) => post.slug).sort())
      .toEqual(["members-post", "public"]);
    expect(blog.tags.map((tag) => tag.slug).sort()).toEqual(["members", "updates"]);
    expect(JSON.stringify(blog)).not.toContain("SECRET");
  });

  it("paid-access bundle keeps the paid post; without the flag it drops", async () => {
    const paidBundle = {
      ...memberBundle,
      member: { name: "Paid Person", status: "paid", has_paid_access: true },
    };
    const blog = await loadMemberBlog(
      ON, clientReturning({ data: paidBundle, error: null }));
    expect(blog.posts.map((post) => post.slug).sort())
      .toEqual(["members-post", "paid", "public"]);
    const noFlag = {
      ...memberBundle,
      member: { name: "Paid Person", status: "paid", has_paid_access: false },
    };
    const denied = await loadMemberBlog(
      ON, clientReturning({ data: noFlag, error: null }));
    expect(denied.posts.map((post) => post.slug)).not.toContain("paid");
    expect(JSON.stringify(denied)).not.toContain("SECRET PAID");
  });

  it("non-member bundle, RPC error, and throws all return null", async () => {
    expect(await loadMemberBlog(ON, clientReturning({
      data: { member: null, posts: [], tags: [], authors: [] }, error: null,
    }))).toBeNull();
    expect(await loadMemberBlog(ON, clientReturning({
      data: null, error: { code: "42501" },
    }))).toBeNull();
    expect(await loadMemberBlog(ON, () => ({
      rpc: async () => { throw new Error("boom"); },
    }))).toBeNull();
  });
});

describe("loadBlogForViewer", () => {
  it("falls back to the public bundle for non-members", async () => {
    const blog = await loadBlogForViewer(ON, {
      memberClientFactory: clientReturning({
        data: { member: null, posts: [], tags: [], authors: [] }, error: null,
      }),
      publicClientFactory: clientReturning({
        data: {
          posts: [memberBundle.posts[0], memberBundle.posts[1]],
          tags: memberBundle.tags, authors: [],
        },
        error: null,
      }),
    });
    // Public re-filter drops the members post even if it was handed one.
    expect(blog.posts.map((post) => post.slug)).toEqual(["public"]);
    expect(blog.member).toBeUndefined();
  });

  it("member bundle wins when membership is proven", async () => {
    const publicFactory = vi.fn(() => { throw new Error("must not be called"); });
    const blog = await loadBlogForViewer(ON, {
      memberClientFactory: clientReturning({ data: memberBundle, error: null }),
      publicClientFactory: publicFactory,
    });
    expect(blog.posts.map((post) => post.slug).sort())
      .toEqual(["members-post", "public"]);
    expect(publicFactory).not.toHaveBeenCalled();
  });
});
