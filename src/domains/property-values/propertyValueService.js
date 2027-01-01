// Property value service: the one shared record per property,
// read by Rental Manager and FORGE Financial. Orchestrates gate,
// quota, RentCast fetch, and manual override over a repository
// interface (Supabase in production, in-memory in tests -- the
// in-memory repository installs the real AtomicQuotaCounter
// mechanism, not a mock of it).

import {
  AtomicQuotaCounter,
  RentCastGateOffError,
  RentCastQuotaExceededError,
  effectivePropertyValue,
  isRentCastGateEnabled,
  quotaMonthKey,
  refreshSummary,
  totalEffectivePropertyValueCents,
} from "./propertyValues";

function requireId(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required.`);
  }
  return value.trim();
}

function requireAddress(value) {
  const address = requireId(value, "A property address");
  if (address.length > 300) {
    throw new Error("Property address is too long.");
  }
  return address;
}

export class InMemoryPropertyValueRepository {
  constructor({ quota = new AtomicQuotaCounter(), records = [] } = {}) {
    this.quota = quota;
    this.records = new Map();
    for (const record of records) {
      this.records.set(`${record.ownerId}:${record.propertyId}`, { ...record });
    }
    this.history = [];
  }

  // Synchronous check-and-increment: atomic in this process even
  // under Promise.all concurrency (no await inside).
  reserveQuota(ownerId, monthKey) {
    requireId(ownerId, "Owner id");
    return this.quota.reserve(`${ownerId}:${monthKey}`);
  }

  quotaRemaining(ownerId, monthKey) {
    return this.quota.remaining(`${ownerId}:${monthKey}`);
  }

  async list(ownerId) {
    return [...this.records.values()]
      .filter((record) => record.ownerId === ownerId)
      .sort((a, b) => a.propertyId.localeCompare(b.propertyId));
  }

  async get(ownerId, propertyId) {
    return this.records.get(`${ownerId}:${propertyId}`) ?? null;
  }

  async saveEstimate(ownerId, propertyId, address, estimate) {
    const key = `${ownerId}:${propertyId}`;
    const existing = this.records.get(key) ?? {
      ownerId,
      propertyId,
      manualValueCents: null,
      manualSetAt: null,
    };
    const record = {
      ...existing,
      address,
      estimateValueCents: estimate.valueCents,
      estimateRangeLowCents: estimate.rangeLowCents,
      estimateRangeHighCents: estimate.rangeHighCents,
      estimateSource: estimate.source,
      estimateRetrievedAt: estimate.retrievedAt,
      estimateRawPayload: estimate.rawPayload ?? null,
    };
    this.records.set(key, record);
    this.history.push({ ownerId, propertyId, ...estimate });
    return record;
  }

  async setManualOverride(ownerId, propertyId, valueCents, setAt, address = null) {
    const key = `${ownerId}:${propertyId}`;
    const existing = this.records.get(key) ?? {
      ownerId,
      propertyId,
      estimateValueCents: null,
      estimateRangeLowCents: null,
      estimateRangeHighCents: null,
      estimateSource: null,
      estimateRetrievedAt: null,
    };
    const record = {
      ...existing,
      address: address ?? existing.address ?? null,
      manualValueCents: valueCents,
      manualSetAt: setAt,
    };
    this.records.set(key, record);
    return record;
  }

  async clearManualOverride(ownerId, propertyId) {
    const key = `${ownerId}:${propertyId}`;
    const existing = this.records.get(key);
    if (!existing) return null;
    const record = { ...existing, manualValueCents: null, manualSetAt: null };
    this.records.set(key, record);
    return record;
  }
}

export function createPropertyValueService({
  repository,
  rentCastClient,
  env = process.env,
  clock = () => new Date(),
} = {}) {
  if (!repository) throw new Error("A property value repository is required.");
  if (!rentCastClient) throw new Error("A RentCast client is required.");

  function requireGate() {
    if (!isRentCastGateEnabled(env)) throw new RentCastGateOffError();
  }

  async function listEffective(ownerId) {
    requireGate();
    const records = await repository.list(requireId(ownerId, "Owner id"));
    const values = records
      .map((record) => {
        const effective = effectivePropertyValue(record);
        return effective
          ? Object.freeze({ ...effective, address: record.address ?? null })
          : null;
      })
      .filter(Boolean);
    return Object.freeze({
      values: Object.freeze(values),
      total: totalEffectivePropertyValueCents(records),
      quotaRemaining: repository.quotaRemaining
        ? await repository.quotaRemaining(ownerId, quotaMonthKey(clock()))
        : null,
    });
  }

  // One manual refresh. Counts against the same 50/month cap as the
  // monthly run. Order matters: gate -> validate -> reserve quota
  // (atomic) -> fetch -> save. A failure after reservation still
  // counts (conservative: the request reached RentCast).
  async function refreshProperty(ownerId, propertyId, address) {
    requireGate();
    const owner = requireId(ownerId, "Owner id");
    const property = requireId(propertyId, "Property id");
    const trimmedAddress = requireAddress(address);
    const reservation = await repository.reserveQuota(
      owner,
      quotaMonthKey(clock()),
    );
    const estimate = await rentCastClient.fetchValueEstimate(trimmedAddress);
    const record = await repository.saveEstimate(
      owner,
      property,
      trimmedAddress,
      estimate,
    );
    return Object.freeze({
      record,
      effective: effectivePropertyValue(record),
      quotaUsed: reservation.used,
      quotaRemaining: reservation.remaining,
    });
  }

  // Monthly run over the owner's properties. Skips manual-pinned
  // properties (override wins anyway; saves quota), stops cleanly
  // at the cap, and reports in plain words. No cron is wired while
  // the gate is off -- scheduling is part of Jason's gate flip.
  async function refreshAll(ownerId, properties) {
    requireGate();
    const owner = requireId(ownerId, "Owner id");
    if (!Array.isArray(properties)) {
      throw new Error("A list of properties is required.");
    }
    let updated = 0;
    let skippedManual = 0;
    let failed = 0;
    let remaining = repository.quotaRemaining
      ? await repository.quotaRemaining(owner, quotaMonthKey(clock()))
      : null;
    const failures = [];
    for (const property of properties) {
      const propertyId = requireId(property?.propertyId, "Property id");
      const existing = await repository.get(owner, propertyId);
      if (existing?.manualValueCents != null) {
        skippedManual += 1;
        continue;
      }
      try {
        const result = await refreshProperty(
          owner,
          propertyId,
          property.address,
        );
        updated += 1;
        remaining = result.quotaRemaining;
      } catch (error) {
        if (error instanceof RentCastQuotaExceededError) {
          remaining = 0;
          failures.push({ propertyId, message: error.message });
          break;
        }
        failed += 1;
        failures.push({
          propertyId,
          message: error instanceof Error ? error.message : "Refresh failed.",
        });
      }
    }
    return Object.freeze({
      updated,
      skippedManual,
      failed,
      quotaRemaining: remaining,
      failures: Object.freeze(failures),
      summary: refreshSummary({
        updated,
        skippedManual,
        failed,
        remaining: remaining ?? 0,
      }),
    });
  }

  async function setManualOverride(ownerId, propertyId, valueCents, address) {
    requireGate();
    const owner = requireId(ownerId, "Owner id");
    const property = requireId(propertyId, "Property id");
    if (!Number.isSafeInteger(valueCents) || valueCents < 0) {
      throw new Error("Manual value must be a non-negative amount.");
    }
    const record = await repository.setManualOverride(
      owner,
      property,
      valueCents,
      clock().toISOString(),
      address ? requireAddress(address) : null,
    );
    return Object.freeze({ record, effective: effectivePropertyValue(record) });
  }

  async function clearManualOverride(ownerId, propertyId) {
    requireGate();
    const owner = requireId(ownerId, "Owner id");
    const property = requireId(propertyId, "Property id");
    const record = await repository.clearManualOverride(owner, property);
    return Object.freeze({
      record,
      effective: record ? effectivePropertyValue(record) : null,
    });
  }

  return Object.freeze({
    listEffective,
    refreshProperty,
    refreshAll,
    setManualOverride,
    clearManualOverride,
  });
}
