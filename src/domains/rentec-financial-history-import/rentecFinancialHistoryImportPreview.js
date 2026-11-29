// Read-only classifier for the Rentec financial-history resume import. Reuses Financial FORGE's
// own category classification (src/domains/knowledge) rather than reinventing it.
//
// Property identity across the legacy CSV import and the Rentec API import is resolved through
// the explicit alias map (canonicalPropertySlug in src/domains/property/propertyAliases.js),
// NOT by the raw label canonicalization alone: the two pipelines' source property labels differ
// ("1900 W. DECKER" vs "1900 WEST DECKER"), so the same house produced different slugs and the
// 2026-08-24 import duplicated ~996 legacy rows. evidenceKey canonicalizes before keying.
//
// Every Rentec transaction/split is classified into exactly one bucket:
//   - alreadyRepresented - an exact re-run match (same source_record_id under our own
//     source_system) or an evidence match against the historical CSV import (see the
//     group-reconciliation note below).
//   - safeMissing         - no existing row represents this transaction; safe to import.
//   - ambiguous           - reserved for a future ambiguity source; the current classification rules
//                            resolve every case deterministically (see below), so this is currently
//                            always 0, but the bucket stays part of the report schema.
//   - skippedByCutoff     - the transaction is dated on or before the import cutoffDate
//                            (default: the newest Rentec event_date already stored for this owner).
//                            Excluded by the SELECTED cutoff — a filter, not proof the row was
//                            already imported. The cutoff is applied FIRST, before every other
//                            check, so skippedByCutoff counts exactly the pre-cutoff rows.
//   - invalidDate         - the transaction has no real calendar date (missing, malformed, or
//                            impossible, e.g. '2026-99-99' or 'unknown'). Quarantined before
//                            every other check: never cutoff-compared, never evidence-matched,
//                            never given a financialEventRow, never reachable by the RPC.
//   - conflict            - the transaction's own category-implied direction (income/expense)
//                            disagrees with its actual signed amount - a likely refund/reversal/
//                            correction that must not be silently imported as ordinary rent or
//                            an ordinary expense.
//   - unsupported         - the category isn't in Financial FORGE's known category map, or the
//                            transaction's property can't be resolved to a known property. Failed
//                            closed: never guessed into a generic bucket.
//
// Legacy-CSV overlap is reconciled as evidence GROUPS, not independently per Rentec row. Every
// Rentec row that reaches evidence matching (i.e. it isn't already resolved by its own prior-run id,
// isn't unsupported, and isn't a conflict) is grouped by evidenceKey, in the same stable order the
// caller supplied rentecTransactions. Within a group, at most existingCount (the number of legacy
// financial_events rows sharing that exact evidence) is classified alreadyRepresented, in that
// stable order; any excess rows are safeMissing. This is the only sound way to reconcile
// financially-identical rows: testing each Rentec row against the same existing rows independently
// would let two distinct Rentec transactions that happen to share identical evidence both claim the
// same single existing row (silently dropping one real missing transaction), or flag every row in a
// group ambiguous even when the group's cardinalities actually reconcile exactly (e.g. 2 Rentec rows
// against 2 matching existing rows - both are safely represented, not ambiguous). Which specific
// excess-vs-represented row gets which label is arbitrary among financially-identical rows by
// definition, but the aggregate financial picture is exactly right either way, and stable ordering
// keeps a rerun deterministic before anything is actually imported (after import, the own-id check
// above takes over and grouping order stops mattering for that row).
import { PropertyId } from "@/domains/property/property-id";
import { canonicalPropertySlug } from "@/domains/property/propertyAliases";
import { CATEGORY_MAP } from "@/domains/knowledge/category-map";
import { categoryNormalizer } from "@/domains/knowledge/category-normalizer";

export const RENTEC_HISTORY_SOURCE_SYSTEM = "rentec_api";
export const RENTEC_HISTORY_IMPORT_GENERATION = "rentec_api_v1";
const NO_SPLIT_SENTINEL = "none";
const CLASSIFICATIONS = Object.freeze(["alreadyRepresented", "safeMissing", "ambiguous", "conflict", "unsupported", "skippedByCutoff", "invalidDate"]);

