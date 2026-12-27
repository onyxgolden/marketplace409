// FORGE Publishing slice 3 -- members proof against real PostgreSQL
// (PGlite). Applies the SHIPPED slice 1 + 2 + 3 migration SQL (plus the
// real CRM contacts migration the member FK points at) and proves:
//   * NEGATIVE CONTROL (written/run first): the naive widen-the-filter
//     bundle leaks the members post to anon/non-member/other-owner.
//   * The shipped publishing_member_bundle returns public+members
//     published+due ONLY to a proven member of that workspace;
//     non-member, other-workspace member, unconfirmed email,
//     unsubscribed, and suppressed members get an empty bundle; paid,
//     draft, scheduled, and future posts stay hidden even for members.
//   * Anon cannot execute the member bundle or touch member tables;
//     the public bundle still carries no members post or member data.
//   * Signup RPC is service_role-only, dedupes, and never reactivates
//     an unsubscribed/suppressed member.
//   * CRM contact FK is composite: cross-workspace link refused,
//     deleting the contact clears the link, member survives.
// Only has_workspace_access/auth.* prerequisites stubbed (mirroring
// production), same as the slice 2 suite.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const MEMBER_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NONMEMBER_UID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_MEMBER_UID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const UNCONFIRMED_UID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const UNSUB_UID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const SUPPRESSED_UID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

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

async function asRole(db, role, sql, uid = null) {
  await db.exec(uid
    ? `set app.test_uid = '${uid}'; set role ${role};`
    : `reset app.test_uid; set role ${role};`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec("reset role; reset app.test_uid;");
  }
}

