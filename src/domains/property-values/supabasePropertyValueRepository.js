// Supabase repository for the shared property value record.
//
// Trust split (#994 fix-forward):
// - Provider estimate persistence + quota reservation go through
//   SERVICE-ROLE-ONLY RPCs via the service client. Authenticated
//   callers cannot execute them, so provider provenance cannot be
//   fabricated by a direct RPC with invented value/date/property.
//   The RPCs still re-verify the actor's write right, roster
//   property, and address binding server-side.
// - Manual override set/clear go through authenticated RPCs that
//   derive the owner from auth.uid() and require the explicit
//   properties.manage write right + roster property in SQL.
// - Reads (values, roster) use the user client under RLS.
// Canonical identity + address provenance (round 2): roster
// grouping, reads, and every RPC argument canonicalize through
// propertyAliases.js; estimate/manual provenance addresses map
// separately from the current address; alias collisions are
// reconciled (conflict-flagged) on read and superseded on an
// explicit resolving write in SQL.
// Round 3: estimate persistence carries the dispatch-time
// addressRevision as a compare-and-set fence (a manual set/clear
// during the provider call supersedes the stale response --
// history only, current address untouched), and clear returns
// the complete canonical group's records atomically so a
// still-conflicted alias estimate is flagged, never selected.
// The 50/month cap is hardcoded in SQL against the single
// billing-scope counter; caller-supplied owner/limit is never
// trusted as authorization (the #918 lesson) -- owner/actor args
// to the service RPCs are verified against workspace_members and
// rental_units inside SQL. Migration is file-only until Jason's
// apply word; with the gate off none of this runs.

import {
  RENTCAST_BILLING_SCOPE,
  RENTCAST_MONTHLY_QUOTA,
  RentCastQuotaExceededError,
  canonicalPropertyValueId,
  composeCanonicalAddress,
  mergePropertyRoster,
  propertySlugsResolvingTo,
  reconcilePropertyValueRecords,
} from "./propertyValues";

export function mapPropertyValueRow(row) {
  if (!row) return null;
  return Object.freeze({
    ownerId: row.owner_id,
    propertyId: row.property_id,
    canonicalPropertyId: canonicalPropertyValueId(row.property_id),
    address: row.address ?? null,
    estimateAddress: row.estimate_address ?? null,
    manualAddress: row.manual_address ?? null,
    estimateValueCents:
      row.estimate_value_cents == null ? null : Number(row.estimate_value_cents),
    estimateRangeLowCents:
      row.estimate_range_low_cents == null
        ? null
        : Number(row.estimate_range_low_cents),
    estimateRangeHighCents:
      row.estimate_range_high_cents == null
        ? null
        : Number(row.estimate_range_high_cents),
    estimateSource: row.estimate_source ?? null,
    estimateRetrievedAt: row.estimate_retrieved_at ?? null,
    manualValueCents:
      row.manual_value_cents == null ? null : Number(row.manual_value_cents),
    manualSetAt: row.manual_set_at ?? null,
    addressRevision:
      row.address_revision == null ? 0 : Number(row.address_revision),
    updatedAt: row.updated_at ?? null,
  });
}

// Authoritative roster: distinct canonical properties for the
// owner. Raw unit property_ids resolve through the explicit
// alias map (1900-west-decker and 1900-w-decker are one
// property); 'unassigned'/missing IDs are excluded. Distinct
// complete addresses across a property's units make it
// address-ambiguous instead of silently taking the first;
// name/address selection is deterministic regardless of unit
// order or equal labels.
export function groupRosterUnits(units) {
  const entries = [];
  for (const unit of units ?? []) {
    const rawId =
      typeof unit?.property_id === "string" ? unit.property_id.trim() : "";
    if (!canonicalPropertyValueId(rawId)) continue;
    entries.push({
      propertyId: rawId,
      name: unit.label || rawId,
      canonicalAddress: composeCanonicalAddress({
        addressStreet: unit.address_street,
        addressCity: unit.address_city,
        addressState: unit.address_state,
        addressZip: unit.address_zip,
      }),
    });
  }
  return mergePropertyRoster(entries);
}

// Atomic canonical-group payload from the round-3 RPCs:
// { records: [row, ...] } (clear) or
// { superseded: true, records: [row, ...] } (fenced estimate).
// Returns the reconciled group record -- valueConflict included
// -- or null when the payload is not a group payload.
function reconcileRpcGroup(data, canonical) {
  if (!data || !Array.isArray(data.records)) return null;
  if (data.records.length === 0) {
    return Object.freeze({
      propertyId: canonical,
      canonicalPropertyId: canonical,
      address: null,
      estimateValueCents: null,
      estimateAddress: null,
      manualValueCents: null,
      manualAddress: null,
      addressRevision: 0,
      valueConflict: false,
      ...(data.superseded === true ? { superseded: true } : {}),
    });
  }
  const { record } = reconcilePropertyValueRecords(
    data.records.map(mapPropertyValueRow),
    canonical,
  );
  if (!record) return null;
  return data.superseded === true
    ? Object.freeze({ ...record, superseded: true })
    : record;
}

function throwRpcError(error) {
  const message = String(error?.message || "");
  if (message.includes("rentcast_quota_exceeded")) {
    throw new RentCastQuotaExceededError();
  }
  throw error;
}