// A cutoff is a plain calendar date, YYYY-MM-DD. String comparison on that shape is chronological,
// so "2026-08-23" <= "2026-08-23" is true (on-cutoff is excluded: the boundary is strictly
// after) and "2026-08-24" > "2026-08-23" is true. Anything else is rejected, never coerced.
const CUTOFF_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// The one canonical calendar-date parser for this module — used for the explicit cutoff, for
// stored event dates, and for Rentec transaction dates alike, so the three can never disagree
// about what a date is. Returns the YYYY-MM-DD string, or null when the value is not a real
// calendar date. Strict on purpose: the WHOLE string must be YYYY-MM-DD and a real date — no
// slicing a longer string, no String() coercion of arrays/numbers/objects, no guessing. The
// Rentec client already slices transaction_time to 10 chars (or null when missing), so a
// transaction date arriving here is either a plain date or garbage; garbage is quarantined
// by the caller, never coerced into a comparison, an evidence key, or an RPC row.
export function parseCalendarDate(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!CUTOFF_DATE_PATTERN.test(text)) return null;
  const [year, month, day] = text.split("-").map(Number);
  const roundTrip = new Date(Date.UTC(year, month - 1, day));
  if (roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() !== month - 1 || roundTrip.getUTCDate() !== day) return null;
  return text;
}

export function parseCutoffDate(value) {
  // An explicit cutoff must be a string holding a real calendar date. Anything else is
  // rejected, never coerced: String(["2026-08-23"]) used to coerce to "2026-08-23" and pass.
  // Blank/null semantics are one consistent rule everywhere: null/undefined means "omitted"
  // (the caller resolves the default); a present-but-blank string is invalid input.
  if (typeof value !== "string") {
    throw new Error(`Invalid cutoffDate: expected a YYYY-MM-DD date string, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}.`);
  }
  const date = parseCalendarDate(value);
  if (!date) {
    throw new Error(`Invalid cutoffDate "${value}": expected a YYYY-MM-DD real calendar date.`);
  }
  return date;
}

// Newest event_date among the owner's ACTIVE rows already stored under either Rentec source
// system (the legacy CSV import and this importer's own rentec_api rows). That date is the
// SUGGESTED delta-import default — a suggestion, not a completed-coverage watermark: a partial
// approval, a same-date partial, or a failed batch can leave real transactions un-imported even
// after this date advances, so the routes surface it as a candidate and the operator confirms
// (or overrides with an earlier explicit cutoff) rather than the system treating it as proof
// of coverage. Inactive / soft-deleted rows never anchor the cutoff — a deleted row is not
// evidence of coverage. Stored dates must be real calendar dates to anchor it (canonical
// parser — a shape-only check used to let '2026-99-99' through).
export function maxRentecEventDate(existingFinancialEvents = []) {
  let max = null;
  for (const event of existingFinancialEvents) {
    if (!isActiveEvent(event)) continue;
    if (event.source_system !== LEGACY_CSV_SOURCE_SYSTEM && event.source_system !== RENTEC_HISTORY_SOURCE_SYSTEM) continue;
    const date = parseCalendarDate(event.event_date);
    if (!date) continue;
    if (max === null || date > max) max = date;
  }
  return max;
}

// Resolves the effective cutoff for one preview/approve call: an explicit caller-supplied
// cutoffDate wins (validated — throws on invalid format); otherwise the default is the newest
// stored Rentec event date. Returns null when there is no explicit cutoff AND no prior Rentec
// history at all — the caller must refuse that case (400), never silently run a full-history
// import. Blank/null rule (one consistent rule everywhere): null/undefined means "omitted";
// a present-but-blank string is invalid and throws via parseCutoffDate.
export function resolveImportCutoffDate({ cutoffDate, existingFinancialEvents = [] } = {}) {
  if (cutoffDate !== undefined && cutoffDate !== null) {
    return parseCutoffDate(cutoffDate);
  }
  return maxRentecEventDate(existingFinancialEvents);
}

// The historical CSV import's own source_record_id space
// ("rentec-{date}-{csvRowIndex}-{income|expense}") has no relationship to Rentec's real
// transaction_id/split_id - comparing against it must use evidence, never identity.
const LEGACY_CSV_SOURCE_SYSTEM = "rentec";
const UNASSIGNED_PROPERTY_KEY = "unassigned";

export function compositeSourceRecordId(transactionId, splitId) {
  return `${transactionId}:${splitId || NO_SPLIT_SENTINEL}`;
}

function resolvePropertySlug(rentecPropertyId, propertyLabelById) {
  const label = propertyLabelById.get(String(rentecPropertyId));
  if (!label) return null;
  return PropertyId.fromSourceName(label).toString();
}

