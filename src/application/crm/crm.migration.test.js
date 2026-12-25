// FORGE CRM slice 1 -- migration proof against real PostgreSQL (PGlite).
// Applies the SHIPPED migration SQL read from disk and proves:
//   - shape: company + contact, contact optionally at a company, kind /
//     relationship enums, blank names and bad email/website refused;
//   - composite FK: a contact cannot point at another owner's company,
//     even on a direct write;
//   - delete rule: deleting a company keeps its contacts with company_id
//     null (owner_id untouched); deleting a contact removes only it;
//   - RLS: owner sees own rows, co-owner (has_workspace_access) sees the
//     shared workspace, stranger sees nothing and cannot write into it,
//     anon has no table access at all.
// Roles, auth.uid(), workspace_members, and has_workspace_access() mirror
// production (20260829000100); only those prerequisites are stubbed.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const CO_OWNER = "33333333-3333-4333-8333-333333333333";

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create table workspace_members (
    owner_id text not null,
    member_user_id uuid not null,
    status text not null,
    role text not null
  );
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text
      or exists (
        select 1 from workspace_members
        where owner_id = p_owner_id
          and member_user_id = auth.uid()
          and status = 'active'
          and role = 'co_owner'
      );
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
  insert into workspace_members values ('${OWNER_A}', '${CO_OWNER}', 'active', 'co_owner');
`;

function migrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261224230000_forge_crm_contacts_companies.sql"),
    "utf8",
  );
}

let db;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql());
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function asUser(uid, sql) {
  await db.exec(`set role authenticated; select set_config('app.test_uid', '${uid}', false);`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role; select set_config('app.test_uid', '', false);`);
  }
}

const insertCompany = (owner, id, name = "Acme CPA Group", kind = "cpa_firm") =>
  `insert into crm_companies (owner_id, id, name, kind)
   values ('${owner}', '${id}', '${name}', '${kind}')`;
const insertContact = (owner, id, companyId = null, relationship = "cpa") =>
  `insert into crm_contacts (owner_id, id, company_id, first_name, last_name, relationship)
   values ('${owner}', '${id}', ${companyId ? `'${companyId}'` : "null"}, 'Jane', 'Doe', '${relationship}')`;

describe("crm contacts/companies migration", () => {
  it60("stores companies and contacts, contact optionally at a company", async () => {
    await asUser(OWNER_A, insertCompany(OWNER_A, "co_a"));
    await asUser(OWNER_A, insertContact(OWNER_A, "ct_a", "co_a"));
    await asUser(OWNER_A, insertContact(OWNER_A, "ct_b", null, "tenant"));
    const { rows } = await asUser(OWNER_A,
      "select id, company_id from crm_contacts order by id");
    expect(rows).toEqual([
      { id: "ct_a", company_id: "co_a" },
      { id: "ct_b", company_id: null },
    ]);
    // Same company name under a different owner is a different workspace.
    await asUser(OWNER_B, insertCompany(OWNER_B, "co_a"));
  });

  it60("refuses bad kind/relationship, blank names, bad email/website (negative controls)", async () => {
    await expect(asUser(OWNER_A, insertCompany(OWNER_A, "co_a", "X", "bank"))).rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into crm_companies (owner_id, id, name) values ('${OWNER_A}', 'co_a', '  ')`))
      .rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into crm_companies (owner_id, id, name, website)
       values ('${OWNER_A}', 'co_a', 'X', 'javascript:alert(1)')`)).rejects.toThrow();
    await expect(asUser(OWNER_A, insertContact(OWNER_A, "ct_a", null, "friend"))).rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into crm_contacts (owner_id, id, first_name, email)
       values ('${OWNER_A}', 'ct_a', 'Jane', 'not-an-email')`)).rejects.toThrow();
  });

  it60("composite FK: a contact cannot point at another owner's company", async () => {
    await asUser(OWNER_B, insertCompany(OWNER_B, "co_b"));
    // OWNER_A's contact referencing OWNER_B's company id: no such
    // (owner_id, id) pair exists for A, so the FK refuses it.
    await expect(asUser(OWNER_A, insertContact(OWNER_A, "ct_a", "co_b"))).rejects.toThrow();
    const { rows } = await asUser(OWNER_A, "select count(*)::int as n from crm_contacts");
    expect(rows[0].n).toBe(0);
  });

  it60("deleting a company keeps its contacts with company_id null", async () => {
    await asUser(OWNER_A, insertCompany(OWNER_A, "co_a"));
    await asUser(OWNER_A, insertContact(OWNER_A, "ct_a", "co_a"));
    await asUser(OWNER_A, "delete from crm_companies where id = 'co_a'");
    const { rows } = await asUser(OWNER_A,
      "select owner_id, company_id from crm_contacts where id = 'ct_a'");
    expect(rows).toEqual([{ owner_id: OWNER_A, company_id: null }]);
    await asUser(OWNER_A, "delete from crm_contacts where id = 'ct_a'");
    const after = await asUser(OWNER_A, "select count(*)::int as n from crm_contacts");
    expect(after.rows[0].n).toBe(0);
  });

  it60("RLS: owner and co-owner see the CRM, stranger sees and writes nothing", async () => {
    await asUser(OWNER_A, insertCompany(OWNER_A, "co_a"));
    await asUser(OWNER_A, insertContact(OWNER_A, "ct_a", "co_a"));
    expect((await asUser(OWNER_A, "select id from crm_companies")).rows).toHaveLength(1);
    expect((await asUser(CO_OWNER, "select id from crm_contacts")).rows).toHaveLength(1);
    expect((await asUser(OWNER_B, "select id from crm_companies")).rows).toHaveLength(0);
    expect((await asUser(OWNER_B, "select id from crm_contacts")).rows).toHaveLength(0);
    await expect(asUser(OWNER_B, insertCompany(OWNER_A, "evil"))).rejects.toThrow();
    await expect(asUser(OWNER_B, insertContact(OWNER_A, "evil"))).rejects.toThrow();
    await asUser(OWNER_B, "update crm_companies set name = 'Hacked'");
    const { rows } = await asUser(OWNER_A, "select name from crm_companies");
    expect(rows[0].name).toBe("Acme CPA Group");
  });

  it60("anon has no access to either table at all", async () => {
    await db.exec("set role anon;");
    try {
      await expect(db.query("select * from crm_companies")).rejects.toThrow();
      await expect(db.query("select * from crm_contacts")).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });
});
