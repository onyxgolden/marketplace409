import path from "node:path";
import { NextResponse } from "next/server";
import { loadProgrammerAuthorization } from "@/lib/supabase/loadProgrammerAuthorization";
import { createClient } from "@/lib/supabase/server";
import { applyProposalAction, findingContentRevision, ProposalStoreError, readProposals } from "../../../../../../../scripts/ui-improvement-manager/finding-engine/proposalStore.mjs";

// Supabase-backed since Dec 29, 2026 (Jason: "Build Supabase-backed UI
// panel so it works on my phone"). Findings live in
// forge_ui_improvement_proposals (migration 20261229235900, hardened
// by 20261230010000 and 20261230020000), synced up from the
// workstation by
// syncProposalsToSupabase.mjs; this route reads/writes them through
// programmer-only RPCs, so the panel works on Vercel (phone) exactly
// as it does locally.
//
// Local store: EXPLICIT local-only mode only (fix979, ChatGPT P2).
// The old code inferred a missing schema from RPC error codes OR a
// /does not exist/ message substring, so an authorization denial
// (42501) whose message happened to contain that phrase -- or any
// ambiguous schema-cache / missing-dependency error -- silently fell
// back to the workstation manifest and reported success for a write
// the phone would never see. There is no error inference anymore:
// the local JSON store is used only when the operator deliberately
// sets UI_IMPROVEMENT_MANAGER_LOCAL_ONLY=1 off Vercel (a workstation
// where the migration has not been applied yet), in which case the
// RPCs are not called at all. Every RPC error otherwise surfaces,
// sanitized: 42501 -> 403, P0002 -> 404, 22023 -> 400, 40001 -> 409
// (stale content revision, fix980), else 500.
//
// Revision binding (fix980): every finding the panel renders carries
// a contentRevision hash of the exact reviewed content; a POST must
// echo it as expectedRevision and the apply RPC (or the local store)
// refuses a stale one with 409, so a decision can never land on
// content that changed after the reviewer loaded it. A sync that
// changes content likewise resets the stored decision to 'new'.
//
// Same closed evidence-directory convention the FB-UI-1/FB-UI-2 CLIs
// write to. Not caller-supplied -- local-only mode only ever
// reads/writes this one fixed local path.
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

function isLocalOnlyMode() {
  return process.env.VERCEL !== "1"
    && process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY === "1";
}

// Map an RPC refusal to a sanitized HTTP error. The RPC's own
// programmer refusal (42501) is a 403 consistent with the route
// gate -- never a fallback trigger, whatever its message contains.
// Unknown-finding (P0002) and unknown-action (22023) messages are
// caller-facing and safe to pass through; everything else is a
// generic 500 with the detail only in the server log.
function rpcErrorResponse(error, fallbackMessage) {
  const status = error?.code === "42501" ? 403
    : error?.code === "P0002" ? 404
    : error?.code === "22023" ? 400
    : error?.code === "40001" ? 409
    : 500;
  if (status === 500) console.error("UI Improvement Manager proposals RPC error", error);
  const message = status === 403 ? "Programmer authorization is required."
    : status === 500 ? fallbackMessage
    : error.message;
  return NextResponse.json({ error: message }, { status });
}

function localReadResponse() {
  try {
    const manifest = readProposals(EVIDENCE_DIR);
    const findings = manifest.findings.map((finding) => ({
      ...finding, contentRevision: findingContentRevision(finding),
    }));
    return NextResponse.json({ success: true, schemaVersion: manifest.schemaVersion, source: "local", findings });
  } catch (localError) {
    if (localError instanceof ProposalStoreError && localError.reasonCode === "not_found") {
      return NextResponse.json({ success: true, schemaVersion: "1.0", source: "local", findings: [] });
    }
    console.error("UI Improvement Manager proposals read error", localError);
    return NextResponse.json({ error: localError instanceof Error ? localError.message : "Unable to read UI improvement proposals." }, { status: 500 });
  }
}

export async function GET() {
  const denied = await requireProgrammerAuthorization();
  if (denied) return denied;
  if (isLocalOnlyMode()) return localReadResponse();

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("forge_ui_proposals_list");
  if (error) {
    return rpcErrorResponse(error, "Unable to read UI improvement proposals.");
  }
  if (!Array.isArray(data)) {
    console.error("UI Improvement Manager proposals read error: RPC returned a non-array payload");
    return NextResponse.json({ error: "Unable to read UI improvement proposals." }, { status: 500 });
  }
  return NextResponse.json({ success: true, schemaVersion: "1.0", source: "supabase", findings: data });
}

export async function POST(request) {
  const denied = await requireProgrammerAuthorization();
  if (denied) return denied;

  const body = await request.json().catch(() => ({}));
  const findingId = typeof body?.findingId === "string" ? body.findingId : "";
  const action = typeof body?.action === "string" ? body.action : "";
  const expectedRevision = typeof body?.expectedRevision === "string" ? body.expectedRevision : "";
  if (!findingId || !action || !expectedRevision) {
    return NextResponse.json({ error: "findingId, action, and expectedRevision are required." }, { status: 400 });
  }

  if (!isLocalOnlyMode()) {
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("forge_ui_proposal_apply_action", {
      p_finding_id: findingId,
      p_action: action,
      p_expected_revision: expectedRevision,
    });
    if (error) {
      return rpcErrorResponse(error, "Unable to update this proposal.");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      console.error("UI Improvement Manager proposal action error: RPC returned a non-object payload");
      return NextResponse.json({ error: "Unable to update this proposal." }, { status: 500 });
    }
    return NextResponse.json({ success: true, source: "supabase", finding: data });
  }

  try {
    const updated = applyProposalAction(EVIDENCE_DIR, findingId, action, expectedRevision);
    return NextResponse.json({ success: true, source: "local", finding: updated });
  } catch (localError) {
    if (localError instanceof ProposalStoreError) {
      const status = localError.reasonCode === "not_found" ? 404
        : localError.reasonCode === "stale_revision" || localError.reasonCode === "manifest_locked" ? 409
        : 400;
      return NextResponse.json({ error: localError.message }, { status });
    }
    console.error("UI Improvement Manager proposal action error", localError);
    return NextResponse.json({ error: localError instanceof Error ? localError.message : "Unable to update this proposal." }, { status: 500 });
  }
}
