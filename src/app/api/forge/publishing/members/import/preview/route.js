import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  buildMemberImportPreview, inspectPayload, loadMemberImportContext,
  previewPayload, readMemberImportRequest,
} from "../../../membersImportShared";

// FORGE Publishing slice 3 -- CSV member import preview. No mapping =
// inspect (headers, suggested mapping, sample rows). With a mapping =
// every row validated with plain-words errors and duplicate skips
// (already a member, already imported, repeated in file). Writes
// nothing.

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const parsed = await readMemberImportRequest(request);
    if (parsed.error) {
      return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    }
    if (!parsed.columnMap) {
      return NextResponse.json(inspectPayload(parsed));
    }
    const context = await loadMemberImportContext(
      authenticated.supabaseClient, authenticated.effectiveOwnerId);
    if (context.response) return context.response;
    const built = buildMemberImportPreview(parsed, context);
    if (built.response) return built.response;
    return NextResponse.json(previewPayload(parsed, built.preview));
  } catch (error) {
    console.error("Publishing member import preview error", error);
    return NextResponse.json({ error: "Unable to preview this import." }, { status: 500 });
  }
}
