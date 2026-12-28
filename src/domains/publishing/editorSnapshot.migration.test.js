// FORGE Publishing fix-forward #953 -- coherent editor snapshot
// proof against real PostgreSQL (PGlite).
//
// NEGATIVE CONTROL (pre-fix GET): three separate SELECTs --
// publishing_post_tags, publishing_post_authors, then
// publishing_posts -- each take their own READ COMMITTED snapshot.
// An assignment-only save (publishing_save_post, #909/#945) landing
// between the link reads and the post read assembles fresh version
// v2 + stale v1 assignment ids, and a title-only save carrying that
// form passes the version guard and replaces the newer links.
//
// FIXED (20261228245000): publishing_list_posts returns every post
// row (all editor fields, updated_at included) with its complete
// tag_ids/author_ids sets from ONE SQL statement -- one snapshot.
// The same assignment-only save is wholly before it (v2 + new links)
// or wholly after it (v1 + old links, PATCH then conflicts). The
// single jsonb result has no row cap: >1000 assignments come back
// whole. Only has_workspace_access/auth.* prerequisites stubbed.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SAVE_FIX = "20261228160000_forge_publishing_atomic_post_save.sql";
const SNAPSHOT_FIX = "20261228245000_forge_publishing_editor_snapshot.sql";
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

