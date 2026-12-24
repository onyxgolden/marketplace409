// Shared, paginated fetch of every financial_events row for one owner. Both the preview and
// approval routes need the FULL set to classify Rentec transactions correctly — Supabase's
// PostgREST layer caps a plain .select() at a default page size (1000 rows) regardless of how many
// rows actually match, and this owner already has more rows than that. A silently truncated fetch
// here doesn't just produce a wrong preview: the classifier's evidence-matching against the legacy
// CSV import only sees whichever rows happened to land in the truncated page, so it can
// misclassify an already-represented legacy transaction as safeMissing, and — since the approval
// route re-runs this same fetch to recompute its "fresh" classification before writing — approving
// that misclassified row would insert a real duplicate financial_events row under a new
// (rentec_api, composite id) that the database's own uniqueness constraint has no way to catch,
// because it never collides with the legacy row's completely different source_record_id format.
//
// FR3 (Slice 2B P1.1): the row ORDER of a paginated read without ORDER BY is
// unspecified in PostgreSQL/PostgREST — page boundaries can move between reads, and
// the Summary oracle's first-seen category order follows whatever order the pages
// happened to return. The Slice 2B SQL aggregate defines firstSeen as min(id), so
// the legacy oracle only agrees with the aggregate when the legacy read is itself
// id-ordered. Pass { order: "id" } for reads whose consumers depend on row order
// (the two Summary oracle call sites); the option is opt-in so every other caller
// keeps its existing behavior byte-identically (their builders sort internally).
// Ordering by id works even when id is not among the selected columns —
// PostgREST orders server-side on the column regardless of the select list.
const PAGE_SIZE = 1000;

export async function fetchAllOwnerFinancialEvents(database, ownerId, { columns, order } = {}) {
  const select = columns || "id, event_date, description, amount, transaction_kind, normalized_category, property_id, source_system, source_record_id, status, is_deleted";
  const rows = [];
  for (let start = 0; ; start += PAGE_SIZE) {
    let query = database
      .from("financial_events")
      .select(select)
      .eq("owner_id", ownerId);
    if (order != null) query = query.order(order, { ascending: true });
    const { data, error } = await query.range(start, start + PAGE_SIZE - 1);
    if (error) throw error;
    const page = data || [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}
