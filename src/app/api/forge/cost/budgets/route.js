import { NextResponse } from "next/server";
import { computeBudgetVariance, validateCostBudgetInput } from "@/domains/cost-tracking/costBudgets";
import {
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";

// FORGE Cost Tracking -- budget lines with variance (route /forge/cost).
// GET returns each budget line enriched with actuals summed from
// cost_transactions and variance $ / % (domain compute, scope rule in
// costBudgets.js). Optional ?projectId= filter. POST creates one line;
// the DB trigger records the first revision.

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId");

    let budgetQuery = authenticated.supabaseClient
      .from("cost_budget_lines")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (projectId) budgetQuery = budgetQuery.eq("project_id", projectId);
    const { data: budgets, error: budgetError } = await budgetQuery.order("created_at");
    if (budgetError) {
      if (isMissingTable(budgetError)) return notAppliedResponse();
      throw budgetError;
    }

    let txnQuery = authenticated.supabaseClient
      .from("cost_transactions")
      .select("project_id, cost_code_id, work_package_id, amount, quantity, man_hours")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (projectId) txnQuery = txnQuery.eq("project_id", projectId);
    const { data: transactions, error: txnError } = await txnQuery;
    if (txnError) {
      if (isMissingTable(txnError)) return notAppliedResponse();
      throw txnError;
    }

    return NextResponse.json({
      success: true,
      budgets: computeBudgetVariance(budgets || [], transactions || []),
    });
  } catch (error) {
    console.error("Cost budget list error", error);
    return NextResponse.json({ error: "Unable to load budgets." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostBudgetInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const now = new Date().toISOString();
    const budget = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_budget_${crypto.randomUUID()}`,
      ...value,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_budget_lines").insert(budget);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "A budget already exists for that project, cost code, and work package. Edit that one instead." },
          { status: 409 },
        );
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, or work package was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      budgetId: budget.id,
      message: `Saved budget of ${money(value.budget_amount)}.`,
    });
  } catch (error) {
    console.error("Cost budget create error", error);
    return NextResponse.json({ error: "Unable to save this budget." }, { status: 500 });
  }
}
