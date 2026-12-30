// Simplifi-parity review inbox: Quicken Simplifi's core daily habit is clearing
// the unreviewed pile. The export carries that state in its Reviewed column;
// these pure helpers turn it into counts, a default import filter, and plain
// words. No node imports -- safe for the client panel and the server preview.
//
// Row contract: `reviewed` is true (marked reviewed in Simplifi), false
// (present in the export, not marked reviewed), or null (the export cannot
// tell us -- no Reviewed column, or an unrecognized value). Unknown is never
// silently treated as reviewed.

export const REVIEW_FILTERS = Object.freeze([
  Object.freeze({ id: "reviewed", label: "Reviewed only" }),
  Object.freeze({ id: "needs_review", label: "Needs review" }),
  Object.freeze({ id: "all", label: "All rows" }),
]);

// `options.hasReviewedColumn` is the actual header-presence bit from the
// parser. It must travel separately: when every Reviewed value is
// unrecognized, all rows are unknown and presence cannot be inferred
// from known true/false rows (ChatGPT Dec 30 P2). Without the bit we
// fall back to inference for legacy callers only.
export function summarizeReviewedInbox(rows, options = {}) {
  const list = rows ?? [];
  const inbox = {
    row_count: list.length,
    reviewed_count: 0,
    needs_review_count: 0,
    unknown_count: 0,
    approvable_reviewed_count: 0,
    approvable_needs_review_count: 0,
    approvable_unknown_count: 0,
    has_reviewed_column: false,
  };
  for (const row of list) {
    if (row?.reviewed === true) {
      inbox.reviewed_count += 1;
      if (row.approvable) inbox.approvable_reviewed_count += 1;
    } else if (row?.reviewed === false) {
      inbox.needs_review_count += 1;
      if (row.approvable) inbox.approvable_needs_review_count += 1;
    } else {
      inbox.unknown_count += 1;
      if (row?.approvable) inbox.approvable_unknown_count += 1;
    }
  }
  inbox.has_reviewed_column = typeof options?.hasReviewedColumn === "boolean"
    ? options.hasReviewedColumn
    : inbox.reviewed_count + inbox.needs_review_count > 0;
  return Object.freeze(inbox);
}

// Reviewed-only is the Simplifi habit (and what the import button always
// claimed), but only when the export actually carries review state -- an
// export without the column must not block importing altogether.
export function defaultReviewFilter(inbox) {
  return inbox?.has_reviewed_column ? "reviewed" : "all";
}

export function selectApprovableRows(rows, filter, limit = 500) {
  return (rows ?? [])
    .filter((row) => row?.approvable)
    .filter((row) => {
      if (filter === "reviewed") return row.reviewed === true;
      if (filter === "needs_review") return row.reviewed === false;
      return true;
    })
    .slice(0, limit);
}

export function describeReviewedInbox(inbox) {
  if (!inbox?.has_reviewed_column) {
    const unknown = inbox?.unknown_count ?? 0;
    const base = "This export has no Reviewed column, so FORGE can't tell which transactions you already reviewed in Simplifi.";
    return unknown > 0
      ? `${base} Review state is unknown for all ${unknown.toLocaleString()} transaction${unknown === 1 ? "" : "s"}; importing takes all rows.`
      : base;
  }
  const unknown = inbox.unknown_count ?? 0;
  // Clear only when every row is actually marked reviewed -- unknown
  // rows beside reviewed ones must never read as "nothing waiting".
  if (inbox.needs_review_count === 0 && unknown === 0) {
    if (inbox.row_count === 0) return "This export has a Reviewed column but no transactions.";
    return `Review inbox clear: all ${inbox.row_count.toLocaleString()} transactions are marked reviewed — nothing is waiting on review.`;
  }
  const parts = [];
  if (inbox.needs_review_count > 0) {
    parts.push(`${inbox.needs_review_count.toLocaleString()} of ${inbox.row_count.toLocaleString()} transactions still need review in Simplifi`);
  }
  if (unknown > 0) {
    parts.push(`${unknown.toLocaleString()} transaction${unknown === 1 ? " has" : "s have"} an unknown Reviewed value FORGE can't read`);
  }
  const reviewedVerb = inbox.reviewed_count === 1 ? "is" : "are";
  parts.push(`${inbox.reviewed_count.toLocaleString()} ${reviewedVerb} marked reviewed`);
  return `${parts.join("; ")}.`;
}

// Confirmation warning for the exact batch about to import. Known
// unreviewed and unknown are counted separately, and unknown rows are
// named even when no row is known-unreviewed -- silence here was the
// consent gap (ChatGPT Dec 30 P2). Empty only when every selected row
// is marked reviewed.
export function describeImportWarning(batch, inbox) {
  const list = batch ?? [];
  const unreviewed = list.filter((row) => row?.reviewed === false).length;
  const unknown = list.filter((row) => row?.reviewed !== true && row?.reviewed !== false).length;
  const parts = [];
  if (unreviewed > 0) {
    parts.push(`${unreviewed.toLocaleString()} transaction${unreviewed === 1 ? "" : "s"} not marked reviewed in Simplifi`);
  }
  if (unknown > 0) {
    parts.push(inbox?.has_reviewed_column
      ? `${unknown.toLocaleString()} transaction${unknown === 1 ? "" : "s"} with an unknown Reviewed value FORGE can't read`
      : `${unknown.toLocaleString()} transaction${unknown === 1 ? "" : "s"} whose review state is unknown (this export has no Reviewed column)`);
  }
  return parts.length ? ` This includes ${parts.join(" and ")}.` : "";
}
