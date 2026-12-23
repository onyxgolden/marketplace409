import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261222120000_schedule_work_package_assignments.sql"),
  "utf8",
).toLowerCase().replace(/\s+/g, " ");

function tableSql(table) {
  const start = sql.indexOf(`create table if not exists ${table}`);
  const end = sql.indexOf(";", start);
  return sql.slice(start, end);
}

describe("schedule_work_package_assignments migration", () => {
  it("creates the table with a composite (owner_id, id) primary key", () => {
    const thisTableSql = tableSql("schedule_work_package_assignments");
    expect(thisTableSql).toContain("owner_id text not null");
    expect(thisTableSql).toContain("primary key (owner_id, id)");
  });

  it("allows one package per block (unique on block_id) but not the reverse", () => {
    const thisTableSql = tableSql("schedule_work_package_assignments");
    expect(thisTableSql).toContain("unique (owner_id, block_id)");
    expect(thisTableSql).not.toContain("unique (owner_id, work_package_id)");
  });

  it("cascades off both schedule_blocks and forge_work_packages", () => {
    const thisTableSql = tableSql("schedule_work_package_assignments");
    expect(thisTableSql).toContain("foreign key (owner_id, block_id) references schedule_blocks(owner_id, id) on delete cascade");
    expect(thisTableSql).toContain("foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete cascade");
  });

  it("carries no cost columns -- link only", () => {
    const thisTableSql = tableSql("schedule_work_package_assignments");
    for (const forbidden of ["cents", "cost", "price", "estimate", "budget"]) {
      expect(thisTableSql).not.toContain(forbidden);
    }
  });

  it("forces RLS with a workspace-access policy, no public-select", () => {
    expect(sql).toContain("alter table schedule_work_package_assignments enable row level security");
    expect(sql).toContain("alter table schedule_work_package_assignments force row level security");
    expect(sql).toContain(
      'create policy "schedule_work_package_assignments_owner_all" on schedule_work_package_assignments for all to authenticated using (has_workspace_access(owner_id)) with check (has_workspace_access(owner_id))',
    );
    expect(sql).not.toContain("schedule_work_package_assignments_public_select");
  });

  it("never deletes any existing table or data", () => {
    expect(sql).not.toContain("drop table");
    expect(sql).not.toContain("delete from");
  });
});
