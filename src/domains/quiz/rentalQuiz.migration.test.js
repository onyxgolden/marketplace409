// FORGE Rental quiz slice 1 -- lead RPC proof against real PostgreSQL
// (PGlite). Applies the SHIPPED CRM contacts + tags migrations and the
// quiz migrations from disk (20261226230000 + the #918 append-only
// fix-forward 20261228180000), then proves: service_role submit
// creates a prospect contact tagged rental-quiz, repeat email reuses
// it WITHOUT replacing its notes (append-only intake events instead),
// the hardcoded 5/hr rate limit trips, invalid email raises, anon has
// NO direct CRM table access, and -- #918 negative controls -- a
// DIRECT anon/authenticated RPC call is refused by Postgres
// (service_role-only grant), so caller-chosen owner_id/limits cannot
// bypass the route, and a resubmission cannot overwrite owner notes.
// Only workspace/rental prereqs stubbed. True simultaneous-session
// racing (distinct IP hashes, same email / tag creation) cannot run
// on PGlite's single connection; it is proven against a real
// multi-session PostgreSQL cluster in the fix-forward evidence, and
// the email advisory lock + atomic tag upsert are asserted in the
// shipped SQL here.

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
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", name), "utf8");
}

let db;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
  await db.exec(migrationSql("20261225120000_forge_crm_tags_import_linkage.sql"));
  await db.exec(migrationSql("20261226230000_forge_rental_quiz_lead.sql"));
  await db.exec(migrationSql("20261228180000_forge_rental_quiz_append_only.sql"));
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function submitAsService({ email = "landlord@example.com", note = "quiz note", ip = "hash-1", owner = OWNER } = {}) {
  await db.exec("set role service_role;");
  try {
    const { rows } = await db.query(
      "select public.rental_quiz_submit($1, $2, $3, $4) as result",
      [owner, email, note, ip],
    );
    return rows[0].result;
  } finally {
    await db.exec("reset role;");
  }
}

