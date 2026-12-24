import { NextResponse } from "next/server";
import {
  authenticatedContext,
  isMissingTable,
  notAppliedResponse,
} from "../../../costRouteShared";

// Append-only budget revision history for one budget line, newest first.
// Revisions are written by the DB trigger on insert/update of the line;
// there is deliberately no POST/PATCH/DELETE here.

export async function GET(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { budgetId } = await params;

    const { data: budget, error: budgetError } = await authenticated.supabaseClient
      .from("cost_budget_lines")
      .select("id")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("id", budgetId)
      .maybeSingle();
    if (budgetError) {
      if (isMissingTable(budgetError)) return notAppliedResponse();
      throw budgetError;
    }
    if (!budget) return NextResponse.json({ error: "Budget not found." }, { status: 404 });

    const { data, error } = await authenticated.supabaseClient
      .from("cost_budget_revisions")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("budget_line_id", budgetId)
      .order("changed_at", { ascending: false });
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, revisions: data || [] });
  } catch (error) {
    console.error("Cost budget revisions error", error);
    return NextResponse.json({ error: "Unable to load budget history." }, { status: 500 });
  }
}