function evidenceKey({ propertySlug, transactionDate, absAmountCents, transactionKind, normalizedCategory }) {
  // The raw label canonicalization (PropertyId.fromSourceName) is NOT sufficient across
  // pipelines: the legacy CSV import and the Rentec API import used different source property
  // labels ("605 DEWITT" vs "605 SOUTH DEWITT"), so the same house produced different slugs.
  // Evidence matching therefore keys on the canonical slug via the explicit alias map
  // (canonicalPropertySlug) — without this, legacy rows never match and their API twins get
  // imported as duplicates (the 2026-08-24 run's ~996-row failure).
  return [canonicalPropertySlug(propertySlug) || UNASSIGNED_PROPERTY_KEY, transactionDate, absAmountCents, transactionKind, normalizedCategory].join("|");
}

function isActiveEvent(event) {
  return Boolean(event) && event.status !== "inactive" && event.status !== "deleted" && event.is_deleted !== true;
}

function yearOf(dateLike) {
  return String(dateLike || "").slice(0, 4);
}

function addToYearTotals(map, year, kind, cents) {
  if (!year) return;
  if (!map.has(year)) map.set(year, { incomeCents: 0, expensesCents: 0, count: 0 });
  const bucket = map.get(year);
  bucket.count += 1;
  if (kind === "income") bucket.incomeCents += cents;
  else if (kind === "expense") bucket.expensesCents += cents;
}

function mapToObject(map) {
  return Object.freeze(Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => [key, Object.freeze({ ...value })])));
}