describe("rental_quiz_submit (service_role only, real Postgres)", () => {
  it60("creates a prospect contact tagged rental-quiz with the note", async () => {
    const result = await submitAsService();
    expect(result).toEqual({ rate_limited: false, created: true });
    const { rows } = await db.query(
      `select c.email, c.relationship, c.notes, t.name as tag
       from crm_contacts c
       join crm_tag_links l on l.owner_id = c.owner_id and l.contact_id = c.id
       join crm_tags t on t.owner_id = l.owner_id and t.id = l.tag_id
       where c.owner_id = $1`,
      [OWNER],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe("landlord@example.com");
    expect(rows[0].relationship).toBe("prospect");
    expect(rows[0].tag).toBe("rental-quiz");
    expect(rows[0].notes).toBe("quiz note");
  });

  it60("repeat email reuses the lead, appends an intake event, never replaces notes (#918 fix-forward)", async () => {
    await submitAsService({ note: "first answers + UTM" });
    // Owner edits the CRM note after the first submission.
    await db.query(
      "update crm_contacts set notes = 'OWNER NOTE: called, qualified' where owner_id = $1",
      [OWNER],
    );
    // A stranger who knows the lead's email resubmits from another IP.
    const second = await submitAsService({ note: "attacker replacement", ip: "hash-2" });
    expect(second).toEqual({ rate_limited: false, created: false });
    const { rows } = await db.query(
      "select notes from crm_contacts where owner_id = $1", [OWNER],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].notes).toBe("OWNER NOTE: called, qualified");
    // Both submissions survive as separate untrusted intake events.
    const { rows: events } = await db.query(
      "select note, ip_hash from rental_quiz_intake_events where owner_id = $1 order by created_at, note",
      [OWNER],
    );
    expect(events.map((e) => e.note)).toEqual([
      "first answers + UTM", "attacker replacement",
    ]);
    expect(events.map((e) => e.ip_hash).sort()).toEqual(["hash-1", "hash-2"]);
  });

  it60("distinct IP hashes, same email: one contact, two events; different emails share one tag", async () => {
    const a = await submitAsService({ email: "same@example.com", ip: "ip-a" });
    const b = await submitAsService({ email: "SAME@example.com", ip: "ip-b" });
    const c = await submitAsService({ email: "other@example.com", ip: "ip-c" });
    expect([a.created, b.created, c.created]).toEqual([true, false, true]);
    const { rows: contacts } = await db.query(
      "select email from crm_contacts where owner_id = $1 order by email", [OWNER],
    );
    expect(contacts.map((r) => r.email)).toEqual([
      "other@example.com", "same@example.com",
    ]);
    const { rows: tags } = await db.query(
      "select count(*)::int as n from crm_tags where owner_id = $1 and lower(trim(name)) = 'rental-quiz'",
      [OWNER],
    );
    expect(tags[0].n).toBe(1);
    const { rows: events } = await db.query(
      "select count(*)::int as n from rental_quiz_intake_events where owner_id = $1",
      [OWNER],
    );
    expect(events[0].n).toBe(3);
  });

  it60("shipped SQL serializes per owner+email and upserts the tag atomically", async () => {
    const sql = migrationSql("20261228180000_forge_rental_quiz_append_only.sql");
    expect(sql).toContain("p_owner_id || ':email:' || v_email");
    expect(sql).toContain("on conflict (owner_id, lower(trim(name))) do nothing");
    expect(sql).not.toMatch(/update\s+crm_contacts\s+set\s+notes/i);
  });

  it60("hardcoded rate limit trips at 5/hr per IP hash, writes no lead (negative control)", async () => {
    for (const name of ["a", "b", "c", "d", "e"]) {
      const r = await submitAsService({ email: `${name}@example.com` });
      expect(r.rate_limited).toBe(false);
    }
    const sixth = await submitAsService({ email: "f@example.com" });
    expect(sixth).toEqual({ rate_limited: true, created: false });
    const { rows } = await db.query(
      "select email from crm_contacts where owner_id = $1 order by email", [OWNER],
    );
    expect(rows.map((r) => r.email)).toEqual([
      "a@example.com", "b@example.com", "c@example.com",
      "d@example.com", "e@example.com",
    ]);
    // A different IP hash is a different bucket.
    const other = await submitAsService({ email: "f@example.com", ip: "hash-2" });
    expect(other.rate_limited).toBe(false);
  });

  it60("direct anon/authenticated RPC call refused, nothing stored (#918 negative control)", async () => {
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role};`);
      try {
        await expect(db.query(
          "select public.rental_quiz_submit($1, $2, $3, $4) as result",
          ["attacker-chosen-owner", "evil@example.com", "spam", "hash-x"],
        )).rejects.toThrow(/permission denied/i);
      } finally {
        await db.exec("reset role;");
      }
    }
    const { rows } = await db.query("select count(*)::int as n from crm_contacts");
    expect(rows[0].n).toBe(0);
  });

  it60("invalid email raises inside the RPC, nothing stored", async () => {
    await expect(submitAsService({ email: "not-an-email" })).rejects.toThrow();
    const { rows } = await db.query("select count(*)::int as n from crm_contacts");
    expect(rows[0].n).toBe(0);
  });

  it60("anon has no direct CRM or attempts table access", async () => {
    await db.exec("set role anon;");
    try {
      await expect(db.query("select * from crm_contacts")).rejects.toThrow();
      await expect(db.query("select * from crm_tags")).rejects.toThrow();
      await expect(db.query("select * from rental_quiz_attempts")).rejects.toThrow();
      await expect(db.query("select * from rental_quiz_intake_events")).rejects.toThrow();
      await expect(db.query(
        "insert into crm_contacts (owner_id, id, first_name) values ($1, 'x', 'X')",
        [OWNER],
      )).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });
});
