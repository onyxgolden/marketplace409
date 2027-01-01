// Server-only RentCast client. Never import from client components:
// the API key must not reach the browser bundle.
//
// Endpoint per RentCast developer docs (developers.rentcast.io,
// "Property Valuation", checked Jan 1, 2027): GET
// https://api.rentcast.io/v1/avm/value?address=<full address>
// returns { price, priceRangeLow, priceRangeHigh, subjectProperty,
// comparables }. Auth header X-Api-Key -- verify at signup, along
// with quota counting semantics and storage/redistribution terms,
// before Jason flips the gate. No signup has been performed.

import { RentCastGateOffError, rentCastConfig } from "./propertyValues";

export const RENTCAST_VALUE_ENDPOINT = "https://api.rentcast.io/v1/avm/value";

function dollarsToCents(value, field) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`RentCast response is missing a valid ${field}.`);
  }
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new Error(`RentCast ${field} exceeds the supported range.`);
  }
  return cents;
}

function optionalDollarsToCents(value) {
  if (value == null) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

// Parse one /avm/value payload into the cached estimate shape.
// Range/comparables are kept as provenance; the raw payload is
// stored by the repository, not echoed to clients.
export function parseRentCastValueEstimate(payload, retrievedAt) {
  if (!payload || typeof payload !== "object") {
    throw new Error("RentCast returned an unreadable response.");
  }
  return Object.freeze({
    source: "rentcast",
    valueCents: dollarsToCents(payload.price, "price"),
    rangeLowCents: optionalDollarsToCents(payload.priceRangeLow),
    rangeHighCents: optionalDollarsToCents(payload.priceRangeHigh),
    retrievedAt,
    formattedAddress:
      typeof payload.subjectProperty?.formattedAddress === "string"
        ? payload.subjectProperty.formattedAddress
        : null,
    providerReference:
      typeof payload.subjectProperty?.id === "string"
        ? payload.subjectProperty.id
        : null,
    comparableCount: Array.isArray(payload.comparables)
      ? payload.comparables.length
      : 0,
    rawPayload: payload,
  });
}

export function createRentCastClient({
  env = process.env,
  fetchImpl = globalThis.fetch,
  clock = () => new Date().toISOString(),
} = {}) {
  return Object.freeze({
    // Gate/config is checked before any network call: gate off (or
    // no key) throws RentCastGateOffError with zero requests sent.
    // Quota reservation is the caller's job and must happen before
    // this is invoked (see propertyValueService).
    async fetchValueEstimate(address) {
      const config = rentCastConfig(env);
      if (!config) throw new RentCastGateOffError();
      const trimmed = typeof address === "string" ? address.trim() : "";
      if (!trimmed) throw new Error("A property address is required.");
      if (typeof fetchImpl !== "function") {
        throw new Error("No fetch implementation is available.");
      }
      const url = `${RENTCAST_VALUE_ENDPOINT}?address=${encodeURIComponent(trimmed)}`;
      const response = await fetchImpl(url, {
        method: "GET",
        headers: {
          "X-Api-Key": config.apiKey,
          Accept: "application/json",
        },
      });
      if (!response?.ok) {
        // Status only -- never echo the key, URL query, or body.
        throw new Error(
          `RentCast request failed (status ${response?.status ?? "unknown"}). ` +
            "The request still counts against this month's free quota.",
        );
      }
      const payload = await response.json();
      return parseRentCastValueEstimate(payload, clock());
    },
  });
}
