import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  buildCrmImportPreview,
  inspectPayload,
  loadImportContext,
  previewPayload,
  readCrmImportRequest,
  resolveImportMapping,
} from "../../crmImportShared";

// FORGE CRM slice 4 -- CSV import preview. No mapping = inspect
// (headers, suggested mapping, sample rows). With a mapping = every row
// validated with plain-words errors, duplicate skips, possible-duplicate
// warnings, and the companies/tags confirm would create. Writes nothing.

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const parsed = await readCrmImportRequest(request);
    if (parsed.error) {
      return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    }
    const resolved = await resolveImportMapping(
      authenticated.supabaseClient, authenticated.effectiveOwnerId, parsed);
    if (resolved.response) return resolved.response;
    if (!resolved.columnMap) {
      return NextResponse.json(inspectPayload(parsed));
    }
    const context = await loadImportContext(
      authenticated.supabaseClient, authenticated.effectiveOwnerId, parsed.target);
    if (context.response) return context.response;
    const built = buildCrmImportPreview(
      parsed, resolved.columnMap, resolved.defaults, context);
    if (built.response) return built.response;
    return NextResponse.json(previewPayload(parsed, built.preview));
  } catch (error) {
    console.error("CRM import preview error", error);
    return NextResponse.json({ error: "Unable to preview this import." }, { status: 500 });
  }
}