export class SupabasePropertyValueRepository {
  constructor({ supabaseClient, serviceClient } = {}) {
    if (!supabaseClient) {
      throw new Error("SupabasePropertyValueRepository requires a client.");
    }
    if (!serviceClient) {
      throw new Error(
        "SupabasePropertyValueRepository requires the server-trusted service client.",
      );
    }
    this.supabase = supabaseClient;
    this.service = serviceClient;
  }

  async reserveQuota(ownerId, monthKey, actor, propertyId) {
    void monthKey; // SQL derives the authoritative month.
    const { data, error } = await this.service.rpc(
      "forge_rentcast_reserve_quota",
      {
        p_owner_id: ownerId,
        p_actor_user_id: actor.userId,
        p_property_id: canonicalPropertyValueId(propertyId) ?? propertyId,
      },
    );
    if (error) throwRpcError(error);
    return {
      month: data.month,
      used: Number(data.used),
      remaining: Number(data.remaining),
    };
  }

  // Billing-scope remaining (shared across owners), read through
  // the service client: the counter table grants nothing to
  // authenticated callers.
  async quotaRemaining(monthKey) {
    const { data, error } = await this.service
      .from("forge_rentcast_quota_billing_months")
      .select("requests_used")
      .eq("billing_scope", RENTCAST_BILLING_SCOPE)
      .eq("month", monthKey)
      .maybeSingle();
    if (error) throw error;
    const used = Number(data?.requests_used ?? 0);
    return Math.max(0, RENTCAST_MONTHLY_QUOTA - used);
  }

  async listRoster(ownerId) {
    const { data, error } = await this.supabase
      .from("rental_units")
      .select(
        "property_id, label, address_street, address_city, address_state, address_zip",
      )
      .eq("owner_id", ownerId)
      .order("label", { ascending: true })
      .order("property_id", { ascending: true });
    if (error) throw error;
    return groupRosterUnits(data ?? []);
  }

  async list(ownerId) {
    const { data, error } = await this.supabase
      .from("forge_property_values")
      .select("*")
      .eq("owner_id", ownerId)
      .order("property_id", { ascending: true });
    if (error) throw error;
    return (data ?? []).map(mapPropertyValueRow);
  }

  async get(ownerId, propertyId) {
    const canonical = canonicalPropertyValueId(propertyId);
    if (!canonical) return null;
    // Fetch every stored slug resolving to the canonical
    // property so an alias-saved value is found after a rename
    // and incompatible alias collisions surface as a conflict
    // instead of one row being silently selected.
    const { data, error } = await this.supabase
      .from("forge_property_values")
      .select("*")
      .eq("owner_id", ownerId)
      .in("property_id", propertySlugsResolvingTo(canonical))
      .order("property_id", { ascending: true });
    if (error) throw error;
    return reconcilePropertyValueRecords(
      (data ?? []).map(mapPropertyValueRow),
      canonical,
    ).record;
  }

  async saveEstimate(ownerId, actor, propertyId, address, estimate, isCorrection = false, expectedAddressRevision = null) {
    const { data, error } = await this.service.rpc(
      "forge_property_value_record_estimate",
      {
        p_owner_id: ownerId,
        p_actor_user_id: actor.userId,
        p_property_id: canonicalPropertyValueId(propertyId) ?? propertyId,
        p_address: address,
        p_address_is_correction: isCorrection === true,
        p_value_cents: estimate.valueCents,
        p_range_low_cents: estimate.rangeLowCents,
        p_range_high_cents: estimate.rangeHighCents,
        p_retrieved_at: estimate.retrievedAt,
        p_raw_payload: estimate.rawPayload ?? null,
        p_expected_address_revision: expectedAddressRevision,
      },
    );
    if (error) throwRpcError(error);
    const canonical = canonicalPropertyValueId(propertyId) ?? propertyId;
    return reconcileRpcGroup(data, canonical) ?? mapPropertyValueRow(data);
  }

  async setManualOverride(ownerId, actor, propertyId, valueCents, setAt, address, isCorrection = false) {
    void ownerId; // SQL derives the owner from auth.uid().
    void actor; // SQL re-checks the write right from auth.uid().
    void setAt; // SQL stamps now().
    const { data, error } = await this.supabase.rpc(
      "forge_property_value_set_override",
      {
        p_property_id: canonicalPropertyValueId(propertyId) ?? propertyId,
        p_value_cents: valueCents,
        p_address: address ?? null,
        p_address_is_correction: isCorrection === true,
      },
    );
    if (error) throwRpcError(error);
    return mapPropertyValueRow(data);
  }

  async clearManualOverride(ownerId, actor, propertyId) {
    void actor;
    const canonical = canonicalPropertyValueId(propertyId) ?? propertyId;
    const { data, error } = await this.supabase.rpc(
      "forge_property_value_clear_override",
      { p_property_id: canonical },
    );
    if (error) throwRpcError(error);
    if (data == null) return null;
    // Complete canonical group, assessed as a whole: a clear
    // that leaves incompatible alias estimates returns the
    // conflict, never one representative row as effective.
    const group = reconcileRpcGroup(data, canonical);
    if (group) return group;
    // Legacy single-row payload (pre-round-3 RPC): re-read the
    // complete group rather than presenting the row alone.
    return (await this.get(ownerId, canonical)) ?? mapPropertyValueRow(data);
  }
}

Object.freeze(SupabasePropertyValueRepository);
