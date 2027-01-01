import { NextResponse } from "next/server";

import {
  PROPERTY_VALUE_WRITE_PERMISSION,
  PropertyValueForbiddenError,
  PropertyValueNotFoundError,
  RentCastGateOffError,
  RentCastQuotaExceededError,
  isPropertyValuesConfigured,
  parsePropertyValueDollars,
  quotaWarning,
} from "@/domains/property-values/propertyValues";
import { createPropertyValueService } from "@/domains/property-values/propertyValueService";
import { createRentCastClient } from "@/domains/property-values/rentcastClient";
import { SupabasePropertyValueRepository } from "@/domains/property-values/supabasePropertyValueRepository";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createPropertyValuesServiceClient } from "@/lib/supabase/createPropertyValuesServiceClient";
import { requireRentalPermission } from "@/lib/rental/teamAuthorization";

// RentCast property values API (gate OFF by default).
//
// Fail-closed config: flag off, flag on without RENTCAST_API_KEY,
// or missing server-trusted persistence path => GET reports
// enabled:false and POST 404s, before auth, body parsing, DB,
// quota, or network work. The key is never exposed to clients.
//
// Gate on (Jason's flip after signup + migration): reads use the
// authenticated effective owner (read-only staff may view);
// every mutation additionally requires the explicit
// properties.manage write right at this route AND in the DB RPCs.
// Provider quota/estimate persistence is service-role only.
// Property values are not included in net worth yet (double-count
// audit hold) -- copy must not claim otherwise.

function gateOffResponse() {
  return NextResponse.json({ error: "Not found." }, { status: 404 });
}

async function authenticatedService() {
  const serviceClient = createPropertyValuesServiceClient();
  if (!serviceClient) return { response: gateOffResponse() };
  const authenticated = await createAuthenticatedForgeApplication();
  if (authenticated.response) return authenticated;
  const service = createPropertyValueService({
    repository: new SupabasePropertyValueRepository({
      supabaseClient: authenticated.supabaseClient,
      serviceClient,
    }),
    rentCastClient: createRentCastClient(),
  });
  return { service, ownerId: authenticated.effectiveOwnerId, authenticated };
}

export async function GET() {
  if (!isPropertyValuesConfigured()) {
    return NextResponse.json({
      success: true,
      enabled: false,
      properties: [],
      values: [],
      total: {
        totalCents: null,
        valuedCount: 0,
        eligibleCount: 0,
        missingCount: 0,
        unknownRowCount: 0,
        complete: false,
      },
      quotaRemaining: null,
      quotaWarning: null,
    });
  }
  try {
    const { service, ownerId, response } = await authenticatedService();
    if (response) return response;
    const result = await service.listEffective(ownerId);
    return NextResponse.json({
      success: true,
      enabled: true,
      properties: result.properties,
      values: result.values,
      total: result.total,
      quotaRemaining: result.quotaRemaining,
      quotaWarning:
        result.quotaRemaining == null
          ? null
          : quotaWarning(result.quotaRemaining),
    });
  } catch (error) {
    return errorResponse(error, "Unable to load property values.");
  }
}

export async function POST(request) {
  if (!isPropertyValuesConfigured()) return gateOffResponse();
  try {
    const { service, ownerId, authenticated, response } =
      await authenticatedService();
    if (response) return response;
    // Explicit write right before body parsing or any mutation:
    // read-only/revoked staff and preview sessions are denied with
    // no writes, no history, and no provider call.
    const gate = await requireRentalPermission({
      authenticated,
      request,
      permission: PROPERTY_VALUE_WRITE_PERMISSION,
    });
    if (gate.response) return gate.response;
    const actor = { userId: authenticated.user.id, canWrite: true };
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return badRequest("A JSON body is required.");
    }
    switch (body.operation) {
      case "refresh": {
        const result = await service.refreshProperty(
          ownerId,
          body.propertyId,
          body.address ?? null,
          actor,
        );
        return NextResponse.json({
          success: true,
          effective: result.effective,
          superseded: result.superseded === true,
          quotaRemaining: result.quotaRemaining,
          quotaWarning: quotaWarning(result.quotaRemaining),
          message: result.superseded
            ? "A newer confirmed value or address was saved while " +
              "refreshing, so this estimate was not applied. " +
              `${result.quotaRemaining} of 50 free requests left this month.`
            : `Value updated. ${result.quotaRemaining} of 50 free requests left this month.`,
        });
      }
      case "refresh-all": {
        // Roster-driven server-side; any caller-supplied property
        // list is ignored so arbitrary IDs cannot burn quota.
        const result = await service.refreshAll(ownerId, actor);
        return NextResponse.json({
          success: true,
          updated: result.updated,
          skippedManual: result.skippedManual,
          failed: result.failed,
          needsAddress: result.needsAddress,
          conflicts: result.conflicts ?? 0,
          superseded: result.superseded ?? 0,
          quotaRemaining: result.quotaRemaining,
          message: result.summary,
        });
      }
      case "set-override": {
        const valueCents = parsePropertyValueDollars(body.valueDollars);
        if (valueCents === null) {
          return badRequest("valueDollars must be a non-negative amount.");
        }
        const result = await service.setManualOverride(
          ownerId,
          body.propertyId,
          valueCents,
          body.address ?? null,
          actor,
        );
        return NextResponse.json({
          success: true,
          effective: result.effective,
          message:
            "Manual value saved. It wins over the RentCast estimate on " +
            "property value screens. Property values are not included " +
            "in net worth yet.",
        });
      }
      case "clear-override": {
        const result = await service.clearManualOverride(
          ownerId,
          body.propertyId,
          actor,
        );
        return NextResponse.json({
          success: true,
          effective: result.effective,
          message: result.valueConflict
            ? "Manual value cleared. Saved values still conflict " +
              "under this property's aliases and are not counted."
            : result.effective
              ? "Manual value cleared. The latest RentCast estimate is back in use."
              : result.needsRefresh
                ? "Manual value cleared. The cached estimate was for a " +
                  "different address, so it is not counted — refresh the " +
                  "estimate for the current address."
                : "Manual value cleared. No estimate is cached yet.",
        });
      }
      default:
        return badRequest("A supported property value operation is required.");
    }
  } catch (error) {
    return errorResponse(error, "Unable to complete the property value operation.");
  }
}

function badRequest(message) {
  return NextResponse.json({ error: message }, { status: 400 });
}

function errorResponse(error, fallback) {
  if (error instanceof RentCastGateOffError) return gateOffResponse();
  if (error instanceof RentCastQuotaExceededError) {
    return NextResponse.json(
      { error: error.message, code: error.code, quotaRemaining: 0 },
      { status: 429 },
    );
  }
  if (error instanceof PropertyValueForbiddenError) {
    return NextResponse.json({ error: error.message }, { status: 403 });
  }
  if (error instanceof PropertyValueNotFoundError) {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  const message = error instanceof Error ? error.message : fallback;
  if (/write permission required/i.test(message)) {
    return NextResponse.json(
      { error: new PropertyValueForbiddenError().message },
      { status: 403 },
    );
  }
  const isValidation =
    /required|too long|non-negative|must be|does not match|full property address|no address on file|different addresses|confirmed full address|not on this workspace|invalid (manual|property)/i.test(
      message,
    );
  if (!isValidation) console.error("Property values API error", error);
  return NextResponse.json(
    { error: isValidation ? message : fallback },
    { status: isValidation ? 400 : 500 },
  );
}
