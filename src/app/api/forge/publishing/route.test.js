import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET as getPosts, POST as postPost } from "./posts/route";
import { PATCH as patchPost, DELETE as deletePost } from "./posts/[postId]/route";
import { GET as getTags, POST as postTag } from "./tags/route";
import { PATCH as patchTag, DELETE as deleteTag } from "./tags/[tagId]/route";
import { GET as getAuthors, POST as postAuthor } from "./authors/route";
import { PATCH as patchAuthor, DELETE as deleteAuthor } from "./authors/[authorId]/route";

// In-memory table double honoring eq/select/maybeSingle/insert/update/
// delete across the five publishing tables, with simulated unique
// constraints and FK cascades, so a route that forgot the owner filter
// would visibly leak the other owner's rows here.
function makeClient(seed = {}, { missingTables = [], missingError = { code: "42P01" } } = {}) {
  const state = {
    publishing_posts: [], publishing_tags: [], publishing_authors: [],
    publishing_post_tags: [], publishing_post_authors: [],
  };
  for (const [table, rows] of Object.entries(seed)) {
    state[table] = rows.map((row) => ({ ...row }));
  }
  function uniqueViolation(table, rows) {
    const existing = state[table];
    for (const row of rows) {
      const clash = (predicate) => existing.some(
        (other) => other.owner_id === row.owner_id && other.id !== row.id && predicate(other));
      if (table === "publishing_posts" && clash((o) => o.slug === row.slug)) return true;
      if (table === "publishing_tags" && clash((o) =>
        o.slug === row.slug
        || o.name.trim().toLowerCase() === row.name.trim().toLowerCase())) return true;
      if (table === "publishing_authors" && clash((o) => o.slug === row.slug)) return true;
      if (table === "publishing_post_tags" && clash((o) =>
        o.post_id === row.post_id && o.tag_id === row.tag_id)) return true;
      if (table === "publishing_post_authors" && clash((o) =>
        o.post_id === row.post_id && o.author_id === row.author_id)) return true;
    }
    return false;
  }
  function cascade(table, removed) {
    for (const row of removed) {
      if (table === "publishing_posts") {
        state.publishing_post_tags = state.publishing_post_tags.filter(
          (link) => link.post_id !== row.id);
        state.publishing_post_authors = state.publishing_post_authors.filter(
          (link) => link.post_id !== row.id);
      }
      if (table === "publishing_tags") {
        state.publishing_post_tags = state.publishing_post_tags.filter(
          (link) => link.tag_id !== row.id);
      }
      if (table === "publishing_authors") {
        state.publishing_post_authors = state.publishing_post_authors.filter(
          (link) => link.author_id !== row.id);
      }
    }
  }
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matches = (row) => filters.every(([field, value]) => row[field] === value);
    const missing = () => (missingTables.includes(table) ? missingError : null);
    const builder = {
      select() { return builder; },
      eq(field, value) { filters.push([field, value]); return builder; },
      insert(rows) { op = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(patch) { op = "update"; payload = patch; return builder; },
      delete() { op = "delete"; return builder; },
      async maybeSingle() {
        const error = missing();
        if (error) return { data: null, error };
        if (op === "update") {
          const row = state[table].find(matches);
          if (!row) return { data: null, error: null };
          const merged = { ...row, ...payload };
          if (uniqueViolation(table, [merged])) return { data: null, error: { code: "23505" } };
          Object.assign(row, payload);
          return { data: { ...row }, error: null };
        }
        if (op === "delete") {
          const index = state[table].findIndex(matches);
          if (index < 0) return { data: null, error: null };
          const [removed] = state[table].splice(index, 1);
          cascade(table, [removed]);
          return { data: removed, error: null };
        }
        const row = state[table].find(matches);
        return { data: row ? { ...row } : null, error: null };
      },
      then(resolve) {
        const error = missing();
        if (error) return resolve({ data: null, error });
        if (op === "insert") {
          if (uniqueViolation(table, payload)) {
            return resolve({ data: null, error: { code: "23505" } });
          }
          state[table].push(...payload.map((row) => ({ ...row })));
          return resolve({ data: null, error: null });
        }
        if (op === "delete") {
          const removed = state[table].filter(matches);
          state[table] = state[table].filter((row) => !matches(row));
          cascade(table, removed);
          return resolve({ data: null, error: null });
        }
        return resolve({
          data: state[table].filter(matches).map((row) => ({ ...row })),
          error: null,
        });
      },
    };
    return builder;
  }
  return { from, state };
}

