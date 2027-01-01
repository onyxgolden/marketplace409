import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { WORKSPACES } from "@/lib/workspaces";

const sql = readFileSync(resolve(process.cwd(), "supabase/migrations/20260902000100_add_user_workspace_preferences.sql"), "utf8").toLowerCase().replace(/\s+/g, " ");
const favoriteSql = readFileSync(resolve(process.cwd(), "supabase/migrations/20261108220000_add_work_packages_favorite_workspace.sql"), "utf8").toLowerCase().replace(/\s+/g, " ");
const widenSqlRaw = readFileSync(resolve(process.cwd(), "supabase/migrations/20261228170000_widen_favorite_workspace_check.sql"), "utf8");
const baseSqlRaw = readFileSync(resolve(process.cwd(), "supabase/migrations/20260902000100_add_user_workspace_preferences.sql"), "utf8");
const workPackagesSqlRaw = readFileSync(resolve(process.cwd(), "supabase/migrations/20261108220000_add_work_packages_favorite_workspace.sql"), "utf8");

// Every id the favorite API accepts: the registry (Health joined it
// Dec 31 2026; its id was already in the DB CHECK).
const REGISTERED_FAVORITES = WORKSPACES.map((workspace) => workspace.id);
const OLD_FAVORITES = ["marketplace", "rentals", "forge", "scheduling", "dev", "health", "work-packages"];

describe("user workspace preferences migration", () => {
  it("is keyed one row per user, cascading on account deletion", () => {
    expect(sql).toContain("create table public.user_workspace_preferences");
    expect(sql).toContain("user_id uuid primary key references auth.users(id) on delete cascade");
  });

  it("only allows a favorite from the known set of top-level workspaces plus the private health shortcut", () => {
    expect(sql).toContain("favorite_workspace_id text check");
    expect(sql).toContain("'marketplace', 'rentals', 'forge', 'scheduling', 'dev', 'health'");
  });

  it("is private to the signed-in user via forced RLS, not just an application-level convention", () => {
    expect(sql).toContain("alter table public.user_workspace_preferences enable row level security");
    expect(sql).toContain("alter table public.user_workspace_preferences force row level security");
    expect(sql).toContain("using (user_id = auth.uid())");
    expect(sql).toContain("with check (user_id = auth.uid())");
  });
});

describe("user workspace preferences favorite expansion (work-packages tile)", () => {
  it("adds 'work-packages' to the favorite allowlist without dropping the existing ids", () => {
    expect(favoriteSql).toContain("drop constraint if exists user_workspace_preferences_favorite_workspace_id_check");
    expect(favoriteSql).toContain("'marketplace', 'rentals', 'forge', 'scheduling', 'dev', 'health', 'work-packages'");
  });
});

describe("favorite widening migration (20261228170000, #921/#924 fix-forward)", () => {
  it("allows exactly the registered favorites -- registry and CHECK cannot drift apart", () => {
    const checkList = widenSqlRaw.match(/check \(favorite_workspace_id in \(([^)]*)\)\)/i)?.[1] ?? "";
    const allowed = [...checkList.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(new Set(allowed)).toEqual(new Set(REGISTERED_FAVORITES));
    expect(allowed).toHaveLength(REGISTERED_FAVORITES.length);
  });

  // Real-constraint proof against PostgreSQL (PGlite): apply the shipped
  // migrations in order, reproduce the #921/#924 rejection before the
  // widening, then prove every registered favorite, the old ids, and null
  // save after it -- and an unknown id still does not.
  describe("against a real database", () => {
    let db;
    const USER_ID = "11111111-1111-4111-8111-111111111111";

    beforeEach(async () => {
      db = new PGlite();
      await db.exec(`
        create role anon nologin;
        create role authenticated nologin;
        create schema auth;
        create table auth.users (id uuid primary key);
        create or replace function auth.uid() returns uuid language sql stable as $$ select '${USER_ID}'::uuid $$;
        insert into auth.users values ('${USER_ID}');
      `);
      await db.exec(baseSqlRaw);
      await db.exec(workPackagesSqlRaw);
    }, 60000);

    afterEach(async () => {
      await db?.close();
    });

    async function saveFavorite(favoriteWorkspaceId) {
      await db.query(
        `insert into public.user_workspace_preferences (user_id, favorite_workspace_id)
         values ($1, $2)
         on conflict (user_id) do update set favorite_workspace_id = excluded.favorite_workspace_id`,
        [USER_ID, favoriteWorkspaceId],
      );
    }

    it("reproduces the bug before widening: newer registry ids are rejected, old ids and null save", async () => {
      for (const id of OLD_FAVORITES) await expect(saveFavorite(id)).resolves.not.toThrow();
      await expect(saveFavorite(null)).resolves.not.toThrow();
      for (const id of REGISTERED_FAVORITES.filter((candidate) => !OLD_FAVORITES.includes(candidate))) {
        await expect(saveFavorite(id)).rejects.toThrow(/user_workspace_preferences_favorite_workspace_id_check/);
      }
    }, 60000);

    it("after widening, every registered favorite, every old id, and null save; unknown ids still fail", async () => {
      await db.exec(widenSqlRaw);
      for (const id of REGISTERED_FAVORITES) {
        await saveFavorite(id);
        const { rows } = await db.query(
          "select favorite_workspace_id from public.user_workspace_preferences where user_id = $1",
          [USER_ID],
        );
        expect(rows[0].favorite_workspace_id).toBe(id);
      }
      await saveFavorite(null);
      const { rows } = await db.query(
        "select favorite_workspace_id from public.user_workspace_preferences where user_id = $1",
        [USER_ID],
      );
      expect(rows[0].favorite_workspace_id).toBeNull();
      await expect(saveFavorite("not-a-real-workspace")).rejects.toThrow(/user_workspace_preferences_favorite_workspace_id_check/);
    }, 60000);
  });
});
