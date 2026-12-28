// FORGE CRM atomic record+tags (#898 fix-forward) -- proof against
// real PostgreSQL (PGlite). Applies the SHIPPED CRM contacts/companies
// + tags migrations and the atomic RPC migration from disk, then
// proves: unknown tag rolls back the record insert, a forced
// tag-link insert failure rolls back record update AND link delete,
// an FK race (tag deleted mid-save) rolls back everything, retry
// after failure lands exactly once, and anon cannot execute the RPC.
// Only workspace/rental prereqs stubbed (same shape as the quiz
// migration test).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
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
  create table rental_tenants (owner_id text, id text, primary key (owner_id, id));
  create table rental_vendors (owner_id text, id text, primary key (owner_id, id));
  create table rental_contractors (owner_id text, id text, primary key (owner_id, id));
`;

function migrationSql(name) {
  return readFileSync(join(HERE, "..", "..", "..", "..", "..", "supabase", "migrations", name), "utf8");
}

let db;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
  await db.exec(migrationSql("20261225120000_forge_crm_tags_import_linkage.sql"));
  await db.exec(migrationSql("20261228190000_forge_crm_atomic_record_tags.sql"));
  await db.query(
    `insert into crm_tags (owner_id, id, name) values
       ($1, 'tg_a', 'CPA network'), ($1, 'tg_b', 'Referral source'),
       ('someone_else', 'tg_x', 'Not yours')`,
    [OWNER],
  );
  await db.query(
    `insert into crm_contacts (owner_id, id, first_name, email, relationship)
     values ($1, 'ct_a', 'Jane', 'jane@example.com', 'cpa')`,
    [OWNER],
  );
  await db.query(
    `insert into crm_tag_links (owner_id, id, tag_id, contact_id)
     values ($1, 'tl_1', 'tg_a', 'ct_a')`,
    [OWNER],
  );
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function saveAsOwner({ kind = "contact", id, isNew, record, tagIds }) {
  await db.exec(`set app.test_uid = '${OWNER}'; set role authenticated;`);
  try {
    const { rows } = await db.query(
      "select public.crm_save_record_with_tags($1, $2, $3, $4, $5::jsonb, $6::text[]) as result",
      [OWNER, kind, id, isNew, JSON.stringify(record), tagIds],
    );
    return rows[0].result;
  } finally {
    await db.exec("reset role;");
  }
}

describe("crm_save_record_with_tags (atomic, real Postgres)", () => {
  it60("POST with unknown/other-owner tag creates nothing; retry lands once", async () => {
    await expect(saveAsOwner({
      id: "ct_new", isNew: true,
      record: { first_name: "Pat", email: "pat@example.com", relationship: "prospect" },
      tagIds: ["tg_x"],
    })).rejects.toThrow(/crm_tag_not_found/);
    const { rows } = await db.query(
      "select count(*)::int as n from crm_contacts where email = 'pat@example.com'");
    expect(rows[0].n).toBe(0);
    const saved = await saveAsOwner({
      id: "ct_new", isNew: true,
      record: { first_name: "Pat", email: "pat@example.com", relationship: "prospect" },
      tagIds: ["tg_b"],
    });
    expect(saved.first_name).toBe("Pat");
    const { rows: links } = await db.query(
      "select tag_id from crm_tag_links where contact_id = 'ct_new'");
    expect(links.map((l) => l.tag_id)).toEqual(["tg_b"]);
  });

  it60("PATCH with unknown tag leaves fields and old tag set intact", async () => {
    await expect(saveAsOwner({
      id: "ct_a", isNew: false,
      record: { first_name: "Janet" }, tagIds: ["tg_nope"],
    })).rejects.toThrow(/crm_tag_not_found/);
    const { rows } = await db.query(
      "select first_name from crm_contacts where id = 'ct_a'");
    expect(rows[0].first_name).toBe("Jane");
    const { rows: links } = await db.query(
      "select tag_id from crm_tag_links where contact_id = 'ct_a'");
    expect(links.map((l) => l.tag_id)).toEqual(["tg_a"]);
  });

  it60("forced tag-link insert failure rolls back update and link delete", async () => {
    await db.exec(`
      create or replace function public._crm_fail_link() returns trigger
      language plpgsql as $$ begin raise exception 'forced link failure'; end $$;
      create trigger _crm_fail_link before insert on crm_tag_links
        for each row execute function public._crm_fail_link();
    `);
    await expect(saveAsOwner({
      id: "ct_a", isNew: false,
      record: { first_name: "Janet" }, tagIds: ["tg_b"],
    })).rejects.toThrow(/forced link failure/);
    const { rows } = await db.query(
      "select first_name from crm_contacts where id = 'ct_a'");
    expect(rows[0].first_name).toBe("Jane");
    const { rows: links } = await db.query(
      "select tag_id from crm_tag_links where contact_id = 'ct_a'");
    expect(links.map((l) => l.tag_id)).toEqual(["tg_a"]);
  });

  it60("FK race: tag deleted mid-save rolls back record and links", async () => {
    // Simulate the race window: when the record update lands, a
    // concurrent delete removes tg_b (cascade clears its links), so
    // the replacement link insert hits the FK. Everything must roll
    // back, including the tag delete itself inside this transaction.
    await db.exec(`
      create or replace function public._crm_delete_tag() returns trigger
      language plpgsql as $$
      begin
        delete from crm_tags where owner_id = new.owner_id and id = 'tg_b';
        return new;
      end $$;
      create trigger _crm_delete_tag after update on crm_contacts
        for each row execute function public._crm_delete_tag();
    `);
    await expect(saveAsOwner({
      id: "ct_a", isNew: false,
      record: { first_name: "Janet" }, tagIds: ["tg_b"],
    })).rejects.toThrow();
    const { rows } = await db.query(
      "select first_name from crm_contacts where id = 'ct_a'");
    expect(rows[0].first_name).toBe("Jane");
    const { rows: links } = await db.query(
      "select tag_id from crm_tag_links where contact_id = 'ct_a'");
    expect(links.map((l) => l.tag_id)).toEqual(["tg_a"]);
    const { rows: tags } = await db.query(
      "select count(*)::int as n from crm_tags where id = 'tg_b'");
    expect(tags[0].n).toBe(1);
  });

  it60("company save + clear-all tags in one transaction; missing record 404s in SQL", async () => {
    const saved = await saveAsOwner({
      kind: "company", id: "co_new", isNew: true,
      record: { name: "Pat Co", kind: "other" }, tagIds: ["tg_a", "tg_a"],
    });
    expect(saved.name).toBe("Pat Co");
    const { rows: links } = await db.query(
      "select tag_id from crm_tag_links where company_id = 'co_new'");
    expect(links.map((l) => l.tag_id)).toEqual(["tg_a"]);
    await saveAsOwner({
      kind: "company", id: "co_new", isNew: false,
      record: { name: "Pat Co LLC" }, tagIds: [],
    });
    const { rows: cleared } = await db.query(
      "select count(*)::int as n from crm_tag_links where company_id = 'co_new'");
    expect(cleared[0].n).toBe(0);
    await expect(saveAsOwner({
      id: "ct_missing", isNew: false, record: {}, tagIds: [],
    })).rejects.toThrow(/crm_record_not_found/);
  });

  it60("anon cannot execute the RPC; other-owner save is RLS-refused", async () => {
    await db.exec("set role anon;");
    try {
      await expect(db.query(
        "select public.crm_save_record_with_tags($1, 'contact', 'ct_evil', true, $2::jsonb, $3::text[])",
        [OWNER, JSON.stringify({ first_name: "Evil" }), ["tg_a"]],
      )).rejects.toThrow(/permission denied/i);
    } finally {
      await db.exec("reset role;");
    }
    // Authenticated as someone else: RLS hides the owner's tags, so
    // validation refuses before any write.
    await db.exec("set app.test_uid = '99999999-9999-4999-8999-999999999999'; set role authenticated;");
    try {
      await expect(db.query(
        "select public.crm_save_record_with_tags($1, 'contact', 'ct_evil', true, $2::jsonb, $3::text[])",
        [OWNER, JSON.stringify({ first_name: "Evil" }), ["tg_a"]],
      )).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
    const { rows } = await db.query(
      "select count(*)::int as n from crm_contacts where id = 'ct_evil'");
    expect(rows[0].n).toBe(0);
  });
});
