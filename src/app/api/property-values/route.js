import { NextResponse } from "next/server";

import {
  RentCastGateOffError,
  RentCastQuotaExceededError,
  isRentCastGateEnabled,
  quotaWarning,
} from "@/domains/property-values/propertyValues";
import { createPropertyValueService } from "@/domains/property-values/propertyValueService";
import { createRentCastClient } from "@/domains/property-values/rentcastClient";
import { SupabasePropertyValueRepository } from "@/domains/property-values/supabasePropertyValueRepository";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";

// RentCast property values API (gate OFF by default). Gate off:
// GET reports enabled:false (shared card renders nothing) and POST
// 404s -- zero RentCast calls, zero table writes, before auth or
// body parsing. Gate on (Jason's flip after signup + migration):
// owner is the authenticated effective owner, never caller input;
// quota reserves atomically in SQL before every RentCast request.

function gateOffResponse() {
  return NextResponse.json({ error: "Not found." }, { status: 404 });
}

async function authenticatedService() {
  const authenticated = await createAuthenticatedForgeApplication();
  if (authenticated.response) return authenticated;
  const service = createPropertyValueService({
    repository: new SupabasePropertyValueRepository({
      supabaseClient: authenticated.supabaseClient,
    }),
    rentCastClient: createRentCastClient(),
  });
  return { service, ownerId: authenticated.effectiveOwnerId };
}

export async function GET() {
  if (!isRentCastGateEnabled()) {
    return NextResponse.json({
      success: true,
      enabled: false,
      values: [],
      total: { totalCents: 0, valuedCount: 0, missingCount: 0 },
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
  if (!isRentCastGateEnabled()) return gateOffResponse();
  try {
    const { service, ownerId, response } = await authenticatedService();
    if (response) return response;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return badRequest("A JSON body is required.");
    }
    switch (body.operation) {
      case "refresh": {
        const result = await service.refreshProperty(
          ownerId,
          body.propertyId,
          body.address,
        );
        return NextResponse.json({
          success: true,
          effective: result.effective,
          quotaRemaining: result.quotaRemaining,
          quotaWarning: quotaWarning(result.quotaRemaining),
          message: `Value updated. ${result.quotaRemaining} of 50 free requests left this month.`,
        });
      }
      case "refresh-all": {
        if (!Array.isArray(body.properties) || body.properties.length > 100) {
          return badRequest("properties must be a list of at most 100.");
        }
        const result = await service.refreshAll(ownerId, body.properties);
        return NextResponse.json({
          success: true,
          updated: result.updated,
          skippedManual: result.skippedManual,
          failed: result.failed,
          quotaRemaining: result.quotaRemaining,
          message: result.summary,
        });
      }
      case "set-override": {
        const valueCents = dollarsToCents(body.valueDollars);
        if (valueCents == null) {
          return badRequest("valueDollars must be a non-negative amount.");
        }
        const result = await service.setManualOverride(
          ownerId,
          body.propertyId,
          valueCents,
          body.address,
        );
        return NextResponse.json({
          success: true,
          effective: result.effective,
          message: "Manual value saved. It wins over the RentCast estimate everywhere, including net worth.",
        });
      }
      case "clear-override": {
        const result = await service.clearManualOverride(
          ownerId,
          body.propertyId,
        );
        return NextResponse.json({
          success: true,
          effective: result.effective,
          message: result.effective
            ? "Manual value cleared. The latest RentCast estimate is back in use."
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

function dollarsToCents(value) {
  const amount =
    typeof value === "string" ? Number(value.replace(/[$,\s]/g, "")) : Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) ? cents : null;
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
  const message = error instanceof Error ? error.message : fallback;
  const isValidation =
    /required|too long|non-negative|must be/.test(message);
  if (!isValidation) console.error("Property values API error", error);
  return NextResponse.json(
    { error: isValidation ? message : fallback },
    { status: isValidation ? 400 : 500 },
  );
}