describe("negative control: naive published+members filter leaks", () => {
  let db;
  beforeEach(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create table publishing_posts (
        owner_id text not null, id text not null, title text not null,
        slug text not null, status text not null, visibility text not null,
        published_at timestamptz, primary key (owner_id, id)
      );
      create table publishing_members (
        owner_id text not null, id text not null, email text not null,
        primary key (owner_id, id)
      );
      insert into publishing_posts values
        ('${OWNER}', 'p-pub', 'Public Post', 'public-post', 'published', 'public', now() - interval '1 day'),
        ('${OWNER}', 'p-mem', 'SECRET MEMBERS', 'secret-members', 'published', 'members', now() - interval '1 day'),
        ('${OWNER}', 'p-paid', 'SECRET PAID', 'secret-paid', 'published', 'paid', now() - interval '1 day');
      insert into publishing_members values
        ('${OWNER}', 'm1', 'member@example.com'),
        ('${OTHER}', 'm2', 'other-owner-member@example.com');
      -- The naive bundle: published + due + public-or-members, no identity.
      create or replace function public.naive_member_bundle(p_owner_id text)
      returns jsonb language sql stable security definer
      set search_path = public set row_security = off as $$
        select coalesce(jsonb_agg(jsonb_build_object(
          'slug', slug, 'title', title, 'visibility', visibility)
          order by published_at desc), '[]'::jsonb)
        from publishing_posts
        where owner_id = p_owner_id
          and status = 'published'
          and visibility in ('public', 'members')
          and published_at is not null
          and published_at <= now()
      $$;
      revoke all on function public.naive_member_bundle(text) from public;
      grant execute on function public.naive_member_bundle(text) to anon;
      grant execute on function public.naive_member_bundle(text) to authenticated;
    `);
  }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("anon and signed-in non-member both receive the members post", async () => {
    for (const role of ["anon", "authenticated"]) {
      const { rows } = await asRole(
        db, role, `select public.naive_member_bundle('${OWNER}') as bundle`);
      const slugs = rows[0].bundle.map((post) => post.slug);
      // THE LEAK: nobody proved membership, yet the members post is here.
      expect(slugs).toContain("secret-members");
      expect(JSON.stringify(rows[0].bundle)).toContain("SECRET MEMBERS");
    }
  });
});

describe("publishing_member_bundle (shipped slice 3)", () => {
  let db;
  beforeEach(async () => {
    db = new PGlite();
    await db.exec(PREREQ_SQL);
    await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
    await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
    await db.exec(migrationSql("20261226190000_forge_publishing_public_read.sql"));
    await db.exec(migrationSql("20261226200000_forge_publishing_members.sql"));
    await db.exec(`
      insert into auth.users (id, email, email_confirmed_at) values
        ('${MEMBER_UID}', 'Member@Example.com', now()),
        ('${NONMEMBER_UID}', 'stranger@example.com', now()),
        ('${OTHER_MEMBER_UID}', 'other@example.com', now()),
        ('${UNCONFIRMED_UID}', 'unconfirmed@example.com', null),
        ('${UNSUB_UID}', 'unsub@example.com', now()),
        ('${SUPPRESSED_UID}', 'suppressed@example.com', now());
      insert into publishing_authors (owner_id, id, display_name, slug, email) values
        ('${OWNER}', 'a1', 'Jason Morgan', 'jason', 'secret@example.com');
      insert into publishing_tags (owner_id, id, name, slug) values
        ('${OWNER}', 't1', 'Updates', 'updates'),
        ('${OWNER}', 't2', 'Members Tag', 'members-tag');
      insert into publishing_posts
        (owner_id, id, kind, title, slug, body_markdown, status, visibility, published_at) values
        ('${OWNER}', 'p-pub', 'post', 'Public Post', 'public-post', 'hello', 'published', 'public', now() - interval '1 day'),
        ('${OWNER}', 'p-mem', 'post', 'MEMBERS POST', 'members-post', 'members body', 'published', 'members', now() - interval '1 day'),
        ('${OWNER}', 'p-paid', 'post', 'SECRET PAID', 'secret-paid', 'x', 'published', 'paid', now() - interval '1 day'),
        ('${OWNER}', 'p-mem-draft', 'post', 'SECRET MEMBERS DRAFT', 'secret-members-draft', 'x', 'draft', 'members', null),
        ('${OWNER}', 'p-mem-future', 'post', 'SECRET MEMBERS FUTURE', 'secret-members-future', 'x', 'published', 'members', now() + interval '1 day'),
        ('${OWNER}', 'p-mem-sched', 'post', 'SECRET MEMBERS SCHED', 'secret-members-sched', 'x', 'scheduled', 'members', now() - interval '1 hour'),
        ('${OTHER}', 'p-other-mem', 'post', 'OTHER MEMBERS', 'members-post', 'x', 'published', 'members', now() - interval '1 day');
      insert into publishing_post_tags (owner_id, id, post_id, tag_id) values
        ('${OWNER}', 'l1', 'p-pub', 't1'),
        ('${OWNER}', 'l2', 'p-mem', 't2');
      insert into publishing_post_authors (owner_id, id, post_id, author_id, sort_order) values
        ('${OWNER}', 'l3', 'p-mem', 'a1', 0);
      insert into crm_contacts (owner_id, id, first_name, last_name, email) values
        ('${OWNER}', 'c1', 'Member', 'Person', 'member@example.com'),
        ('${OTHER}', 'c2', 'Other', 'Person', 'other@example.com');
      insert into publishing_members
        (owner_id, id, email, name, status, source, crm_contact_id, unsubscribed_at, suppressed_at, suppression_reason) values
        ('${OWNER}', 'm1', 'member@example.com', 'Member Person', 'free', 'manual', 'c1', null, null, null),
        ('${OTHER}', 'm2', 'other@example.com', 'Other Person', 'free', 'manual', null, null, null, null),
        ('${OWNER}', 'm3', 'unconfirmed@example.com', 'Unconfirmed', 'free', 'signup', null, null, null, null),
        ('${OWNER}', 'm4', 'unsub@example.com', 'Unsub', 'free', 'manual', null, now(), null, null),
        ('${OWNER}', 'm5', 'suppressed@example.com', 'Suppressed', 'free', 'manual', null, null, now(), 'Hard bounce');
    `);
  }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  const bundleAs = async (uid, owner = OWNER) => {
    const { rows } = await asRole(db, "authenticated",
      `select public.publishing_member_bundle('${owner}') as bundle`, uid);
    return rows[0].bundle;
  };

  it60("proven member gets public+members published+due, paid/draft/future/scheduled hidden", async () => {
    const bundle = await bundleAs(MEMBER_UID);
    expect(bundle.member).toEqual({ name: "Member Person", status: "free" });
    expect(bundle.posts.map((post) => post.slug).sort())
      .toEqual(["members-post", "public-post"]);
    const text = JSON.stringify(bundle);
    for (const secret of [
      "SECRET", "OTHER MEMBERS", "secret@example.com",
      "member@example.com", "stranger@example.com", OWNER, OTHER, "owner_id",
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(bundle.tags.map((tag) => tag.slug).sort())
      .toEqual(["members-tag", "updates"]);
    expect(bundle.authors.map((author) => author.slug)).toEqual(["jason"]);
    // Identity claimed on first proven read.
    const { rows } = await db.query(
      "select auth_user_id from publishing_members where id = 'm1'");
    expect(rows[0].auth_user_id).toBe(MEMBER_UID);
  });

  it60("non-member, other-workspace member, unconfirmed, unsubscribed, suppressed all denied", async () => {
    for (const uid of [
      NONMEMBER_UID, OTHER_MEMBER_UID, UNCONFIRMED_UID, UNSUB_UID, SUPPRESSED_UID,
    ]) {
      const bundle = await bundleAs(uid);
      expect(bundle).toEqual({ member: null, posts: [], tags: [], authors: [] });
    }
    // The other-workspace member IS a member -- of the other workspace.
    const otherBundle = await bundleAs(OTHER_MEMBER_UID, OTHER);
    expect(otherBundle.posts.map((post) => post.slug)).toEqual(["members-post"]);
    expect(JSON.stringify(otherBundle)).not.toContain("MEMBERS POST");
  });

  it60("anon cannot execute the member bundle or touch member tables", async () => {
    await expect(asRole(db, "anon",
      `select public.publishing_member_bundle('${OWNER}')`)).rejects.toThrow();
    await expect(asRole(db, "anon",
      "select * from publishing_members")).rejects.toThrow();
    await expect(asRole(db, "anon",
      "select * from publishing_member_import_batches")).rejects.toThrow();
    // Authenticated non-owner cannot read member rows directly either.
    const { rows } = await asRole(db, "authenticated",
      "select * from publishing_members", NONMEMBER_UID);
    expect(rows).toEqual([]);
  });

  it60("public bundle unchanged: no members post, no member data", async () => {
    const { rows } = await asRole(db, "anon",
      `select public.publishing_public_bundle('${OWNER}') as bundle`);
    expect(rows[0].bundle.posts.map((post) => post.slug)).toEqual(["public-post"]);
    const text = JSON.stringify(rows[0].bundle);
    expect(text).not.toContain("MEMBERS POST");
    expect(text).not.toContain("member@example.com");
  });

  it60("signup RPC is service_role-only, dedupes, never reactivates", async () => {
    await expect(asRole(db, "anon",
      `select public.publishing_member_signup('${OWNER}', 'new@example.com', 'New')`))
      .rejects.toThrow();
    await expect(asRole(db, "authenticated",
      `select public.publishing_member_signup('${OWNER}', 'new@example.com', 'New')`,
      NONMEMBER_UID)).rejects.toThrow();

    const signup = async (email, name = "New Person") => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_member_signup('${OWNER}', '${email}', '${name}') as result`);
      return rows[0].result;
    };
    expect(await signup("New@Example.com")).toEqual({ created: true });
    expect(await signup("new@example.com")).toEqual({ created: false });
    expect(await signup("unsub@example.com")).toEqual({ created: false });
    expect(await signup("suppressed@example.com")).toEqual({ created: false });
    const { rows } = await db.query(
      "select email, source, unsubscribed_at, suppressed_at from publishing_members order by email");
    const byEmail = Object.fromEntries(rows.map((row) => [row.email, row]));
    expect(byEmail["new@example.com"].source).toBe("signup");
    expect(byEmail["unsub@example.com"].unsubscribed_at).not.toBeNull();
    expect(byEmail["suppressed@example.com"].suppressed_at).not.toBeNull();
    await expect(signup("not-an-email")).rejects.toThrow();
  });

  it60("CRM link is a composite FK: cross-workspace refused, contact delete clears link", async () => {
    await expect(db.query(
      `insert into publishing_members (owner_id, id, email, crm_contact_id)
       values ('${OWNER}', 'm-bad', 'bad@example.com', 'c2')`,
    )).rejects.toThrow();
    await db.query(
      `delete from crm_contacts where owner_id = '${OWNER}' and id = 'c1'`);
    const { rows } = await db.query(
      "select crm_contact_id from publishing_members where id = 'm1'");
    expect(rows).toHaveLength(1);
    expect(rows[0].crm_contact_id).toBeNull();
  });

  it60("email unique per workspace; paid status refused by check", async () => {
    await expect(db.query(
      `insert into publishing_members (owner_id, id, email)
       values ('${OWNER}', 'm-dup', 'MEMBER@example.com')`,
    )).rejects.toThrow();
    await expect(db.query(
      `insert into publishing_members (owner_id, id, email, status)
       values ('${OWNER}', 'm-paid', 'paid@example.com', 'paid')`,
    )).rejects.toThrow();
    // Same email in another workspace is a different list: allowed.
    await db.query(
      `insert into publishing_members (owner_id, id, email)
       values ('${OTHER}', 'm-other', 'member@example.com')`);
  });
});
