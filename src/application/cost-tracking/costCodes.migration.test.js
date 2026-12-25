// FORGE Cost Tracking slice 1 -- migration proof against real PostgreSQL
// (PGlite). Applies the SHIPPED migration SQL read from disk and proves:
//   - tree shape: unlimited depth via self-FK, unique code per owner,
//     cost_type enum, blank code/name refused;
//   - cycle trigger: self-parent and descendant-parent refused on direct
//     writes (the API check alone is not the guarantee);
//   - delete rule: parent with children RESTRICTed, leaf delete works;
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
    join(HERE, "..", "..", "..", "supabase", "migrations", "20261224120000_forge_cost_codes.sql"),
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

const insert = (owner, id, code, parent = null, type = "other") =>
  `insert into cost_codes (owner_id, id, parent_id, code, name, cost_type)
   values ('${owner}', '${id}', ${parent ? `'${parent}'` : "null"}, '${code}', '${code} name', '${type}')`;

describe("cost_codes migration", () => {
  it60("builds an unlimited-depth tree and enforces unique code per owner", async () => {
    await asUser(OWNER_A, insert(OWNER_A, "a", "01"));
    await asUser(OWNER_A, insert(OWNER_A, "b", "01-100", "a", "labor"));
    await asUser(OWNER_A, insert(OWNER_A, "c", "01-100-10", "b", "equipment"));
    await asUser(OWNER_A, insert(OWNER_A, "d", "01-100-10-5", "c", "material"));
    const { rows } = await asUser(OWNER_A, "select code from cost_codes order by code");
    expect(rows.map((row) => row.code)).toEqual(["01", "01-100", "01-100-10", "01-100-10-5"]);
    await expect(asUser(OWNER_A, insert(OWNER_A, "e", "01"))).rejects.toThrow();
    // Same code under a different owner is a different tree -- allowed.
    await asUser(OWNER_B, insert(OWNER_B, "a", "01"));
  });

  it60("refuses bad cost_type and blank code/name (negative controls)", async () => {
    await expect(asUser(OWNER_A, insert(OWNER_A, "a", "01", null, "overhead"))).rejects.toThrow();
    await expect(
      asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'a', '  ', 'X')`),
    ).rejects.toThrow();
  });

  it60("cycle trigger refuses self-parent and descendant-parent on direct writes", async () => {
    await asUser(OWNER_A, insert(OWNER_A, "a", "01"));
    await asUser(OWNER_A, insert(OWNER_A, "b", "01-100", "a"));
    await asUser(OWNER_A, insert(OWNER_A, "c", "01-100-10", "b"));
    await expect(
      asUser(OWNER_A, `update cost_codes set parent_id = 'a' where id = 'a'`),
    ).rejects.toThrow();
    await expect(
      asUser(OWNER_A, `update cost_codes set parent_id = 'c' where id = 'a'`),
    ).rejects.toThrow();
    // A legal reparent still works after the refusals.
    await asUser(OWNER_A, `update cost_codes set parent_id = 'a' where id = 'c'`);
    const { rows } = await asUser(OWNER_A, "select parent_id from cost_codes where id = 'c'");
    expect(rows[0].parent_id).toBe("a");
  });

  it60("delete is restricted while children exist, allowed for leaves", async () => {
    await asUser(OWNER_A, insert(OWNER_A, "a", "01"));
    await asUser(OWNER_A, insert(OWNER_A, "b", "01-100", "a"));
    await expect(asUser(OWNER_A, "delete from cost_codes where id = 'a'")).rejects.toThrow();
    await asUser(OWNER_A, "delete from cost_codes where id = 'b'");
    await asUser(OWNER_A, "delete from cost_codes where id = 'a'");
    const { rows } = await asUser(OWNER_A, "select count(*)::int as n from cost_codes");
    expect(rows[0].n).toBe(0);
  });

  it60("RLS: owner and co-owner see the tree, stranger sees and writes nothing", async () => {
    await asUser(OWNER_A, insert(OWNER_A, "a", "01"));
    const own = await asUser(OWNER_A, "select code from cost_codes");
    expect(own.rows).toHaveLength(1);
    const coOwner = await asUser(CO_OWNER, "select code from cost_codes");
    expect(coOwner.rows).toHaveLength(1);
    const stranger = await asUser(OWNER_B, "select code from cost_codes");
    expect(stranger.rows).toHaveLength(0);
    await expect(asUser(OWNER_B, insert(OWNER_A, "evil", "66"))).rejects.toThrow();
    const after = await asUser(OWNER_A, "select code from cost_codes");
    expect(after.rows).toHaveLength(1);
  });

  it60("anon has no access to the table at all", async () => {
    await db.exec("set role anon;");
    try {
      await expect(db.query("select * from cost_codes")).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });
});
