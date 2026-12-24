import { NextResponse } from "next/server";
import { validateCostBudgetInput } from "@/domains/cost-tracking/costBudgets";
import { computeCostVarianceEac, computeVarianceByCostCode } from "@/domains/cost-tracking/costCommitments";
import { latestProjectionsByRemaining } from "@/domains/cost-tracking/costProjection";
import {
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";

// FORGE Cost Tracking -- budget lines with full variance (route /forge/cost).
// GET returns each budget line enriched with actuals (cost_transactions),
// commitments (committed/invoiced/remaining exposure), forecast EAC
// (actual + pinned-projection ETC when one covers the line, else actual
// + remaining commitment), and variance
// $ / % vs forecast (budget-vs-actual kept alongside), plus rollup totals,
// unbudgeted scopes, and per-cost-code variance. Domain compute in
// costCommitments.js; scope rule in costBudgets.js. If the commitments
// table is not applied yet the whole read is 503 notApplied, consistent
// with the other cost tables. Optional ?projectId= filter. POST creates
// one line; the DB trigger records the first revision.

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

    let commitmentQuery = authenticated.supabaseClient
      .from("cost_commitments")
      .select("project_id, cost_code_id, work_package_id, committed_amount, invoiced_amount, status")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (projectId) commitmentQuery = commitmentQuery.eq("project_id", projectId);
    const { data: commitments, error: commitmentError } = await commitmentQuery;
    if (commitmentError) {
      if (isMissingTable(commitmentError)) return notAppliedResponse();
      throw commitmentError;
    }

    // Latest pinned projection per remaining-work header, scope-joined.
    // If the rates/projection migration is not applied yet, budgets still
    // read (ETC source "not_applied") instead of the whole section 503ing
    // -- earlier migrations may land first. Flagged for cross-review.
    let projections = [];
    let etcNotApplied = false;
    const { data: remainingRows, error: remainingError } = await authenticated.supabaseClient
      .from("cost_remaining_work")
      .select("id, project_id, cost_code_id, work_package_id")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (remainingError && !isMissingTable(remainingError)) throw remainingError;
    if (remainingError) {
      etcNotApplied = true;
    } else {
      const { data: projectionRows, error: projectionError } = await authenticated.supabaseClient
        .from("cost_projections")
        .select("id, remaining_work_id, etc_amount, etc_source, created_at")
        .eq("owner_id", authenticated.effectiveOwnerId);
      if (projectionError && !isMissingTable(projectionError)) throw projectionError;
      if (projectionError) {
        etcNotApplied = true;
      } else {
        const scopeById = new Map((remainingRows || []).map((row) => [row.id, row]));
        projections = latestProjectionsByRemaining(projectionRows || [])
          .filter((projection) => scopeById.has(projection.remaining_work_id))
          .map((projection) => ({ ...projection, ...scopeById.get(projection.remaining_work_id), id: projection.id }))
          .filter((projection) => !projectId || projection.project_id === projectId);
      }
    }

    const { lines, totals, unbudgetedScopes } = computeCostVarianceEac(
      budgets || [], transactions || [], commitments || [], projections,
    );
    return NextResponse.json({
      success: true,
      budgets: lines,
      totals,
      unbudgetedScopes,
      etcNotApplied,
      byCostCode: computeVarianceByCostCode(budgets || [], transactions || [], commitments || [], projections),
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
