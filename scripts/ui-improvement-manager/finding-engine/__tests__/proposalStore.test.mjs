import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROPOSAL_ACTIONS, ProposalStoreError, applyProposalAction, findingContentRevision, readProposals } from "../proposalStore.mjs";

function finding(overrides = {}) {
  return {
    findingId: "finding_abc123", ruleId: "horizontal-overflow", category: "horizontal_overflow", findingClass: "deterministic",
    application: "409 Marketplace FORGE", routeId: "home", routePath: "/", viewport: "mobile",
    screenshotHash: `sha256:${"a".repeat(64)}`, probableSourceFiles: ["src/app/page.js"], affectedComponent: null,
    severity: "medium", confidence: "high", explanation: "x", proposedImprovement: "y",
    validationRequirements: ["z"], prohibitedScope: ["w"], rollbackDescription: "revert",
    status: "new", detectedAt: "2026-09-01T00:00:00.000Z", ...overrides,
  };
}

let evidenceDir;
beforeEach(() => {
  evidenceDir = mkdtempSync(path.join(tmpdir(), "fb-ui-2-proposals-"));
});
afterEach(() => { rmSync(evidenceDir, { recursive: true, force: true }); });

function writeManifest(findings) {
  writeFileSync(path.join(evidenceDir, "findings-manifest.json"), JSON.stringify({ schemaVersion: "1.0", findings }));
}

describe("readProposals", () => {
  it("fails closed when no findings manifest exists yet", () => {
    expect(() => readProposals(evidenceDir)).toThrow(ProposalStoreError);
  });

  it("reads a written manifest back", () => {
    writeManifest([finding()]);
    const manifest = readProposals(evidenceDir);
    expect(manifest.findings).toHaveLength(1);
  });

  it("fails closed on malformed JSON", () => {
    writeFileSync(path.join(evidenceDir, "findings-manifest.json"), "{not json");
    expect(() => readProposals(evidenceDir)).toThrow(/not valid JSON/);
  });
});

describe("applyProposalAction", () => {
  const revisionOf = (id = "finding_abc123") => findingContentRevision(
    readProposals(evidenceDir).findings.find((f) => f.findingId === id),
  );

  it("supports exactly the four required review actions", () => {
    expect([...PROPOSAL_ACTIONS].sort()).toEqual(["approve_preview", "reject", "request_revision", "review"].sort());
  });

  it("marks a finding reviewed", () => {
    writeManifest([finding()]);
    const updated = applyProposalAction(evidenceDir, "finding_abc123", "review", revisionOf());
    expect(updated.status).toBe("reviewed");
  });

  it("marks a finding rejected", () => {
    writeManifest([finding()]);
    expect(applyProposalAction(evidenceDir, "finding_abc123", "reject", revisionOf()).status).toBe("rejected");
  });

  it("marks a finding revision_requested", () => {
    writeManifest([finding()]);
    expect(applyProposalAction(evidenceDir, "finding_abc123", "request_revision", revisionOf()).status).toBe("revision_requested");
  });

  it("marks a finding preview_approved -- and this is the only effect: no other field changes", () => {
    writeManifest([finding()]);
    const before = readProposals(evidenceDir).findings[0];
    const updated = applyProposalAction(evidenceDir, "finding_abc123", "approve_preview", revisionOf());
    expect(updated.status).toBe("preview_approved");
    const { contentRevision, ...updatedContent } = updated;
    expect(contentRevision).toBe(findingContentRevision(before));
    expect({ ...updatedContent, status: before.status }).toEqual(before);
  });

  it("persists the status change to disk", () => {
    writeManifest([finding()]);
    applyProposalAction(evidenceDir, "finding_abc123", "reject", revisionOf());
    expect(readProposals(evidenceDir).findings[0].status).toBe("rejected");
  });

  it("fails closed on an unknown action", () => {
    writeManifest([finding()]);
    expect(() => applyProposalAction(evidenceDir, "finding_abc123", "delete_forever")).toThrow(/Unknown review action/);
  });

  it("fails closed on an unknown findingId", () => {
    writeManifest([finding()]);
    expect(() => applyProposalAction(evidenceDir, "finding_does_not_exist", "reject")).toThrow(/No finding with id/);
  });

  it("refuses a stale revision -- content changed after the reviewer loaded it (fix980)", () => {
    writeManifest([finding()]);
    const seenRevision = revisionOf();
    // A re-sync / engine pass rewrites the content under the reviewer.
    writeManifest([finding({ explanation: "changed content nobody reviewed" })]);
    let caught;
    try {
      applyProposalAction(evidenceDir, "finding_abc123", "approve_preview", seenRevision);
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ProposalStoreError);
    expect(caught.reasonCode).toBe("stale_revision");
    expect(caught.message).toMatch(/changed since you loaded it/);
    expect(readProposals(evidenceDir).findings[0].status).toBe("new");
  });

  it("refuses a missing revision instead of deciding unseen content (fix980)", () => {
    writeManifest([finding()]);
    expect(() => applyProposalAction(evidenceDir, "finding_abc123", "approve_preview"))
      .toThrow(/changed since you loaded it/);
    expect(readProposals(evidenceDir).findings[0].status).toBe("new");
  });

  it("revision ignores status and detectedAt but tracks reviewed content (fix980)", () => {
    const base = finding();
    expect(findingContentRevision({ ...base, status: "preview_approved" }))
      .toBe(findingContentRevision(base));
    expect(findingContentRevision({ ...base, detectedAt: "2026-12-30T00:00:00.000Z" }))
      .toBe(findingContentRevision(base));
    expect(findingContentRevision({ ...base, explanation: "different" }))
      .not.toBe(findingContentRevision(base));
  });

  it("leaves every other finding in the manifest untouched", () => {
    writeManifest([finding(), finding({ findingId: "finding_other" })]);
    applyProposalAction(evidenceDir, "finding_abc123", "reject", revisionOf());
    const manifest = readProposals(evidenceDir);
    expect(manifest.findings.find((f) => f.findingId === "finding_other").status).toBe("new");
  });
});
