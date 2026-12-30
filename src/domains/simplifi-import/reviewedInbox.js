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

export function summarizeReviewedInbox(rows) {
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
  inbox.has_reviewed_column =
    inbox.reviewed_count + inbox.needs_review_count > 0;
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
    return "This export has no Reviewed column, so FORGE can't tell which transactions you already reviewed in Simplifi.";
  }
  if (inbox.needs_review_count === 0) {
    return `Review inbox clear: all ${inbox.row_count.toLocaleString()} transactions are marked reviewed — nothing is waiting on review.`;
  }
  const reviewedVerb = inbox.reviewed_count === 1 ? "is" : "are";
  return `${inbox.needs_review_count.toLocaleString()} of ${inbox.row_count.toLocaleString()} transactions still need review in Simplifi; ${inbox.reviewed_count.toLocaleString()} ${reviewedVerb} marked reviewed.`;
}
