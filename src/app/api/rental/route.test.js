import { beforeEach, describe, expect, it, vi } from "vitest";
const application = { units: { findById: vi.fn() }, findUnitsByProperty: vi.fn(), saveUnit: vi.fn(), saveTenant: vi.fn(), saveLease: vi.fn(), saveSchedule: vi.fn(), generateMonthlyCharge: vi.fn() };
const emptyTenantQuery = { select: vi.fn(() => emptyTenantQuery), eq: vi.fn(async () => ({ data: [], error: null })) };
// Mutable per-test workspace role for the route's read_only write gate on save-lease /
// save-schedule; null means no membership row (primary owner or non-member).
let memberRole = null;
function workspaceMembersQuery() {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    maybeSingle: vi.fn(async () => ({ data: memberRole ? { role: memberRole } : null, error: null })),
  };
  return query;
}
function defaultFrom(table) { return table === "workspace_members" ? workspaceMembersQuery() : emptyTenantQuery; }
// saveLease's primary-on-create step reads pre-save memberships through a
// chainable select/eq/eq (awaited) and then promotes one tenant via RPC.
// The shared emptyTenantQuery's async eq cannot chain, so save-lease tests
// use this client shape instead of the default mock.
function saveLeaseFrom(table) {
  if (table === "workspace_members") return workspaceMembersQuery();
  const query = { select: vi.fn(() => query), eq: vi.fn(() => query),
    then: (resolve) => resolve({ data: [], error: null }) };
  return query;
}
vi.mock("@/lib/supabase", () => ({ supabase: {} }));
vi.mock("@/lib/supabase/createAuthenticatedRentalManagerApplication", () => ({
  createAuthenticatedRentalManagerApplication: vi.fn(async () => ({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(defaultFrom) } })),
}));
import { GET, POST } from "./route.js";
function request(body) { return new Request("http://localhost/api/rental", { method: "POST", body: JSON.stringify(body) }); }
describe("Rental Manager route", () => {
  beforeEach(() => { vi.clearAllMocks(); memberRole = null; application.findUnitsByProperty.mockResolvedValue([]); });
  it("saves a validated owner-scoped unit", async () => {
    application.saveUnit.mockImplementation(async (value) => value);
    const response = await POST(request({ operation: "save-unit", unit: { propertyId: "4800-kent-ave", label: "Main residence",
      status: "preparing", bedrooms: 3, bathrooms: 2, squareFeet: 1450,
      addressStreet: "123 Main St", addressUnit: "Apt 4", addressCity: "Springfield", addressState: "IL", addressZip: "62701" } }));
    expect(response.status).toBe(200);
    expect(application.saveUnit).toHaveBeenCalledWith(expect.objectContaining({ propertyId: "4800-kent-ave", addressState: "IL", addressZip: "62701" }), "owner_1");
  });
  it("requires a complete address when creating a unit", async () => {
    application.saveUnit.mockImplementation(async (value) => value);
    const response = await POST(request({ operation: "save-unit", unit: { propertyId: "4800-kent-ave", label: "Main residence", status: "preparing" } }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Street");
    expect(application.saveUnit).not.toHaveBeenCalled();
  });
  it("rejects an invalid ZIP on save-unit", async () => {
    application.saveUnit.mockImplementation(async (value) => value);
    const response = await POST(request({ operation: "save-unit", unit: { propertyId: "4800-kent-ave", label: "Main residence",
      status: "preparing", addressStreet: "123 Main St", addressCity: "Springfield", addressState: "IL", addressZip: "bad" } }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/ZIP/);
    expect(application.saveUnit).not.toHaveBeenCalled();
  });
  it("lets an existing unit keep a blank legacy address", async () => {
    application.saveUnit.mockImplementation(async (value) => value);
    const response = await POST(request({ operation: "save-unit", unit: { id: "unit_1", propertyId: "4800-kent-ave", label: "Main residence", status: "preparing" } }));
    expect(response.status).toBe(200);
    expect(application.saveUnit).toHaveBeenCalledWith(expect.objectContaining({ addressStreet: null }), "owner_1");
  });
  it("rejects an exact duplicate property/unit before saving", async () => {
    application.findUnitsByProperty.mockResolvedValue([{ id: "unit_1", label: "1214 Wagner", status: "occupied" }]);
    const response = await POST(request({ operation: "save-unit", unit: { propertyId: "1214-wagner", label: "1214 WAGNER", status: "preparing" } }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("already exists");
    expect(application.saveUnit).not.toHaveBeenCalled();
  });
  it("archives an inactive duplicate only when no active lease exists", async () => {
    const chain = { select: vi.fn(() => chain), eq: vi.fn(() => chain), limit: vi.fn(async () => ({ data: [], error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(() => chain) } });
    application.units.findById.mockResolvedValue({ id: "unit_1", propertyId: "1214-wagner", label: "1214 Wagner", status: "available", bedrooms: null, bathrooms: null, squareFeet: null, availableAt: null, createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z", notes: null });
    application.saveUnit.mockImplementation(async (value) => value);
    const response = await POST(request({ operation: "archive-unit", unitId: "unit_1" }));
    expect(response.status).toBe(200);
    expect((await response.json()).unit.status).toBe("inactive");
  });
  it("permanently deletes an archived empty duplicate", async () => {
    const emptyReference = () => { const chain = { select: vi.fn(() => chain), eq: vi.fn(() => chain), limit: vi.fn(async () => ({ data: [], error: null })) }; return chain; };
    const deleteChain = { delete: vi.fn(() => deleteChain), eq: vi.fn(() => deleteChain), select: vi.fn(() => deleteChain), maybeSingle: vi.fn(async () => ({ data: { id: "unit_1", label: "1214 Wagner" }, error: null })) };
    const from = vi.fn((table) => table === "rental_units" ? deleteChain : emptyReference());
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from } });
    application.units.findById.mockResolvedValue({ id: "unit_1", label: "1214 Wagner", status: "inactive" });
    const response = await POST(request({ operation: "delete-archived-unit", unitId: "unit_1" }));
    expect(response.status).toBe(200);
    expect(deleteChain.delete).toHaveBeenCalled();
    expect(deleteChain.eq).toHaveBeenCalledWith("status", "inactive");
  });
  it("protects an archived property with any linked history from permanent deletion", async () => {
    const referenced = () => { const chain = { select: vi.fn(() => chain), eq: vi.fn(() => chain), limit: vi.fn(async () => ({ data: [{ id: "lease_1" }], error: null })) }; return chain; };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(() => referenced()) } });
    application.units.findById.mockResolvedValue({ id: "unit_1", label: "1214 Wagner", status: "inactive" });
    const response = await POST(request({ operation: "delete-archived-unit", unitId: "unit_1" }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("linked lease, maintenance, or inspection history");
  });
  it("generates an owner-scoped charge", async () => {
    application.generateMonthlyCharge.mockResolvedValue({ id: "charge_1" });
    const response = await POST(request({ operation: "generate-charge", scheduleId: "schedule_1", period: "2026-09" }));
    expect(response.status).toBe(200);
    expect(application.generateMonthlyCharge).toHaveBeenCalledWith("schedule_1", "2026-09", "owner_1");
  });
  it("rejects unsupported operations", async () => expect((await POST(request({ operation: "unknown" }))).status).toBe(400));
  it("surfaces a Supabase-style error's message instead of a generic fallback", async () => {
    application.saveTenant.mockRejectedValue({ message: "column \"phone\" violates check constraint", code: "23514" });
    const response = await POST(request({ operation: "save-tenant", tenant: { displayName: "Ashley George", email: "ashley@example.com" } }));
    const body = await response.json();
    expect(response.status).toBe(500);
    expect(body.error).toBe('column "phone" violates check constraint');
  });
  it("gives a friendly message for a duplicate-identity error", async () => {
    application.saveTenant.mockRejectedValue({ message: "duplicate key value violates unique constraint \"rental_tenants_owner_id_email_key\"", code: "23505" });
    const response = await POST(request({ operation: "save-tenant", tenant: { displayName: "Ashley George", email: "ashley@example.com" } }));
    const body = await response.json();
    expect(response.status).toBe(500);
    expect(body.error).toContain("already exists");
  });
  it("rejects a tenant email duplicate regardless of case and returns the existing tenant", async () => {
    const query = { select: vi.fn(() => query), eq: vi.fn(async () => ({ data: [{ id: "tenant_1", display_name: "Paula Welch", email: "Paula@Example.com" }], error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "manager_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(() => query) } });
    const response = await POST(request({ operation: "save-tenant", tenant: { displayName: "Paula Welch", email: "paula@example.com" } }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ existingTenant: { id: "tenant_1" } });
    expect(application.saveTenant).not.toHaveBeenCalled();
  });
  it("refuses to delete the Paula record that is assigned to a lease", async () => {
    const tenantQuery = { select: vi.fn(() => tenantQuery), eq: vi.fn(() => tenantQuery), maybeSingle: vi.fn(async () => ({ data: { id: "paula_assigned", display_name: "Paula", email: "paula@example.com", auth_user_id: null }, error: null })) };
    const linkedQuery = { select: vi.fn(() => linkedQuery), eq: vi.fn(() => linkedQuery), limit: vi.fn(async () => ({ data: [{ tenant_id: "paula_assigned" }], error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn((table) => table === "rental_tenants" ? tenantQuery : linkedQuery) } });
    const response = await POST(request({ operation: "delete-unused-tenant", tenantId: "paula_assigned", confirmation: "DELETE" }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("assigned or has rental history");
  });
  it("deletes only the unassigned, unclaimed duplicate after explicit confirmation", async () => {
    const findQuery = { select: vi.fn(() => findQuery), eq: vi.fn(() => findQuery), maybeSingle: vi.fn(async () => ({ data: { id: "paula_unused", display_name: "Paula", email: "paula+duplicate@example.com", auth_user_id: null }, error: null })) };
    const emptyReference = () => { const query = { select: vi.fn(() => query), eq: vi.fn(() => query), limit: vi.fn(async () => ({ data: [], error: null })) }; return query; };
    const deleteQuery = { delete: vi.fn(() => deleteQuery), eq: vi.fn(() => deleteQuery), is: vi.fn(() => deleteQuery), select: vi.fn(() => deleteQuery), maybeSingle: vi.fn(async () => ({ data: { id: "paula_unused", display_name: "Paula", email: "paula+duplicate@example.com" }, error: null })) };
    let tenantCalls = 0;
    const from = vi.fn((table) => table === "rental_tenants" ? (++tenantCalls === 1 ? findQuery : deleteQuery) : emptyReference());
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from } });
    const response = await POST(request({ operation: "delete-unused-tenant", tenantId: "paula_unused", confirmation: "DELETE" }));
    expect(response.status).toBe(200);
    expect((await response.json()).deletedTenant.id).toBe("paula_unused");
    expect(deleteQuery.delete).toHaveBeenCalledOnce();
  });
  it("loads the persisted setup records needed by the lease form", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const tables = { rental_tenant_credits: result([]), rent_charges: result([{ id: "charge_1" }]), rental_units: result([{ id: "unit_1" }]),
      rental_tenants: result([{ id: "tenant_1" }]), rent_schedules: result([{ id: "schedule_1", status: "draft" }]),
      rental_maintenance_requests: result([{ id: "request_1", status: "submitted" }]),
      rental_notification_outbox: result([{ id: "notification_1", status: "queued" }]),
      rental_payments: result([{ id: "payment_1", status: "succeeded" }]),
      rental_settlements: result([{ id: "settlement_1", payment_id: "payment_1", status: "paid_out" }]),
      rental_security_deposits: result([{ id: "deposit_1", status: "held" }]),
      rental_security_deposit_transactions: result([{ id: "deposit_tx_1", deposit_id: "deposit_1" }]),
      rental_inspections: result([{ id: "inspection_1", status: "draft" }]),
      rental_inspection_items: result([{ id: "item_1", inspection_id: "inspection_1" }]),
      rental_inspection_acknowledgements: result([]),rental_leases:result([{id:"lease_1",status:"active"}]),
      rental_lease_tenants:result([{lease_id:"lease_1",tenant_id:"tenant_1"}]),
      rental_lease_changes:result([{id:"change_1",status:"draft"}]),rental_late_fee_rules:result([{id:"rule_1",status:"active"}]),rental_late_fee_assessments:result([]),rental_late_fee_tenant_overrides:result([]),
      rental_contractors:result([{id:"contractor_1",business_name:"Reliable Plumbing"}]),rental_maintenance_work_orders:result([{id:"work_1",request_id:"request_1"}]),rental_maintenance_work_events:result([{id:"event_1",work_order_id:"work_1"}]),rental_lease_preparations:result([{id:"prep_1",lease_id:"lease_1",current_version:1}]),rental_lease_preparation_versions:result([{preparation_id:"prep_1",version_number:1}]),rental_lease_signatures:result([{id:"sig_1",lease_id:"lease_1",preparation_id:"prep_1",version_number:1,tenant_id:"tenant_1",signer_name:"Jane Tenant",signed_at:"2026-09-05T10:00:00Z"}]),rental_conversations:result([{id:"conversation_1",tenant_id:"tenant_1",last_message_at:"2026-09-05T11:00:00Z",last_message_body:"Heater is broken",last_message_sender_type:"tenant",owner_last_read_at:null,tenant_last_read_at:"2026-09-05T11:00:00Z"}]),rental_autopay_enrollments:result([{id:"autopay_1",status:"setup_required"}]),renters_insurance_policies:result([{id:"policy_1",status:"pending_verification"}]),renters_insurance_requirements:result([{lease_id:"lease_1",required:true}]),rental_animals:result([{id:"animal_1",classification:"pet",approval_status:"requested"}]),rental_support_cases:result([{id:"case_1",case_type:"failed_payment",status:"open"}]),rental_billing_settings:result({billing_enabled:true}),property_financial_setups:result([{property_id:"930 Highland Drive",purchase_price_cents:3750000,down_payment_cents:3750000,closing_costs_cents:62800}]),financial_events:result([{event_date:"2026-08-05",amount:"1500.00",transaction_kind:"income",source_system:"rentec",status:"active",is_deleted:false}]) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn((table) => tables[table]) } });
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ units: [{ id: "unit_1" }], tenants: [{ id: "tenant_1" }],
      schedules: [{ id: "schedule_1", status: "draft" }], maintenanceRequests: [{ id: "request_1", status: "submitted" }],
      notifications: [{ id: "notification_1", status: "queued" }], payments: [{ id: "payment_1", status: "succeeded" }],
      settlements: [{ id: "settlement_1", payment_id: "payment_1", status: "paid_out" }], deposits: [{ id: "deposit_1", status: "held" }],
      depositTransactions: [{ id: "deposit_tx_1", deposit_id: "deposit_1" }], inspections: [{ id: "inspection_1", status: "draft" }],
      inspectionItems: [{ id: "item_1", inspection_id: "inspection_1" }], inspectionAcknowledgements: [],leases:[{id:"lease_1",status:"active"}],leaseMemberships:[{lease_id:"lease_1",tenant_id:"tenant_1"}],leaseChanges:[{id:"change_1",status:"draft"}],lateFeeRules:[{id:"rule_1",status:"active"}],lateFeeAssessments:[],contractors:[{id:"contractor_1",business_name:"Reliable Plumbing"}],workOrders:[{id:"work_1",request_id:"request_1"}],workEvents:[{id:"event_1",work_order_id:"work_1"}],leasePreparations:[{id:"prep_1",lease_id:"lease_1",current_version:1}],leasePreparationVersions:[{preparation_id:"prep_1",version_number:1}],leaseSignatures:[{id:"sig_1",lease_id:"lease_1",preparation_id:"prep_1",version_number:1,tenant_id:"tenant_1",signer_name:"Jane Tenant",signed_at:"2026-09-05T10:00:00Z"}],autopayEnrollments:[{id:"autopay_1",status:"setup_required"}],insurancePolicies:[{id:"policy_1",status:"pending_verification"}],insuranceRequirements:[{lease_id:"lease_1",required:true}],animals:[{id:"animal_1",classification:"pet",approval_status:"requested"}],supportCases:[{id:"case_1",case_type:"failed_payment",status:"open"}], billingEnabled: true, credits: [], propertyFinancialSetups: [{ property_id: "930 Highland Drive", purchase_price_cents: 3750000, down_payment_cents: 3750000, closing_costs_cents: 62800 }], financialEvents: [{ event_date: "2026-08-05", amount: "1500.00", transaction_kind: "income", source_system: "rentec", status: "active", is_deleted: false }],
      conversations: [{ id: "conversation_1", tenantId: "tenant_1", lastMessageAt: "2026-09-05T11:00:00Z", lastMessageBody: "Heater is broken", lastMessageSenderType: "tenant", unread: true }] });
  });
  // The guided-workflow session (Today's Priorities) needs the acting user distinguished from the
  // canonical workspace owner from this same response -- it must never derive its own scoping.
  it("echoes the authenticated acting user and canonical (effective) owner id", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const empty = result([]);
    const tables = { rental_tenant_credits: empty, rent_charges: empty, rental_units: empty, rental_tenants: empty, rent_schedules: empty,
      rental_maintenance_requests: empty, rental_notification_outbox: empty, rental_payments: empty,
      rental_settlements: empty, rental_security_deposits: empty, rental_security_deposit_transactions: empty,
      rental_inspections: empty, rental_inspection_items: empty, rental_inspection_acknowledgements: empty,
      rental_leases: empty, rental_lease_tenants: empty, rental_lease_changes: empty, rental_late_fee_rules: empty,
      rental_late_fee_assessments: empty, rental_late_fee_tenant_overrides: empty, rental_contractors: empty, rental_maintenance_work_orders: empty,
      rental_maintenance_work_events: empty, rental_lease_preparations: empty, rental_lease_preparation_versions: empty, rental_lease_signatures: empty, rental_conversations: empty,
      rental_autopay_enrollments: empty, renters_insurance_policies: empty, renters_insurance_requirements: empty, rental_animals: empty,
      rental_support_cases: empty, rental_billing_settings: result(null), property_financial_setups: empty, financial_events: empty };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "acting_user_co_owner" },
      effectiveOwnerId: "canonical_primary_owner", supabaseClient: { from: vi.fn((table) => tables[table]) } });
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.actingUserId).toBe("acting_user_co_owner");
    expect(body.canonicalOwnerId).toBe("canonical_primary_owner");
  });
  // FORGE does not collect tenant birth dates -- confirms the GET query itself never asks Supabase
  // for date_of_birth, so a legacy value stored on a real row can never even reach the response body,
  // rather than relying on the UI to simply not render a field it already received.
  it("never selects date_of_birth from rental_tenants", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const empty = result([]);
    const tenantsQuery = result([]);
    const tables = { rental_tenant_credits: empty, rent_charges: empty, rental_units: empty, rental_tenants: tenantsQuery, rent_schedules: empty,
      rental_maintenance_requests: empty, rental_notification_outbox: empty, rental_payments: empty,
      rental_settlements: empty, rental_security_deposits: empty, rental_security_deposit_transactions: empty,
      rental_inspections: empty, rental_inspection_items: empty, rental_inspection_acknowledgements: empty,
      rental_leases: empty, rental_lease_tenants: empty, rental_lease_changes: empty, rental_late_fee_rules: empty,
      rental_late_fee_assessments: empty, rental_late_fee_tenant_overrides: empty, rental_contractors: empty, rental_maintenance_work_orders: empty,
      rental_maintenance_work_events: empty, rental_lease_preparations: empty, rental_lease_preparation_versions: empty, rental_lease_signatures: empty, rental_conversations: empty,
      rental_autopay_enrollments: empty, renters_insurance_policies: empty, renters_insurance_requirements: empty, rental_animals: empty,
      rental_support_cases: empty, rental_billing_settings: result(null), property_financial_setups: empty, financial_events: empty };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn((table) => tables[table]) } });
    const response = await GET();
    expect(response.status).toBe(200);
    const selectedColumns = tenantsQuery.select.mock.calls[0][0];
    expect(selectedColumns).not.toContain("date_of_birth");
  });
  // Regression test for a real production bug: financial_events for a long-tenured owner can
  // exceed PostgREST's default 1000-row page size, and an unbounded .select() ordered by
  // event_date ascending silently truncates to the OLDEST 1000 rows — making the Portfolio
  // performance chart's most recent years (the ones a landlord actually cares about) vanish.
  it("returns financial events beyond PostgREST's 1000-row default page cap, paginating through every page", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const firstPage = Array.from({ length: 1000 }, (_, index) => ({
      event_date: "2025-01-01", amount: "1.00", transaction_kind: "income", source_system: "rentec_api",
      status: "active", is_deleted: false, __page: 1, __index: index,
    }));
    const secondPage = [{ event_date: "2026-08-05", amount: "1500.00", transaction_kind: "income", source_system: "rentec_api", status: "active", is_deleted: false, __page: 2 }];
    const financialEventsChain = {
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValueOnce({ data: firstPage, error: null }).mockResolvedValueOnce({ data: secondPage, error: null }),
    };
    const tables = { rental_tenant_credits: result([]), rent_charges: result([]), rental_units: result([]), rental_tenants: result([]), rent_schedules: result([]),
      rental_maintenance_requests: result([]), rental_notification_outbox: result([]), rental_payments: result([]),
      rental_settlements: result([]), rental_security_deposits: result([]), rental_security_deposit_transactions: result([]),
      rental_inspections: result([]), rental_inspection_items: result([]), rental_inspection_acknowledgements: result([]),
      rental_leases: result([]), rental_lease_tenants: result([]), rental_lease_changes: result([]),
      rental_late_fee_rules: result([]), rental_late_fee_assessments: result([]), rental_late_fee_tenant_overrides: result([]), rental_contractors: result([]),
      rental_maintenance_work_orders: result([]), rental_maintenance_work_events: result([]), rental_lease_preparations: result([]),
      rental_lease_preparation_versions: result([]), rental_lease_signatures: result([]), rental_conversations: result([]), rental_autopay_enrollments: result([]), renters_insurance_policies: result([]),
      renters_insurance_requirements: result([]),
      rental_animals: result([]), rental_support_cases: result([]), rental_billing_settings: result(null),
      property_financial_setups: result([]), financial_events: financialEventsChain };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn((table) => tables[table]) } });
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.financialEvents).toHaveLength(1001);
    expect(body.financialEvents.some((event) => event.__page === 2)).toBe(true);
    // FR3 (P1.1): the paginated read is id-ordered, so the oracle's
    // first-seen category order follows min(id) — the same order the SQL
    // aggregate's firstSeen provenance uses.
    expect(financialEventsChain.order).toHaveBeenCalledWith("id", { ascending: true });
  });
  // The per-property performance section needs property attribution, category,
  // and the NOI/capitalization flags on every event row — the chart's old
  // projection (date/amount/kind/source/status/deleted/scope only) cannot
  // attribute a single event to a house.
  it("selects property_id, normalized_category, affects_noi, and capitalized on financial events", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const empty = result([]);
    const financialEventsChain = {
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [], error: null }),
    };
    const tables = { rental_tenant_credits: empty, rent_charges: empty, rental_units: empty, rental_tenants: empty, rent_schedules: empty,
      rental_maintenance_requests: empty, rental_notification_outbox: empty, rental_payments: empty,
      rental_settlements: empty, rental_security_deposits: empty, rental_security_deposit_transactions: empty,
      rental_inspections: empty, rental_inspection_items: empty, rental_inspection_acknowledgements: empty,
      rental_leases: empty, rental_lease_tenants: empty, rental_lease_changes: empty, rental_late_fee_rules: empty,
      rental_late_fee_assessments: empty, rental_late_fee_tenant_overrides: empty, rental_contractors: empty, rental_maintenance_work_orders: empty,
      rental_maintenance_work_events: empty, rental_lease_preparations: empty, rental_lease_preparation_versions: empty, rental_lease_signatures: empty, rental_conversations: empty,
      rental_autopay_enrollments: empty, renters_insurance_policies: empty, renters_insurance_requirements: empty, rental_animals: empty,
      rental_support_cases: empty, rental_billing_settings: result(null), property_financial_setups: empty,
      financial_events: financialEventsChain };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn((table) => tables[table]) } });
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.propertyFinancialSetups).toEqual([]);
    const selectedColumns = financialEventsChain.select.mock.calls[0][0];
    for (const column of ["property_id", "normalized_category", "affects_noi", "capitalized"]) {
      expect(selectedColumns).toContain(column);
    }
    // The chart's original columns stay selected — this is an extension, not
    // a replacement of the projection.
    for (const column of ["event_date", "amount", "transaction_kind", "source_system", "status", "is_deleted", "business_scope"]) {
      expect(selectedColumns).toContain(column);
    }
  });
  it("dashboard collectionSummary distinguishes FORGE-collectible from externally-managed open charges", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const charges = [
      { id: "charge_forge", schedule_id: "schedule_forge", amount_cents: 20000, paid_amount_cents: 0 },
      { id: "charge_external", schedule_id: "schedule_external", amount_cents: 150000, paid_amount_cents: 0 },
      { id: "charge_no_schedule", schedule_id: "schedule_missing", amount_cents: 50000, paid_amount_cents: 0 },
    ];
    const schedules = [
      { id: "schedule_forge", collection_mode: "forge", forge_cutover_date: "2020-01-01" },
      { id: "schedule_external", collection_mode: "external", forge_cutover_date: null },
    ];
    const tables = { rental_tenant_credits: result([]), rent_charges: result(charges), rental_units: result([]), rental_tenants: result([]), rent_schedules: result(schedules),
      rental_maintenance_requests: result([]), rental_notification_outbox: result([]), rental_payments: result([]), rental_settlements: result([]),
      rental_security_deposits: result([]), rental_security_deposit_transactions: result([]), rental_inspections: result([]), rental_inspection_items: result([]),
      rental_inspection_acknowledgements: result([]), rental_leases: result([]), rental_lease_tenants: result([]), rental_lease_changes: result([]),
      rental_late_fee_rules: result([]), rental_late_fee_assessments: result([]), rental_late_fee_tenant_overrides: result([]), rental_contractors: result([]), rental_maintenance_work_orders: result([]),
      rental_maintenance_work_events: result([]), rental_lease_preparations: result([]), rental_lease_preparation_versions: result([]), rental_lease_signatures: result([]), rental_conversations: result([]),
      rental_autopay_enrollments: result([]), renters_insurance_policies: result([]), renters_insurance_requirements: result([]), rental_animals: result([]), rental_support_cases: result([]), rental_billing_settings: result(null), property_financial_setups: result([]), financial_events: result([]) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn((table) => tables[table]) } });
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.collectionSummary).toEqual({
      forgeCollectibleCents: 20000, forgeCollectibleCount: 1,
      externallyManagedCents: 200000, externallyManagedCount: 2, // external schedule + no-matching-schedule charge both count as not-FORGE-collectible
    });
    // No rental_billing_settings row exists yet for this owner (production default) — must read
    // as paused, never as enabled.
    expect(body.billingEnabled).toBe(false);
  });
  it("attaches signed photo URLs to units and tenants that have one, and null otherwise", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const tables = { rental_tenant_credits: result([]), rent_charges: result([]), rental_units: result([{ id: "unit_1", photo_bucket: "rental-photos", photo_object_path: "owner_1/units/unit_1/x.jpg" }]),
      rental_tenants: result([{ id: "tenant_1", photo_bucket: null, photo_object_path: null }]), rent_schedules: result([]),
      rental_maintenance_requests: result([]), rental_notification_outbox: result([]), rental_payments: result([]), rental_settlements: result([]),
      rental_security_deposits: result([]), rental_security_deposit_transactions: result([]), rental_inspections: result([]), rental_inspection_items: result([]),
      rental_inspection_acknowledgements: result([]), rental_leases: result([]), rental_lease_tenants: result([]), rental_lease_changes: result([]),
      rental_late_fee_rules: result([]), rental_late_fee_assessments: result([]), rental_late_fee_tenant_overrides: result([]), rental_contractors: result([]), rental_maintenance_work_orders: result([]),
      rental_maintenance_work_events: result([]), rental_lease_preparations: result([]), rental_lease_preparation_versions: result([]), rental_lease_signatures: result([]), rental_conversations: result([]),
      rental_autopay_enrollments: result([]), renters_insurance_policies: result([]), renters_insurance_requirements: result([]), rental_animals: result([]), rental_support_cases: result([]), rental_billing_settings: result(null), property_financial_setups: result([]), financial_events: result([]) };
    const createSignedUrl = vi.fn(async () => ({ data: { signedUrl: "https://signed.test/unit-photo" }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn((table) => tables[table]), storage: { from: vi.fn(() => ({ createSignedUrl })) } } });
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.units[0].photo_url).toBe("https://signed.test/unit-photo");
    expect(body.tenants[0].photo_url).toBeNull();
    expect(createSignedUrl).toHaveBeenCalledWith("owner_1/units/unit_1/x.jpg", 3600);
  });
  it("computes conversation unread only from what the owner hasn't read of the tenant's own messages", async () => {
    const result = (data) => ({ data, error: null, select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ data, error: null }) });
    const conversations = [
      { id: "conversation_unread", tenant_id: "tenant_1", last_message_at: "2026-09-05T11:00:00Z", last_message_body: "Heater is broken", last_message_sender_type: "tenant", owner_last_read_at: null, tenant_last_read_at: "2026-09-05T11:00:00Z" },
      { id: "conversation_read", tenant_id: "tenant_2", last_message_at: "2026-09-04T11:00:00Z", last_message_body: "Thanks!", last_message_sender_type: "tenant", owner_last_read_at: "2026-09-04T12:00:00Z", tenant_last_read_at: "2026-09-04T11:00:00Z" },
      { id: "conversation_owner_sent_last", tenant_id: "tenant_3", last_message_at: "2026-09-03T11:00:00Z", last_message_body: "Sending someone tomorrow.", last_message_sender_type: "owner", owner_last_read_at: "2026-09-03T11:00:00Z", tenant_last_read_at: null },
    ];
    const tables = { rental_tenant_credits: result([]), rent_charges: result([]), rental_units: result([]), rental_tenants: result([]), rent_schedules: result([]),
      rental_maintenance_requests: result([]), rental_notification_outbox: result([]), rental_payments: result([]), rental_settlements: result([]),
      rental_security_deposits: result([]), rental_security_deposit_transactions: result([]), rental_inspections: result([]), rental_inspection_items: result([]),
      rental_inspection_acknowledgements: result([]), rental_leases: result([]), rental_lease_tenants: result([]), rental_lease_changes: result([]),
      rental_late_fee_rules: result([]), rental_late_fee_assessments: result([]), rental_late_fee_tenant_overrides: result([]), rental_contractors: result([]), rental_maintenance_work_orders: result([]),
      rental_maintenance_work_events: result([]), rental_lease_preparations: result([]), rental_lease_preparation_versions: result([]), rental_lease_signatures: result([]), rental_conversations: result(conversations),
      rental_autopay_enrollments: result([]), renters_insurance_policies: result([]), renters_insurance_requirements: result([]), rental_animals: result([]), rental_support_cases: result([]), rental_billing_settings: result(null), property_financial_setups: result([]), financial_events: result([]) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn((table) => tables[table]) } });
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.conversations.find((c) => c.id === "conversation_unread").unread).toBe(true);
    expect(body.conversations.find((c) => c.id === "conversation_read").unread).toBe(false);
    expect(body.conversations.find((c) => c.id === "conversation_owner_sent_last").unread).toBe(false);
  });
  it("atomically activates the authenticated owner's lease and schedule", async () => {
    const rpc = vi.fn(async () => ({ data: { leaseId: "lease_1", scheduleId: "schedule_1", status: "active" }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { rpc } });
    const response = await POST(request({ operation: "activate-lease-schedule", scheduleId: "schedule_1" }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("activate_rental_lease_schedule", { p_owner_id: "owner_1", p_schedule_id: "schedule_1" });
  });
  it("updates only an unlinked owner-scoped tenant email", async () => {
    const query = { update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(), maybeSingle: vi.fn(async () => ({ data: { id: "tenant_1", email: "owner+tenant@example.com" }, error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn(() => query) } });
    const response = await POST(request({ operation: "update-tenant-email", tenantId: "tenant_1", email: "Owner+Tenant@Example.com" }));
    expect(response.status).toBe(200);
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({ email: "owner+tenant@example.com" }));
    expect(query.is).toHaveBeenCalledWith("auth_user_id", null);
  });
  it("updates owner-scoped tenant profile details while storing only SSN last four", async () => {
    const query = { update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "tenant_1", display_name: "Ashley George" }, error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "co_owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(() => query) } });
    const response = await POST(request({ operation: "update-tenant-profile", tenantId: "tenant_1", profile: {
      phone: "555-1000", workPhone: "555-2000", monthlyIncomeCents: 450000, ssnLastFour: "1234", landlordNotes: "Owner-only note",
    } }));
    expect(response.status).toBe(200);
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({ work_phone: "555-2000", monthly_income_cents: 450000, ssn_last_four: "1234" }));
    expect(query.eq).toHaveBeenCalledWith("owner_id", "owner_1");
    expect(JSON.stringify(query.update.mock.calls[0][0])).not.toContain("social_security_number");
  });
  it("rejects anything other than exactly four SSN digits", async () => {
    const response = await POST(request({ operation: "update-tenant-profile", tenantId: "tenant_1", profile: { ssnLastFour: "123-45-6789" } }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("exactly four digits");
  });
  // FORGE does not collect tenant birth dates. A caller sending dateOfBirth is neither an error nor
  // silently written -- it's simply not part of the update shape at all, so Supabase's .update()
  // never touches the date_of_birth column, leaving any birth date already stored on a legacy
  // record exactly as it was (not erased, not overwritten).
  it("ignores a dateOfBirth field in an update payload rather than storing, changing, or erasing it", async () => {
    const query = { update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "tenant_1", display_name: "Ashley George" }, error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(() => query) } });
    const response = await POST(request({ operation: "update-tenant-profile", tenantId: "tenant_1", profile: {
      phone: "555-1000", dateOfBirth: "1990-01-01",
    } }));
    expect(response.status).toBe(200);
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({ phone: "555-1000" }));
    const updatedFields = query.update.mock.calls[0][0];
    expect(updatedFields).not.toHaveProperty("date_of_birth");
    expect(JSON.stringify(updatedFields)).not.toContain("1990-01-01");
  });
  it("changes the primary tenant through the workspace-scoped RPC", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "active" }, error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "co_owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { rpc, from: vi.fn(() => leaseQuery) } });
    const response = await POST(request({ operation: "set-primary-tenant", leaseId: "lease_1", tenantId: "tenant_2" }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("set_rental_primary_tenant", { p_owner_id: "owner_1", p_lease_id: "lease_1", p_tenant_id: "tenant_2" });
  });
  it("save-lease-change scopes the lease lookup and the inserted row to the workspace owner, not the acting user", async () => {
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", monthly_rent_cents: 150000, rent_due_day: 1, end_date: "2026-09-01" }, error: null })) };
    const insertQuery = { insert: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      single: vi.fn(async () => ({ data: { id: "rental_lease_change_1" }, error: null })) };
    const from = vi.fn((table) => (table === "rental_leases" ? leaseQuery : insertQuery));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "co_owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from } });
    const response = await POST(request({ operation: "save-lease-change", change: { leaseId: "lease_1", changeType: "renewal", effectiveDate: "2026-09-01", reason: "Renewal" } }));
    expect(response.status).toBe(200);
    expect(leaseQuery.eq).toHaveBeenCalledWith("owner_id", "owner_1");
    expect(leaseQuery.eq).not.toHaveBeenCalledWith("owner_id", "co_owner_1");
    expect(insertQuery.insert).toHaveBeenCalledWith(expect.objectContaining({ owner_id: "owner_1" }));
  });
  it("approve-lease-change scopes the approval update and the apply RPC to the workspace owner, not the acting user", async () => {
    const approvalQuery = { update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "change_1" }, error: null })) };
    const rpc = vi.fn(async () => ({ data: { applied: true }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "co_owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(() => approvalQuery), rpc } });
    const response = await POST(request({ operation: "approve-lease-change", changeId: "change_1" }));
    expect(response.status).toBe(200);
    expect(approvalQuery.eq).toHaveBeenCalledWith("owner_id", "owner_1");
    expect(approvalQuery.eq).not.toHaveBeenCalledWith("owner_id", "co_owner_1");
    expect(rpc).toHaveBeenCalledWith("apply_rental_lease_change", { p_owner_id: "owner_1", p_change_id: "change_1" });
  });
  it("cancels only an owner-scoped draft lease", async () => {
    const query = { update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "cancelled" }, error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn(() => query) } });
    const response = await POST(request({ operation: "cancel-lease", leaseId: "lease_1" }));
    expect(response.status).toBe(200);
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
    expect(query.eq).toHaveBeenCalledWith("status", "draft");
  });
  it("refuses to cancel a lease that is not a draft", async () => {
    const query = { update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: null, error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn(() => query) } });
    const response = await POST(request({ operation: "cancel-lease", leaseId: "lease_1" }));
    expect(response.status).toBe(409);
  });
  it("update-lease-terms writes lease and schedule atomically through one RPC call", async () => {
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "active" }, error: null })) };
    const rpc = vi.fn(async () => ({ data: { lease: { id: "lease_1", status: "active", monthly_rent_cents: 160000 },
      schedule: { id: "schedule_1", lease_id: "lease_1", amount_cents: 160000 } }, error: null }));
    const from = vi.fn((table) => table === "rental_leases" ? leaseQuery : defaultFrom(table));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from, rpc } });
    const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1",
      monthlyRentCents: 160000, rentDueDay: 5, startDate: "2026-09-01", endDate: "2027-08-31", earlyPayDays: 10 } }));
    expect(response.status).toBe(200);
    // Atomicity by construction: exactly one call carries every term value, so the
    // database can never hold a half-applied update. An omitted begin-charges
    // date travels as null so the RPC keeps the lease's current value.
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("update_lease_terms", { p_owner_id: "owner_1", p_lease_id: "lease_1",
      p_monthly_rent_cents: 160000, p_due_day: 5, p_start_date: "2026-09-01", p_end_date: "2027-08-31",
      p_early_pay_days: 10, p_begin_charges_date: null, p_pet_fee_cents: null });
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.lease.monthly_rent_cents).toBe(160000);
    expect(body.schedule.amount_cents).toBe(160000);
  });
  it("update-lease-terms rejects invalid terms before any write", async () => {
    const invalid = [
      { monthlyRentCents: 0, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 7 },
      { monthlyRentCents: 160000, rentDueDay: 30, startDate: "2026-09-01", earlyPayDays: 7 },
      { monthlyRentCents: 160000, rentDueDay: 1, startDate: "09/01/2026", earlyPayDays: 7 },
      { monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", endDate: "2026-08-01", earlyPayDays: 7 },
      { monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 32 },
      { monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 7, beginChargesDate: "09/01/2026" },
    ];
    for (const terms of invalid) {
      const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1", ...terms } }));
      expect(response.status).toBe(400);
    }
  });
  it("update-lease-terms passes an explicit begin-charges date through to the RPC", async () => {
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "active" }, error: null })) };
    const rpc = vi.fn(async () => ({ data: { lease: { id: "lease_1", begin_charges_date: "2026-09-01" },
      schedule: { id: "schedule_1" } }, error: null }));
    const from = vi.fn((table) => table === "rental_leases" ? leaseQuery : defaultFrom(table));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from, rpc } });
    const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1",
      monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-08-28", earlyPayDays: 7, beginChargesDate: "2026-09-01" } }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("update_lease_terms", expect.objectContaining({ p_begin_charges_date: "2026-09-01" }));
  });
  it("update-lease-terms returns 404 for another owner's lease and never writes", async () => {
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: null, error: null })) };
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    const from = vi.fn((table) => table === "rental_leases" ? leaseQuery : defaultFrom(table));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "brandy_co_owner" },
      effectiveOwnerId: "jason_owner", supabaseClient: { from, rpc } });
    const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1",
      monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 7 } }));
    expect(response.status).toBe(404);
    expect(leaseQuery.eq).toHaveBeenCalledWith("owner_id", "jason_owner");
    expect(leaseQuery.eq).not.toHaveBeenCalledWith("owner_id", "brandy_co_owner");
    expect(rpc).not.toHaveBeenCalled();
  });
  it("update-lease-terms rejects a read_only member with 403", async () => {
    memberRole = "read_only";
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "staff_read_only" },
      effectiveOwnerId: "staff_read_only", supabaseClient: { from: vi.fn(defaultFrom) } });
    const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1",
      monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 7 } }));
    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatch(/read-only/i);
  });
  it("update-lease-terms refuses a cancelled lease", async () => {
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "cancelled" }, error: null })) };
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    const from = vi.fn((table) => table === "rental_leases" ? leaseQuery : defaultFrom(table));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from, rpc } });
    const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1",
      monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 7 } }));
    expect(response.status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
  });
  it("update-lease-terms maps a missing schedule inside the RPC to 409 with no partial write", async () => {
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "active" }, error: null })) };
    // The function aborts its transaction when no schedule row exists — a single
    // failed RPC call means nothing was written anywhere, so no partial state exists.
    const rpc = vi.fn(async () => ({ data: null, error: { message: "rent schedule not found for lease", code: "P0001" } }));
    const from = vi.fn((table) => table === "rental_leases" ? leaseQuery : defaultFrom(table));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from, rpc } });
    const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1",
      monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 7 } }));
    expect(response.status).toBe(409);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect((await response.json()).error).toMatch(/no rent schedule found/i);
  });
  it("update-lease-terms surfaces an unexpected RPC failure as a 500", async () => {
    const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "active" }, error: null })) };
    const rpc = vi.fn(async () => ({ data: null, error: { message: "connection reset", code: "XX000" } }));
    const from = vi.fn((table) => table === "rental_leases" ? leaseQuery : defaultFrom(table));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from, rpc } });
    const response = await POST(request({ operation: "update-lease-terms", terms: { leaseId: "lease_1",
      monthlyRentCents: 160000, rentDueDay: 1, startDate: "2026-09-01", earlyPayDays: 7 } }));
    expect(response.status).toBe(500);
  });
  it("refuses a charge when its schedule is not active and effective", async () => {
    application.generateMonthlyCharge.mockResolvedValue(null);
    const response = await POST(request({ operation: "generate-charge", scheduleId: "schedule_1", period: "2026-08" }));
    expect(response.status).toBe(409);
  });
  it("queues an owner-scoped reminder with bounded retries",async()=>{const rpc=vi.fn(async()=>({data:{id:"notice_1",status:"queued"},error:null}));const{createAuthenticatedRentalManagerApplication}=await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({application,user:{id:"owner_1"},effectiveOwnerId:"owner_1",supabaseClient:{rpc}});const response=await POST(request({operation:"queue-rent-reminder",chargeId:"charge_1",notificationType:"rent_reminder",scheduledFor:"2026-09-28T12:00:00Z",maxAttempts:3}));expect(response.status).toBe(200);expect(rpc).toHaveBeenCalledWith("queue_rental_balance_reminder",expect.objectContaining({p_owner_id:"owner_1",p_charge_id:"charge_1",p_max_attempts:3}));});
  it("rejects excessive reminder retries",async()=>expect((await POST(request({operation:"queue-rent-reminder",chargeId:"charge_1",notificationType:"rent_reminder",scheduledFor:"2026-09-28T12:00:00Z",maxAttempts:9}))).status).toBe(400));
  it("voids an owner-scoped unpaid charge with a reason", async () => {
    const rpc = vi.fn(async () => ({ data: { id: "charge_1", status: "void", voided_at: "2026-08-20T00:00:00Z" }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { rpc } });
    const response = await POST(request({ operation: "void-charge", chargeId: "charge_1", reason: "Generated against the wrong lease." }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("void_rental_rent_charge", { p_owner_id: "owner_1", p_charge_id: "charge_1", p_reason: "Generated against the wrong lease." });
    const body = await response.json();
    expect(body.charge).toEqual({ id: "charge_1", status: "void", voided_at: "2026-08-20T00:00:00Z" });
  });
  it("refuses to void a charge that is already paid or already void", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { rpc } });
    const response = await POST(request({ operation: "void-charge", chargeId: "charge_1", reason: "Mistake." }));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe("Only a charge with no paid balance, not already voided, and no pending or unreversed payment can be voided.");
  });
  it("requires a chargeId to void a charge", async () => {
    const response = await POST(request({ operation: "void-charge", reason: "Mistake." }));
    expect(response.status).toBe(400);
  });
  it("requires a reason to void a charge", async () => {
    const response = await POST(request({ operation: "void-charge", chargeId: "charge_1" }));
    expect(response.status).toBe(400);
  });
  it("activates FORGE billing collection for an owner-scoped schedule with an explicit cutover date", async () => {
    const rpc = vi.fn(async () => ({ data: { id: "schedule_1", collection_mode: "forge", forge_cutover_date: "2026-09-01" }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { rpc } });
    const response = await POST(request({ operation: "activate-forge-billing", scheduleId: "schedule_1", cutoverDate: "2026-09-01", reconciliationSummary: { matched: 3 } }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("activate_forge_billing_collection", {
      p_owner_id: "owner_1", p_schedule_id: "schedule_1", p_cutover_date: "2026-09-01", p_reconciliation_summary: { matched: 3 },
    });
  });
  it("requires a scheduleId to activate FORGE billing", async () => {
    const response = await POST(request({ operation: "activate-forge-billing", cutoverDate: "2026-09-01" }));
    expect(response.status).toBe(400);
  });
  it("requires a valid cutoverDate to activate FORGE billing", async () => {
    const response = await POST(request({ operation: "activate-forge-billing", scheduleId: "schedule_1", cutoverDate: "not-a-date" }));
    expect(response.status).toBe(400);
  });
  it("defaults reconciliationSummary to an empty object when omitted", async () => {
    const rpc = vi.fn(async () => ({ data: { id: "schedule_1" }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { rpc } });
    await POST(request({ operation: "activate-forge-billing", scheduleId: "schedule_1", cutoverDate: "2026-09-01" }));
    expect(rpc).toHaveBeenCalledWith("activate_forge_billing_collection", expect.objectContaining({ p_reconciliation_summary: {} }));
  });
  it("enables rental billing (resumes FORGE) for the authenticated owner", async () => {
    const rpc = vi.fn(async () => ({ data: { owner_id: "owner_1", billing_enabled: true }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { rpc } });
    const response = await POST(request({ operation: "set-billing-enabled", enabled: true }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("set_rental_billing_enabled", { p_owner_id: "owner_1", p_enabled: true });
  });
  it("disables rental billing (pauses FORGE) for the authenticated owner", async () => {
    const rpc = vi.fn(async () => ({ data: { owner_id: "owner_1", billing_enabled: false }, error: null }));
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: { rpc } });
    const response = await POST(request({ operation: "set-billing-enabled", enabled: false }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("set_rental_billing_enabled", { p_owner_id: "owner_1", p_enabled: false });
  });
  it("rejects set-billing-enabled with a non-boolean enabled value", async () => {
    const response = await POST(request({ operation: "set-billing-enabled", enabled: "yes" }));
    expect(response.status).toBe(400);
  });
  it("updates a maintenance request only through the authenticated owner scope", async () => {
    const query = { update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: { id: "request_1", status: "scheduled" }, error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1",
      supabaseClient: { from: vi.fn(() => query) } });
    const response = await POST(request({ operation: "update-maintenance-request", requestId: "request_1",
      status: "scheduled", ownerNotes: "Vendor visit requested." }));
    expect(response.status).toBe(200);
    expect(query.eq).toHaveBeenNthCalledWith(1, "owner_id", "owner_1");
    expect(query.eq).toHaveBeenNthCalledWith(2, "id", "request_1");
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({ status: "scheduled", owner_notes: "Vendor visit requested." }));
  });
  it("saves a structured inspection only after validating its lease relationships",async()=>{const rpc=vi.fn(async()=>({data:{id:"inspection_1",status:"draft"},error:null})),query=data=>({select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),maybeSingle:vi.fn(async()=>({data,error:null}))}),tables={rental_leases:query({id:"lease_1",unit_id:"unit_1"}),rental_lease_tenants:query({tenant_id:"tenant_1"})};const{createAuthenticatedRentalManagerApplication}=await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({application,user:{id:"owner_1"},effectiveOwnerId:"owner_1",supabaseClient:{from:vi.fn(table=>tables[table]),rpc}});const response=await POST(request({operation:"save-inspection",inspection:{leaseId:"lease_1",unitId:"unit_1",tenantId:"tenant_1",inspectionType:"move_in",inspectionDate:"2026-08-12"},items:[{area:"Kitchen",component:"Overall",conditionRating:"good"}]}));expect(response.status).toBe(200);expect(rpc).toHaveBeenCalledWith("save_rental_inspection",expect.objectContaining({p_owner_id:"owner_1"}));});
  it("rejects a forged inspection relationship before calling the save RPC",async()=>{const rpc=vi.fn(),query=data=>({select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),maybeSingle:vi.fn(async()=>({data,error:null}))}),tables={rental_leases:query({id:"lease_1",unit_id:"unit_2"}),rental_lease_tenants:query({tenant_id:"tenant_1"})};const{createAuthenticatedRentalManagerApplication}=await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({application,user:{id:"owner_1"},effectiveOwnerId:"owner_1",supabaseClient:{from:vi.fn(table=>tables[table]),rpc}});const response=await POST(request({operation:"save-inspection",inspection:{leaseId:"lease_1",unitId:"unit_1",tenantId:"tenant_1",inspectionType:"move_in",inspectionDate:"2026-08-12"},items:[{area:"Kitchen",component:"Overall",conditionRating:"good"}]}));expect(response.status).toBe(400);expect(rpc).not.toHaveBeenCalled();});
  it("requires explicit owner approval before a late-fee assessment",async()=>{const response=await POST(request({operation:"assess-late-fee",ruleId:"rule_1",chargeId:"charge_1",reason:"Past grace period",ownerApproved:false}));expect(response.status).toBe(400);});
  it("creates a work order and its first event atomically",async()=>{const rpc=vi.fn(async()=>({data:{id:"work_1",status:"assigned"},error:null}));const{createAuthenticatedRentalManagerApplication}=await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({application,user:{id:"owner_1"},effectiveOwnerId:"owner_1",supabaseClient:{rpc}});const response=await POST(request({operation:"create-maintenance-work-order",workOrder:{requestId:"request_1",contractorId:"contractor_1",scopeOfWork:"Repair kitchen leak",estimatedCostCents:22500}}));expect(response.status).toBe(200);expect(rpc).toHaveBeenCalledWith("create_rental_maintenance_work_order",expect.objectContaining({p_owner_id:"owner_1",p_work_order:expect.objectContaining({requestId:"request_1",estimatedCostCents:22500})}));});
  it("saves an immutable lease-preparation version",async()=>{const rpc=vi.fn(async()=>({data:{preparationId:"prep_1",versionNumber:2},error:null}));const{createAuthenticatedRentalManagerApplication}=await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({application,user:{id:"owner_1"},effectiveOwnerId:"owner_1",supabaseClient:{rpc}});const response=await POST(request({operation:"save-lease-preparation-version",preparation:{leaseId:"lease_1",title:"Lease preparation",changeSummary:"Updated pet terms",terms:{pets:"One approved dog"}}}));expect(response.status).toBe(200);expect(rpc).toHaveBeenCalledWith("save_rental_lease_preparation_version",expect.objectContaining({p_owner_id:"owner_1",p_lease_id:"lease_1",p_terms:{pets:"One approved dog"}}));});
  it("requires explicit confirmation to approve a lease-preparation version",async()=>{expect((await POST(request({operation:"approve-lease-preparation-version",preparationId:"prep_1",versionNumber:1,ownerApprovalConfirmed:false}))).status).toBe(400);});
  it("save-lease lets an active co-owner edit a lease under the canonical owner id", async () => {
    memberRole = "co_owner";
    application.saveLease.mockResolvedValueOnce({ id: "rental_lease_1" });
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "brandy_co_owner" },
      effectiveOwnerId: "jason_owner", supabaseClient: { from: vi.fn(saveLeaseFrom), rpc: vi.fn(async () => ({ data: null, error: null })) } });
    const response = await POST(request({ operation: "save-lease", lease: { propertyId: "property_1", unitId: "unit_1",
      tenantIds: ["tenant_1"], startDate: "2026-09-01", monthlyRentCents: 150000, currencyCode: "USD", rentDueDay: 1 } }));
    expect(response.status).toBe(200);
    expect(application.saveLease).toHaveBeenCalledWith(expect.objectContaining({ unitId: "unit_1" }), "jason_owner");
    expect(application.saveLease).not.toHaveBeenCalledWith(expect.anything(), "brandy_co_owner");
  });
  it("save-lease passes the begin-charges date through and defaults it to the move-in date", async () => {
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    for (const lease of [
      { propertyId: "property_1", unitId: "unit_1", tenantIds: ["tenant_1"], startDate: "2026-08-28",
        beginChargesDate: "2026-09-01", monthlyRentCents: 150000, currencyCode: "USD", rentDueDay: 1 },
      { propertyId: "property_1", unitId: "unit_1", tenantIds: ["tenant_1"], startDate: "2026-09-01",
        monthlyRentCents: 150000, currencyCode: "USD", rentDueDay: 1 },
    ]) {
      application.saveLease.mockResolvedValueOnce({ id: "rental_lease_1" });
      createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" },
        effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(saveLeaseFrom), rpc: vi.fn(async () => ({ data: null, error: null })) } });
      const response = await POST(request({ operation: "save-lease", lease }));
      expect(response.status).toBe(200);
    }
    expect(application.saveLease).toHaveBeenNthCalledWith(1,
      expect.objectContaining({ startDate: "2026-08-28", beginChargesDate: "2026-09-01" }), "owner_1");
    expect(application.saveLease).toHaveBeenNthCalledWith(2,
      expect.objectContaining({ startDate: "2026-09-01", beginChargesDate: "2026-09-01" }), "owner_1");
  });
  it("save-lease rejects a read_only member with 403 and never calls saveLease", async () => {
    memberRole = "read_only";
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    // resolveEffectiveOwnerId falls back to the actor's own id for non-co-owner roles, so
    // scoping alone would have allowed this write into the actor's own fallback workspace.
    // The 403 comes from the membership role lookup, not from owner scoping.
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "staff_read_only" },
      effectiveOwnerId: "staff_read_only", supabaseClient: { from: vi.fn(defaultFrom) } });
    const response = await POST(request({ operation: "save-lease", lease: { propertyId: "property_1", unitId: "unit_1",
      tenantIds: ["tenant_1"], startDate: "2026-09-01", monthlyRentCents: 150000, currencyCode: "USD", rentDueDay: 1 } }));
    const body = await response.json();
    expect(response.status).toBe(403);
    expect(body.error).toMatch(/read-only/i);
    expect(application.saveLease).not.toHaveBeenCalled();
  });
  it("save-schedule rejects a read_only member with 403 and never calls saveSchedule", async () => {
    memberRole = "read_only";
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "staff_read_only" },
      effectiveOwnerId: "staff_read_only", supabaseClient: { from: vi.fn(defaultFrom) } });
    const response = await POST(request({ operation: "save-schedule", schedule: { leaseId: "lease_1",
      effectiveStartDate: "2026-09-01", amountCents: 150000, currencyCode: "USD", dueDay: 1 } }));
    expect(response.status).toBe(403);
    expect(application.saveSchedule).not.toHaveBeenCalled();
  });
  it("save-lease scopes a non-member's lease to their own workspace, never the workspace owner's", async () => {
    application.saveLease.mockResolvedValueOnce({ id: "rental_lease_1" });
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "stranger" },
      effectiveOwnerId: "stranger", supabaseClient: { from: vi.fn(saveLeaseFrom), rpc: vi.fn(async () => ({ data: null, error: null })) } });
    const response = await POST(request({ operation: "save-lease", lease: { propertyId: "property_1", unitId: "unit_1",
      tenantIds: ["tenant_1"], startDate: "2026-09-01", monthlyRentCents: 150000, currencyCode: "USD", rentDueDay: 1 } }));
    expect(response.status).toBe(200);
    expect(application.saveLease).toHaveBeenCalledWith(expect.anything(), "stranger");
    expect(application.saveLease).not.toHaveBeenCalledWith(expect.anything(), "jason_owner");
  });
});

