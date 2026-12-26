import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { flattenCostCodeTree, validateCostCodeInput } from "@/domains/cost-tracking/costCodes";
import { isMissingTable } from "../costRouteShared";

// FORGE Cost Tracking slice 1 -- cost code tree (route /forge/cost).
// Owner-scoped by RLS (has_workspace_access); every query also filters by
// effectiveOwnerId so a co-owner acts on the shared workspace explicitly.
// No appKey gate yet: there is no "cost" entitlement in forge_check_app_access,
// and inventing one here would lock Jason+Brandy out. Auth + RLS is the gate
// until the entitlement slice lands (flagged in docs/cost-tracking/).

const UNIQUE_VIOLATION = "23505";
const FK_VIOLATION = "23503";

async function authenticatedContext() {
  return createAuthenticatedForgeApplication();
}

function notAppliedResponse() {
  return NextResponse.json(
    { error: "Cost Tracking is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export async function GET() {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_codes")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .order("sort_order")
      .order("code");
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, costCodes: flattenCostCodeTree(data || []) });
  } catch (error) {
    console.error("Cost code list error", error);
    return NextResponse.json({ error: "Unable to load cost codes." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostCodeInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    if (value.parent_id) {
      const { data: parent, error: parentError } = await authenticated.supabaseClient
        .from("cost_codes")
        .select("id")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", value.parent_id)
        .maybeSingle();
      if (parentError) {
        if (isMissingTable(parentError)) return notAppliedResponse();
        throw parentError;
      }
      if (!parent) return NextResponse.json({ error: "That parent cost code was not found." }, { status: 400 });
    }

    const now = new Date().toISOString();
    const costCode = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_code_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_codes").insert(costCode);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json({ error: "A cost code with that code already exists." }, { status: 409 });
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That parent cost code was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, costCodeId: costCode.id, message: `Saved cost code ${value.code} — ${value.name}.` });
  } catch (error) {
    console.error("Cost code create error", error);
    return NextResponse.json({ error: "Unable to create this cost code." }, { status: 500 });
  }
}