export function buildRentecFinancialHistoryImportPreview({
  rentecTransactions = [], existingFinancialEvents = [], propertyLabelById = new Map(),
  // Optional delta-import cutoff (YYYY-MM-DD). Rows dated on or before it are excluded from
  // candidates as skippedByCutoff — the boundary is strictly after. That is a filter, not proof
  // of prior coverage: a partial approval or a failed batch can leave rows dated on the cutoff
  // un-imported. Omitted means no cutoff (full-history preview); the routes compute the default
  // (newest stored Rentec event_date) and fail closed when there is no prior history to default from.
  cutoffDate,
  // rentec_api must count as a safe existing source for both income and expense - it's this
  // importer's own source_system, and omitting it here would make a rerun's "existing" and
  // "expected post-import" totals understate history by exactly what a prior approved import
  // already added (the row itself is still correctly excluded from a new import via the own-id
  // check below; this only affects the totals reported alongside that).
  safeIncomeSources = new Set(["rentec", "rentec_api", "forge_rental_payment"]),
  safeExpenseSources = new Set(["rentec", "rentec_api", "manual"]),
} = {}, { fetchedAt = new Date().toISOString() } = {}) {
  // Throws on an invalid explicit cutoff; null when omitted (no cutoff applied).
  const effectiveCutoff = cutoffDate === undefined || cutoffDate === null ? null : parseCutoffDate(cutoffDate);
  const existingByOwnSourceId = new Map();
  const existingByEvidence = new Map();
  const existingSafeTotalsByYear = new Map();

  for (const event of existingFinancialEvents) {
    if (!isActiveEvent(event)) continue;
    if (event.source_system === RENTEC_HISTORY_SOURCE_SYSTEM && event.source_record_id) {
      existingByOwnSourceId.set(event.source_record_id, event);
    }
    if (event.source_system === LEGACY_CSV_SOURCE_SYSTEM) {
      const cents = Math.round(Math.abs(Number(event.amount)) * 100);
      const key = evidenceKey({
        propertySlug: event.property_id, transactionDate: event.event_date, absAmountCents: cents,
        transactionKind: event.transaction_kind, normalizedCategory: event.normalized_category,
      });
      const list = existingByEvidence.get(key) || [];
      list.push(event);
      existingByEvidence.set(key, list);
    }
    const kind = event.transaction_kind;
    const cents = Math.round(Math.abs(Number(event.amount)) * 100);
    const isSafe = (kind === "income" && safeIncomeSources.has(event.source_system))
      || (kind === "expense" && safeExpenseSources.has(event.source_system));
    if (isSafe) addToYearTotals(existingSafeTotalsByYear, yearOf(event.event_date), kind, cents);
  }

  const results = new Array(rentecTransactions.length);
  const classificationCounts = Object.fromEntries(CLASSIFICATIONS.map((key) => [key, 0]));
  const sourceTotalsByYear = new Map();
  const skippedByCutoffTotalsByYear = new Map();
  const expectedPostImportTotalsByYear = new Map([...existingSafeTotalsByYear.entries()].map(([year, totals]) => [year, { ...totals }]));

  // Rows that survive every early check (own-id, category, property, direction/sign) are not
  // classified immediately - they're grouped by evidenceKey (in stable, original order) so overlap
  // against the legacy CSV import can be reconciled as a group in the second pass below.
  const pendingGroups = new Map();

  rentecTransactions.forEach((row, index) => {
    const absAmountCents = Math.abs(Number(row.amountCents || 0));
    const year = yearOf(row.transactionDate);
    addToYearTotals(sourceTotalsByYear, year, row.amountCents >= 0 ? "income" : "expense", absAmountCents);

    const sourceRecordId = compositeSourceRecordId(row.transactionId, row.splitId);
    const base = {
      sourceRecordId, transactionId: row.transactionId, splitId: row.splitId,
      rentecPropertyId: row.propertyId, transactionDate: row.transactionDate,
      amountCents: row.amountCents, categoryName: row.categoryName,
    };

    const settle = (item, classification) => {
      results[index] = Object.freeze(item);
      classificationCounts[classification] += 1;
    };

    // Invalid date first, before the cutoff and before every other check: a row with no real
    // calendar date cannot be cutoff-compared, evidence-matched by date, or safely written
    // (the approval RPC requires event_date), so it is quarantined here and never reaches a
    // candidate, a batch plan, or the RPC. Never guess or coerce the date.
    const rowDate = parseCalendarDate(row.transactionDate);
    if (!rowDate) {
      settle({
        ...base,
        classification: "invalidDate",
        reason: `Transaction date ${JSON.stringify(row.transactionDate ?? "")} is missing or not a real calendar date (expected YYYY-MM-DD); excluded from import candidates.`,
      }, "invalidDate");
      return;
    }

    // Cutoff next, before every other check: a row dated on or before the cutoff is excluded
    // by the selected cutoff — a filter, not proof it was already imported. Only rows with a
    // real YYYY-MM-DD date reach this comparison (invalid dates were quarantined above).
    if (effectiveCutoff && rowDate <= effectiveCutoff) {
      settle({
        ...base,
        classification: "skippedByCutoff",
        reason: `Transaction date ${row.transactionDate} is on or before the selected import cutoff ${effectiveCutoff}; excluded by the selected cutoff (a filter, not proof of prior coverage).`,
      }, "skippedByCutoff");
      addToYearTotals(skippedByCutoffTotalsByYear, year, row.amountCents >= 0 ? "income" : "expense", absAmountCents);
      return;
    }

    if (existingByOwnSourceId.has(sourceRecordId)) {
      settle({ ...base, classification: "alreadyRepresented", reason: "Already imported in a prior run of this importer." }, "alreadyRepresented");
      return;
    }

    const baseCategory = categoryNormalizer.extractBaseCategory(row.categoryName || "");
    const known = CATEGORY_MAP[baseCategory];
    if (!known) {
      settle({ ...base, classification: "unsupported", reason: `Category "${row.categoryName}" is not in Financial FORGE's known category map.` }, "unsupported");
      return;
    }

    const propertySlug = resolvePropertySlug(row.propertyId, propertyLabelById);
    if (row.propertyId && !propertySlug) {
      settle({ ...base, classification: "unsupported", reason: `Rentec property ${row.propertyId} could not be resolved to a known property.` }, "unsupported");
      return;
    }

    // Intended kinds, verified against the approval RPC (migration
    // 20260823000000_add_rentec_financial_history_import.sql): the category map yields only
    // income, expense, asset_purchase, and transfer kinds, and the RPC accepts
    // ('income','expense','asset_purchase','asset_sale','liability_payment','transfer') — so
    // every kind this classifier can emit is inside the RPC's enum, and the batch plan buckets
    // non-income/expense kinds as otherCents. This slice changes no kind eligibility; the
    // "income/charges only" scope is the Rentec history this importer reads, not a kind filter.
    const { transactionKind, normalizedCategory, taxDeductible, affectsNOI, capitalized } = known;
    if (transactionKind === "income" && row.amountCents < 0) {
      settle({ ...base, classification: "conflict", reason: `"${row.categoryName}" is an income category but the amount is negative - a likely refund or reversal. Not imported automatically.` }, "conflict");
      return;
    }
    if (transactionKind === "expense" && row.amountCents > 0) {
      settle({ ...base, classification: "conflict", reason: `"${row.categoryName}" is an expense category but the amount is positive - a likely refund or correction. Not imported automatically.` }, "conflict");
      return;
    }

    const key = evidenceKey({ propertySlug, transactionDate: row.transactionDate, absAmountCents, transactionKind, normalizedCategory });
    const group = pendingGroups.get(key) || [];
    group.push({
      index, base, row, propertySlug, transactionKind, normalizedCategory,
      taxDeductible, affectsNOI, capitalized, absAmountCents, year,
    });
    pendingGroups.set(key, group);
  });

  for (const [key, group] of pendingGroups) {
    const existingCount = (existingByEvidence.get(key) || []).length;
    const numRepresented = Math.min(existingCount, group.length);

    group.forEach((pending, position) => {
      const { index, base } = pending;

      if (position < numRepresented) {
        results[index] = Object.freeze({ ...base, classification: "alreadyRepresented", reason: "Matches an existing historical-import record on property, date, amount, direction, and category." });
        classificationCounts.alreadyRepresented += 1;
        return;
      }

      const { row, propertySlug, transactionKind, normalizedCategory, taxDeductible, affectsNOI, capitalized, absAmountCents, year } = pending;
      const financialEventRow = Object.freeze({
        property_id: propertySlug,
        event_date: row.transactionDate,
        description: row.categoryName,
        amount: Math.round(absAmountCents) / 100,
        transaction_kind: transactionKind,
        normalized_category: normalizedCategory,
        tax_deductible: taxDeductible,
        affects_noi: affectsNOI,
        capitalized: capitalized,
        source_system: RENTEC_HISTORY_SOURCE_SYSTEM,
        source_record_id: base.sourceRecordId,
        metadata: Object.freeze({
          rentec_transaction_id: row.transactionId,
          rentec_split_id: row.splitId,
          rentec_category_id: row.categoryId,
          rentec_category_name: row.categoryName,
          rentec_property_id: row.propertyId,
          rentec_renter_id: row.renterId,
          rentec_bank_id: row.bankId,
          rentec_owner_id: row.rentecOwnerId,
          rentec_vendor_id: row.vendorId,
          rentec_check_num: row.checkNum,
          rentec_pmt_type: row.pmtType,
          rentec_notes: row.notes,
          import_generation: RENTEC_HISTORY_IMPORT_GENERATION,
          fetched_at: fetchedAt,
        }),
      });
      results[index] = Object.freeze({ ...base, classification: "safeMissing", propertySlug, financialEventRow });
      classificationCounts.safeMissing += 1;
      addToYearTotals(expectedPostImportTotalsByYear, year, transactionKind, absAmountCents);
    });
  }

  // Reporting caveats, shown with the preview (the UI renders these verbatim):
  // - The cutoff is a filter, not proof of coverage — see the first note.
  // - skippedByCutoffTotalsByYear splits by the SIGN of the source amount, not by the
  //   normalized category: a positive-amount expense row lands in incomeCents. The totals
  //   are raw source-sign totals, not verified income/expense.
  // - expectedPostImportTotalsByYear counts every safeMissing row, INCLUDING the ones the
  //   batch plan holds back (Commissions-category rows and $0 rows). Batch totals therefore
  //   do not reconcile to the expected totals without subtracting those exclusions.
  const notes = Object.freeze([
    "The cutoff is a filter, not proof of coverage: rows dated on or before it are excluded as 'excluded by selected cutoff', not as 'already covered'. A partial approval, a failed batch, or a same-date partial can leave real transactions un-imported even after the suggested default advances — re-preview with an earlier explicit cutoff to recover them.",
    "Transactions dated before the cutoff but edited in Rentec after import are not picked up by a date cutoff.",
    "A transaction dated exactly on the cutoff is excluded (the boundary is strictly after); re-preview with an earlier cutoff to include it.",
    "Skipped totals are raw source-sign totals (split by the sign of the source amount), not verified income/expense.",
    "Expected post-import totals include safe-missing rows held back from batches (Commissions-category rows and $0 rows); batch totals do not reconcile to all safe-missing rows without those exclusions.",
  ]);

  return Object.freeze({
    generatedAt: new Date().toISOString(),
    fetchedAt,
    // Effective cutoff applied to this preview (null = none). The routes echo it top-level too.
    cutoffDate: effectiveCutoff,
    // Plain-words notes about what the cutoff does and does not prove, and how the totals
    // relate to the batch plan. The UI renders these verbatim; they carry no raw transaction
    // content.
    notes,
    sourceTotalsByYear: mapToObject(sourceTotalsByYear),
    classificationCounts: Object.freeze(classificationCounts),
    skippedByCutoffTotalsByYear: mapToObject(skippedByCutoffTotalsByYear),
    items: Object.freeze(results),
    existingSafeTotalsByYear: mapToObject(existingSafeTotalsByYear),
    expectedPostImportTotalsByYear: mapToObject(expectedPostImportTotalsByYear),
  });
}
