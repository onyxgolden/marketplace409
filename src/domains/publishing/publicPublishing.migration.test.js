// FORGE Publishing slice 2 -- public read path proof against real
// PostgreSQL (PGlite). Applies the SHIPPED slice 1 + slice 2 migration
// SQL from disk and proves the anon bundle cannot leak: draft, scheduled
// (future and past), future-dated published, members, paid, and
// other-owner posts are absent; author email/user_id and owner_id never
// appear; tags/authors only via a public post; anon still has no direct
// table access. Only has_workspace_access/auth.uid prerequisites stubbed
// (mirroring production), same as the Cost migration suites.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text;
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
`;

function migrationSql(name) {
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", name), "utf8");
}

let db;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
  await db.exec(migrationSql("20261226190000_forge_publishing_public_read.sql"));
  await db.exec(`
    insert into publishing_authors (owner_id, id, display_name, slug, bio, email, user_id) values
      ('${OWNER}', 'a1', 'Jason Morgan', 'jason', 'Bio', 'secret@example.com', 'user-secret'),
      ('${OWNER}', 'a2', 'Draft Only Author', 'drafty', null, 'drafty@example.com', null);
    insert into publishing_tags (owner_id, id, name, slug) values
      ('${OWNER}', 't1', 'Updates', 'updates'),
      ('${OWNER}', 't2', 'Draft Tag', 'draft-tag');
    insert into publishing_posts
      (owner_id, id, kind, title, slug, body_markdown, status, visibility, published_at) values
      ('${OWNER}', 'p-pub', 'post', 'Public Post', 'public-post', 'hello', 'published', 'public', now() - interval '1 day'),
      ('${OWNER}', 'p-page', 'page', 'About', 'about', 'about body', 'published', 'public', now() - interval '2 days'),
      ('${OWNER}', 'p-draft', 'post', 'SECRET DRAFT', 'secret-draft', 'x', 'draft', 'public', null),
      ('${OWNER}', 'p-sched', 'post', 'SECRET SCHEDULED', 'secret-scheduled', 'x', 'scheduled', 'public', now() + interval '1 day'),
      ('${OWNER}', 'p-sched-past', 'post', 'SECRET SCHED PAST', 'secret-sched-past', 'x', 'scheduled', 'public', now() - interval '1 hour'),
      ('${OWNER}', 'p-future', 'post', 'SECRET FUTURE', 'secret-future', 'x', 'published', 'public', now() + interval '1 day'),
      ('${OWNER}', 'p-members', 'post', 'SECRET MEMBERS', 'secret-members', 'x', 'published', 'members', now() - interval '1 day'),
      ('${OWNER}', 'p-paid', 'post', 'SECRET PAID', 'secret-paid', 'x', 'published', 'paid', now() - interval '1 day'),
      ('${OTHER}', 'p-other', 'post', 'OTHER OWNER', 'public-post', 'x', 'published', 'public', now() - interval '1 day');
    insert into publishing_post_tags (owner_id, id, post_id, tag_id) values
      ('${OWNER}', 'l1', 'p-pub', 't1'),
      ('${OWNER}', 'l2', 'p-draft', 't2');
    insert into publishing_post_authors (owner_id, id, post_id, author_id, sort_order) values
      ('${OWNER}', 'l3', 'p-pub', 'a1', 0),
      ('${OWNER}', 'l4', 'p-draft', 'a2', 0);
  `);
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function asAnon(sql) {
  await db.exec("set role anon;");
  try {
    return await db.query(sql);
  } finally {
    await db.exec("reset role;");
  }
}

describe("publishing_public_bundle (anon)", () => {
  it60("returns only published + public + due posts for the pinned owner", async () => {
    const { rows } = await asAnon(
      `select public.publishing_public_bundle('${OWNER}') as bundle`,
    );
    const bundle = rows[0].bundle;
    expect(bundle.posts.map((post) => post.slug).sort())
      .toEqual(["about", "public-post"]);
    const text = JSON.stringify(bundle);
    for (const secret of [
      "SECRET", "OTHER OWNER", "secret@example.com", "user-secret",
      "drafty@example.com", OWNER, OTHER, "owner_id", "email", "user_id",
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(bundle.tags.map((tag) => tag.slug)).toEqual(["updates"]);
    expect(bundle.authors.map((author) => author.slug)).toEqual(["jason"]);
    const post = bundle.posts.find((row) => row.slug === "public-post");
    expect(post.tag_ids).toEqual(["t1"]);
    expect(post.author_ids).toEqual(["a1"]);
  });

  it60("anon still has no direct table access", async () => {
    await expect(asAnon("select * from publishing_posts")).rejects.toThrow();
    await expect(asAnon("select * from publishing_authors")).rejects.toThrow();
  });

  it60("unknown owner gets an empty bundle, not an error or a leak", async () => {
    const { rows } = await asAnon(
      "select public.publishing_public_bundle('nobody') as bundle",
    );
    expect(rows[0].bundle).toEqual({ posts: [], tags: [], authors: [] });
  });
});
