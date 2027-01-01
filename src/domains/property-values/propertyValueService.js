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
//
// Round-2 invariants (ChatGPT PR #995 NEEDS CHANGES):
// - Address provenance: estimateAddress / manualAddress are
//   immutable per value, separate from the current address. A
//   material address change excludes the old estimate from the
//   effective value/total (needs-refresh) until a new estimate
//   or applicable manual value; clearing a manual value never
//   revives an estimate made for a different address.
// - Canonical identity: every boundary canonicalizes through
//   propertyAliases.js (owner-scoped, explicit map only).
//   'unassigned'/missing IDs are rejected before quota. Alias
//   collisions with incompatible values are excluded/flagged,
//   never summed or silently selected; an explicit manual set
//   or single refresh on the canonical property resolves a
//   collision (superseded provenance goes to history). Units
//   disagreeing on the address refuse refresh before quota.
// - Batch quota: remaining is re-read from the authoritative
//   counter after the batch (failures included); a failed
//   re-read reports unknown, never an invented number.
//
// Round-3 invariants (ChatGPT PR #995 post-merge NEEDS CHANGES):
// - Correction race fence: a refresh captures the canonical
//   group's addressRevision at dispatch and persistence is a
//   compare-and-set on it. A manual set/clear (or another
//   completed refresh) while the provider call is in flight
//   bumps the revision, so the stale response is recorded in
//   history only -- it never overwrites the newer confirmed
//   address, and a later clear cannot revive it. The quota
//   reservation stays charged; the outcome reports superseded.
// - Conflicting clear: clearing a manual value returns the
//   complete canonical group's assessed state (atomic RPC
//   records in SQL, reconciled group in memory), never one
//   representative row presented as effective. A still-
//   conflicted alias estimate stays excluded and flagged.

import {
  AtomicQuotaCounter,
  PropertyValueForbiddenError,
  PropertyValueNotFoundError,
  RentCastGateOffError,
  RentCastQuotaExceededError,
  assessPropertyValue,
  buildPropertyValueCoverage,
  canonicalPropertyValueId,
  isPropertyValuesConfigured,
  mergePropertyRoster,
  quotaMonthKey,
  reconcilePropertyValueRecords,
  refreshSummary,
  resolvePropertyAddress,
} from "./propertyValues";

