import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase/createRentalWebhookClient", () => ({ createRentalWebhookClient: vi.fn() }));

import { createRentalWebhookClient } from "@/lib/supabase/createRentalWebhookClient";
import { GET } from "./route.js";

function request(headers = {}) { return new Request("https://test/api", { headers }); }

function chain(result) {
  const node = { select: vi.fn(() => node), eq: vi.fn(() => node), in: vi.fn(() => node), lte: vi.fn(() => node), is: vi.fn(() => node), update: vi.fn(() => node), upsert: vi.fn(async () => result), maybeSingle: vi.fn(async () => result), then: (resolve) => resolve(result) };
  return node;
}

function settingsChain(ownerIds) {
  return chain({ data: ownerIds.map((owner_id) => ({ owner_id })), error: null });
}

function db({ settings, schedules, charges, leases = chain({ data: [], error: null }), rpc = vi.fn(async () => ({ data: { appliedCents: 0 }, error: null })) }) {
  const from = vi.fn((table) => {
    if (table === "rental_billing_settings") return settings;
    if (table === "rent_schedules") return schedules;
    if (table === "rental_leases") return leases;
    return charges;
  });
  return { from, rpc };
}

beforeEach(() => { process.env.CRON_SECRET = "cron-secret"; });

describe("rent charge generation cron", () => {
  it("rejects callers without the cron secret", async () => {
    const response = await GET(request());
    expect(response.status).toBe(401);
  });

  it("generates charges only for schedules that are active and currently effective", async () => {
    const schedules = chain({
      data: [
        { owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
          currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
          created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
          collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01",
          early_pay_days: 31 },
        { owner_id: "owner_2", id: "schedule_2", lease_id: "lease_2", status: "active", amount_cents: 90000,
          currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: "2021-01-01",
          created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
          collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01",
          early_pay_days: 31 },
      ], error: null,
    });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1", "owner_2"]), schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.scheduleCount).toBe(2);
    // schedule_1 gets current + next month (pay-ahead, 31-day window always covers it);
    // schedule_2 ended 2021-01-01 so neither period generates
    expect(body.processed).toBe(2);
    expect(body.failed).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(2);
    expect(charges.upsert).toHaveBeenCalledWith(expect.objectContaining({ owner_id: "owner_1", schedule_id: "schedule_1" }), { onConflict: "owner_id,source_key", ignoreDuplicates: true });
  });

  it("generates next month's charge when inside the schedule's early-pay window", async () => {
    const schedules = chain({
      data: [
        { owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
          currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
          created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
          collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01",
          early_pay_days: 31 },
      ], error: null,
    });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.nextPeriod).toBeDefined();
    expect(charges.upsert).toHaveBeenCalledTimes(2);
    const sourceKeys = charges.upsert.mock.calls.map(([row]) => row.source_key);
    expect(new Set(sourceKeys).size).toBe(2);
    expect(sourceKeys[0]).not.toBe(sourceKeys[1]);
  });

  it("skips next month's charge when outside the schedule's early-pay window", async () => {
    const schedules = chain({
      data: [
        { owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
          currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
          created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
          collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01",
          early_pay_days: 0 },
      ], error: null,
    });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    // 0-day window: next month's charge only appears once its month starts (as current period)
    expect(body.processed).toBe(1);
    // Healthy run with zero matured charges: "ok", not "partial" — the
    // failure signal must be distinguishable from this exact shape.
    expect(body.status).toBe("ok");
    expect(body.maturityTransitionFailed).toBe(false);
    expect(body.maturedToDue).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
  });

  it("defaults to a 7-day early-pay window when the column is null", async () => {
    const schedules = chain({
      data: [
        { owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
          currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
          created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
          collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01",
          early_pay_days: null },
      ], error: null,
    });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    await GET(request({ authorization: "Bearer cron-secret" }));
    // null maps to 7 via the persistence layer — just verify it doesn't throw and generates current month
    expect(charges.upsert).toHaveBeenCalled();
  });

  it("counts a bad schedule row as failed without aborting the run", async () => {
    const schedules = chain({
      data: [{ owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: -1,
        currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
        created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
        collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01" }], error: null,
    });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.processed).toBe(0);
    expect(body.failed).toBe(1);
  });

  // Rentec-parity R10: the lease's begin-charges date gates generation —
  // no charge whose due date precedes it, for either the current or the
  // early-pay next-month period.
  it("skips charges whose due date precedes the lease's begin-charges date", async () => {
    const scheduleRow = (id, leaseId) => ({ owner_id: "owner_1", id, lease_id: leaseId, status: "active",
      amount_cents: 150000, currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01",
      effective_end_date: null, created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
      collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01", early_pay_days: 0 });
    const schedules = chain({ data: [scheduleRow("schedule_1", "lease_1"), scheduleRow("schedule_2", "lease_2")], error: null });
    const leases = chain({ data: [
      // Charges begin in 2999: neither the current nor the next period generates.
      { id: "lease_1", begin_charges_date: "2999-01-01" },
      // Begin-charges long past: behaves exactly as before R10.
      { id: "lease_2", begin_charges_date: "2020-01-01" },
    ], error: null });
    const charges = chain({ error: null });
    const client = db({ settings: settingsChain(["owner_1"]), schedules, charges, leases });
    createRentalWebhookClient.mockReturnValue(client);

    const response = await GET(request({ authorization: "Bearer " + process.env.CRON_SECRET }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.scheduleCount).toBe(2);
    expect(client.from).toHaveBeenCalledWith("rental_leases");
    // lease_1 contributes zero periods; lease_2 contributes the current month
    // (early_pay_days 0 keeps next month out of the run).
    expect(body.processed).toBe(1);
    expect(body.failed).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
    expect(charges.upsert).toHaveBeenCalledWith(expect.objectContaining({ schedule_id: "schedule_2" }), expect.anything());
  });

  it("generates normally when the lease lookup has no begin-charges date (pre-R10 behavior)", async () => {
    const schedules = chain({
      data: [{ owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
        currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
        created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
        collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01", early_pay_days: 0 }],
      error: null,
    });
    const leases = chain({ data: [{ id: "lease_1", begin_charges_date: null }], error: null });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges, leases }));

    const response = await GET(request({ authorization: "Bearer " + process.env.CRON_SECRET }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.processed).toBe(1);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
  });

  // Regression guards for the rental billing cutover containment: most tenants still pay through
  // Rentec even though FORGE has an 'active' (lifecycle) schedule for them — this cron must never
  // generate a charge for one of those, only for schedules the landlord explicitly cut over.
  it("queries only collection_mode='forge' schedules — never generates a charge for a lifecycle-active but collection-external schedule", async () => {
    const schedules = chain({ data: [], error: null });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    await GET(request({ authorization: "Bearer cron-secret" }));
    const eqCalls = schedules.eq.mock.calls;
    expect(eqCalls).toContainEqual(["status", "active"]);
    expect(eqCalls).toContainEqual(["collection_mode", "forge"]);
  });

  it("never generates a charge for a schedule the query filter missed but whose mapped domain object is still not FORGE-collectible (defense in depth)", async () => {
    const schedules = chain({
      data: [{ owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
        currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
        created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
        collection_mode: "external", collection_provider: "rentec", forge_cutover_date: null }], error: null,
    });
    const charges = chain({ error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    expect(body.processed).toBe(0);
    expect(charges.upsert).not.toHaveBeenCalled();
  });

  // Master pause regression guards: the owner-level gate must exclude an owner entirely, even when
  // that owner has an individually FORGE-activated, cutover-arrived schedule.
  it("generates zero charges and never queries schedules when no owner has rental billing enabled", async () => {
    const schedules = chain({ data: [], error: null });
    const charges = chain({ error: null });
    const settings = settingsChain([]);
    createRentalWebhookClient.mockReturnValue(db({ settings, schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.scheduleCount).toBe(0);
    expect(body.processed).toBe(0);
    expect(schedules.select).not.toHaveBeenCalled();
  });

  it("restricts the schedule query to only owners with rental billing enabled, excluding a paused owner's already-FORGE-activated schedule", async () => {
    const schedules = chain({ data: [], error: null });
    const charges = chain({ error: null });
    const settings = settingsChain(["owner_enabled"]);
    createRentalWebhookClient.mockReturnValue(db({ settings, schedules, charges }));

    await GET(request({ authorization: "Bearer cron-secret" }));
    expect(schedules.in).toHaveBeenCalledWith("owner_id", ["owner_enabled"]);
  });
});

  // R13: weekly/bi-weekly schedules generate one charge per cadence occurrence,
  // never backfilling missed occurrences.
  describe("payment frequency", () => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const baseRow = (overrides = {}) => ({ owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1",
      status: "active", amount_cents: 160000, currency_code: "USD", due_day: 1,
      effective_start_date: "2020-01-01", effective_end_date: null,
      created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
      collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01",
      early_pay_days: 7, ...overrides });
    const runWith = (row) => {
      const schedules = chain({ data: [row], error: null });
      const charges = chain({ error: null });
      createRentalWebhookClient.mockReturnValue(
        db({ settings: settingsChain(["owner_1"]), schedules, charges }));
      return GET(request({ authorization: "Bearer cron-secret" })).then(async (response) =>
        ({ response, body: await response.json(), charges }));
    };

    it("generates the current weekly occurrence plus the one inside the early-pay window", async () => {
      const { response, body, charges } = await runWith(
        baseRow({ payment_frequency: "weekly", payment_anchor_date: todayStr }));
      expect(response.status).toBe(200);
      // anchor is today and next week's occurrence falls inside the 7-day early-pay window
      expect(body.processed).toBe(2);
      const calls = charges.upsert.mock.calls;
      const [row] = calls[0];
      // occurrence index 0 on a $1,600/mo schedule
      expect(row.amount_cents).toBe(36923);
      expect(row.source_key).toBe(`rent:schedule_1:${todayStr}`);
      expect(row.period).toBe(todayStr);
      const nextWeek = new Date(Date.parse(`${todayStr}T00:00:00.000Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
      expect(calls[1][0].source_key).toBe(`rent:schedule_1:${nextWeek}`);
    });

    it("generates the current bi-weekly occurrence plus the windowed neighbors, never backfilling", async () => {
      const twoWeeksAgo = new Date(Date.parse(`${todayStr}T00:00:00.000Z`) - 14 * 86_400_000).toISOString().slice(0, 10);
      const twoWeeksAhead = new Date(Date.parse(`${todayStr}T00:00:00.000Z`) + 14 * 86_400_000).toISOString().slice(0, 10);
      const { response, body, charges } = await runWith(
        baseRow({ payment_frequency: "biweekly", payment_anchor_date: twoWeeksAgo, early_pay_days: 14 }));
      expect(response.status).toBe(200);
      // occurrences on (anchor), today, and two-weeks-ahead -- the anchor itself is
      // never regenerated because the generator runs against the occurrence list
      expect(body.processed).toBe(3);
      const sourceKeys = charges.upsert.mock.calls.map(([row]) => row.source_key).sort();
      expect(sourceKeys).toContain(`rent:schedule_1:${todayStr}`);
      expect(sourceKeys).toContain(`rent:schedule_1:${twoWeeksAhead}`);
    });

    it("never generates a pre-anchor occurrence even with a wide window", async () => {
      const { response, body, charges } = await runWith(
        baseRow({ payment_frequency: "weekly", payment_anchor_date: todayStr, early_pay_days: 31 }));
      expect(response.status).toBe(200);
      const dueDates = charges.upsert.mock.calls.map(([row]) => row.due_date).sort();
      expect(dueDates.every((due) => due >= todayStr)).toBe(true);
      expect(body.processed).toBe(dueDates.length);
    });

    it("keeps legacy rows without a frequency column on the unchanged monthly path", async () => {
      const { response, body, charges } = await runWith(
        baseRow({ payment_frequency: null, payment_anchor_date: null, early_pay_days: 0 }));
      expect(response.status).toBe(200);
      expect(body.processed).toBe(1);
      const [row] = charges.upsert.mock.calls[0];
      expect(row.amount_cents).toBe(160000);
      expect(row.source_key).toBe(`rent:schedule_1:${todayStr.slice(0, 7)}`);
    });
  });

describe("reverse guard: existing rent-like charges block generation", () => {
  const currentPeriod = new Date().toISOString().slice(0, 7);
  const schedule = { owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active",
    amount_cents: 185000, currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01",
    effective_end_date: null, created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
    collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01", early_pay_days: 0 };
  const existingRow = (overrides = {}) => ({ lease_id: "lease_1", period: currentPeriod,
    charge_type: "rent", status: "due", voided_at: null, ...overrides });
  async function runWith(existingRows) {
    const schedules = chain({ data: [schedule], error: null });
    const charges = chain({ data: existingRows, error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));
    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    return { body: await response.json(), charges };
  }

  it("emits nothing for a period with an existing hand-posted rent charge under a standalone key", async () => {
    const { body, charges } = await runWith([existingRow()]);
    expect(body.processed).toBe(0);
    expect(body.skippedExistingRent).toBe(1);
    expect(charges.upsert).not.toHaveBeenCalled();
  });

  it("emits nothing for a period with an existing manual proration charge", async () => {
    const { body, charges } = await runWith([existingRow({ charge_type: "proration" })]);
    expect(body.processed).toBe(0);
    expect(body.skippedExistingRent).toBe(1);
    expect(charges.upsert).not.toHaveBeenCalled();
  });

  it("still generates when the only same-period rows are fees or voided rent", async () => {
    const { body, charges } = await runWith([
      existingRow({ charge_type: "fee" }),
      existingRow({ status: "void", voided_at: "2026-01-02T00:00:00.000Z" }),
    ]);
    expect(body.processed).toBe(1);
    expect(body.skippedExistingRent).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
  });

  it("still generates when the blocking row is for a different period", async () => {
    const { body, charges } = await runWith([existingRow({ period: "1999-01" })]);
    expect(body.processed).toBe(1);
    expect(body.skippedExistingRent).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
  });
});

// Overpayment-credit auto-apply: the cron calls the RPC only for freshly
// inserted charges, never for a period a previous run already generated,
// and a missing RPC (migration not yet applied) never fails generation.
describe("overpayment credit auto-apply", () => {
  const todayStr = new Date().toISOString().slice(0, 10);
  const baseRow = (overrides = {}) => ({ owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1",
    status: "active", amount_cents: 185000, currency_code: "USD", due_day: 1,
    effective_start_date: "2020-01-01", effective_end_date: null,
    created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z",
    collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01",
    early_pay_days: 0, ...overrides });
  const runWith = ({ charges, rpc }) => {
    const schedules = chain({ data: [baseRow()], error: null });
    createRentalWebhookClient.mockReturnValue(
      db({ settings: settingsChain(["owner_1"]), schedules, charges, rpc }));
    return GET(request({ authorization: "Bearer cron-secret" })).then(async (response) =>
      ({ response, body: await response.json(), charges }));
  };

  it("calls the auto-apply RPC for a newly generated charge and reports it", async () => {
    const rpc = vi.fn(async () => ({ data: { appliedCents: 66613, applicationCount: 1 }, error: null }));
    const { response, body, charges } = await runWith({ charges: chain({ data: null, error: null }), rpc });
    expect(response.status).toBe(200);
    expect(body.processed).toBe(1);
    expect(body.creditsApplied).toBe(1);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("apply_overpayment_credits_to_charge",
      { p_owner_id: "owner_1", p_charge_id: `rent_charge_schedule_1_${todayStr.slice(0, 7).replaceAll("-", "")}` });
  });

  it("skips auto-apply when the charge already exists from a previous run", async () => {
    // Merged behavior: a live previous row is caught by the reverse guard
    // before the upsert, so the RPC never runs and the charge is not
    // re-generated. (The pre-check below covers the voided-row case, where
    // the guard passes but the row still occupies the source key.)
    const rpc = vi.fn(async () => ({ data: { appliedCents: 66613 }, error: null }));
    const currentPeriod = new Date().toISOString().slice(0, 7);
    const blockingRow = { lease_id: "lease_1", period: currentPeriod, charge_type: "rent", status: "due", voided_at: null };
    const { response, body, charges } = await runWith({ charges: chain({ data: [blockingRow], error: null }), rpc });
    expect(response.status).toBe(200);
    expect(body.processed).toBe(0);
    expect(body.skippedExistingRent).toBe(1);
    expect(body.creditsApplied).toBe(0);
    expect(charges.upsert).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("skips auto-apply when a voided row still occupies the source key", async () => {
    // The guard passes voided rows, but the pre-check finds the row by
    // source key, so the upsert no-ops and the RPC never runs.
    const rpc = vi.fn(async () => ({ data: { appliedCents: 66613 }, error: null }));
    const currentPeriod = new Date().toISOString().slice(0, 7);
    const voidedRow = { lease_id: "lease_1", period: currentPeriod, charge_type: "rent", status: "void", voided_at: "2026-01-02T00:00:00.000Z" };
    const { response, body, charges } = await runWith({ charges: chain({ data: [voidedRow], error: null }), rpc });
    expect(response.status).toBe(200);
    expect(body.processed).toBe(1);
    expect(body.skippedExistingRent).toBe(0);
    expect(body.creditsApplied).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("still generates the charge when the RPC is unavailable (migration not yet applied)", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { message: "function does not exist" } }));
    const { response, body } = await runWith({ charges: chain({ data: null, error: null }), rpc });
    expect(response.status).toBe(200);
    expect(body.processed).toBe(1);
    expect(body.failed).toBe(0);
    expect(body.creditsApplied).toBe(0);
  });
});

// Scheduled-to-due maturity transition (Dec 2026: a $1,600 December charge
// sat "scheduled" Dec 1-8 while the autopay sweep ran with 0 candidates
// daily — the upsert never revisits an existing row, so nothing ever flipped
// it). The transition runs in this cron before generation.
describe("scheduled-charge maturity transition", () => {
  const todayStr = new Date().toISOString().slice(0, 10);

  // Stateful rent_charges fake: the update applies its recorded predicates
  // to the seed rows, so the test proves which rows actually flip.
  function statefulChargesChain(seedRows) {
    const rows = seedRows.map((row) => ({ ...row }));
    const predicates = { eq: [], lte: [], is: [], in: [] };
    let patch = null;
    const node = {
      select: vi.fn(() => node),
      eq: vi.fn((col, val) => { predicates.eq.push([col, val]); return node; }),
      lte: vi.fn((col, val) => { predicates.lte.push([col, val]); return node; }),
      is: vi.fn((col, val) => { predicates.is.push([col, val]); return node; }),
      in: vi.fn((col, vals) => { predicates.in.push([col, vals]); return node; }),
      update: vi.fn((next) => { patch = next; return node; }),
      upsert: vi.fn(async () => ({ error: null })),
      maybeSingle: vi.fn(async () => ({ data: null, error: null })),
      then: (resolve) => {
        const out = rows.filter((row) =>
          predicates.eq.every(([col, val]) => row[col] === val)
          && predicates.lte.every(([col, val]) => row[col] <= val)
          && predicates.is.every(([col, val]) => (val === null ? row[col] == null : row[col] === val))
          && predicates.in.every(([col, vals]) => vals.includes(row[col])));
        for (const row of out) Object.assign(row, patch);
        resolve({ data: out, error: null });
      },
      __rows: rows,
    };
    return node;
  }

  const runWith = (charges) => {
    const schedules = chain({ data: [], error: null });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));
    return GET(request({ authorization: "Bearer cron-secret" })).then(async (response) => ({ response, body: await response.json() }));
  };

  it("flips a matured scheduled charge to due and counts it", async () => {
    const charges = statefulChargesChain([
      { id: "past", status: "scheduled", due_date: "2020-01-01", voided_at: null, owner_id: "owner_1", charge_type: "rent" },
      { id: "future", status: "scheduled", due_date: "2999-01-01", voided_at: null, owner_id: "owner_1", charge_type: "rent" },
      { id: "voided", status: "scheduled", due_date: "2020-01-01", voided_at: "2020-01-02T00:00:00.000Z", owner_id: "owner_1", charge_type: "rent" },
      { id: "already_due", status: "due", due_date: "2020-01-01", voided_at: null, owner_id: "owner_1", charge_type: "rent" },
    ]);
    const { response, body } = await runWith(charges);
    expect(response.status).toBe(200);
    expect(body.maturedToDue).toBe(1);
    // Healthy run: the success signal is explicit, so a later failure
    // (status "partial") cannot be confused with this shape.
    expect(body.status).toBe("ok");
    expect(body.maturityTransitionFailed).toBe(false);
    expect(body).not.toHaveProperty("maturityTransitionError");
    expect(charges.__rows.find((row) => row.id === "past").status).toBe("due");
    expect(charges.__rows.find((row) => row.id === "future").status).toBe("scheduled");
    expect(charges.__rows.find((row) => row.id === "voided").status).toBe("scheduled");
    expect(charges.__rows.find((row) => row.id === "already_due").status).toBe("due");
    expect(charges.update).toHaveBeenCalledWith({ status: "due", updated_at: expect.any(String) });
    expect(charges.eq).toHaveBeenCalledWith("status", "scheduled");
    expect(charges.lte).toHaveBeenCalledWith("due_date", todayStr);
    expect(charges.is).toHaveBeenCalledWith("voided_at", null);
    expect(charges.in).toHaveBeenCalledWith("owner_id", ["owner_1"]);
    expect(charges.in).toHaveBeenCalledWith("charge_type", ["rent", "proration"]);
  });

  it("still generates new charges when the maturity transition fails", async () => {
    const schedules = chain({ data: [{ owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
      currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
      created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
      collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01", early_pay_days: 0 }], error: null });
    const charges = chain({ error: null });
    charges.update = vi.fn(() => { throw new Error("db down"); });
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    // The actual contract: Vercel Cron observes only the HTTP status, so a
    // failed transition must surface as non-2xx or the platform records a
    // successful cron run. The structured partial body and generation
    // counts are retained alongside it.
    expect(response.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.processed).toBe(1);
    expect(body.maturedToDue).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
    // Caller-visible failure contract: a failed transition must NOT look
    // like a healthy run with zero matured charges.
    expect(body.status).toBe("partial");
    expect(body.maturityTransitionFailed).toBe(true);
    expect(body.maturityTransitionError).toBe("db down");
  });

  it("reports a degraded partial run when the maturity transition returns a database error", async () => {
    const schedules = chain({ data: [{ owner_id: "owner_1", id: "schedule_1", lease_id: "lease_1", status: "active", amount_cents: 150000,
      currency_code: "USD", due_day: 1, effective_start_date: "2020-01-01", effective_end_date: null,
      created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
      collection_mode: "forge", collection_provider: null, forge_cutover_date: "2020-01-01", early_pay_days: 0 }], error: null });
    const charges = chain({ error: null });
    // The maturity update is the only rent_charges call that uses .update();
    // make it resolve a database error while every other query succeeds.
    const failingUpdate = chain({ data: null, error: { message: "maturity update rejected" } });
    charges.update = vi.fn(() => failingUpdate);
    createRentalWebhookClient.mockReturnValue(db({ settings: settingsChain(["owner_1"]), schedules, charges }));

    const response = await GET(request({ authorization: "Bearer cron-secret" }));
    const body = await response.json();
    // Non-2xx HTTP status is the contract Vercel Cron actually observes;
    // a JSON-only partial flag behind HTTP 200 would read as success.
    expect(response.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.processed).toBe(1);
    expect(body.maturedToDue).toBe(0);
    expect(charges.upsert).toHaveBeenCalledTimes(1);
    expect(body.status).toBe("partial");
    expect(body.maturityTransitionFailed).toBe(true);
    expect(body.maturityTransitionError).toBe("maturity update rejected");
  });
});
