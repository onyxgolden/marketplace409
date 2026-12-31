import { beforeEach, describe, expect, it, vi } from "vitest";

// ChatGPT PR #990 P2: External Accounts rail visibility must use the
// destination's isRegisterHouseholdActor gate. The looser shared helper
// reads a suspended-only (revoked) co-owner as primary owner, so the
// rail advertised a link the destination 404s. These tests bind the
// parent layout's actor-to-prop orchestration, not just rail booleans.
const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  isHealthWorkspaceMember: vi.fn(),
  isRegisterHouseholdActor: vi.fn(),
  loadProgrammerAuthorization: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: mocks.getUser } }),
}));
vi.mock("@/lib/supabase/loadProgrammerAuthorization", () => ({
  loadProgrammerAuthorization: mocks.loadProgrammerAuthorization,
}));
vi.mock("@/lib/supabase/isHealthWorkspaceMember", () => ({
  isHealthWorkspaceMember: mocks.isHealthWorkspaceMember,
}));
vi.mock("@/domains/externalAccounts/externalAccountHouseholdGate", () => ({
  isRegisterHouseholdActor: mocks.isRegisterHouseholdActor,
}));
vi.mock("@/components/forge/ForgeApplicationRail", () => ({
  default: function MockRail(props) {
    return props;
  },
}));

import ForgeLayout from "./layout.jsx";

describe("/forge layout rail eligibility (PR #990 P2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadProgrammerAuthorization.mockResolvedValue({ ok: true, authorized: false });
    mocks.isHealthWorkspaceMember.mockResolvedValue(false);
    mocks.isRegisterHouseholdActor.mockResolvedValue(false);
  });

  it("signed-out: neither Health nor External Accounts, gate not consulted", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } });
    const props = (await ForgeLayout({ children: "x" })).props;
    expect(props.isHealthMember).toBe(false);
    expect(props.isOwnerOrCoOwner).toBe(false);
    expect(mocks.isRegisterHouseholdActor).not.toHaveBeenCalled();
  });

  it("owner / active co-owner (destination gate true): External Accounts shown", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: "owner" } } });
    mocks.isRegisterHouseholdActor.mockResolvedValue(true);
    const props = (await ForgeLayout({ children: "x" })).props;
    expect(props.isOwnerOrCoOwner).toBe(true);
    expect(mocks.isRegisterHouseholdActor).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: "owner" }),
    );
  });

  it("suspended-only revoked co-owner (destination gate false): hidden", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: "revoked" } } });
    mocks.isRegisterHouseholdActor.mockResolvedValue(false);
    const props = (await ForgeLayout({ children: "x" })).props;
    expect(props.isOwnerOrCoOwner).toBe(false);
  });

  it("gate query failure fails closed to hidden, Health independent", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    mocks.isHealthWorkspaceMember.mockResolvedValue(true);
    mocks.isRegisterHouseholdActor.mockRejectedValue(new Error("db down"));
    const props = (await ForgeLayout({ children: "x" })).props;
    expect(props.isOwnerOrCoOwner).toBe(false);
    expect(props.isHealthMember).toBe(true);
  });
});
