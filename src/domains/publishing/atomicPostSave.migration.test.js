// FORGE Publishing fix-forward #909 -- atomic post + tag/author save
// proof against real PostgreSQL (PGlite).
//
// NEGATIVE CONTROL (pre-fix, slice 1 only): the shipped route sequence
// -- insert post, sync tags (delete + insert), sync authors -- leaves
// a public/published post behind when the author id is unknown (the
// 400 arrives after the post exists), and a failed author insert
// after the link delete loses the existing assignments while the
// title/tag changes stay. That is the ChatGPT Dec 28 P1, reproduced
// statement-for-statement as the authenticated workspace owner.
//
// FIXED (20261228160000): publishing_save_post validates the complete
// request (columns, merged status pairing, every tag/author id
// owner-scoped, locked FOR SHARE) before any mutation, then commits
// post + both link sets in one transaction. PATCH locks the post row
// and requires the loaded updated_at version, so concurrent saves
// cannot interleave or silently overwrite. Authenticated direct
// INSERT/UPDATE on posts and any direct link write are revoked; the
// RPC is the only post/assignment write path (post DELETE stays).
// Only has_workspace_access/auth.* prerequisites stubbed.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const FIX = "20261228160000_forge_publishing_atomic_post_save.sql";
const P1_UPDATED = "2026-12-26T00:00:00.000Z";

