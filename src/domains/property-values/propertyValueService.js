// Property value service: the one shared record per property,
// read by Rental Manager and FORGE Financial. Orchestrates
// config, write authorization, roster/address binding, quota,
// RentCast fetch, and manual override over a repository interface
// (Supabase in production, in-memory in tests -- the in-memory
// repository installs the real AtomicQuotaCounter mechanism and
// mirrors the DB checks, not mocks of them).
//
// #994 fix-forward invariants enforced here AND in SQL:
// - Quota is one billing-scope counter per month for the single
//   API key; owners compete for the same 50. Owner attribution is
//   recorded separately and can never authorize a 51st call.
// - Mutations require an explicit write right (actor.canWrite,
//   derived by the route from properties.manage; the DB RPCs
//   re-check). Effective-owner resolution alone never authorizes.
// - propertyId must be on the owner's authoritative roster
//   (distinct rental_units.property_id) and the address must bind
//   to the canonical property address or a validated correction.
// - Flag-on/key-absent (or missing trusted path) fails closed
//   before any repository, quota, or network work.

import {
  AtomicQuotaCounter,
  PropertyValueForbiddenError,
  PropertyValueNotFoundError,
  RentCastGateOffError,
  RentCastQuotaExceededError,
  buildPropertyValueCoverage,
  effectivePropertyValue,
  isPropertyValuesConfigured,
  quotaMonthKey,
  refreshSummary,
  resolvePropertyAddress,
} from "./propertyValues";

