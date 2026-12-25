import { NextResponse } from "next/server";
import { authenticatedContext, notAppliedResponse } from "../../costRouteShared";
import {
  buildPreviewFor,
  inspectPayload,
  readImportRequest,
  resolveImportMapping,
} from "../../importShared";

// FORGE Cost Tracking -- import preview (route /forge/cost).
// POST multipart file (+ mappingId or columnMap, projectId). With no
// mapping it inspects: headers, suggested mapping, sample rows. With
// a mapping it returns every row validated with per-row errors and
// duplicate flags. NOTHING writes here -- confirm is POST ../import.

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const input = await readImportRequest(request);
    if (input.error) return NextResponse.json({ error: input.error }, { status: input.status });

    const resolved = await resolveImportMapping(authenticated, input);
    if (resolved.missingTable) return notAppliedResponse();
    if (resolved.error) return NextResponse.json({ error: resolved.error }, { status: resolved.status });
    if (resolved.inspect) return NextResponse.json(inspectPayload(input));

    const preview = await buildPreviewFor(authenticated, input, resolved);
    if (preview.missingTable) return notAppliedResponse();
    if (!preview.ok) {
      return NextResponse.json(
        { error: Object.values(preview.errors)[0], errors: preview.errors },
        { status: 400 },
      );
    }
    const { summary } = preview;
    return NextResponse.json({
      success: true,
      fileName: input.fileName,
      headers: input.headers,
      columnMap: resolved.columnMap,
      summary,
      rows: preview.rows.map((row) => ({
        rowNumber: row.rowNumber,
        display: row.display,
        errors: row.errors,
        duplicate: row.duplicate,
      })),
      message: `${summary.importableCount} of ${summary.rowCount} rows ready to import`
        + (summary.errorCount ? `, ${summary.errorCount} with errors` : "")
        + (summary.duplicateCount ? `, ${summary.duplicateCount} already imported` : "")
        + ". Nothing is saved until you confirm.",
    });
  } catch (error) {
    console.error("Cost import preview error", error);
    return NextResponse.json({ error: "Unable to preview this import." }, { status: 500 });
  }
}