function migrationSql(name) {
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", name), "utf8");
}

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create table auth.users (
    id uuid primary key, email text, email_confirmed_at timestamptz
  );
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create or replace function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('app.test_jwt', true), ''), '{}')::jsonb
  $$;
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text;
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
`;

async function seed(db, { fixed }) {
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
  if (fixed) await db.exec(migrationSql(FIX));
  await db.exec(`
    insert into publishing_tags (owner_id, id, name, slug) values
      ('${OWNER}', 't1', 'Tips', 'tips'),
      ('${OWNER}', 't2', 'News', 'news'),
      ('${OTHER}', 't-other', 'Theirs', 'theirs');
    insert into publishing_authors (owner_id, id, display_name, slug) values
      ('${OWNER}', 'a1', 'Jason Morgan', 'jason-morgan'),
      ('${OWNER}', 'a2', 'Brandy Morgan', 'brandy-morgan'),
      ('${OTHER}', 'a-other', 'Other Author', 'other-author');
    insert into publishing_posts
      (owner_id, id, kind, title, slug, body_markdown, status,
       visibility, published_at, created_at, updated_at) values
      ('${OWNER}', 'p1', 'post', 'Hello', 'hello', 'body', 'draft',
       'public', null, '${P1_UPDATED}', '${P1_UPDATED}');
    insert into publishing_post_tags (owner_id, id, post_id, tag_id) values
      ('${OWNER}', 'l1', 'p1', 't1');
    insert into publishing_post_authors
      (owner_id, id, post_id, author_id, sort_order) values
      ('${OWNER}', 'l2', 'p1', 'a1', 0);
  `);
}

async function asRole(db, role, sql, uid = null, params = []) {
  await db.exec(uid
    ? `set app.test_uid = '${uid}'; set role ${role};`
    : `reset app.test_uid; set role ${role};`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("reset role; reset app.test_uid;");
  }
}

const asOwner = (db, sql, params) =>
  asRole(db, "authenticated", sql, OWNER, params);

// One publishing_save_post call exactly as the route makes it.
async function save(db, {
  ownerId = OWNER, postId, create, expectedUpdatedAt = null,
  columns, tagIds = null, authorIds = null, uid = OWNER,
}) {
  const { rows } = await asRole(db, "authenticated",
    `select public.publishing_save_post(
       $1, $2, $3, $4::timestamptz, $5::jsonb, $6::text[], $7::text[]
     ) as result`,
    uid,
    [ownerId, postId, create, expectedUpdatedAt,
      JSON.stringify(columns), tagIds, authorIds]);
  return rows[0].result;
}

async function postState(db, postId = "p1") {
  const post = await db.query(
    `select title, slug, status, visibility, published_at, updated_at
       from publishing_posts where owner_id = $1 and id = $2`,
    [OWNER, postId]);
  const tags = await db.query(
    `select tag_id from publishing_post_tags
      where owner_id = $1 and post_id = $2 order by tag_id`,
    [OWNER, postId]);
  const authors = await db.query(
    `select author_id, sort_order from publishing_post_authors
      where owner_id = $1 and post_id = $2 order by sort_order`,
    [OWNER, postId]);
  return {
    post: post.rows[0] || null,
    tagIds: tags.rows.map((row) => row.tag_id),
    authorIds: authors.rows.map((row) => row.author_id),
  };
}

describe("negative control: pre-fix sequential save partial-writes (the #909 P1)", () => {
  let db;
  beforeEach(async () => { db = new PGlite(); await seed(db, { fixed: false }); }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("unknown author 400s after the public post + tag link already exist", async () => {
    // Old POST order: insert post, sync tags, then validate authors.
    await asOwner(db, `
      insert into publishing_posts
        (owner_id, id, kind, title, slug, body_markdown, status,
         visibility, published_at)
      values ('${OWNER}', 'p-public', 'post', 'Launch', 'launch', 'x',
              'published', 'public', now())`);
    await asOwner(db, `
      insert into publishing_post_tags (owner_id, id, post_id, tag_id)
      values ('${OWNER}', 'lx', 'p-public', 't1')`);
    const known = await asOwner(db,
      "select id from publishing_authors where owner_id = $1 and id = 'nope'",
      [OWNER]);
    expect(known.rows).toHaveLength(0); // route returns 400 here...
    const state = await postState(db, "p-public");
    expect(state.post.status).toBe("published"); // ...but the post exists
    expect(state.tagIds).toEqual(["t1"]);
  });

  it60("failed author insert after link delete loses assignments, keeps edits", async () => {
    // Old PATCH order: update columns, replace tags, delete authors,
    // then the author insert fails.
    await asOwner(db,
      "update publishing_posts set title = 'Renamed' where id = 'p1'");
    await asOwner(db,
      "delete from publishing_post_tags where post_id = 'p1'");
    await asOwner(db, `
      insert into publishing_post_tags (owner_id, id, post_id, tag_id)
      values ('${OWNER}', 'lx', 'p1', 't2')`);
    await asOwner(db,
      "delete from publishing_post_authors where post_id = 'p1'");
    await expect(asOwner(db, `
      insert into publishing_post_authors
        (owner_id, id, post_id, author_id, sort_order)
      values ('${OWNER}', 'ly', 'p1', 'nope', 0)`))
      .rejects.toThrow(/foreign key/);
    const state = await postState(db);
    expect(state.post.title).toBe("Renamed");
    expect(state.tagIds).toEqual(["t2"]);
    expect(state.authorIds).toEqual([]); // a1 assignment lost
  });
});

describe("fixed: publishing_save_post is atomic and version-guarded", () => {
  let db;
  beforeEach(async () => { db = new PGlite(); await seed(db, { fixed: true }); }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("create commits post + both link sets, author order preserved", async () => {
    const result = await save(db, {
      postId: "p-new", create: true,
      columns: {
        kind: "post", title: "Launch", slug: "launch",
        body_markdown: "# Hi", status: "published",
        visibility: "public", published_at: "2026-12-28T00:00:00Z",
        excerpt: null,
      },
      tagIds: ["t1", "t2"], authorIds: ["a2", "a1"],
    });
    expect(result).toMatchObject({
      id: "p-new", title: "Launch", status: "published",
      tag_ids: ["t1", "t2"], author_ids: ["a2", "a1"],
    });
    const state = await postState(db, "p-new");
    expect(state.tagIds).toEqual(["t1", "t2"]);
    expect(state.authorIds).toEqual(["a2", "a1"]);
  });

  it60("unknown author after valid tags: refused, no post, no links", async () => {
    await expect(save(db, {
      postId: "p-public", create: true,
      columns: {
        kind: "post", title: "Launch", slug: "launch",
        body_markdown: "x", status: "published", visibility: "public",
        published_at: "2026-12-28T00:00:00Z",
      },
      tagIds: ["t1"], authorIds: ["a1", "nope"],
    })).rejects.toThrow(/PUB_INVALID: One of those authors was not found/);
    const state = await postState(db, "p-public");
    expect(state.post).toBeNull();
    expect(state.tagIds).toEqual([]);
    expect(state.authorIds).toEqual([]);
  });

  it60("PATCH with unknown author changes nothing at all", async () => {
    const before = await postState(db);
    await expect(save(db, {
      postId: "p1", create: false, expectedUpdatedAt: P1_UPDATED,
      columns: {
        title: "Renamed", status: "published",
        published_at: "2026-12-28T00:00:00Z",
      },
      tagIds: ["t2"], authorIds: ["nope"],
    })).rejects.toThrow(/PUB_INVALID: One of those authors was not found/);
    expect(await postState(db)).toEqual(before);
  });

  it60("other-owner tag/author ids are not found, never linked", async () => {
    for (const [tagIds, authorIds, label] of [
      [["t-other"], ["a1"], "tags"],
      [["t1"], ["a-other"], "authors"],
    ]) {
      await expect(save(db, {
        postId: "p-x", create: true,
        columns: { title: "X", slug: "x", status: "draft" },
        tagIds, authorIds,
      })).rejects.toThrow(new RegExp(`One of those ${label} was not found`));
    }
    expect((await postState(db, "p-x")).post).toBeNull();
  });

  it60("link insert failure rolls back create and PATCH whole", async () => {
    await db.exec(`
      create or replace function public.fail_link_insert()
      returns trigger language plpgsql as $$
      begin raise exception 'injected insert failure'; end;
      $$;
      create trigger fail_author_link_insert
        before insert on publishing_post_authors
        for each row execute function public.fail_link_insert();
    `);
    await expect(save(db, {
      postId: "p-new", create: true,
      columns: { title: "Launch", slug: "launch", status: "draft" },
      tagIds: ["t1"], authorIds: ["a1"],
    })).rejects.toThrow(/injected insert failure/);
    expect((await postState(db, "p-new")).post).toBeNull();
    expect((await postState(db, "p-new")).tagIds).toEqual([]);

    const before = await postState(db);
    await expect(save(db, {
      postId: "p1", create: false, expectedUpdatedAt: P1_UPDATED,
      columns: { title: "Renamed" }, tagIds: ["t2"], authorIds: ["a2"],
    })).rejects.toThrow(/injected insert failure/);
    expect(await postState(db)).toEqual(before);
  });

  it60("concurrent updates: stale version refused, winner's save whole", async () => {
    const winner = await save(db, {
      postId: "p1", create: false, expectedUpdatedAt: P1_UPDATED,
      columns: { title: "First" }, tagIds: ["t2"], authorIds: ["a2"],
    });
    expect(new Date(winner.updated_at).getTime())
      .toBeGreaterThan(new Date(P1_UPDATED).getTime());
    // Second editor still holds the pre-save version.
    await expect(save(db, {
      postId: "p1", create: false, expectedUpdatedAt: P1_UPDATED,
      columns: { title: "Second" }, tagIds: [], authorIds: [],
    })).rejects.toThrow(/PUB_CONFLICT: This post was changed by someone else/);
    const state = await postState(db);
    expect(state.post.title).toBe("First");
    expect(state.tagIds).toEqual(["t2"]);
    expect(state.authorIds).toEqual(["a2"]);
    // A save with no version at all is refused the same way.
    await expect(save(db, {
      postId: "p1", create: false, columns: { title: "Third" },
    })).rejects.toThrow(/PUB_CONFLICT/);
  });

  it60("null assignments leave sets, [] clears, assignment-only bumps version", async () => {
    const cleared = await save(db, {
      postId: "p1", create: false, expectedUpdatedAt: P1_UPDATED,
      columns: {}, tagIds: [], authorIds: null,
    });
    let state = await postState(db);
    expect(state.tagIds).toEqual([]);
    expect(state.authorIds).toEqual(["a1"]);
    expect(new Date(cleared.updated_at).getTime())
      .toBeGreaterThan(new Date(P1_UPDATED).getTime());
    await save(db, {
      postId: "p1", create: false,
      expectedUpdatedAt: cleared.updated_at,
      columns: { title: "Hello Again" },
    });
    state = await postState(db);
    expect(state.post.title).toBe("Hello Again");
    expect(state.authorIds).toEqual(["a1"]);
  });

  it60("complete-request validation: dup ids, unknown field, status pairing, slug clash", async () => {
    await expect(save(db, {
      postId: "p-x", create: true,
      columns: { title: "X", slug: "x", status: "draft" },
      tagIds: ["t1", "t1"], authorIds: [],
    })).rejects.toThrow(/PUB_INVALID: Tags must be a list of distinct ids/);
    await expect(save(db, {
      postId: "p-x", create: true,
      columns: { title: "X", slug: "x", status: "draft", owner_id: OTHER },
      tagIds: [], authorIds: [],
    })).rejects.toThrow(/PUB_INVALID: Unknown post field: owner_id/);
    await expect(save(db, {
      postId: "p-x", create: true,
      columns: { title: "X", slug: "x", status: "published" },
      tagIds: [], authorIds: [],
    })).rejects.toThrow(/PUB_INVALID: A draft has no publish date/);
    // Slug already used by p1: unique violation, no links left behind.
    await expect(save(db, {
      postId: "p-x", create: true,
      columns: { title: "X", slug: "hello", status: "draft" },
      tagIds: ["t1"], authorIds: ["a1"],
    })).rejects.toThrow(/duplicate key|unique/);
    expect((await postState(db, "p-x")).post).toBeNull();
    expect((await postState(db, "p-x")).tagIds).toEqual([]);
    await expect(save(db, {
      postId: "p-missing", create: false,
      expectedUpdatedAt: P1_UPDATED, columns: { title: "X" },
    })).rejects.toThrow(/PUB_NOT_FOUND: Post not found/);
  });

  it60("callable boundary: anon refused, other workspace forbidden", async () => {
    await expect(asRole(db, "anon",
      `select public.publishing_save_post(
         '${OWNER}', 'p-x', true, null, '{}'::jsonb, null, null)`))
      .rejects.toThrow(/permission denied/);
    await expect(save(db, {
      ownerId: OTHER, postId: "p-x", create: true,
      columns: { title: "X", slug: "x", status: "draft" },
    })).rejects.toThrow(/PUB_FORBIDDEN/);
    await expect(save(db, {
      postId: "p-x", create: true, uid: OTHER,
      columns: { title: "X", slug: "x", status: "draft" },
    })).rejects.toThrow(/PUB_FORBIDDEN/);
    expect((await postState(db, "p-x")).post).toBeNull();
  });

  it60("direct post/link writes revoked; owner delete still cascades links only", async () => {
    await expect(asOwner(db, `
      insert into publishing_posts (owner_id, id, title, slug)
      values ('${OWNER}', 'p-direct', 'Direct', 'direct')`))
      .rejects.toThrow(/permission denied/);
    await expect(asOwner(db,
      "update publishing_posts set title = 'Direct' where id = 'p1'"))
      .rejects.toThrow(/permission denied/);
    await expect(asOwner(db, `
      insert into publishing_post_tags (owner_id, id, post_id, tag_id)
      values ('${OWNER}', 'lx', 'p1', 't2')`))
      .rejects.toThrow(/permission denied/);
    await expect(asOwner(db,
      "delete from publishing_post_authors where post_id = 'p1'"))
      .rejects.toThrow(/permission denied/);
    const deleted = await asOwner(db,
      "delete from publishing_posts where id = 'p1' returning id");
    expect(deleted.rows).toHaveLength(1);
    const state = await postState(db);
    expect(state.post).toBeNull();
    expect(state.tagIds).toEqual([]);
    expect(state.authorIds).toEqual([]);
    const tags = await db.query(
      "select id from publishing_tags where owner_id = $1", [OWNER]);
    expect(tags.rows).toHaveLength(2);
  });
});
