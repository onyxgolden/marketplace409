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
// would visibly leak the other owner's rows here. publishing_save_post
// is modeled with the RPC's contract (validate complete, then commit
// post + both link sets or nothing; version-guarded PATCH) -- the
// real SQL is proven in atomicPostSave.migration.test.js. Direct
// table writes and RPC calls are recorded so a route that regresses
// to sequential writes fails here visibly.
function makeClient(seed = {}, {
  missingTables = [], missingError = { code: "42P01" },
  missingRpcError = null, failSaveInsert = false,
} = {}) {
  const directWrites = [];
  const rpcCalls = [];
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
        if (op !== "select") directWrites.push(`${op}:${table}`);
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
        if (op !== "select") directWrites.push(`${op}:${table}`);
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
  // Atomic save RPC double: synchronous validate-then-commit, so two
  // concurrent PATCH handlers serialize exactly like the SQL row lock
  // + version check. failSaveInsert simulates a link-insert failure
  // mid-transaction: everything rolls back to the snapshot.
  async function rpc(name, params) {
    rpcCalls.push([name, params]);
    if (name !== "publishing_save_post") {
      return { data: null, error: { code: "42883", message: `function ${name} does not exist` } };
    }
    if (missingRpcError) return { data: null, error: missingRpcError };
    if (missingTables.includes("publishing_posts")) {
      return { data: null, error: missingError };
    }
    const ownerId = params.p_owner_id;
    const existing = state.publishing_posts.find(
      (row) => row.owner_id === ownerId && row.id === params.p_post_id);
    if (!params.p_create) {
      if (!existing) {
        return { data: null, error: { code: "P0001", message: "PUB_NOT_FOUND: Post not found." } };
      }
      if (existing.updated_at !== params.p_expected_updated_at) {
        return { data: null, error: { code: "P0001", message: "PUB_CONFLICT: This post was changed by someone else since it was opened. Nothing was saved. Reload and try again." } };
      }
    }
    const merged = { ...(existing || {}), ...params.p_columns };
    const slugClash = state.publishing_posts.some((row) =>
      row.owner_id === ownerId && row.id !== params.p_post_id
      && row.slug === merged.slug);
    if (slugClash) return { data: null, error: { code: "23505" } };
    for (const [ids, table, label] of [
      [params.p_tag_ids, "publishing_tags", "tags"],
      [params.p_author_ids, "publishing_authors", "authors"],
    ]) {
      if (ids && ids.some((id) => !state[table].some(
        (row) => row.owner_id === ownerId && row.id === id))) {
        return { data: null, error: { code: "P0001", message: `PUB_INVALID: One of those ${label} was not found.` } };
      }
    }
    const snapshot = structuredClone(state);
    const now = new Date(Math.max(
      Date.now(),
      existing ? Date.parse(existing.updated_at) + 1000 : 0)).toISOString();
    let row;
    if (params.p_create) {
      row = {
        excerpt: null, feature_image_url: null, meta_title: null,
        meta_description: null, canonical_url: null, og_image_url: null,
        ...params.p_columns,
        owner_id: ownerId, id: params.p_post_id,
        created_at: now, updated_at: now,
      };
      state.publishing_posts.push(row);
    } else {
      Object.assign(existing, params.p_columns, { updated_at: now });
      row = existing;
    }
    if (params.p_tag_ids) {
      state.publishing_post_tags = state.publishing_post_tags.filter(
        (link) => !(link.owner_id === ownerId && link.post_id === row.id));
      state.publishing_post_tags.push(...params.p_tag_ids.map((tagId) => ({
        owner_id: ownerId, id: `link-${tagId}-${row.id}`,
        post_id: row.id, tag_id: tagId, created_at: now,
      })));
    }
    if (params.p_author_ids) {
      state.publishing_post_authors = state.publishing_post_authors.filter(
        (link) => !(link.owner_id === ownerId && link.post_id === row.id));
      state.publishing_post_authors.push(
        ...params.p_author_ids.map((authorId, index) => ({
          owner_id: ownerId, id: `link-${authorId}-${row.id}`,
          post_id: row.id, author_id: authorId,
          sort_order: index, created_at: now,
        })));
    }
    if (failSaveInsert) {
      for (const table of Object.keys(state)) state[table] = snapshot[table];
      return { data: null, error: { code: "XX000", message: "injected insert failure" } };
    }
    return {
      data: {
        id: row.id, kind: row.kind, title: row.title, slug: row.slug,
        status: row.status, visibility: row.visibility,
        updated_at: row.updated_at,
        tag_ids: state.publishing_post_tags
          .filter((link) => link.post_id === row.id).map((link) => link.tag_id),
        author_ids: state.publishing_post_authors
          .filter((link) => link.post_id === row.id)
          .sort((a, b) => a.sort_order - b.sort_order)
          .map((link) => link.author_id),
      },
      error: null,
    };
  }
  return { from, rpc, state, directWrites, rpcCalls };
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
    // Neither refused save left a post behind (#909).
    expect(client.state.publishing_posts).toHaveLength(1);
  });

  it("PATCH publishes, then draft clears published_at", async () => {
    const client = makeClient({ publishing_posts: [{ ...seedPost }] });
    auth(client);
    let body = await (await patchPost(
      req({ status: "published", expectedUpdatedAt: seedPost.updated_at }),
      params({ postId: "p1" }))).json();
    expect(body.message).toMatch(/as published/);
    // New stamp returned; the consumed version is never reusable.
    expect(body.updatedAt).toBeTruthy();
    expect(body.updatedAt).not.toBe(seedPost.updated_at);
    expect(client.state.publishing_posts[0].published_at).toBeTruthy();
    await patchPost(
      req({ status: "draft", expectedUpdatedAt: body.updatedAt }),
      params({ postId: "p1" }));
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

// #909 fix-forward: post + tag/author assignments commit atomically.
// The old sequence inserted/updated the post, synced tags, then
// authors, deleting links before re-inserting -- every case below
// left a public post or partial changes behind on a 400/500.
describe("atomic post save (#909)", () => {
  const seedTag2 = { owner_id: OWNER, id: "t2", name: "News", slug: "news", color: null };
  const seedAuthor2 = {
    owner_id: OWNER, id: "a2", display_name: "Brandy Morgan", slug: "brandy-morgan",
  };
  const seeded = (options) => makeClient({
    publishing_posts: [{ ...seedPost }],
    publishing_tags: [{ ...seedTag }, { ...seedTag2 }],
    publishing_authors: [{ ...seedAuthor }, { ...seedAuthor2 }],
    publishing_post_tags: [
      { owner_id: OWNER, id: "l1", post_id: "p1", tag_id: "t1" }],
    publishing_post_authors: [
      { owner_id: OWNER, id: "l2", post_id: "p1", author_id: "a1", sort_order: 0 }],
  }, options);

  it("unknown author after valid tags: 400 and no public post exists", async () => {
    const client = makeClient({
      publishing_tags: [{ ...seedTag }], publishing_authors: [{ ...seedAuthor }],
    });
    auth(client);
    const response = await postPost(req({
      title: "Launch", status: "published", visibility: "public",
      tagIds: ["t1"], authorIds: ["a1", "nope"],
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/authors was not found/);
    expect(client.state.publishing_posts).toHaveLength(0);
    expect(client.state.publishing_post_tags).toHaveLength(0);
    expect(client.state.publishing_post_authors).toHaveLength(0);
    expect(client.rpcCalls).toHaveLength(1);
    expect(client.directWrites).toEqual([]);
  });

  it("PATCH valid title/status/tags + unknown author: 400, nothing changed", async () => {
    const client = seeded();
    auth(client);
    const before = structuredClone(client.state);
    const response = await patchPost(req({
      title: "Renamed", status: "published",
      tagIds: ["t2"], authorIds: ["nope"],
      expectedUpdatedAt: seedPost.updated_at,
    }), params({ postId: "p1" }));
    expect(response.status).toBe(400);
    expect(client.state).toEqual(before);
    expect(client.directWrites).toEqual([]);
  });

  it("link insert failure rolls the whole save back (create + PATCH)", async () => {
    const createClient = makeClient({
      publishing_tags: [{ ...seedTag }], publishing_authors: [{ ...seedAuthor }],
    }, { failSaveInsert: true });
    auth(createClient);
    expect((await postPost(req({
      title: "Launch", tagIds: ["t1"], authorIds: ["a1"],
    }))).status).toBe(500);
    expect(createClient.state.publishing_posts).toHaveLength(0);
    expect(createClient.state.publishing_post_tags).toHaveLength(0);

    const patchClient = seeded({ failSaveInsert: true });
    auth(patchClient);
    const before = structuredClone(patchClient.state);
    expect((await patchPost(req({
      title: "Renamed", tagIds: ["t2"], authorIds: ["a2"],
      expectedUpdatedAt: seedPost.updated_at,
    }), params({ postId: "p1" }))).status).toBe(500);
    // Existing assignments survive the failed replacement.
    expect(patchClient.state).toEqual(before);
  });

  it("concurrent PATCHes: one whole save wins, the other is a 409", async () => {
    const client = seeded();
    auth(client);
    // Both editors opened the same version.
    const [first, second] = await Promise.all([
      patchPost(req({
        title: "First", tagIds: ["t2"], authorIds: ["a2"],
        expectedUpdatedAt: seedPost.updated_at,
      }), params({ postId: "p1" })),
      patchPost(req({
        title: "Second", tagIds: [], authorIds: [],
        expectedUpdatedAt: seedPost.updated_at,
      }), params({ postId: "p1" })),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const loser = first.status === 409 ? first : second;
    const loserBody = await loser.json();
    expect(loserBody.error).toMatch(/changed by someone else/);
    expect(loserBody.conflict).toBe(true);
    const post = client.state.publishing_posts[0];
    const tagIds = client.state.publishing_post_tags.map((link) => link.tag_id);
    const authorIds = client.state.publishing_post_authors
      .map((link) => link.author_id);
    // Final state is exactly one editor's whole save, never a mix.
    if (post.title === "First") {
      expect(tagIds).toEqual(["t2"]);
      expect(authorIds).toEqual(["a2"]);
    } else {
      expect(post.title).toBe("Second");
      expect(tagIds).toEqual([]);
      expect(authorIds).toEqual([]);
    }
    expect(client.directWrites).toEqual([]);
  });

  it("assignment-only PATCH bumps updated_at; [] clears, absent leaves", async () => {
    const client = seeded();
    auth(client);
    const cleared = await patchPost(
      req({ tagIds: [], expectedUpdatedAt: seedPost.updated_at }),
      params({ postId: "p1" }));
    expect(cleared.status).toBe(200);
    const { updatedAt } = await cleared.json();
    expect(client.state.publishing_post_tags).toHaveLength(0);
    expect(client.state.publishing_post_authors).toHaveLength(1);
    expect(client.state.publishing_posts[0].updated_at)
      .not.toBe(seedPost.updated_at);
    // Absent assignment sets leave both untouched (new version).
    expect((await patchPost(
      req({ title: "Hello", expectedUpdatedAt: updatedAt }),
      params({ postId: "p1" }))).status).toBe(200);
    expect(client.state.publishing_post_tags).toHaveLength(0);
    expect(client.state.publishing_post_authors).toHaveLength(1);
  });

  it("missing save RPC (both error families) -> 503, nothing saved", async () => {
    for (const missingRpcError of [
      { code: "PGRST202", message: "Could not find the function public.publishing_save_post in the schema cache" },
      { code: "42883", message: "function public.publishing_save_post does not exist" },
    ]) {
      const client = seeded({ missingRpcError });
      auth(client);
      const before = structuredClone(client.state);
      const create = await postPost(req({ title: "New Post" }));
      expect(create.status).toBe(503);
      expect((await create.json()).notApplied).toBe(true);
      const patch = await patchPost(
        req({ title: "Renamed", expectedUpdatedAt: seedPost.updated_at }),
        params({ postId: "p1" }));
      expect(patch.status).toBe(503);
      expect((await patch.json()).notApplied).toBe(true);
      expect(client.state).toEqual(before);
      expect(client.directWrites).toEqual([]);
    }
  });

  // #945 fix-forward: the version guard must be the EDITOR's opened
  // version, carried in the PATCH body. Before this, PATCH loaded the
  // current row on arrival and presented its fresh stamp to the RPC,
  // so a stale full form silently replaced a newer save.
  it("sequential two editors: stale full-form save is a 409, newer save intact", async () => {
    const client = seeded();
    auth(client);
    // Both editors opened v1. B saves first: content, visibility,
    // status, and both assignment sets change.
    const bSave = await patchPost(req({
      title: "B title", bodyMarkdown: "B body", status: "published",
      visibility: "members", tagIds: ["t2"], authorIds: ["a2"],
      expectedUpdatedAt: seedPost.updated_at,
    }), params({ postId: "p1" }));
    expect(bSave.status).toBe(200);
    const bBody = await bSave.json();
    expect(bBody.updatedAt).not.toBe(seedPost.updated_at);
    // A submits its v1-based full form after think time.
    const aStale = await patchPost(req({
      title: "A stale", bodyMarkdown: "A body", status: "draft",
      visibility: "paid", tagIds: ["t1"], authorIds: ["a1"],
      expectedUpdatedAt: seedPost.updated_at,
    }), params({ postId: "p1" }));
    expect(aStale.status).toBe(409);
    const aBody = await aStale.json();
    expect(aBody.error).toMatch(/changed by someone else/);
    expect(aBody.conflict).toBe(true);
    // Exactly B's whole save survives; nothing of A's landed.
    const post = client.state.publishing_posts[0];
    expect(post.title).toBe("B title");
    expect(post.body_markdown).toBe("B body");
    expect(post.status).toBe("published");
    expect(post.visibility).toBe("members");
    expect(post.updated_at).toBe(bBody.updatedAt);
    expect(client.state.publishing_post_tags.map((link) => link.tag_id))
      .toEqual(["t2"]);
    expect(client.state.publishing_post_authors.map((link) => link.author_id))
      .toEqual(["a2"]);
    // A reloads (new stamp) and can then save.
    const aReloaded = await patchPost(req({
      title: "A after reload", expectedUpdatedAt: bBody.updatedAt,
    }), params({ postId: "p1" }));
    expect(aReloaded.status).toBe(200);
    expect(client.state.publishing_posts[0].title).toBe("A after reload");
    expect(client.directWrites).toEqual([]);
  });

  it("missing/invalid editor version fails closed: 409, no RPC, no change", async () => {
    for (const body of [
      { title: "Renamed" },
      { title: "Renamed", expectedUpdatedAt: null },
      { title: "Renamed", expectedUpdatedAt: "" },
      { title: "Renamed", expectedUpdatedAt: 12345 },
      { title: "Renamed", expectedUpdatedAt: "not-a-date" },
    ]) {
      const client = seeded();
      auth(client);
      const before = structuredClone(client.state);
      const response = await patchPost(req(body), params({ postId: "p1" }));
      expect(response.status).toBe(409);
      const responseBody = await response.json();
      expect(responseBody.error).toMatch(/version stamp/);
      expect(responseBody.conflict).toBe(true);
      expect(client.state).toEqual(before);
      expect(client.rpcCalls).toHaveLength(0);
      expect(client.directWrites).toEqual([]);
    }
  });

  it("editor version passes verbatim (microseconds), never as a column", async () => {
    const version = "2026-12-26T00:00:00.123456+00:00";
    const client = makeClient({
      publishing_posts: [{ ...seedPost, updated_at: version }],
    });
    auth(client);
    const response = await patchPost(req({
      title: "Renamed", expectedUpdatedAt: version,
    }), params({ postId: "p1" }));
    expect(response.status).toBe(200);
    expect(client.rpcCalls).toHaveLength(1);
    const [, rpcParams] = client.rpcCalls[0];
    expect(rpcParams.p_expected_updated_at).toBe(version);
    expect(rpcParams.p_columns).not.toHaveProperty("expectedUpdatedAt");
    expect(rpcParams.p_columns).not.toHaveProperty("expected_updated_at");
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