function requireId(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required.`);
  }
  return value.trim();
}

function requireCanonicalPropertyId(value) {
  const raw = requireId(value, "Property id");
  const canonical = canonicalPropertyValueId(raw);
  if (!canonical) throw new PropertyValueNotFoundError();
  return canonical;
}

function requireWriter(actor) {
  if (!actor || actor.canWrite !== true || !actor.userId) {
    throw new PropertyValueForbiddenError();
  }
  return actor;
}

export class InMemoryPropertyValueRepository {
  // roster: [{ ownerId, propertyId, name, canonicalAddress }]
  //   (raw alias IDs allowed; merged to canonical properties)
  // records: stored rows, raw alias IDs preserved until a write
  //   supersedes them, so collision reconciliation is exercised.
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
    const canonical = canonicalPropertyValueId(propertyId);
    if (!canonical) return null;
    return (
      mergePropertyRoster(
        this.roster.filter((property) => property.ownerId === ownerId),
      ).find((property) => property.propertyId === canonical) ?? null
    );
  }

  assertWritableProperty(ownerId, actor, propertyId) {
    requireWriter(actor);
    const property = this.rosterProperty(ownerId, propertyId);
    if (!property) throw new PropertyValueNotFoundError();
    return property;
  }

  ownerRecords(ownerId) {
    return [...this.records.values()].filter(
      (record) => record.ownerId === ownerId,
    );
  }

  groupRevision(ownerId, canonical) {
    return Math.max(
      0,
      ...this.ownerRecords(ownerId)
        .filter(
          (record) => canonicalPropertyValueId(record.propertyId) === canonical,
        )
        .map((record) =>
          Number.isSafeInteger(record.addressRevision)
            ? record.addressRevision
            : 0,
        ),
    );
  }

  // Synchronous check-and-increment on the single billing-scope
  // counter: atomic in this process even under Promise.all
  // concurrency (no await inside). Two owners at 49: exactly one
  // reservation passes; the aggregate can never exceed 50.
  // Unassigned/missing and address-ambiguous properties are
  // refused before the counter moves.
  reserveQuota(ownerId, monthKey, actor, propertyId) {
    requireId(ownerId, "Owner id");
    const property = this.assertWritableProperty(ownerId, actor, propertyId);
    if (property.addressAmbiguous) {
      throw new Error(
        "This property's units show different addresses on file. " +
          "Confirm the property address on the property record first, then refresh.",
      );
    }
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
    return mergePropertyRoster(
      this.roster.filter((property) => property.ownerId === ownerId),
    );
  }

  async list(ownerId) {
    return this.ownerRecords(ownerId).sort((a, b) =>
      String(a.propertyId).localeCompare(String(b.propertyId)),
    );
  }

  async get(ownerId, propertyId) {
    const canonical = canonicalPropertyValueId(propertyId);
    if (!canonical) return null;
    return reconcilePropertyValueRecords(this.ownerRecords(ownerId), canonical)
      .record;
  }

  // Remove alias rows for a canonical property after copying any
  // valued provenance to history. Returns the reconciled base
  // record to preserve fields from; on an incompatible collision
  // the base value fields are cleared so a resolving write never
  // silently selects one side's value.
  supersedeAliasRecords(ownerId, canonical) {
    const { record, valueConflict } = reconcilePropertyValueRecords(
      this.ownerRecords(ownerId),
      canonical,
    );
    for (const [key, stored] of [...this.records.entries()]) {
      if (stored.ownerId !== ownerId) continue;
      if (canonicalPropertyValueId(stored.propertyId) !== canonical) continue;
      if (stored.propertyId !== canonical) {
        if (stored.manualValueCents != null) {
          this.history.push({
            ownerId,
            propertyId: canonical,
            source: "manual",
            valueCents: stored.manualValueCents,
            retrievedAt: stored.manualSetAt ?? null,
            address: stored.manualAddress ?? stored.address ?? null,
            supersededPropertyId: stored.propertyId,
          });
        }
        if (stored.estimateValueCents != null) {
          this.history.push({
            ownerId,
            propertyId: canonical,
            source: stored.estimateSource || "rentcast",
            valueCents: stored.estimateValueCents,
            retrievedAt: stored.estimateRetrievedAt ?? null,
            address: stored.estimateAddress ?? null,
            supersededPropertyId: stored.propertyId,
          });
        }
      }
      this.records.delete(key);
    }
    if (!record) return null;
    if (!valueConflict) return { ...record };
    return {
      ownerId,
      propertyId: canonical,
      address: record.address ?? null,
      estimateValueCents: null,
      estimateRangeLowCents: null,
      estimateRangeHighCents: null,
      estimateSource: null,
      estimateRetrievedAt: null,
      estimateAddress: null,
      estimateRawPayload: null,
      manualValueCents: null,
      manualSetAt: null,
      manualAddress: null,
    };
  }

  async saveEstimate(ownerId, actor, propertyId, address, estimate, isCorrection = false, expectedAddressRevision = null) {
    const canonical = requireCanonicalPropertyId(propertyId);
    const property = this.assertWritableProperty(ownerId, actor, canonical);
    const existing = await this.get(ownerId, canonical);
    // Re-bind at the persistence boundary, mirroring the SQL RPC:
    // if the canonical address changed while the provider call
    // was in flight, the estimate for the old address is refused
    // rather than attached to the new address.
    const bound = resolvePropertyAddress({
      canonicalAddress: property.canonicalAddress ?? null,
      storedAddress: existing?.valueConflict ? null : existing?.address ?? null,
      suppliedAddress: address,
      addressAmbiguous: property.addressAmbiguous,
      conflictingAddresses: property.conflictingAddresses,
    });
    if (bound.isCorrection !== isCorrection && bound.address !== address) {
      throw new Error("Address does not match the property on file.");
    }
    if (!Number.isSafeInteger(estimate?.valueCents) || estimate.valueCents < 0) {
      throw new Error("invalid property value estimate");
    }
    // Compare-and-set fence: a confirmed-state edit after this
    // refresh was dispatched (manual set/clear, another refresh)
    // supersedes the in-flight response. History keeps the
    // provenance; the current record/address are untouched.
    const currentRevision = this.groupRevision(ownerId, canonical);
    if (
      expectedAddressRevision !== null &&
      expectedAddressRevision !== currentRevision
    ) {
      this.history.push({
        ownerId,
        propertyId: canonical,
        ...estimate,
        address: bound.address,
        superseded: true,
      });
      const current = await this.get(ownerId, canonical);
      return Object.freeze({
        ...(current ?? {
          ownerId,
          propertyId: canonical,
          address: null,
          estimateValueCents: null,
          estimateAddress: null,
          manualValueCents: null,
          manualAddress: null,
          valueConflict: false,
        }),
        addressRevision: currentRevision,
        superseded: true,
      });
    }
    const base = this.supersedeAliasRecords(ownerId, canonical) ?? {
      ownerId,
      manualValueCents: null,
      manualSetAt: null,
      manualAddress: null,
    };
    const record = {
      ...base,
      ownerId,
      propertyId: canonical,
      address: bound.address,
      estimateValueCents: estimate.valueCents,
      estimateRangeLowCents: estimate.rangeLowCents,
      estimateRangeHighCents: estimate.rangeHighCents,
      estimateSource: estimate.source,
      estimateRetrievedAt: estimate.retrievedAt,
      estimateAddress: bound.address,
      estimateRawPayload: estimate.rawPayload ?? null,
      addressRevision: currentRevision + 1,
    };
    delete record.superseded;
    delete record.valueConflict;
    delete record.sourcePropertyIds;
    delete record.canonicalPropertyId;
    this.records.set(`${ownerId}:${canonical}`, record);
    this.history.push({
      ownerId,
      propertyId: canonical,
      ...estimate,
      address: bound.address,
    });
    return record;
  }

  async setManualOverride(ownerId, actor, propertyId, valueCents, setAt, address = null, isCorrection = false) {
    const canonical = requireCanonicalPropertyId(propertyId);
    const property = this.assertWritableProperty(ownerId, actor, canonical);
    if (!Number.isSafeInteger(valueCents) || valueCents < 0) {
      throw new Error("invalid manual property value");
    }
    const existing = await this.get(ownerId, canonical);
    let boundAddress = null;
    if (address != null) {
      boundAddress = resolvePropertyAddress({
        canonicalAddress: property.canonicalAddress ?? null,
        storedAddress: existing?.address ?? null,
        suppliedAddress: address,
        addressAmbiguous: property.addressAmbiguous,
        conflictingAddresses: property.conflictingAddresses,
        allowAmbiguousCorrection: true,
      }).address;
    } else if (property.addressAmbiguous) {
      throw new Error(
        "This property's units show different addresses on file. " +
          "Enter the confirmed full address for the manual value, " +
          "or fix the property record first.",
      );
    } else if (property.canonicalAddress) {
      boundAddress = property.canonicalAddress;
    } else {
      boundAddress = existing?.address ?? null;
    }
    void isCorrection;
    const currentRevision = this.groupRevision(ownerId, canonical);
    const base = this.supersedeAliasRecords(ownerId, canonical) ?? {
      ownerId,
      estimateValueCents: null,
      estimateRangeLowCents: null,
      estimateRangeHighCents: null,
      estimateSource: null,
      estimateRetrievedAt: null,
      estimateAddress: null,
    };
    const record = {
      ...base,
      ownerId,
      propertyId: canonical,
      // Current address moves with the manual confirmation; the
      // estimate and its provenance address are untouched, so a
      // later clear cannot revive a wrong-address estimate.
      address: boundAddress ?? base.address ?? null,
      manualValueCents: valueCents,
      manualSetAt: setAt,
      manualAddress: boundAddress,
      addressRevision: currentRevision + 1,
    };
    delete record.superseded;
    delete record.valueConflict;
    delete record.sourcePropertyIds;
    delete record.canonicalPropertyId;
    this.records.set(`${ownerId}:${canonical}`, record);
    this.history.push({
      ownerId,
      propertyId: canonical,
      source: "manual",
      valueCents,
      retrievedAt: setAt,
      address: boundAddress,
    });
    return record;
  }

  async clearManualOverride(ownerId, actor, propertyId) {
    const canonical = requireCanonicalPropertyId(propertyId);
    this.assertWritableProperty(ownerId, actor, canonical);
    const group = this.ownerRecords(ownerId).filter(
      (record) => canonicalPropertyValueId(record.propertyId) === canonical,
    );
    if (group.length === 0) {
      // First clear on an absent group persists a revision
      // witness (mirrors the SQL RPC) so a pending first
      // estimate dispatched at revision 0 is fenced.
      this.records.set(`${ownerId}:${canonical}`, {
        ownerId,
        propertyId: canonical,
        address: null,
        estimateValueCents: null,
        estimateRangeLowCents: null,
        estimateRangeHighCents: null,
        estimateSource: null,
        estimateRetrievedAt: null,
        estimateAddress: null,
        manualValueCents: null,
        manualSetAt: null,
        manualAddress: null,
        addressRevision: 1,
      });
      return this.get(ownerId, canonical);
    }
    // One override path: clearing by canonical or alias clears
    // the manual value on every alias row. Estimate provenance
    // and the current address stay exactly as they were.
    for (const stored of group) {
      const cleared = {
        ...stored,
        manualValueCents: null,
        manualSetAt: null,
        manualAddress: null,
        // Clearing is a confirmed-state edit: it fences any
        // refresh dispatched before the clear.
        addressRevision:
          (Number.isSafeInteger(stored.addressRevision)
            ? stored.addressRevision
            : 0) + 1,
      };
      delete cleared.superseded;
      if (group.length === 1 && stored.propertyId !== canonical) {
        this.records.delete(`${ownerId}:${stored.propertyId}`);
        cleared.propertyId = canonical;
        this.records.set(`${ownerId}:${canonical}`, cleared);
      } else {
        this.records.set(`${ownerId}:${stored.propertyId}`, cleared);
      }
    }
    return this.get(ownerId, canonical);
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

  async function readQuotaRemaining() {
    if (!repository.quotaRemaining) return null;
    try {
      const remaining = await repository.quotaRemaining(quotaMonthKey(clock()));
      return Number.isFinite(remaining) ? remaining : null;
    } catch {
      // Unknown, never invented.
      return null;
    }
  }

  // Roster-based list: every canonical roster property exactly
  // once, values left-joined, unknown != 0, removed/unknown rows
  // disclosed and excluded from the total. All three surfaces
  // render this.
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
      quotaRemaining: await readQuotaRemaining(),
    });
  }

  async function rosterPropertyOrThrow(owner, canonical) {
    const roster = mergePropertyRoster(await repository.listRoster(owner));
    const property = roster.find((entry) => entry.propertyId === canonical);
    if (!property) throw new PropertyValueNotFoundError();
    return property;
  }

  function assessFor(rosterProperty, record) {
    return assessPropertyValue(record, {
      canonicalAddress: rosterProperty.canonicalAddress ?? null,
      addressAmbiguous: rosterProperty.addressAmbiguous === true,
      conflictingAddresses: rosterProperty.conflictingAddresses ?? [],
      valueConflict: record?.valueConflict === true,
    });
  }

  // One manual refresh. Counts against the same billing-scope
  // 50/month cap as the monthly run. Order matters: config ->
  // write right -> canonical roster property -> address binding
  // (ambiguity refused) -> reserve quota (atomic) -> fetch ->
  // save (re-bound at persistence). Denied/invalid requests
  // cause no quota burn, no provider call, no writes. A failure
  // after reservation still counts (the request reached
  // RentCast).
  async function refreshProperty(ownerId, propertyId, address, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    const property = requireCanonicalPropertyId(propertyId);
    requireWriter(actor);
    const rosterProperty = await rosterPropertyOrThrow(owner, property);
    const existing = await repository.get(owner, property);
    const bound = resolvePropertyAddress({
      canonicalAddress: rosterProperty.canonicalAddress ?? null,
      storedAddress: existing?.valueConflict ? null : existing?.address ?? null,
      suppliedAddress: address ?? null,
      addressAmbiguous: rosterProperty.addressAmbiguous === true,
      conflictingAddresses: rosterProperty.conflictingAddresses ?? [],
    });
    const expectedAddressRevision = Number.isSafeInteger(
      existing?.addressRevision,
    )
      ? existing.addressRevision
      : 0;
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
      expectedAddressRevision,
    );
    const freshRosterProperty = await rosterPropertyOrThrow(owner, property);
    return Object.freeze({
      record,
      effective: assessFor(freshRosterProperty, record).effective,
      superseded: record?.superseded === true,
      quotaUsed: reservation.used,
      quotaRemaining: reservation.remaining,
    });
  }

  // Monthly/batch run over the owner's authoritative canonical
  // roster (never a caller-supplied list, so arbitrary IDs
  // cannot burn quota or create records). Skips properties with
  // an applicable manual value (saves quota), skips alias-value
  // conflicts for explicit resolution, skips properties with no
  // usable/ambiguous address without burning quota, stops
  // cleanly at the cap, and reports in plain words. Remaining
  // quota is re-read from the authoritative counter after the
  // batch -- failures after reservation still charged -- and is
  // unknown (null) if that read fails, never invented. No cron
  // is wired while the gate is off.
  async function refreshAll(ownerId, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    requireWriter(actor);
    const roster = mergePropertyRoster(await repository.listRoster(owner));
    const records = await repository.list(owner);
    const coverage = buildPropertyValueCoverage(roster, records);
    const rowByProperty = new Map(
      coverage.rows.map((row) => [row.propertyId, row]),
    );
    let updated = 0;
    let skippedManual = 0;
    let failed = 0;
    let needsAddress = 0;
    let conflicts = 0;
    let superseded = 0;
    let quotaExceeded = false;
    const failures = [];
    for (const property of roster) {
      const propertyId = property.propertyId;
      const row = rowByProperty.get(propertyId);
      if (row?.valueConflict) {
        conflicts += 1;
        failures.push({
          propertyId,
          message:
            "Saved values conflict under this property's aliases. " +
            "Set a manual value or refresh this property to resolve it.",
        });
        continue;
      }
      if (row?.value?.source === "manual") {
        skippedManual += 1;
        continue;
      }
      if (property.addressAmbiguous) {
        needsAddress += 1;
        failures.push({
          propertyId,
          message:
            "This property's units show different addresses on file. " +
            "Confirm the property address on the property record first, then refresh.",
        });
        continue;
      }
      try {
        const result = await refreshProperty(owner, propertyId, null, actor);
        if (result.superseded) {
          superseded += 1;
          failures.push({
            propertyId,
            message:
              "A newer confirmed value or address was saved while " +
              "refreshing, so this estimate was not applied.",
          });
        } else {
          updated += 1;
        }
      } catch (error) {
        if (error instanceof RentCastQuotaExceededError) {
          quotaExceeded = true;
          failures.push({ propertyId, message: error.message });
          break;
        }
        if (
          /no address on file|full property address|different addresses/i.test(
            error?.message ?? "",
          )
        ) {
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
    // Authoritative re-read: a provider/persistence failure after
    // reservation already charged the counter, so any snapshot
    // from before the loop (or from the last success) is stale.
    let remaining = await readQuotaRemaining();
    if (remaining === null && quotaExceeded) {
      // The reservation refusal itself proves the cap was hit.
      remaining = 0;
    }
    return Object.freeze({
      updated,
      skippedManual,
      failed,
      needsAddress,
      conflicts,
      superseded,
      quotaRemaining: remaining,
      failures: Object.freeze(failures),
      summary: refreshSummary({
        updated,
        skippedManual,
        failed,
        needsAddress,
        conflicts,
        superseded,
        remaining,
      }),
    });
  }

  async function setManualOverride(ownerId, propertyId, valueCents, address, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    const property = requireCanonicalPropertyId(propertyId);
    requireWriter(actor);
    if (!Number.isSafeInteger(valueCents) || valueCents < 0) {
      throw new Error("Manual value must be a non-negative amount.");
    }
    const rosterProperty = await rosterPropertyOrThrow(owner, property);
    const existing = await repository.get(owner, property);
    // Address is optional for a manual value unless units
    // disagree; when supplied it must bind to the canonical
    // property / validated correction / confirmed address.
    let bound = null;
    if (address != null && String(address).trim() !== "") {
      bound = resolvePropertyAddress({
        canonicalAddress: rosterProperty.canonicalAddress ?? null,
        storedAddress: existing?.address ?? null,
        suppliedAddress: address,
        addressAmbiguous: rosterProperty.addressAmbiguous === true,
        conflictingAddresses: rosterProperty.conflictingAddresses ?? [],
        allowAmbiguousCorrection: true,
      });
    } else if (rosterProperty.addressAmbiguous) {
      throw new Error(
        "This property's units show different addresses on file. " +
          "Enter the confirmed full address for the manual value, " +
          "or fix the property record first.",
      );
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
    return Object.freeze({
      record,
      effective: assessFor(rosterProperty, record).effective,
    });
  }

  async function clearManualOverride(ownerId, propertyId, actor) {
    requireConfig();
    const owner = requireId(ownerId, "Owner id");
    const property = requireCanonicalPropertyId(propertyId);
    requireWriter(actor);
    const rosterProperty = await rosterPropertyOrThrow(owner, property);
    const record = await repository.clearManualOverride(owner, actor, property);
    const assessment = record ? assessFor(rosterProperty, record) : null;
    return Object.freeze({
      record,
      effective: assessment?.effective ?? null,
      needsRefresh: assessment?.needsRefresh ?? false,
      valueConflict: assessment?.valueConflict ?? false,
      estimateAddress: assessment?.estimateAddress ?? null,
      currentAddress: assessment?.currentAddress ?? null,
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
