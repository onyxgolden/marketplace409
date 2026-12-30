import path from "node:path";
import { NextResponse } from "next/server";
import { loadProgrammerAuthorization } from "@/lib/supabase/loadProgrammerAuthorization";
import { createClient } from "@/lib/supabase/server";
import { applyProposalAction, ProposalStoreError, readProposals } from "../../../../../../../scripts/ui-improvement-manager/finding-engine/proposalStore.mjs";

// Supabase-backed since Dec 29, 2026 (Jason: "Build Supabase-backed UI
// panel so it works on my phone"). Findings live in
// forge_ui_improvement_proposals (migration 20261229235900), synced up
// from the workstation by syncProposalsToSupabase.mjs; this route
// reads/writes them through programmer-only RPCs, so the panel works
// on Vercel (phone) exactly as it does locally. The local JSON store
// remains only as an off-Vercel fallback for a workstation where the
// migration has not been applied yet -- on Vercel there is no local
// manifest to fall back to, and a missing schema fails closed.
//
// Same closed evidence-directory convention the FB-UI-1/FB-UI-2 CLIs
// write to. Not caller-supplied -- the fallback only ever reads/writes
// this one fixed local path.
const EVIDENCE_DIR = path.join(process.cwd(), "ui-improvement-manager", "evidence", "latest");

// Programmer gate, unchanged: active forge_programmer_grants row for
// the caller's auth.uid() (loadProgrammerAuthorization). The RPCs
// re-check forge_is_programmer() in SQL, so this route check is
// defense in depth, never the only boundary. Every action here only
// ever changes a `status` string; there is no code path to commit,
// push, open a PR, merge, deploy, or migrate.
async function requireProgrammerAuthorization() {
  const authorization = await loadProgrammerAuthorization();
  if (!authorization.ok) {
    return NextResponse.json({ error: authorization.message || "Programmer authorization failed." }, { status: 500 });
  }
  if (!authorization.authorized) {
    return NextResponse.json({ error: "Programmer authorization is required." }, { status: 403 });
  }
  return null;
}

// PostgREST reports a not-yet-applied migration as a missing function
// (PGRST202 / 42883) or missing table (42P01). Only that shape may
// fall back to the local store, and only off Vercel; every other RPC
// error (including the RPC's own 42501 programmer refusal) surfaces.
function isMissingSchemaError(error) {
  return ["PGRST202", "42883", "42P01"].includes(error?.code)
    || /could not find the function|does not exist/i.test(error?.message || "");
}

function canUseLocalFallback(error) {
  return process.env.VERCEL !== "1" && isMissingSchemaError(error);
}

export async function GET() {
  const denied = await requireProgrammerAuthorization();
  if (denied) return denied;

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("forge_ui_proposals_list");
  if (!error) {
    return NextResponse.json({ success: true, schemaVersion: "1.0", source: "supabase", findings: data ?? [] });
  }
  if (!canUseLocalFallback(error)) {
    console.error("UI Improvement Manager proposals read error", error);
    return NextResponse.json({ error: "Unable to read UI improvement proposals." }, { status: 500 });
  }
  try {
    const manifest = readProposals(EVIDENCE_DIR);
    return NextResponse.json({ success: true, schemaVersion: manifest.schemaVersion, source: "local", findings: manifest.findings });
  } catch (localError) {
    if (localError instanceof ProposalStoreError && localError.reasonCode === "not_found") {
      return NextResponse.json({ success: true, schemaVersion: "1.0", source: "local", findings: [] });
    }
    console.error("UI Improvement Manager proposals read error", localError);
    return NextResponse.json({ error: localError instanceof Error ? localError.message : "Unable to read UI improvement proposals." }, { status: 500 });
  }
}

export async function POST(request) {
  const denied = await requireProgrammerAuthorization();
  if (denied) return denied;

  const body = await request.json().catch(() => ({}));
  const findingId = typeof body?.findingId === "string" ? body.findingId : "";
  const action = typeof body?.action === "string" ? body.action : "";
  if (!findingId || !action) {
    return NextResponse.json({ error: "findingId and action are required." }, { status: 400 });
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("forge_ui_proposal_apply_action", {
    p_finding_id: findingId,
    p_action: action,
  });
  if (!error) {
    return NextResponse.json({ success: true, source: "supabase", finding: data });
  }
  if (!canUseLocalFallback(error)) {
    // P0002 = the RPC's unknown-finding refusal; 22023 = unknown
    // action. Both are caller errors, never a silent no-op.
    const status = error.code === "P0002" ? 404 : error.code === "22023" ? 400 : 500;
    if (status === 500) console.error("UI Improvement Manager proposal action error", error);
    return NextResponse.json(
      { error: status === 500 ? "Unable to update this proposal." : error.message },
      { status },
    );
  }
  try {
    const updated = applyProposalAction(EVIDENCE_DIR, findingId, action);
    return NextResponse.json({ success: true, source: "local", finding: updated });
  } catch (localError) {
    if (localError instanceof ProposalStoreError) {
      return NextResponse.json({ error: localError.message }, { status: localError.reasonCode === "not_found" ? 404 : 400 });
    }
    console.error("UI Improvement Manager proposal action error", localError);
    return NextResponse.json({ error: localError instanceof Error ? localError.message : "Unable to update this proposal." }, { status: 500 });
  }
}
