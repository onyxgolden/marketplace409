import { NextResponse } from "next/server";
import { createRentalWebhookClient } from "@/lib/supabase/createRentalWebhookClient";
import { mapRentScheduleRow, paymentFrequencyOf, paymentAnchorDate, dueDatesInWindow } from "@/domains/rent-schedule";
import { generateRentCharge, hasBlockingRentCharge, mapRentChargeToRow, RENT_LIKE_CHARGE_TYPES } from "@/domains/rent-charge";

export const runtime = "nodejs";

const DAY_MS = 86_400_000;
function addDays(dateStr, days) {
  return new Date(Date.parse(`${dateStr}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

// R13: the periods this schedule needs charges for. Monthly keeps its exact
// prior behavior (current month + next month inside the early-pay window).
// Weekly/bi-weekly schedules generate every cadence occurrence with a due
// date in [today - stepDays, today + earlyPayDays]: the current period always
// generates (mirroring monthly), the next inside the early-pay window, and
// nothing older is backfilled. The occurrence list is deterministic and the
// upsert below is keyed on (owner_id, source_key), so daily runs can neither
// double-generate nor skip an occurrence.
function chargePeriodsForSchedule(schedule, { period, nextPeriod, todayStr }) {
  const frequency = paymentFrequencyOf(schedule);
  if (frequency === "monthly") {
    const periods = [period];
    if (nextPeriod !== period) {
      const nextDueDate = `${nextPeriod}-${String(schedule.dueDay).padStart(2, "0")}`;
      const daysUntilDue = Math.round((Date.parse(`${nextDueDate}T00:00:00.000Z`) - Date.parse(`${todayStr}T00:00:00.000Z`)) / DAY_MS);
      if (daysUntilDue <= (schedule.earlyPayDays ?? 7)) periods.push(nextPeriod);
    }
    return periods;
  }
  const stepDays = frequency === "weekly" ? 7 : 14;
  return dueDatesInWindow({
    anchorDate: paymentAnchorDate(schedule),
    frequency,
    windowStart: addDays(todayStr, -stepDays),
    windowEnd: addDays(todayStr, schedule.earlyPayDays ?? 7),
  });
}

// Vercel Cron sends `Authorization: Bearer $CRON_SECRET` automatically when
// CRON_SECRET is set in the project env — see vercel.json for the schedule.
export async function GET(request) {
  if (!process.env.CRON_SECRET || request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`)
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  try {
    const db = createRentalWebhookClient();
    const now = new Date();
    const period = now.toISOString().slice(0, 7);
    const todayStr = now.toISOString().slice(0, 10);
    // Next month's period — generated early only when inside the schedule's early-pay window,
    // so the owner controls how far ahead a tenant can pay (default 7 days before due date).
    const nextPeriodDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const nextPeriod = nextPeriodDate.toISOString().slice(0, 7);
    // Owner-level master pause is checked BEFORE the per-schedule query: an owner whose rental
    // billing is paused must contribute zero eligible schedules, even if individual schedules are
    // already FORGE-activated — this cron runs across every owner, so the pause is applied as an
    // owner_id allowlist rather than a per-row check.
    const { data: enabledSettings, error: settingsError } = await db.from("rental_billing_settings")
      .select("owner_id").eq("billing_enabled", true);
    if (settingsError) throw settingsError;
    const enabledOwnerIds = (enabledSettings || []).map((row) => row.owner_id);

    if (enabledOwnerIds.length === 0) {
      return NextResponse.json({ success: true, status: "ok", period, scheduleCount: 0, processed: 0, failed: 0, skippedExistingRent: 0, creditsApplied: 0, maturedToDue: 0, maturityTransitionFailed: false });
    }

    // Scheduled charges whose due date has arrived must become due. A charge
    // generated ahead of its due date is born "scheduled" and the upsert below
    // never revisits an existing row (ignoreDuplicates), so without this step
    // it stays "scheduled" forever — and the autopay sweep and late-fee
    // posting only collect charges in due/partially_paid/overdue. (Dec 2026:
    // a $1,600 December charge sat "scheduled" Dec 1-8 while the sweep ran
    // with 0 candidates every day.) Flip every matured scheduled
    // rent/proration charge to "due" once its due date arrives. Future-dated
    // charges stay "scheduled" (the lte predicate), voided rows never
    // transition, and the update is idempotent across daily runs. A failure
    // here must not block generation of new charges, so it logs and the run
    // continues — but the run then reports a degraded signal: status
    // "partial" + maturityTransitionFailed + maturityTransitionError, and
    // HTTP 500, so the failure cannot be confused with a healthy run that
    // simply had zero matured charges. The 500 matters because Vercel Cron
    // invokes this endpoint directly (vercel.json, 0 6 * * *) and observes
    // only the HTTP status — no caller reads the JSON body, so a 200 with a
    // partial body would still record a successful cron run while the only
    // step making matured rent visible to autopay/late fees has failed.
    // Generation is idempotent (ignoreDuplicates + reverse guard), so a
    // platform retry after a 500 is safe.
    let maturedToDue = 0;
    let maturityTransitionError = null;
    try {
      const { data: matured, error: matureError } = await db.from("rent_charges")
        .update({ status: "due", updated_at: now.toISOString() })
        .eq("status", "scheduled")
        .lte("due_date", todayStr)
        .is("voided_at", null)
        .in("owner_id", enabledOwnerIds)
        .in("charge_type", RENT_LIKE_CHARGE_TYPES)
        .select("id");
      if (matureError) throw matureError;
      maturedToDue = (matured || []).length;
    } catch (matureError) {
      // Supabase errors are plain { message, code, ... } objects, not Error
      // instances — read .message off either shape so the degraded signal
      // carries the real reason instead of "[object Object]".
      const message = matureError instanceof Error ? matureError.message : matureError?.message;
      maturityTransitionError = typeof message === "string" && message.length > 0 ? message : String(matureError);
      console.error("Scheduled-charge maturity transition failed", matureError);
    }

    // collection_mode='forge' is a required pre-filter, not just an optimization: an 'external' or
    // 'paused' schedule must never generate a FORGE charge, regardless of lifecycle status.
    // generateRentCharge() re-checks this (and the cutover date) itself as the authoritative gate.
    const { data: schedules, error } = await db.from("rent_schedules").select("*")
      .eq("status", "active").eq("collection_mode", "forge").in("owner_id", enabledOwnerIds);
    if (error) throw error;

    // R10: the begin-charges date lives on the lease (rental_leases), not the
    // schedule — one extra owner-scoped lookup maps it onto each schedule so
    // generateRentCharge() can gate on it. A lease row missing its date (or
    // missing entirely) falls back to no gate: pre-R10 behavior, never a
    // newly blocked charge.
    const leaseIds = [...new Set((schedules || []).map((row) => row.lease_id).filter(Boolean))];
    const { data: leaseRows, error: leaseError } = leaseIds.length
      ? await db.from("rental_leases").select("id, begin_charges_date").in("id", leaseIds).in("owner_id", enabledOwnerIds)
      : { data: [], error: null };
    if (leaseError) throw leaseError;
    const beginChargesByLease = new Map((leaseRows || []).map((lease) => [lease.id, lease.begin_charges_date ?? null]));

    // Reverse double-billing guard: live rent-like charges already on the
    // books for a lease+period (rent or proration, any source key) mean
    // that period's rent is already billed. The upsert below dedups only on
    // (owner_id, source_key), so a hand-posted row with a standalone key
    // would otherwise NOT stop a second generated charge for the same
    // period. One batched lookup covers every schedule in this run.
    const { data: existingRentRows, error: existingRentError } = leaseIds.length
      ? await db.from("rent_charges").select("lease_id, period, charge_type, status, voided_at")
        .in("lease_id", leaseIds).in("owner_id", enabledOwnerIds).in("charge_type", ["rent", "proration"])
      : { data: [], error: null };
    if (existingRentError) throw existingRentError;
    const existingRentCharges = (existingRentRows || []).map((row) => ({ leaseId: row.lease_id, period: row.period,
      chargeType: row.charge_type, status: row.status, voidedAt: row.voided_at }));

    let processed = 0, failed = 0, skippedExistingRent = 0, creditsApplied = 0;
    for (const row of schedules || []) {
      try {
        const schedule = { ...mapRentScheduleRow(row), beginChargesDate: beginChargesByLease.get(row.lease_id) ?? null };
        for (const p of chargePeriodsForSchedule(schedule, { period, nextPeriod, todayStr })) {
          const charge = generateRentCharge({ schedule, period: p });
          if (!charge) continue;
          // Already billed by hand for this lease+period: skip, never
          // double-bill. (A previously generated row for the same period
          // also lands here; skipping it is the same no-op the upsert's
          // ignoreDuplicates used to perform.)
          if (hasBlockingRentCharge(existingRentCharges, charge.leaseId, charge.period)) { skippedExistingRent += 1; continue; }
          // Auto-apply runs ONLY for freshly inserted charges: a pre-existing
          // row means a previous run already generated this period, and
          // re-running must never double-apply (the same inserted_id gate as
          // generate_monthly_rent_charge). An unreadable pre-check fails safe
          // toward no auto-apply — generation itself still succeeds.
          const { data: existingCharge, error: existingError } = await db.from("rent_charges")
            .select("id").eq("owner_id", row.owner_id).eq("source_key", charge.sourceKey).maybeSingle();
          const isNew = !existingError && !existingCharge;
          if (existingError) console.error("Overpayment credit pre-check failed for charge", charge.id, existingError);
          const { error: upsertError } = await db.from("rent_charges")
            .upsert(mapRentChargeToRow(charge, row.owner_id), { onConflict: "owner_id,source_key", ignoreDuplicates: true });
          if (upsertError) throw upsertError;
          processed += 1;
          if (isNew) {
            // Graceful degradation: until the auto-apply migration lands, the
            // RPC does not exist — generation must still succeed, and the
            // credit simply waits for a later run after the migration.
            try {
              const { data: applied, error: applyError } = await db.rpc("apply_overpayment_credits_to_charge",
                { p_owner_id: row.owner_id, p_charge_id: charge.id });
              if (applyError) throw applyError;
              if (applied && applied.appliedCents > 0) creditsApplied += 1;
            } catch (applyError) {
              console.error("Overpayment credit auto-apply failed for charge", charge.id, applyError);
            }
          }
        }
      } catch (scheduleError) {
        failed += 1;
        console.error("Rent charge generation failed for schedule", row.id, scheduleError);
      }
    }
    // Vercel Cron observes only the HTTP status: a failed maturity
    // transition surfaces as 500 so the platform records a failed cron run,
    // while the structured partial body and generation counts are retained
    // for diagnosis. Generation upserts are idempotent, so a platform
    // retry after the 500 is safe.
    const transitionFailed = Boolean(maturityTransitionError);
    return NextResponse.json({ success: !transitionFailed, status: transitionFailed ? "partial" : "ok", period, nextPeriod, scheduleCount: (schedules || []).length, processed, failed, skippedExistingRent, creditsApplied, maturedToDue, maturityTransitionFailed: transitionFailed, ...(maturityTransitionError ? { maturityTransitionError } : {}) }, { status: transitionFailed ? 500 : 200 });
  } catch (error) {
    console.error("Rent charge generation cron error", error);
    return NextResponse.json({ error: "Unable to generate rent charges." }, { status: 500 });
  }
}