const OWNER = "owner-1";
function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    supabaseClient: client, effectiveOwnerId: OWNER,
  });
}
const req = (body) => ({ json: async () => body });
const params = (value) => ({ params: Promise.resolve(value) });

const seedPost = {
  owner_id: OWNER, id: "p1", kind: "post", title: "Hello", slug: "hello",
  body_markdown: "Body text", status: "draft", visibility: "public",
  published_at: null, updated_at: "2026-12-26T00:00:00Z",
};
const seedTag = {
  owner_id: OWNER, id: "t1", name: "Tips", slug: "tips", color: null,
};
const seedAuthor = {
  owner_id: OWNER, id: "a1", display_name: "Jason Morgan", slug: "jason-morgan",
};

beforeEach(() => vi.clearAllMocks());

describe("posts", () => {
  it("lists only own posts with assignments", async () => {
    const client = makeClient({
      publishing_posts: [seedPost, { ...seedPost, id: "p2", owner_id: "other", slug: "x" }],
      publishing_post_tags: [{ owner_id: OWNER, id: "l1", post_id: "p1", tag_id: "t1" }],
      publishing_post_authors: [{ owner_id: OWNER, id: "l2", post_id: "p1", author_id: "a1", sort_order: 0 }],
    });
    auth(client);
    const body = await (await getPosts()).json();
    expect(body.posts).toHaveLength(1);
    expect(body.posts[0].tag_ids).toEqual(["t1"]);
    expect(body.posts[0].author_ids).toEqual(["a1"]);
  });

  it("creates with tag/author assignment and plain-words message", async () => {
    const client = makeClient({
      publishing_tags: [seedTag], publishing_authors: [seedAuthor],
    });
    auth(client);
    const response = await postPost(req({
      title: "Launch Notes", bodyMarkdown: "# Hi", tagIds: ["t1"], authorIds: ["a1"],
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.message).toMatch(/Saved post "Launch Notes" as draft/);
    expect(client.state.publishing_posts[0].slug).toBe("launch-notes");
    expect(client.state.publishing_post_tags).toHaveLength(1);
    expect(client.state.publishing_post_authors).toHaveLength(1);
  });

  it("refuses duplicate slug 409 and unknown tag 400", async () => {
    const client = makeClient({ publishing_posts: [seedPost] });
    auth(client);
    expect((await postPost(req({ title: "Hello" }))).status).toBe(409);
    expect((await postPost(req({ title: "New", tagIds: ["nope"] }))).status).toBe(400);
  });

  it("PATCH publishes, then draft clears published_at", async () => {
    const client = makeClient({ publishing_posts: [{ ...seedPost }] });
    auth(client);
    let body = await (await patchPost(
      req({ status: "published" }), params({ postId: "p1" }))).json();
    expect(body.message).toMatch(/as published/);
    expect(client.state.publishing_posts[0].published_at).toBeTruthy();
    await patchPost(req({ status: "draft" }), params({ postId: "p1" }));
    expect(client.state.publishing_posts[0].published_at).toBeNull();
  });

  it("DELETE states assignment counts and keeps tags/authors", async () => {
    const client = makeClient({
      publishing_posts: [{ ...seedPost }],
      publishing_tags: [seedTag], publishing_authors: [seedAuthor],
      publishing_post_tags: [{ owner_id: OWNER, id: "l1", post_id: "p1", tag_id: "t1" }],
      publishing_post_authors: [{ owner_id: OWNER, id: "l2", post_id: "p1", author_id: "a1", sort_order: 0 }],
    });
    auth(client);
    const body = await (await deletePost(req({}), params({ postId: "p1" }))).json();
    expect(body.message).toMatch(/1 tag and 1 author assigned; the tags and authors were kept/);
    expect(client.state.publishing_tags).toHaveLength(1);
    expect(client.state.publishing_authors).toHaveLength(1);
    expect(client.state.publishing_post_tags).toHaveLength(0);
  });
});

describe("tags + authors", () => {
  it("tag CRUD with counts; delete keeps posts", async () => {
    const client = makeClient({
      publishing_posts: [{ ...seedPost }],
      publishing_tags: [{ ...seedTag }],
      publishing_post_tags: [{ owner_id: OWNER, id: "l1", post_id: "p1", tag_id: "t1" }],
    });
    auth(client);
    let body = await (await getTags()).json();
    expect(body.tags[0].post_count).toBe(1);
    expect((await postTag(req({ name: "tips" }))).status).toBe(409);
    body = await (await patchTag(
      req({ name: "Owner Tips", color: "#123abc" }), params({ tagId: "t1" }))).json();
    expect(body.message).toBe("Saved tag Owner Tips.");
    body = await (await deleteTag(req({}), params({ tagId: "t1" }))).json();
    expect(body.message).toMatch(/removed from 1 post; they were kept/);
    expect(client.state.publishing_posts).toHaveLength(1);
  });

  it("author CRUD with counts; delete keeps posts", async () => {
    const client = makeClient({
      publishing_posts: [{ ...seedPost }],
      publishing_authors: [{ ...seedAuthor }],
      publishing_post_authors: [{ owner_id: OWNER, id: "l2", post_id: "p1", author_id: "a1", sort_order: 0 }],
    });
    auth(client);
    let body = await (await getAuthors()).json();
    expect(body.authors[0].post_count).toBe(1);
    expect((await postAuthor(req({ displayName: "Jason Morgan" }))).status).toBe(409);
    body = await (await patchAuthor(
      req({ bio: "Builder." }), params({ authorId: "a1" }))).json();
    expect(body.message).toBe("Saved author Jason Morgan.");
    body = await (await deleteAuthor(req({}), params({ authorId: "a1" }))).json();
    expect(body.message).toMatch(/removed from 1 post; the posts were kept/);
    expect(client.state.publishing_posts).toHaveLength(1);
  });
});

// Dec 25 lesson: PostgREST reports a missing table/column through its
// schema cache (PGRST205/PGRST204), not Postgres 42P01/42703. Every
// shape must degrade to the plain-words 503, never a 500.
describe("pre-migration degradation (both error families)", () => {
  const shapes = [
    ["Postgres missing table 42P01", { code: "42P01", message: 'relation "publishing_posts" does not exist' }],
    ["PostgREST missing table PGRST205", { code: "PGRST205", message: "Could not find the table 'public.publishing_posts' in the schema cache" }],
    ["Postgres missing column 42703", { code: "42703", message: 'column "slug" does not exist' }],
    ["PostgREST missing column PGRST204", { code: "PGRST204", message: "Could not find the 'slug' column of 'publishing_posts' in the schema cache" }],
  ];
  for (const [label, missingError] of shapes) {
    it(`${label} -> 503 notApplied on list + create`, async () => {
      const client = makeClient({}, {
        missingTables: [
          "publishing_posts", "publishing_tags", "publishing_authors",
          "publishing_post_tags", "publishing_post_authors",
        ],
        missingError,
      });
      auth(client);
      const list = await getPosts();
      expect(list.status).toBe(503);
      expect((await list.json()).notApplied).toBe(true);
      const create = await postPost(req({ title: "Hi" }));
      expect(create.status).toBe(503);
      expect((await create.json()).notApplied).toBe(true);
      expect((await getTags()).status).toBe(503);
      expect((await getAuthors()).status).toBe(503);
    });
  }

  it("real errors still 500, not masked as not-applied", async () => {
    const client = makeClient({}, {
      missingTables: ["publishing_posts"],
      missingError: { code: "42501", message: "permission denied for table publishing_posts" },
    });
    auth(client);
    expect((await getPosts()).status).toBe(500);
  });
});