describe("Rental Manager GET — canonical owner read scoping", () => {
  function recordingClient() {
    const recorders = {};
    const from = vi.fn((table) => {
      const calls = { eq: [] };
      recorders[table] = calls;
      const node = new Proxy({}, {
        get(_target, prop) {
          if (prop === "then") return (resolve) => resolve({ data: [], error: null });
          return (...args) => { if (prop === "eq") calls.eq.push(args); return node; };
        },
      });
      return node;
    });
    return { from, recorders };
  }

  it("reads financial events and billing settings under the canonical owner id for a co-owner", async () => {
    const { from, recorders } = recordingClient();
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({
      application,
      user: { id: "brandy_co_owner" },
      effectiveOwnerId: "jason_owner",
      supabaseClient: { from },
    });
    const response = await GET();
    expect(response.status).toBe(200);
    expect(recorders["financial_events"].eq).toContainEqual(["owner_id", "jason_owner"]);
    expect(recorders["financial_events"].eq).not.toContainEqual(["owner_id", "brandy_co_owner"]);
    expect(recorders["rental_billing_settings"].eq).toContainEqual(["owner_id", "jason_owner"]);
    expect(recorders["rental_billing_settings"].eq).not.toContainEqual(["owner_id", "brandy_co_owner"]);
  });
});

