import { NextResponse } from "next/server";
import { isMissingTableError } from "@/lib/supabase/isMissingTableError";

// Shared plumbing for FORGE CRM routes (slice 4): not-applied handling,
// tag assignment sync, and Rental linkage validation. Owner-scoped by
// RLS (has_workspace_access); every query also filters by
// effectiveOwnerId so a co-owner acts on the shared workspace explicitly.
// No appKey gate yet (flagged since slice 1): auth + RLS is the gate.

export const FK_VIOLATION = "23503";
export const UNIQUE_VIOLATION = "23505";

// PostgREST reports a missing table/column through its schema cache
// (PGRST205/PGRST204), not the Postgres 42P01/42703 codes -- checking
// only the Postgres codes turned every not-applied degradation into a
// 500 in production (Dec 25: CRM applied, Cost not, so contacts died
// on cost_rate_tables). isMissingTableError recognizes both table
// shapes. CRM additionally treats a missing slice-4 linkage column
// as not-applied, so the column check lives here, not in the shared
// helper (which deliberately excludes missing columns).
export function isMissingTable(error) {
  return isMissingTableError(error);
}

export function isMissingColumn(error) {
  return Boolean(error) && (error.code === "42703" || error.code === "PGRST204");
}

export function notAppliedResponse() {
  return NextResponse.json(
    { error: "CRM is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export function isMissing(error) {
  return isMissingTable(error) || isMissingColumn(error);
}

// Tags + links for the workspace, or null when the slice-4 migration is
// not applied yet (callers degrade to no tags instead of failing lists,
// same as slice-3 last-contacted).
export async function fetchTagsAndLinks(supabaseClient, ownerId) {
  const { data: tags, error: tagsError } = await supabaseClient
    .from("crm_tags")
    .select("*")
    .eq("owner_id", ownerId);
  if (tagsError) {
    if (isMissing(tagsError)) return null;
    throw tagsError;
  }
  const { data: links, error: linksError } = await supabaseClient
    .from("crm_tag_links")
    .select("*")
    .eq("owner_id", ownerId);
  if (linksError) {
    if (isMissing(linksError)) return null;
    throw linksError;
  }
  return { tags: tags || [], links: links || [] };
}

// Atomic record + tag save (#898 fix-forward): one RPC transaction
// validates tags, writes the record, and replaces its tag links, so
// an unknown tag / FK race / link-insert failure rolls back instead
// of committing the record (POST) or losing the old tag set (PATCH).
// Until the migration is applied the RPC is missing (PGRST202 /
// 42883) and tag-bearing saves fail closed with the plain-words 503
// rather than falling back to the partial-write path. Returns
// { ok, data } / { response }.
export async function saveRecordWithTags(
  supabaseClient, ownerId, recordKind, recordId, isNew, value, tagIds,
) {
  const { data, error } = await supabaseClient.rpc(
    "crm_save_record_with_tags",
    {
      p_owner_id: ownerId,
      p_kind: recordKind,
      p_record_id: recordId,
      p_is_new: isNew,
      p_record: value,
      p_tag_ids: tagIds,
    },
  );
  if (!error) return { ok: true, data };
  const message = String(error.message || "");
  if (error.code === "PGRST202" || error.code === "42883" || isMissing(error)) {
    return { response: notAppliedResponse() };
  }
  if (message.includes("crm_tag_not_found")) {
    return {
      response: NextResponse.json({ error: "One of those tags was not found." }, { status: 400 }),
    };
  }
  if (message.includes("crm_record_not_found")) {
    return {
      response: NextResponse.json(
        { error: recordKind === "contact" ? "Contact not found." : "Company not found." },
        { status: 404 }),
    };
  }
  if (error.code === FK_VIOLATION) {
    return {
      response: NextResponse.json(
        { error: "That linked record was not found." }, { status: 400 }),
    };
  }
  throw error;
}

const LINK_TABLES = {
  rental_tenant_id: ["rental_tenants", "That Rental tenant was not found."],
  rental_vendor_id: ["rental_vendors", "That Rental vendor was not found."],
  rental_contractor_id: ["rental_contractors", "That Rental contractor was not found."],
};

// Validate any linkage ids present (and non-null) in a validated value
// belong to this workspace. Returns { ok: true } or { response }.
export async function validateLinkTargets(supabaseClient, ownerId, value) {
  for (const [field, [table, message]] of Object.entries(LINK_TABLES)) {
    const id = value[field];
    if (!id) continue;
    const { data, error } = await supabaseClient
      .from(table)
      .select("id")
      .eq("owner_id", ownerId)
      .eq("id", id)
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return { response: notAppliedResponse() };
      throw error;
    }
    if (!data) {
      return { response: NextResponse.json({ error: message }, { status: 400 }) };
    }
  }
  return { ok: true };
}

const LINKAGE_COLUMNS = [
  "rental_tenant_id",
  "rental_vendor_id",
  "rental_contractor_id",
  "cost_company_name",
];

// Insert a contact/company row that may carry slice-4 linkage columns.
// If the slice-4 migration is not applied (missing column) and every
// linkage value is empty, retry without them so slices 1-3 keep working;
// a real link attempt gets the plain-words 503 instead of a silent drop.
export async function insertRecord(supabaseClient, table, row) {
  const { error } = await supabaseClient.from(table).insert(row);
  if (!error) return { ok: true };
  if (isMissingColumn(error)) {
    const hasLink = LINKAGE_COLUMNS.some((column) => row[column]);
    if (hasLink) return { response: notAppliedResponse() };
    const stripped = { ...row };
    for (const column of LINKAGE_COLUMNS) delete stripped[column];
    const { error: retryError } = await supabaseClient.from(table).insert(stripped);
    if (!retryError) return { ok: true };
    if (isMissing(retryError)) return { response: notAppliedResponse() };
    throw retryError;
  }
  if (isMissing(error)) return { response: notAppliedResponse() };
  if (error.code === FK_VIOLATION) {
    return {
      response: NextResponse.json(
        { error: "That linked record was not found." }, { status: 400 }),
    };
  }
  throw error;
}

// Update twin of insertRecord. Returns { ok, data } / { response }.
export async function updateRecord(supabaseClient, table, patch, recordId, ownerId, select) {
  const run = (payload) => supabaseClient
    .from(table)
    .update(payload)
    .eq("id", recordId)
    .eq("owner_id", ownerId)
    .select(select)
    .maybeSingle();
  const { data, error } = await run(patch);
  if (!error) return { ok: true, data };
  if (isMissingColumn(error)) {
    const hasLink = LINKAGE_COLUMNS.some((column) => patch[column]);
    if (hasLink) return { response: notAppliedResponse() };
    const stripped = { ...patch };
    for (const column of LINKAGE_COLUMNS) delete stripped[column];
    if (!Object.keys(stripped).some((key) => key !== "updated_at")) {
      // The edit was only clearing links that cannot exist yet.
      return { response: notAppliedResponse() };
    }
    const retry = await run(stripped);
    if (!retry.error) return { ok: true, data: retry.data };
    if (isMissing(retry.error)) return { response: notAppliedResponse() };
    throw retry.error;
  }
  if (isMissing(error)) return { response: notAppliedResponse() };
  if (error.code === FK_VIOLATION) {
    return {
      response: NextResponse.json(
        { error: "That linked record was not found." }, { status: 400 }),
    };
  }
  throw error;
}

// Rental option lists for linkage pickers + display names. A missing
// table degrades to an empty list (linkage just has nothing to pick),
// never a failed CRM screen.
export async function fetchLinkOptions(supabaseClient, ownerId) {
  const load = async (table, columns) => {
    const { data, error } = await supabaseClient
      .from(table)
      .select(columns)
      .eq("owner_id", ownerId);
    if (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    return data || [];
  };
  const [tenants, vendors, contractors, rateTables] = await Promise.all([
    load("rental_tenants", "id, display_name, email"),
    load("rental_vendors", "id, name"),
    load("rental_contractors", "id, business_name"),
    // Cost Tracking company names (PR #897; absent on this branch until
    // it merges and applies -- then the datalist simply fills in).
    load("cost_rate_tables", "company_name"),
  ]);
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  return {
    tenants: tenants
      .map((row) => ({ id: row.id, name: row.display_name, email: row.email || null }))
      .sort(byName),
    vendors: vendors.map((row) => ({ id: row.id, name: row.name })).sort(byName),
    contractors: contractors
      .map((row) => ({ id: row.id, name: row.business_name }))
      .sort(byName),
    costCompanyNames: [...new Set(rateTables.map((row) => row.company_name).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b)),
  };
}