function requireId(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required.`);
  }
  return value.trim();
}

function requireWriter(actor) {
  if (!actor || actor.canWrite !== true || !actor.userId) {
    throw new PropertyValueForbiddenError();
  }
  return actor;
}

export class InMemoryPropertyValueRepository {
  // roster: [{ ownerId, propertyId, name, canonicalAddress }]
  // quota: AtomicQuotaCounter keyed by month (billing scope).
  constructor({ quota = new AtomicQuotaCounter(), records = [], roster = [] } = {}) {
    this.quota = quota;
    this.roster = roster.map((property) => ({ ...property }));
    this.records = new Map();
    for (const record of records) {
      this.records.set(`${record.ownerId}:${record.propertyId}`, { ...record });
    }
    this.history = [];
    // Subordinate owner attribution: counts per owner/month, never
    // consulted to authorize a reservation.
    this.attribution = new Map();
  }

  rosterProperty(ownerId, propertyId) {
    return (
      this.roster.find(
        (property) =>
          property.ownerId === ownerId && property.propertyId === propertyId,
      ) ?? null
    );
  }

  assertWritableProperty(ownerId, actor, propertyId) {
    requireWriter(actor);
    const property = this.rosterProperty(ownerId, propertyId);
    if (!property) throw new PropertyValueNotFoundError();
    return property;
  }

  // Synchronous check-and-increment on the single billing-scope
  // counter: atomic in this process even under Promise.all
  // concurrency (no await inside). Two owners at 49: exactly one
  // reservation passes; the aggregate can never exceed 50.
  reserveQuota(ownerId, monthKey, actor, propertyId) {
    requireId(ownerId, "Owner id");
    this.assertWritableProperty(ownerId, actor, propertyId);
    const reservation = this.quota.reserve(monthKey);
    const key = `${ownerId}:${monthKey}`;
    this.attribution.set(key, (this.attribution.get(key) ?? 0) + 1);
    return reservation;
  }

  quotaRemaining(monthKey) {
    return this.quota.remaining(monthKey);
  }

  ownerAttribution(ownerId, monthKey) {
    return this.attribution.get(`${ownerId}:${monthKey}`) ?? 0;
  }

  async listRoster(ownerId) {
    return this.roster
      .filter((property) => property.ownerId === ownerId)
      .map((property) => ({
        propertyId: property.propertyId,
        name: property.name || property.propertyId,
        canonicalAddress: property.canonicalAddress ?? null,
      }))
      .sort((a, b) => a.propertyId.localeCompare(b.propertyId));
  }

  async list(ownerId) {
    return [...this.records.values()]
      .filter((record) => record.ownerId === ownerId)
      .sort((a, b) => a.propertyId.localeCompare(b.propertyId));
  }

  async get(ownerId, propertyId) {
    return this.records.get(`${ownerId}:${propertyId}`) ?? null;
  }

  async saveEstimate(ownerId, actor, propertyId, address, estimate, isCorrection = false) {
    const property = this.assertWritableProperty(ownerId, actor, propertyId);
    // Re-bind at the persistence boundary, mirroring the SQL RPC.
    const bound = resolvePropertyAddress({
      canonicalAddress: property.canonicalAddress ?? null,
      storedAddress: this.records.get(`${ownerId}:${propertyId}`)?.address ?? null,
      suppliedAddress: address,
    });
    if (bound.isCorrection !== isCorrection && bound.address !== address) {
      throw new Error("Address does not match the property on file.");
    }
    if (!Number.isSafeInteger(estimate?.valueCents) || estimate.valueCents < 0) {
      throw new Error("invalid property value estimate");
    }
    const key = `${ownerId}:${propertyId}`;
    const existing = this.records.get(key) ?? {
      ownerId,
      propertyId,
      manualValueCents: null,
      manualSetAt: null,
    };
    const record = {
      ...existing,
      address: bound.address,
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

  async setManualOverride(ownerId, actor, propertyId, valueCents, setAt, address = null, isCorrection = false) {
    const property = this.assertWritableProperty(ownerId, actor, propertyId);
    if (!Number.isSafeInteger(valueCents) || valueCents < 0) {
      throw new Error("invalid manual property value");
    }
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
    let boundAddress = existing.address ?? null;
    if (address != null) {
      boundAddress = resolvePropertyAddress({
        canonicalAddress: property.canonicalAddress ?? null,
        storedAddress: existing.address ?? null,
        suppliedAddress: address,
      }).address;
    } else if (property.canonicalAddress) {
      boundAddress = property.canonicalAddress;
    }
    void isCorrection;
    const record = {
      ...existing,
      address: boundAddress,
      manualValueCents: valueCents,
      manualSetAt: setAt,
    };
    this.records.set(key, record);
    this.history.push({
      ownerId,
      propertyId,
      source: "manual",
      valueCents,
      retrievedAt: setAt,
    });
    return record;
  }

  async clearManualOverride(ownerId, actor, propertyId) {
    this.assertWritableProperty(ownerId, actor, propertyId);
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

  function requireConfig() {
    if (!isPropertyValuesConfigured(env)) throw new RentCastGateOffError();
  }

  // Roster-based list: every roster property exactly once, values
  // left-joined, unknown != 0, removed/unknown rows disclosed and
  // excluded from the total. All three surfaces render this.
  async function listEffective(ownerId) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    const [roster, records] = await Promise.all([
      repository.listRoster(owner),
      repository.list(owner),
    ]);
    const coverage = buildPropertyValueCoverage(roster, records);
    return Object.freeze({
      properties: coverage.rows,
      values: Object.freeze(
        coverage.rows.filter((row) => row.value).map((row) => row.value),
      ),
      total: coverage.total,
      quotaRemaining: repository.quotaRemaining
        ? await repository.quotaRemaining(quotaMonthKey(clock()))
        : null,
    });
  }

  async function rosterPropertyOrThrow(owner, propertyId) {
    const roster = await repository.listRoster(owner);
    const property = roster.find((entry) => entry.propertyId === propertyId);
    if (!property) throw new PropertyValueNotFoundError();
    return property;
  }

  // One manual refresh. Counts against the same billing-scope
  // 50/month cap as the monthly run. Order matters: config ->
  // write right -> roster property -> address binding -> reserve
  // quota (atomic) -> fetch -> save. Denied/invalid requests cause
  // no quota burn, no provider call, no writes. A failure after
  // reservation still counts (the request reached RentCast).
  async function refreshProperty(ownerId, propertyId, address, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    const property = requireId(propertyId, "Property id");
    requireWriter(actor);
    const rosterProperty = await rosterPropertyOrThrow(owner, property);
    const existing = await repository.get(owner, property);
    const bound = resolvePropertyAddress({
      canonicalAddress: rosterProperty.canonicalAddress ?? null,
      storedAddress: existing?.address ?? null,
      suppliedAddress: address ?? null,
    });
    const reservation = await repository.reserveQuota(
      owner,
      quotaMonthKey(clock()),
      actor,
      property,
    );
    const estimate = await rentCastClient.fetchValueEstimate(bound.address);
    const record = await repository.saveEstimate(
      owner,
      actor,
      property,
      bound.address,
      estimate,
      bound.isCorrection,
    );
    return Object.freeze({
      record,
      effective: effectivePropertyValue(record),
      quotaUsed: reservation.used,
      quotaRemaining: reservation.remaining,
    });
  }

  // Monthly/batch run over the owner's authoritative roster (never
  // a caller-supplied list, so arbitrary IDs cannot burn quota or
  // create records). Skips manual-pinned properties (override wins
  // anyway; saves quota), skips properties with no usable address
  // without burning quota, stops cleanly at the cap, and reports
  // in plain words. No cron is wired while the gate is off --
  // scheduling is part of Jason's gate flip.
  async function refreshAll(ownerId, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    requireWriter(actor);
    const roster = await repository.listRoster(owner);
    let updated = 0;
    let skippedManual = 0;
    let failed = 0;
    let needsAddress = 0;
    let remaining = repository.quotaRemaining
      ? await repository.quotaRemaining(quotaMonthKey(clock()))
      : null;
    const failures = [];
    for (const property of roster) {
      const propertyId = property.propertyId;
      const existing = await repository.get(owner, propertyId);
      if (existing?.manualValueCents != null) {
        skippedManual += 1;
        continue;
      }
      try {
        const result = await refreshProperty(owner, propertyId, null, actor);
        updated += 1;
        remaining = result.quotaRemaining;
      } catch (error) {
        if (error instanceof RentCastQuotaExceededError) {
          remaining = 0;
          failures.push({ propertyId, message: error.message });
          break;
        }
        if (/no address on file|full property address/i.test(error?.message ?? "")) {
          needsAddress += 1;
          failures.push({ propertyId, message: error.message });
          continue;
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
      needsAddress,
      quotaRemaining: remaining,
      failures: Object.freeze(failures),
      summary: refreshSummary({
        updated,
        skippedManual,
        failed,
        needsAddress,
        remaining: remaining ?? 0,
      }),
    });
  }

  async function setManualOverride(ownerId, propertyId, valueCents, address, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    const property = requireId(propertyId, "Property id");
    requireWriter(actor);
    if (!Number.isSafeInteger(valueCents) || valueCents < 0) {
      throw new Error("Manual value must be a non-negative amount.");
    }
    const rosterProperty = await rosterPropertyOrThrow(owner, property);
    const existing = await repository.get(owner, property);
    // Address is optional for a manual value; when supplied it must
    // bind to the canonical property / validated correction.
    let bound = null;
    if (address != null && String(address).trim() !== "") {
      bound = resolvePropertyAddress({
        canonicalAddress: rosterProperty.canonicalAddress ?? null,
        storedAddress: existing?.address ?? null,
        suppliedAddress: address,
      });
    }
    const record = await repository.setManualOverride(
      owner,
      actor,
      property,
      valueCents,
      clock().toISOString(),
      bound?.address ?? null,
      bound?.isCorrection ?? false,
    );
    return Object.freeze({ record, effective: effectivePropertyValue(record) });
  }

  async function clearManualOverride(ownerId, propertyId, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    const property = requireId(propertyId, "Property id");
    requireWriter(actor);
    await rosterPropertyOrThrow(owner, property);
    const record = await repository.clearManualOverride(owner, actor, property);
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