describe("Rental Manager POST — co-owner manager-action scoping", () => {
  // Brandy (active co_owner) acts; every owner-scoped read/write must target
  // Jason's canonical owner id ("owner_1"), never her own id ("co_owner_2").
  function recordingClient({ rpcResult = { data: {}, error: null } } = {}) {
    const recorded = { eq: [], insert: [], update: [], rpc: [] };
    const node = new Proxy({}, {
      get(_target, prop) {
        if (prop === "then") return (resolve) => resolve({ data: [], error: null });
        return (...args) => {
          if (["eq", "insert", "update"].includes(prop)) recorded[prop].push(args);
          return node;
        };
      },
    });
    const from = vi.fn(() => node);
    const rpc = vi.fn(async (name, params) => { recorded.rpc.push([name, params]); return rpcResult; });
    return { from, rpc, recorded };
  }
  async function asCoOwner(client) {
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({
      application, user: { id: "co_owner_2" }, effectiveOwnerId: "owner_1", supabaseClient: client,
    });
  }
  const CO_OWNER = "co_owner_2", CANONICAL = "owner_1";
  it("save-unit scopes the duplicate check and the write to the canonical owner", async () => {
    await asCoOwner({ from: vi.fn(() => ({})) });
    application.saveUnit.mockImplementation(async (value) => value);
    const response = await POST(request({ operation: "save-unit", unit: { propertyId: "4800-kent-ave", label: "Main residence", status: "preparing",
      addressStreet: "123 Main St", addressCity: "Springfield", addressState: "IL", addressZip: "62701" } }));
    expect(response.status).toBe(200);
    expect(application.findUnitsByProperty).toHaveBeenCalledWith("4800-kent-ave", CANONICAL);
    expect(application.saveUnit).toHaveBeenCalledWith(expect.objectContaining({ propertyId: "4800-kent-ave" }), CANONICAL);
    expect(application.saveUnit).not.toHaveBeenCalledWith(expect.anything(), CO_OWNER);
  });
  it("generate-charge scopes the charge to the canonical owner", async () => {
    await asCoOwner({ from: vi.fn(() => ({})) });
    application.generateMonthlyCharge.mockResolvedValue({ id: "charge_1" });
    const response = await POST(request({ operation: "generate-charge", scheduleId: "schedule_1", period: "2026-09" }));
    expect(response.status).toBe(200);
    expect(application.generateMonthlyCharge).toHaveBeenCalledWith("schedule_1", "2026-09", CANONICAL);
    expect(application.generateMonthlyCharge).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), CO_OWNER);
  });
  it("scopes every owner-keyed RPC to the canonical owner for a co-owner", async () => {
    const cases = [
      ["review-animal", "review_rental_animal", { animalId: "a1", decision: "approved", classification: "cat", approvalEvidenceId: "e1" }],
      ["void-charge", "void_rental_rent_charge", { chargeId: "c1", reason: "duplicate" }, { data: { id: "c1" }, error: null }],
      ["record-offline-payment", "record_offline_rental_payment", { payment: { chargeId: "c1", paymentMethod: "cash", amountCents: 51785 } }],
      ["activate-forge-billing", "activate_forge_billing_collection", { scheduleId: "s1", cutoverDate: "2026-10-01" }],
      ["set-billing-enabled", "set_rental_billing_enabled", { enabled: true }],
      ["activate-lease-schedule", "activate_rental_lease_schedule", { scheduleId: "s1" }],
      ["queue-rent-reminder", "queue_rental_balance_reminder", { chargeId: "c1", notificationType: "rent_reminder", scheduledFor: "2026-10-01", maxAttempts: 3 }],
      ["cancel-rent-notification", "cancel_rental_notification", { notificationId: "n1" }],
      ["queue-insurance-renewals", "queue_renters_insurance_renewal_reminders", {}],
      ["assess-late-fee", "assess_rental_late_fee", { ruleId: "r1", chargeId: "c1", reason: "late", ownerApproved: true }],
      ["record-security-deposit-transaction", "record_rental_security_deposit_transaction", { transaction: { depositId: "d1", transactionType: "collected", amountCents: 100000, occurredAt: "2026-09-01", description: "deposit" } }],
      ["record-contractor-payment", "record_rental_contractor_payment", { payment: { contractorId: "k1", propertyId: "p1", paidAt: "2026-09-01", amountCents: 5000, paymentMethod: "check" } }],
      ["update-support-case", "update_rental_support_case", { caseId: "sc1", status: "investigating" }],
      ["create-maintenance-work-order", "create_rental_maintenance_work_order", { workOrder: { requestId: "mr1", scopeOfWork: "Fix leak" } }],
      ["update-maintenance-work-order", "update_rental_maintenance_work_order", { workOrder: { id: "wo1", status: "scheduled" } }],
      ["save-lease-preparation-version", "save_rental_lease_preparation_version", { preparation: { leaseId: "l1", title: "v2", changeSummary: "terms", terms: { rent: 1 } } }],
      ["approve-lease-preparation-version", "approve_rental_lease_preparation_version", { preparationId: "pv1", versionNumber: 2, ownerApprovalConfirmed: true }],
    ];
    for (const [operation, rpcName, body, rpcResult] of cases) {
      vi.clearAllMocks();
      const client = recordingClient({ rpcResult: rpcResult || { data: { id: "x" }, error: null } });
      await asCoOwner(client);
      const response = await POST(request({ operation, ...body }));
      expect(response.status, operation).toBe(200);
      expect(client.rpc, operation).toHaveBeenCalledWith(rpcName, expect.objectContaining({ p_owner_id: CANONICAL }));
      for (const [, params] of client.recorded.rpc) {
        expect(params.p_owner_id, operation).not.toBe(CO_OWNER);
      }
    }
  });
  it("scopes owner-keyed table reads/writes to the canonical owner for a co-owner", async () => {
    const cases = [
      ["update-tenant-email", { tenantId: "t1", email: "paula@example.com" }],
      ["cancel-lease", { leaseId: "l1" }],
      ["update-maintenance-request", { requestId: "mr1", status: "reviewing" }],
      ["finalize-inspection", { inspectionId: "i1" }],
    ];
    for (const [operation, body] of cases) {
      vi.clearAllMocks();
      const client = recordingClient();
      await asCoOwner(client);
      const response = await POST(request({ operation, ...body }));
      expect([200, 404, 409].includes(response.status), operation).toBe(true);
      expect(client.recorded.eq, operation).toContainEqual(["owner_id", CANONICAL]);
      expect(client.recorded.eq, operation).not.toContainEqual(["owner_id", CO_OWNER]);
    }
  });
  it("scopes owner-keyed inserts to the canonical owner for a co-owner", async () => {
    const cases = [
      ["save-security-deposit", { deposit: { leaseId: "l1", tenantId: "t1", requiredAmountCents: 100000 } }],
      ["save-late-fee-rule", { rule: { leaseId: "l1", jurisdictionCode: "TX", ruleSource: "lease", manualApprovalConfirmed: true, graceDays: 5, calculationType: "fixed", fixedAmountCents: 5000 } }],
      ["save-contractor", { contractor: { businessName: "Acme HVAC" } }],
    ];
    for (const [operation, body] of cases) {
      vi.clearAllMocks();
      const client = recordingClient();
      await asCoOwner(client);
      const response = await POST(request({ operation, ...body }));
      expect(response.status, operation).toBe(200);
      expect(client.recorded.insert, operation).toHaveLength(1);
      expect(client.recorded.insert[0][0], operation).toMatchObject({ owner_id: CANONICAL });
    }
  });
  it("archive-unit scopes the lease lookup and archive write to the canonical owner", async () => {
    const chain = { select: vi.fn(() => chain), eq: vi.fn(() => chain), limit: vi.fn(async () => ({ data: [], error: null })) };
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: CO_OWNER }, effectiveOwnerId: CANONICAL, supabaseClient: { from: vi.fn(() => chain) } });
    application.units.findById.mockResolvedValue({ id: "unit_1", propertyId: "1214-wagner", label: "1214 Wagner", status: "available", bedrooms: null, bathrooms: null, squareFeet: null, availableAt: null, createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z", notes: null });
    application.saveUnit.mockImplementation(async (value) => value);
    const response = await POST(request({ operation: "archive-unit", unitId: "unit_1" }));
    expect(response.status).toBe(200);
    expect(application.units.findById).toHaveBeenCalledWith("unit_1", CANONICAL);
    expect(application.saveUnit).toHaveBeenCalledWith(expect.objectContaining({ status: "inactive" }), CANONICAL);
    expect(chain.eq).toHaveBeenCalledWith("owner_id", CANONICAL);
    expect(chain.eq).not.toHaveBeenCalledWith("owner_id", CO_OWNER);
  });
  it("delete-archived-unit scopes the delete to the canonical owner", async () => {
    const emptyReference = () => { const chain = { select: vi.fn(() => chain), eq: vi.fn(() => chain), limit: vi.fn(async () => ({ data: [], error: null })) }; return chain; };
    const deleteChain = { delete: vi.fn(() => deleteChain), eq: vi.fn(() => deleteChain), select: vi.fn(() => deleteChain), maybeSingle: vi.fn(async () => ({ data: { id: "unit_1", label: "1214 Wagner" }, error: null })) };
    const from = vi.fn((table) => table === "rental_units" ? deleteChain : emptyReference());
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: CO_OWNER }, effectiveOwnerId: CANONICAL, supabaseClient: { from } });
    application.units.findById.mockResolvedValue({ id: "unit_1", label: "1214 Wagner", status: "inactive" });
    const response = await POST(request({ operation: "delete-archived-unit", unitId: "unit_1" }));
    expect(response.status).toBe(200);
    expect(application.units.findById).toHaveBeenCalledWith("unit_1", CANONICAL);
    expect(deleteChain.eq).toHaveBeenCalledWith("owner_id", CANONICAL);
    expect(deleteChain.eq).not.toHaveBeenCalledWith("owner_id", CO_OWNER);
  });
});

