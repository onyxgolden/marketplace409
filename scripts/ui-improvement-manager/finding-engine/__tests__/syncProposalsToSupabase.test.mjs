import { describe, expect, it, vi } from "vitest";
import {
  createSupabaseServiceClient,
  DEFAULT_EVIDENCE_DIR,
  parseArgs,
  syncProposals,
} from "../syncProposalsToSupabase.mjs";

const manifest = {
  schemaVersion: "1.0",
  findings: [{ findingId: "finding_1", status: "new" }],
};

describe("syncProposalsToSupabase", () => {
  it("defaults to the closed evidence/latest dir and accepts an explicit one", () => {
    expect(parseArgs([]).evidenceDir).toBe(DEFAULT_EVIDENCE_DIR);
    expect(parseArgs(["--evidence-dir", "ui-improvement-manager/evidence/run-2"]).evidenceDir)
      .toBe("ui-improvement-manager/evidence/run-2");
  });

  it("fails closed on unknown arguments instead of guessing", () => {
    expect(() => parseArgs(["--service-role-key", "secret"])).toThrow(/Unknown argument/);
    expect(() => parseArgs(["--evidence-dir"])).toThrow(/Usage/);
  });

  it("fails closed without Supabase env -- never reads a key from a file or argument", () => {
    expect(() => createSupabaseServiceClient({ url: "", serviceRoleKey: "" }))
      .toThrow(/NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY/);
  });

  it("validates the manifest locally, then calls the sync RPC exactly once", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 1, error: null });
    const readManifest = vi.fn().mockReturnValue(manifest);
    const result = await syncProposals({
      evidenceDir: "evidence/latest",
      supabaseClient: { rpc },
      readManifest,
    });
    expect(readManifest).toHaveBeenCalledWith("evidence/latest");
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("forge_ui_proposals_sync", { p_manifest: manifest });
    expect(result).toEqual({ synced: 1, findings: 1 });
  });

  it("never calls the RPC when the local manifest is missing or malformed", async () => {
    const rpc = vi.fn();
    await expect(syncProposals({
      supabaseClient: { rpc },
      readManifest: () => { throw new Error("No findings manifest"); },
    })).rejects.toThrow(/No findings manifest/);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("surfaces an RPC refusal instead of reporting a sync that did not happen", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: "Programmer authorization is required." },
    });
    await expect(syncProposals({
      supabaseClient: { rpc },
      readManifest: () => manifest,
    })).rejects.toThrow(/forge_ui_proposals_sync failed/);
  });
});
