// Supabase repository for the shared property value record.
// Writes go through security-definer RPCs that derive the owner
// from auth.uid() (resolve_effective_owner_id) and hardcode the
// 50/month quota cap in SQL -- caller-supplied owner or limit is
// never trusted (the #918 lesson). Migration is file-only until
// Jason's apply word; with the gate off none of this runs.

import { RentCastQuotaExceededError } from "./propertyValues";

export function mapPropertyValueRow(row) {
  if (!row) return null;
  return Object.freeze({
    ownerId: row.owner_id,
    propertyId: row.property_id,
    address: row.address ?? null,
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
    updatedAt: row.updated_at ?? null,
  });
}

export class SupabasePropertyValueRepository {
  constructor({ supabaseClient } = {}) {
    if (!supabaseClient) {
      throw new Error("SupabasePropertyValueRepository requires a client.");
    }
    this.supabase = supabaseClient;
  }

  async reserveQuota() {
    const { data, error } = await this.supabase.rpc(
      "forge_rentcast_reserve_quota",
    );
    if (error) {
      if (String(error.message || "").includes("rentcast_quota_exceeded")) {
        throw new RentCastQuotaExceededError();
      }
      throw error;
    }
    return {
      month: data.month,
      used: Number(data.used),
      remaining: Number(data.remaining),
    };
  }

  async quotaRemaining(ownerId, monthKey) {
    const { data, error } = await this.supabase
      .from("forge_rentcast_quota_months")
      .select("requests_used")
      .eq("owner_id", ownerId)
      .eq("month", monthKey)
      .maybeSingle();
    if (error) throw error;
    const used = Number(data?.requests_used ?? 0);
    return Math.max(0, 50 - used);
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
    const { data, error } = await this.supabase
      .from("forge_property_values")
      .select("*")
      .eq("owner_id", ownerId)
      .eq("property_id", propertyId)
      .maybeSingle();
    if (error) throw error;
    return mapPropertyValueRow(data);
  }

  async saveEstimate(ownerId, propertyId, address, estimate) {
    const { data, error } = await this.supabase.rpc(
      "forge_property_value_record_estimate",
      {
        p_property_id: propertyId,
        p_address: address,
        p_value_cents: estimate.valueCents,
        p_range_low_cents: estimate.rangeLowCents,
        p_range_high_cents: estimate.rangeHighCents,
        p_retrieved_at: estimate.retrievedAt,
        p_raw_payload: estimate.rawPayload ?? null,
      },
    );
    if (error) throw error;
    return mapPropertyValueRow(data);
  }

  async setManualOverride(ownerId, propertyId, valueCents, setAt, address) {
    const { data, error } = await this.supabase.rpc(
      "forge_property_value_set_override",
      {
        p_property_id: propertyId,
        p_value_cents: valueCents,
        p_address: address ?? null,
      },
    );
    if (error) throw error;
    return mapPropertyValueRow(data);
  }

  async clearManualOverride(ownerId, propertyId) {
    const { data, error } = await this.supabase.rpc(
      "forge_property_value_clear_override",
      { p_property_id: propertyId },
    );
    if (error) throw error;
    return mapPropertyValueRow(data);
  }
}

Object.freeze(SupabasePropertyValueRepository);
