import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROPOSAL_ACTIONS, ProposalStoreError, applyProposalAction, findingContentRevision, publishFindingsManifest, readProposals } from "../proposalStore.mjs";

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

describe("manifest lock coordination (fix981 residual)", () => {
  const manifestFile = () => path.join(evidenceDir, "findings-manifest.json");
  const lockFile = () => `${manifestFile()}.lock`;
  const revisionOf = (id = "finding_abc123") => findingContentRevision(
    readProposals(evidenceDir).findings.find((f) => f.findingId === id),
  );
  const reasonCodeOf = (run) => {
    try { run(); } catch (error) { return error.reasonCode; }
    return null;
  };

  it("producer publish during an apply cannot be clobbered: apply refuses under the producer's lock, then refuses stale after publish", () => {
    writeManifest([finding()]);
    const seenRevision = revisionOf();
    // Deterministic interleaving: the producer (CLI publish) holds
    // the manifest lock mid-publish while the panel apply arrives.
    writeFileSync(lockFile(), JSON.stringify({ pid: 999999, token: "producer" }));
    expect(reasonCodeOf(() => applyProposalAction(
      evidenceDir, "finding_abc123", "approve_preview", seenRevision, { lockTimeoutMs: 50 },
    ))).toBe("manifest_locked");
    // Nothing was written over, and the holder's lock was not stolen.
    expect(readProposals(evidenceDir).findings[0].status).toBe("new");
    expect(existsSync(lockFile())).toBe(true);
    unlinkSync(lockFile());
    // The producer now publishes changed content for the same id
    // plus an unrelated new finding.
    publishFindingsManifest(evidenceDir, {
      schemaVersion: "1.0",
      findings: [finding({ explanation: "new evidence" }), finding({ findingId: "finding_new" })],
    });
    // The reviewer's decision was for the old revision: it must
    // refuse, never roll the file back to the stale snapshot.
    expect(reasonCodeOf(() => applyProposalAction(
      evidenceDir, "finding_abc123", "approve_preview", seenRevision,
    ))).toBe("stale_revision");
    const after = readProposals(evidenceDir);
    expect(after.findings).toHaveLength(2);
    expect(after.findings.find((f) => f.findingId === "finding_abc123").explanation).toBe("new evidence");
    expect(after.findings.find((f) => f.findingId === "finding_abc123").status).toBe("new");
    expect(after.findings.find((f) => f.findingId === "finding_new").status).toBe("new");
    expect(existsSync(lockFile())).toBe(false);
  });

  it("publish refuses while an apply holds the lock, so a decision cannot be lost mid-apply", () => {
    writeManifest([finding({ status: "preview_approved" })]);
    writeFileSync(lockFile(), JSON.stringify({ pid: 999999, token: "apply" }));
    expect(reasonCodeOf(() => publishFindingsManifest(
      evidenceDir, { schemaVersion: "1.0", findings: [finding({ explanation: "changed" })] }, { lockTimeoutMs: 50 },
    ))).toBe("manifest_locked");
    expect(readProposals(evidenceDir).findings[0].status).toBe("preview_approved");
    expect(existsSync(lockFile())).toBe(true);
  });

  it("publish preserves a decision on unchanged content and resets changed or new content to new", () => {
    writeManifest([
      finding({ status: "preview_approved" }),
      finding({ findingId: "finding_changed", status: "rejected" }),
      finding({ findingId: "finding_dropped", status: "reviewed" }),
    ]);
    const published = publishFindingsManifest(evidenceDir, {
      schemaVersion: "1.0",
      findings: [
        // Same content, only re-detection time moved: decision survives.
        finding({ detectedAt: "2026-12-30T00:00:00.000Z" }),
        finding({ findingId: "finding_changed", explanation: "materially different" }),
        finding({ findingId: "finding_brand_new", status: "preview_approved" }),
      ],
    });
    const byId = Object.fromEntries(published.findings.map((f) => [f.findingId, f.status]));
    expect(byId).toEqual({
      finding_abc123: "preview_approved",
      finding_changed: "new",
      finding_brand_new: "new",
    });
    expect(readProposals(evidenceDir).findings).toHaveLength(3);
  });

  it("publish creates the first manifest when none exists yet", () => {
    const published = publishFindingsManifest(evidenceDir, { schemaVersion: "1.0", findings: [finding()] });
    expect(published.findings[0].status).toBe("new");
    expect(readProposals(evidenceDir).findings).toHaveLength(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("publish refuses duplicate finding ids without touching the existing manifest", () => {
    writeManifest([finding({ status: "rejected" })]);
    const before = readFileSync(manifestFile(), "utf8");
    expect(reasonCodeOf(() => publishFindingsManifest(evidenceDir, {
      schemaVersion: "1.0", findings: [finding(), finding()],
    }))).toBe("malformed");
    expect(readFileSync(manifestFile(), "utf8")).toBe(before);
  });

  it("concurrent applies to distinct findings in separate processes all persist", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `finding_concurrent_${i}`);
    // Filler findings widen the read-modify-write window so an
    // uncoordinated whole-file overwrite reliably loses updates.
    const fillers = Array.from({ length: 1000 }, (_, i) => finding({
      findingId: `finding_filler_${i}`, explanation: "x".repeat(500),
    }));
    writeManifest([...ids.map((findingId) => finding({ findingId })), ...fillers]);
    const storeUrl = pathToFileURL(path.join(
      path.dirname(fileURLToPath(import.meta.url)), "..", "proposalStore.mjs",
    )).href;
    const childScript = path.join(evidenceDir, "apply-child.mjs");
    writeFileSync(childScript, `
      import { existsSync } from "node:fs";
      import { applyProposalAction } from ${JSON.stringify(storeUrl)};
      const goFile = process.env.GO_FILE;
      const deadline = Date.now() + 15000;
      while (!existsSync(goFile)) {
        if (Date.now() > deadline) process.exit(2);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      applyProposalAction(process.env.EVIDENCE_DIR, process.env.FINDING_ID, "reject", process.env.REVISION);
    `);
    const goFile = path.join(evidenceDir, "go");
    const children = ids.map((findingId) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [childScript], {
        env: {
          ...process.env, EVIDENCE_DIR: evidenceDir, FINDING_ID: findingId,
          REVISION: revisionOf(findingId), GO_FILE: goFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child ${findingId} exited ${code}: ${stderr}`))));
    }));
    writeFileSync(goFile, "go");
    await Promise.all(children);
    const after = readProposals(evidenceDir);
    for (const findingId of ids) {
      expect(after.findings.find((f) => f.findingId === findingId).status).toBe("rejected");
    }
    expect(after.findings).toHaveLength(ids.length + fillers.length);
    // No lock or temp litter survives a completed write.
    expect(readdirSync(evidenceDir).filter((name) => name.includes(".lock") || name.includes(".tmp-"))).toEqual([]);
  }, 30000);

  it("malformed manifest: apply and publish both refuse, bytes untouched, lock released", () => {
    writeFileSync(manifestFile(), "{not json");
    expect(reasonCodeOf(() => applyProposalAction(evidenceDir, "finding_abc123", "reject", "rev")))
      .toBe("malformed");
    expect(readFileSync(manifestFile(), "utf8")).toBe("{not json");
    expect(existsSync(lockFile())).toBe(false);
    expect(reasonCodeOf(() => publishFindingsManifest(
      evidenceDir, { schemaVersion: "1.0", findings: [finding()] },
    ))).toBe("malformed");
    expect(readFileSync(manifestFile(), "utf8")).toBe("{not json");
    expect(existsSync(lockFile())).toBe(false);
  });

  it("legacy duplicate manifest: read, apply and publish all refuse malformed, bytes untouched, lock released (fix982 residual)", () => {
    // Pre-#982 CLI wrote engine output directly, so duplicates can
    // already be on disk. No path may list or decide against them.
    writeManifest([finding(), finding({ explanation: "second distinct finding, same id" })]);
    const before = readFileSync(manifestFile(), "utf8");
    expect(reasonCodeOf(() => readProposals(evidenceDir))).toBe("malformed");
    expect(reasonCodeOf(() => applyProposalAction(
      evidenceDir, "finding_abc123", "approve_preview", findingContentRevision(finding()),
    ))).toBe("malformed");
    expect(readFileSync(manifestFile(), "utf8")).toBe(before);
    expect(existsSync(lockFile())).toBe(false);
    expect(reasonCodeOf(() => publishFindingsManifest(
      evidenceDir, { schemaVersion: "1.0", findings: [finding({ findingId: "finding_clean" })] },
    ))).toBe("malformed");
    expect(readFileSync(manifestFile(), "utf8")).toBe(before);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("legacy interleaved duplicate manifest: read, apply and publish all refuse (fix983 residual P2-2)", () => {
    // Exact duplicate separated by a collation-equivalent id must
    // refuse everywhere, not only at publish's Set check.
    const dup = finding({ findingId: "finding_same" });
    writeManifest([
      dup,
      finding({ findingId: "finding_\u200bsame", explanation: "collation-equivalent distinct id" }),
      finding({ findingId: "finding_same", explanation: "exact duplicate separated" }),
    ]);
    const before = readFileSync(manifestFile(), "utf8");
    expect(reasonCodeOf(() => readProposals(evidenceDir))).toBe("malformed");
    expect(reasonCodeOf(() => applyProposalAction(
      evidenceDir, "finding_same", "approve_preview", findingContentRevision(dup),
    ))).toBe("malformed");
    expect(readFileSync(manifestFile(), "utf8")).toBe(before);
    expect(existsSync(lockFile())).toBe(false);
    expect(reasonCodeOf(() => publishFindingsManifest(
      evidenceDir, { schemaVersion: "1.0", findings: [finding({ findingId: "finding_clean" })] },
    ))).toBe("malformed");
    expect(readFileSync(manifestFile(), "utf8")).toBe(before);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("read error (manifest path is a directory): apply and publish refuse as read_error, lock released", () => {
    mkdirSync(manifestFile());
    expect(reasonCodeOf(() => readProposals(evidenceDir))).toBe("read_error");
    expect(reasonCodeOf(() => applyProposalAction(evidenceDir, "finding_abc123", "reject", "rev")))
      .toBe("read_error");
    expect(existsSync(lockFile())).toBe(false);
    expect(reasonCodeOf(() => publishFindingsManifest(
      evidenceDir, { schemaVersion: "1.0", findings: [finding()] },
    ))).toBe("read_error");
    expect(existsSync(lockFile())).toBe(false);
  });

  it("missing evidence dir refuses as not_found instead of creating anything", () => {
    const missing = path.join(evidenceDir, "does-not-exist");
    expect(reasonCodeOf(() => applyProposalAction(missing, "finding_abc123", "reject", "rev")))
      .toBe("not_found");
    expect(existsSync(missing)).toBe(false);
  });
});