describe("Rental Manager POST — tenant credit operations", () => {
  function emptyPolicyChain() {
    // Thenable empty query chain: the R11 payment-policy gate reads through
    // from(), so the mock must support it. Empty rows resolve the policy to
    // the allow_any_amount default and the gate passes the payment through.
    const chain = {
      select: () => chain, eq: () => chain, in: () => chain, order: () => chain, limit: () => chain,
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: null, error: null }),
      then: (resolve) => resolve({ data: [], error: null }),
    };
    return chain;
  }
  function rpcClient({ rpcResult = { data: {}, error: null } } = {}) {
    const recorded = [];
    const rpc = vi.fn(async (name, params) => { recorded.push([name, params]); return rpcResult; });
    return { from: vi.fn(() => emptyPolicyChain()), rpc, recorded };
  }
  async function asOwner(client) {
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({
      application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: client,
    });
  }

  it("record-offline-payment passes the overpayment-credit flag through to the RPC", async () => {
    const client = rpcClient({ rpcResult: { data: { id: "pay_1", credit: { id: "credit_1" } }, error: null } });
    await asOwner(client);
    const response = await POST(request({
      operation: "record-offline-payment",
      payment: { chargeId: "c1", paymentMethod: "cash", amountCents: 153200, receivedAt: "2026-09-05T12:00:00.000Z", allowOverpaymentCredit: true },
    }));
    expect(response.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith("record_offline_rental_payment", expect.objectContaining({
      p_owner_id: "owner_1", p_charge_id: "c1", p_amount_cents: 153200, p_allow_overpayment_credit: true,
    }));
    expect((await response.json()).payment.credit.id).toBe("credit_1");
  });

  it("record-offline-payment defaults the overpayment-credit flag to false", async () => {
    const client = rpcClient();
    await asOwner(client);
    await POST(request({
      operation: "record-offline-payment",
      payment: { chargeId: "c1", paymentMethod: "cash", amountCents: 150000, receivedAt: "2026-09-05T12:00:00.000Z" },
    }));
    expect(client.rpc).toHaveBeenCalledWith("record_offline_rental_payment", expect.objectContaining({ p_allow_overpayment_credit: false }));
  });

  it("record-offline-payment passes the tenant id and idempotency key through to the RPC", async () => {
    const client = rpcClient({ rpcResult: { data: { id: "pay_1" }, error: null } });
    await asOwner(client);
    await POST(request({
      operation: "record-offline-payment",
      payment: { chargeId: "c1", tenantId: "tenant_9", paymentMethod: "cash", amountCents: 153200,
        receivedAt: "2026-09-05T12:00:00.000Z", allowOverpaymentCredit: true, idempotencyKey: "intent-abc-123" },
    }));
    expect(client.rpc).toHaveBeenCalledWith("record_offline_rental_payment", expect.objectContaining({
      p_tenant_id: "tenant_9", p_idempotency_key: "intent-abc-123",
    }));
  });

  it("record-offline-payment nulls a blank tenant id or idempotency key", async () => {
    const client = rpcClient({ rpcResult: { data: { id: "pay_1" }, error: null } });
    await asOwner(client);
    await POST(request({
      operation: "record-offline-payment",
      payment: { chargeId: "c1", tenantId: "   ", paymentMethod: "cash", amountCents: 150000,        receivedAt: "2026-09-05T12:00:00.000Z", idempotencyKey: "  " },
    }));
    expect(client.rpc).toHaveBeenCalledWith("record_offline_rental_payment", expect.objectContaining({
      p_tenant_id: null, p_idempotency_key: null,
    }));
  });

  it("record-offline-payment captures the requested deposit state, defaulting to received", async () => {
    const client = rpcClient({ rpcResult: { data: { id: "pay_1" }, error: null } });
    await asOwner(client);
    await POST(request({
      operation: "record-offline-payment",
      payment: { chargeId: "c1", paymentMethod: "cash", amountCents: 150000,
        receivedAt: "2026-09-05T12:00:00.000Z", depositState: "deposited" },
    }));
    expect(client.rpc).toHaveBeenCalledWith("record_offline_rental_payment", expect.objectContaining({
      p_deposit_state: "deposited",
    }));
    await asOwner(client);
    await POST(request({
      operation: "record-offline-payment",
      payment: { chargeId: "c1", paymentMethod: "cash", amountCents: 150000,
        receivedAt: "2026-09-05T12:00:00.000Z" },
    }));
    expect(client.rpc).toHaveBeenCalledWith("record_offline_rental_payment", expect.objectContaining({
      p_deposit_state: "received",
    }));
    // A garbage value never reaches the RPC unchecked.
    await asOwner(client);
    await POST(request({
      operation: "record-offline-payment",
      payment: { chargeId: "c1", paymentMethod: "cash", amountCents: 150000,
        receivedAt: "2026-09-05T12:00:00.000Z", depositState: "maybe" },
    }));
    expect(client.rpc).toHaveBeenCalledWith("record_offline_rental_payment", expect.objectContaining({
      p_deposit_state: "received",
    }));
  });

  it("set-payment-deposit-state routes the reversible transition to the RPC", async () => {
    const client = rpcClient({ rpcResult: { data: { id: "pay_1", depositState: "deposited", changed: true }, error: null } });
    await asOwner(client);
    const response = await POST(request({
      operation: "set-payment-deposit-state", paymentId: "pay_1", depositState: "deposited",
    }));
    expect(response.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith("set_rental_payment_deposit_state", {
      p_owner_id: "owner_1", p_payment_id: "pay_1", p_deposit_state: "deposited",
    });
    expect((await response.json()).payment.changed).toBe(true);

    // Reversibility: back to received is a valid transition too.
    await asOwner(client);
    const reverse = await POST(request({
      operation: "set-payment-deposit-state", paymentId: "pay_1", depositState: "received",
    }));
    expect(reverse.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith("set_rental_payment_deposit_state", {
      p_owner_id: "owner_1", p_payment_id: "pay_1", p_deposit_state: "received",
    });
  });

  it("set-payment-deposit-state rejects missing or invalid state before any RPC call", async () => {
    const client = rpcClient();
    await asOwner(client);
    const invalid = await POST(request({
      operation: "set-payment-deposit-state", paymentId: "pay_1", depositState: "maybe",
    }));
    expect(invalid.status).toBe(400);
    await asOwner(client);
    const missing = await POST(request({ operation: "set-payment-deposit-state", depositState: "deposited" }));
    expect(missing.status).toBe(400);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("apply-tenant-credit requires owner confirmation and routes to the apply RPC", async () => {
    const client = rpcClient({ rpcResult: { data: { id: "app_1", amountCents: 3200 }, error: null } });
    await asOwner(client);
    const denied = await POST(request({
      operation: "apply-tenant-credit", credit: { creditId: "credit_1", chargeId: "charge_oct", amountCents: 3200 },
    }));
    expect(denied.status).toBe(400);
    expect(client.rpc).not.toHaveBeenCalled();

    await asOwner(client);
    const response = await POST(request({
      operation: "apply-tenant-credit",
      credit: { creditId: "credit_1", chargeId: "charge_oct", amountCents: 3200, ownerConfirmed: true },
    }));
    expect(response.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith("apply_rental_tenant_credit", expect.objectContaining({
      p_owner_id: "owner_1", p_credit_id: "credit_1", p_charge_id: "charge_oct", p_amount_cents: 3200,
    }));
  });

  it("void-tenant-credit requires a reason, owner confirmation, and routes to the void RPC", async () => {
    const client = rpcClient({ rpcResult: { data: { id: "credit_1", status: "void" }, error: null } });
    await asOwner(client);
    expect((await POST(request({ operation: "void-tenant-credit", creditId: "credit_1", reason: "refunded", ownerConfirmed: false }))).status).toBe(400);
    await asOwner(client);
    expect((await POST(request({ operation: "void-tenant-credit", creditId: "credit_1", reason: "  ", ownerConfirmed: true }))).status).toBe(400);
    expect(client.rpc).not.toHaveBeenCalled();

    await asOwner(client);
    const response = await POST(request({
      operation: "void-tenant-credit", creditId: "credit_1", reason: "refunded to tenant in cash", ownerConfirmed: true,
    }));
    expect(response.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith("void_rental_tenant_credit", expect.objectContaining({
      p_owner_id: "owner_1", p_credit_id: "credit_1", p_reason: "refunded to tenant in cash",
    }));
  });
});

describe("Rental Manager POST — convenience fee settings (R12)", () => {
  function feeClient(rpcResult = { data: { card_convenience_fee_bps: 295 }, error: null }) {
    return { from: vi.fn(defaultFrom), rpc: vi.fn(async () => rpcResult) };
  }
  async function asOwnerWith(client) {
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({
      application, user: { id: "owner_1" }, effectiveOwnerId: "owner_1", supabaseClient: client,
    });
  }
  it("saves a validated percent as integer basis points", async () => {
    const client = feeClient();
    await asOwnerWith(client);
    const response = await POST(request({ operation: "save-convenience-fee", feePercent: "2.95" }));
    expect(response.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith("set_rental_card_convenience_fee",
      { p_owner_id: "owner_1", p_fee_bps: 295 });
    expect((await response.json()).convenienceFeeBps).toBe(295);
  });
  it("rejects an out-of-range or non-numeric percent before touching the database", async () => {
    for (const feePercent of ["abc", "-1", "150", "2.955"]) {
      const client = feeClient();
      await asOwnerWith(client);
      const response = await POST(request({ operation: "save-convenience-fee", feePercent }));
      expect(response.status).toBe(400);
      expect(client.rpc).not.toHaveBeenCalled();
    }
  });
  it("lets a read_only member never change the fee (403)", async () => {
    const rpc = vi.fn();
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "staff_read_only" },
      effectiveOwnerId: "staff_read_only", supabaseClient: { from: vi.fn(defaultFrom), rpc } });
    memberRole = "read_only";
    const response = await POST(request({ operation: "save-convenience-fee", feePercent: "2.95" }));
    memberRole = null;
    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatch(/only the owner or co-owner/i);
    expect(rpc).not.toHaveBeenCalled();
  });
  it("blocks manager and bookkeeper staff from changing the fee (403)", async () => {
    for (const role of ["manager", "bookkeeper"]) {
      const rpc = vi.fn();
      const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
      createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: `staff_${role}` },
        effectiveOwnerId: "owner_1", supabaseClient: { from: vi.fn(defaultFrom), rpc } });
      memberRole = role;
      const response = await POST(request({ operation: "save-convenience-fee", feePercent: "2.95" }));
      memberRole = null;
      expect(response.status).toBe(403);
      expect((await response.json()).error).toMatch(/only the owner or co-owner/i);
      expect(rpc).not.toHaveBeenCalled();
    }
  });
  it("lets an active co_owner change the fee", async () => {
    const client = feeClient();
    const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
    createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({
      application, user: { id: "coowner_1" }, effectiveOwnerId: "owner_1", supabaseClient: client,
    });
    memberRole = "co_owner";
    const response = await POST(request({ operation: "save-convenience-fee", feePercent: "2.95" }));
    memberRole = null;
    expect(response.status).toBe(200);
    expect(client.rpc).toHaveBeenCalledWith("set_rental_card_convenience_fee",
      { p_owner_id: "owner_1", p_fee_bps: 295 });
  });
});
  // R13: payment frequency on update-lease-terms -- owner-scoped second write on
  // the schedule row only (frequency lives there, not on the lease).
  describe("update-lease-terms payment frequency", () => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const terms = { leaseId: "lease_1", monthlyRentCents: 160000, rentDueDay: 1,
      startDate: "2026-09-01", earlyPayDays: 7 };
    function mocksForFrequency(currentFrequency) {
      const leaseQuery = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({ data: { id: "lease_1", status: "active" }, error: null })) };
      const rpc = vi.fn(async () => ({ data: { lease: { id: "lease_1", status: "active" },
        schedule: { id: "schedule_1", lease_id: "lease_1", payment_frequency: currentFrequency } }, error: null }));
      const updatePayloads = [];
      const scheduleQuery = {
        select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => currentFrequency === undefined ? { data: null, error: null }
          : { data: { id: "schedule_1", payment_frequency: currentFrequency }, error: null }),
        update: vi.fn((payload) => { updatePayloads.push(payload); return scheduleQuery; }),
      };
      const from = vi.fn((table) => table === "rental_leases" ? leaseQuery
        : table === "rent_schedules" ? scheduleQuery : defaultFrom(table));
      return { leaseQuery, rpc, from, scheduleQuery, updatePayloads };
    }
    async function postTerms(extraTerms, currentFrequency) {
      const mocks = mocksForFrequency(currentFrequency);
      const { createAuthenticatedRentalManagerApplication } = await import("@/lib/supabase/createAuthenticatedRentalManagerApplication");
      createAuthenticatedRentalManagerApplication.mockResolvedValueOnce({ application, user: { id: "owner_1" },
        effectiveOwnerId: "owner_1", supabaseClient: { from: mocks.from, rpc: mocks.rpc } });
      const response = await POST(request({ operation: "update-lease-terms",
        terms: { ...terms, ...extraTerms } }));
      return { response, body: await response.json(), ...mocks };
    }
    it("writes the new frequency and resets the anchor to today on a change", async () => {
      const { response, body, rpc, scheduleQuery, updatePayloads } =
        await postTerms({ paymentFrequency: "weekly" }, "monthly");
      expect(response.status).toBe(200);
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(scheduleQuery.update).toHaveBeenCalledTimes(1);
      expect(updatePayloads[0].payment_frequency).toBe("weekly");
      expect(updatePayloads[0].payment_anchor_date).toBe(todayStr);
      expect(body.schedule).toBeDefined();
    });
    it("honors an explicit anchor instead of resetting to today", async () => {
      const { response, updatePayloads } = await postTerms(
        { paymentFrequency: "biweekly", paymentAnchorDate: "2026-09-05" }, "monthly");
      expect(response.status).toBe(200);
      expect(updatePayloads[0].payment_frequency).toBe("biweekly");
      expect(updatePayloads[0].payment_anchor_date).toBe("2026-09-05");
    });
    it("keeps the existing anchor when the frequency is unchanged", async () => {
      const { response, updatePayloads } = await postTerms({ paymentFrequency: "monthly" }, "monthly");
      expect(response.status).toBe(200);
      expect(updatePayloads[0].payment_frequency).toBe("monthly");
      expect(updatePayloads[0]).not.toHaveProperty("payment_anchor_date");
    });
    it("skips the second write entirely when no frequency is passed", async () => {
      const { response, scheduleQuery } = await postTerms({}, "monthly");
      expect(response.status).toBe(200);
      expect(scheduleQuery.update).not.toHaveBeenCalled();
    });
    it("rejects an invalid frequency before any write", async () => {
      const { response, rpc, scheduleQuery } = await postTerms({ paymentFrequency: "fortnightly" }, "monthly");
      expect(response.status).toBe(400);
      expect(rpc).not.toHaveBeenCalled();
      expect(scheduleQuery.update).not.toHaveBeenCalled();
    });
    it("rejects a malformed anchor date before any write", async () => {
      const { response, rpc, scheduleQuery } = await postTerms(
        { paymentFrequency: "weekly", paymentAnchorDate: "09/05/2026" }, "monthly");
      expect(response.status).toBe(400);
      expect(rpc).not.toHaveBeenCalled();
      expect(scheduleQuery.update).not.toHaveBeenCalled();
    });
  });