async function seed(db, { snapshot }) {
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
  await db.exec(migrationSql(SAVE_FIX));
  if (snapshot) await db.exec(migrationSql(SNAPSHOT_FIX));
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
      (owner_id, id, kind, title, slug, body_markdown, excerpt, status,
       visibility, published_at, created_at, updated_at) values
      ('${OWNER}', 'p1', 'post', 'Hello', 'hello', 'body', 'hi there',
       'draft', 'public', null, '${P1_UPDATED}', '${P1_UPDATED}'),
      ('${OWNER}', 'p-bare', 'page', 'Bare', 'bare', '', null,
       'draft', 'public', null,
       '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z'),
      ('${OTHER}', 'p-other', 'post', 'Theirs', 'theirs', 'x', null,
       'draft', 'public', null, '${P1_UPDATED}', '${P1_UPDATED}');
    insert into publishing_post_tags (owner_id, id, post_id, tag_id) values
      ('${OWNER}', 'l1', 'p1', 't1'),
      ('${OTHER}', 'l-other', 'p-other', 't-other');
    insert into publishing_post_authors
      (owner_id, id, post_id, author_id, sort_order) values
      ('${OWNER}', 'l2', 'p1', 'a1', 0),
      ('${OTHER}', 'l2-other', 'p-other', 'a-other', 0);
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

// Editor B's assignment-only save, exactly as the PATCH route calls it.
async function bAssignmentSave(db) {
  const { rows } = await asOwner(db,
    `select public.publishing_save_post(
       $1, 'p1', false, $2::timestamptz, '{}'::jsonb,
       array['t2'], array['a2']) as result`,
    [OWNER, P1_UPDATED]);
  return rows[0].result.updated_at;
}

async function listPosts(db, ownerId = OWNER, uid = OWNER) {
  const { rows } = await asRole(db, "authenticated",
    "select public.publishing_list_posts($1) as result", uid, [ownerId]);
  return rows[0].result;
}

async function linkIds(db) {
  const tags = await db.query(
    `select tag_id from publishing_post_tags
      where owner_id = $1 and post_id = 'p1' order by tag_id`, [OWNER]);
  const authors = await db.query(
    `select author_id from publishing_post_authors
      where owner_id = $1 and post_id = 'p1' order by sort_order`, [OWNER]);
  return {
    tagIds: tags.rows.map((row) => row.tag_id),
    authorIds: authors.rows.map((row) => row.author_id),
  };
}

describe("negative control: separate SELECTs assemble v2 + stale links (the #953 P1)", () => {
  let db;
  beforeEach(async () => { db = new PGlite(); await seed(db, { snapshot: false }); }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("assignment-only save between link reads and post read overwrites B", async () => {
    // The old GET, statement for statement (verdict interleaving):
    // link SELECTs read v1 sets first...
    const tagLinks = await asOwner(db,
      `select tag_id from publishing_post_tags
        where owner_id = $1 and post_id = 'p1'`, [OWNER]);
    const authorLinks = await asOwner(db,
      `select author_id from publishing_post_authors
        where owner_id = $1 and post_id = 'p1' order by sort_order`, [OWNER]);
    // ...B commits an assignment-only save, bumping the version...
    const v2 = await bAssignmentSave(db);
    expect(new Date(v2).getTime()).toBeGreaterThan(new Date(P1_UPDATED).getTime());
    expect(await linkIds(db)).toEqual({ tagIds: ["t2"], authorIds: ["a2"] });
    // ...then the post SELECT reads v2. JS assembled this form.
    const postRows = await asOwner(db,
      `select * from publishing_posts where owner_id = $1 and id = 'p1'`,
      [OWNER]);
    const assembled = {
      updated_at: postRows.rows[0].updated_at,
      tag_ids: tagLinks.rows.map((row) => row.tag_id),
      author_ids: authorLinks.rows.map((row) => row.author_id),
    };
    expect(new Date(assembled.updated_at).getTime())
      .toBe(new Date(v2).getTime());
    expect(assembled.tag_ids).toEqual(["t1"]); // stale, blessed by v2
    expect(assembled.author_ids).toEqual(["a1"]);
    // A edits only the title; the version guard accepts and B's
    // newer links are replaced with the stale sets.
    await asOwner(db,
      `select public.publishing_save_post(
         $1, 'p1', false, $2::timestamptz,
         '{"title": "A title"}'::jsonb, $3::text[], $4::text[])`,
      [OWNER, assembled.updated_at, assembled.tag_ids, assembled.author_ids]);
    expect(await linkIds(db)).toEqual({ tagIds: ["t1"], authorIds: ["a1"] });
  });
});

describe("fixed: publishing_list_posts is one coherent snapshot", () => {
  let db;
  beforeEach(async () => { db = new PGlite(); await seed(db, { snapshot: true }); }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("row + version + both sets together; empty sets [], owner-scoped, ordered", async () => {
    const posts = await listPosts(db);
    // Other owner's post never appears; newest first.
    expect(posts.map((post) => post.id)).toEqual(["p1", "p-bare"]);
    const [p1, bare] = posts;
    expect(p1).toMatchObject({
      owner_id: OWNER, kind: "post", title: "Hello", slug: "hello",
      body_markdown: "body", excerpt: "hi there", status: "draft",
      visibility: "public", published_at: null,
      tag_ids: ["t1"], author_ids: ["a1"],
    });
    expect(new Date(p1.updated_at).getTime())
      .toBe(new Date(P1_UPDATED).getTime());
    expect(bare.tag_ids).toEqual([]);
    expect(bare.author_ids).toEqual([]);
  });

  it60("B after snapshot: coherent v1 form, save conflicts, B links intact", async () => {
    const [opened] = await listPosts(db);
    expect(opened.tag_ids).toEqual(["t1"]);
    expect(opened.author_ids).toEqual(["a1"]);
    const v2 = await bAssignmentSave(db);
    expect(new Date(opened.updated_at).getTime())
      .toBeLessThan(new Date(v2).getTime());
    // A's title-only full-form save carries the opened v1 version.
    await expect(asOwner(db,
      `select public.publishing_save_post(
         $1, 'p1', false, $2::timestamptz,
         '{"title": "A title"}'::jsonb, $3::text[], $4::text[])`,
      [OWNER, opened.updated_at, opened.tag_ids, opened.author_ids]))
      .rejects.toThrow(/PUB_CONFLICT: This post was changed by someone else/);
    expect(await linkIds(db)).toEqual({ tagIds: ["t2"], authorIds: ["a2"] });
    const title = await db.query(
      "select title from publishing_posts where owner_id = $1 and id = 'p1'",
      [OWNER]);
    expect(title.rows[0].title).toBe("Hello");
  });

  it60("B before snapshot: coherent v2 form, title save preserves B links", async () => {
    const v2 = await bAssignmentSave(db);
    const [opened] = await listPosts(db);
    expect(new Date(opened.updated_at).getTime()).toBe(new Date(v2).getTime());
    expect(opened.tag_ids).toEqual(["t2"]);
    expect(opened.author_ids).toEqual(["a2"]);
    await asOwner(db,
      `select public.publishing_save_post(
         $1, 'p1', false, $2::timestamptz,
         '{"title": "A title"}'::jsonb, $3::text[], $4::text[])`,
      [OWNER, opened.updated_at, opened.tag_ids, opened.author_ids]);
    expect(await linkIds(db)).toEqual({ tagIds: ["t2"], authorIds: ["a2"] });
  });

  it60("assignment sets complete past 1000, author order preserved", async () => {
    // Direct inserts as the table owner (test setup only): 1005 tags
    // and 1005 authors on p1, authors in reverse id order. A capped
    // read (PostgREST's default 1000) would silently drop the tail
    // and the next full-form save would delete those links.
    await db.exec(`
      insert into publishing_tags (owner_id, id, name, slug)
      select '${OWNER}', 'bulk-t' || n, 'Bulk ' || n, 'bulk-t' || n
        from generate_series(1, 1005) as n;
      insert into publishing_authors (owner_id, id, display_name, slug)
      select '${OWNER}', 'bulk-a' || n, 'Bulk ' || n, 'bulk-a' || n
        from generate_series(1, 1005) as n;
      insert into publishing_post_tags (owner_id, id, post_id, tag_id)
      select '${OWNER}', 'bulk-lt' || n, 'p1', 'bulk-t' || n
        from generate_series(1, 1005) as n;
      insert into publishing_post_authors
        (owner_id, id, post_id, author_id, sort_order)
      select '${OWNER}', 'bulk-la' || n, 'p1', 'bulk-a' || n, 1006 - n
        from generate_series(1, 1005) as n;
    `);
    const [p1] = await listPosts(db);
    expect(p1.tag_ids).toHaveLength(1006); // t1 + 1005 bulk
    expect(p1.tag_ids).toContain("bulk-t1005");
    expect(p1.author_ids).toHaveLength(1006); // a1 + 1005 bulk
    // sort_order wins: a1 (0), then bulk-a1005 (1) ... bulk-a1 (1005).
    expect(p1.author_ids[0]).toBe("a1");
    expect(p1.author_ids[1]).toBe("bulk-a1005");
    expect(p1.author_ids[1005]).toBe("bulk-a1");
  });

  it60("callable boundary: anon refused, other workspace forbidden", async () => {
    await expect(asRole(db, "anon",
      `select public.publishing_list_posts('${OWNER}')`))
      .rejects.toThrow(/permission denied/);
    await expect(listPosts(db, OTHER, OWNER)).rejects.toThrow(/PUB_FORBIDDEN/);
    await expect(listPosts(db, OWNER, OTHER)).rejects.toThrow(/PUB_FORBIDDEN/);
    await expect(listPosts(db, "", OWNER)).rejects.toThrow(/PUB_FORBIDDEN/);
  });
});
