// Fixture-fidelity tests for the security-surface-inventory checker: every
// fail-closed rule is first proven to fail on a deliberately broken fixture,
// then proven to pass on the corresponding corrected fixture. A rule this
// suite doesn't break-then-fix isn't trusted.
import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync as readFileSyncFs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { discoverMoneyAdjacentRoutes } from "../lib/discover.mjs";
import {
  validateSchema,
  checkDuplicateOpIds,
  checkCitationsAndBlobs,
  checkDiscoveryCoverage,
  checkCapabilities,
  checkPinnedHead,
  checkConcurrentMovement,
  buildVerdictCore,
} from "../lib/validate.mjs";
import { runCheck } from "../check.mjs";

function baseRow(overrides = {}) {
  return {
    opId: "TEST-ROW-POST",
    file: "src/app/api/test/route.js",
    fileBlob: "blob-abc",
    methods: ["POST"],
    mutatingMethods: ["POST"],
    category: "OTHER",
    actorCohort: "owner",
    mutationTarget: "test mutation",
    ownershipEvidence: { symbol: "POST", note: "owner-scoped" },
    stepUpEvidence: { symbol: "POST", note: "no step-up found" },
    auditEvidence: { present: false, note: "none" },
    coolingOffEvidence: { present: false, note: "none" },
    notificationEvidence: { present: false, note: "none" },
    providerCapabilityDependency: null,
    classification: "UNPROVED",
    classificationReason: "test",
    ...overrides,
  };
}

function baseRegistry(rows) {
  return {
    schemaVersion: 1,
    pinnedAt: { head: "HEAD1", tree: "TREE1" },
    discoveryKeywords: ["test"],
    apiRoot: "src/app/api",
    rows,
  };
}

describe("validateSchema — malformed rows", () => {
  it("fails on a row missing required fields (broken fixture)", () => {
    const broken = baseRegistry([{ opId: "X" }]);
    const errors = validateSchema(broken);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes("file must be"))).toBe(true);
  });

  it("passes on a well-formed row (corrected fixture)", () => {
    const good = baseRegistry([baseRow()]);
    expect(validateSchema(good)).toEqual([]);
  });

  it("fails on an invalid classification enum value", () => {
    const broken = baseRegistry([baseRow({ classification: "PROBABLY_FINE" })]);
    const errors = validateSchema(broken);
    expect(errors.some((e) => e.includes("classification must be one of"))).toBe(true);
  });
});

describe("checkDuplicateOpIds", () => {
  it("fails closed on a duplicate opId (broken fixture)", () => {
    const rows = [baseRow({ file: "a.js" }), baseRow({ file: "b.js" })];
    const errors = checkDuplicateOpIds(rows);
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/duplicate opId/);
  });

  it("passes when opIds are unique (corrected fixture)", () => {
    const rows = [baseRow({ opId: "A" }), baseRow({ opId: "B" })];
    expect(checkDuplicateOpIds(rows)).toEqual([]);
  });
});

describe("checkCitationsAndBlobs", () => {
  const repoRoot = "/fake/repo";

  it("fails closed when the cited file no longer exists on disk — renamed/deleted route (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/does-not-exist/route.js" })];
    const errors = checkCitationsAndBlobs({ rows, repoRoot, readBlob: () => "x", readText: () => "" });
    expect(errors.some((e) => /renamed or deleted/.test(e))).toBe(true);
  });

  it("fails closed when the file's current blob no longer matches the pinned fileBlob — stale source citation (broken fixture)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "ssi-blob-"));
    mkdirSync(path.join(tmp, "src/app/api/test"), { recursive: true });
    writeFileSync(path.join(tmp, "src/app/api/test/route.js"), "export async function POST() {}");
    try {
      const rows = [baseRow({ file: "src/app/api/test/route.js", fileBlob: "expected-old-blob" })];
      const errors = checkCitationsAndBlobs({
        rows,
        repoRoot: tmp,
        readBlob: () => "different-current-blob",
        readText: (f) => readFileSyncFs(path.join(tmp, f), "utf8"),
      });
      expect(errors.some((e) => /stale source citation/.test(e))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when a cited symbol is not present in the file's current text (broken fixture)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "ssi-symbol-"));
    mkdirSync(path.join(tmp, "src/app/api/test"), { recursive: true });
    writeFileSync(path.join(tmp, "src/app/api/test/route.js"), "export async function GET() {}");
    try {
      const rows = [baseRow({ file: "src/app/api/test/route.js", fileBlob: "b1", stepUpEvidence: { symbol: "POST", note: "x" } })];
      const errors = checkCitationsAndBlobs({
        rows,
        repoRoot: tmp,
        readBlob: () => "b1",
        readText: (f) => readFileSyncFs(path.join(tmp, f), "utf8"),
      });
      expect(errors.some((e) => /cites symbol "POST" which is not present/.test(e))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes when the file exists, the blob matches, and every cited symbol is present (corrected fixture)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "ssi-good-"));
    mkdirSync(path.join(tmp, "src/app/api/test"), { recursive: true });
    writeFileSync(path.join(tmp, "src/app/api/test/route.js"), "export async function POST() {}");
    try {
      const rows = [baseRow({ file: "src/app/api/test/route.js", fileBlob: "b1" })];
      const errors = checkCitationsAndBlobs({
        rows,
        repoRoot: tmp,
        readBlob: () => "b1",
        readText: (f) => readFileSyncFs(path.join(tmp, f), "utf8"),
      });
      expect(errors).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("checkDiscoveryCoverage", () => {
  it("fails closed on an unclassified addition — a discovered route with no registry row (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/known/route.js" })];
    const discovered = ["src/app/api/known/route.js", "src/app/api/new-surprise/route.js"];
    const errors = checkDiscoveryCoverage({ rows, discovered });
    expect(errors.some((e) => /unclassified addition.*new-surprise/.test(e))).toBe(true);
  });

  it("fails closed when a registry row cites a file outside the live discovery scan", () => {
    const rows = [baseRow({ file: "src/app/api/known/route.js" }), baseRow({ opId: "OTHER", file: "src/app/api/ghost/route.js" })];
    const discovered = ["src/app/api/known/route.js"];
    const errors = checkDiscoveryCoverage({ rows, discovered });
    expect(errors.some((e) => /outside the explicit discovery allowlist/.test(e))).toBe(true);
  });

  it("passes when registry rows and discovery exactly match (corrected fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/known/route.js" })];
    const discovered = ["src/app/api/known/route.js"];
    expect(checkDiscoveryCoverage({ rows, discovered })).toEqual([]);
  });
});

describe("checkCapabilities — unsupported revocation capability", () => {
  const capabilities = {
    "revoke-by-user-id": { supported: false, note: "not supported by the locked SDK" },
    "list-factors": { supported: true, note: "supported" },
  };

  it("fails closed when a COVERED row depends on a capability marked unsupported (broken fixture)", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        providerCapabilityDependency: { capabilityId: "revoke-by-user-id", note: "claims revocation works" },
      }),
    ];
    const errors = checkCapabilities({ rows, capabilities });
    expect(errors.some((e) => /unsupported/.test(e))).toBe(true);
  });

  it("fails closed when the referenced capability id does not exist in the manifest", () => {
    const rows = [baseRow({ classification: "COVERED", providerCapabilityDependency: { capabilityId: "made-up", note: "x" } })];
    const errors = checkCapabilities({ rows, capabilities });
    expect(errors.some((e) => /unknown capability/.test(e))).toBe(true);
  });

  it("passes when a COVERED row depends on a capability the manifest marks supported (corrected fixture)", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        providerCapabilityDependency: { capabilityId: "list-factors", note: "supported path" },
      }),
    ];
    expect(checkCapabilities({ rows, capabilities })).toEqual([]);
  });

  it("passes an UNPROVED row depending on an unsupported capability (dependency is honestly disclosed, not claimed as coverage)", () => {
    const rows = [
      baseRow({
        classification: "UNPROVED",
        providerCapabilityDependency: { capabilityId: "revoke-by-user-id", note: "would need this if we built step-up here" },
      }),
    ];
    expect(checkCapabilities({ rows, capabilities })).toEqual([]);
  });
});

describe("checkPinnedHead — stale HEAD/tree", () => {
  it("fails closed when the registry's pinned head/tree no longer match the live repo (broken fixture)", () => {
    const registry = baseRegistry([]);
    const errors = checkPinnedHead({ registry, liveHead: "HEAD2", liveTree: "TREE2" });
    expect(errors.some((e) => /stale HEAD/.test(e))).toBe(true);
    expect(errors.some((e) => /stale tree/.test(e))).toBe(true);
  });

  it("passes when the pin matches the live repo (corrected fixture)", () => {
    const registry = baseRegistry([]);
    expect(checkPinnedHead({ registry, liveHead: "HEAD1", liveTree: "TREE1" })).toEqual([]);
  });
});

describe("checkConcurrentMovement", () => {
  it("fails closed when HEAD moved between the start and end of the run (broken fixture)", () => {
    const errors = checkConcurrentMovement({ headAtStart: "HEAD1", headAtEnd: "HEAD2" });
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/concurrent movement/);
  });

  it("passes when HEAD held steady for the whole run (corrected fixture)", () => {
    expect(checkConcurrentMovement({ headAtStart: "HEAD1", headAtEnd: "HEAD1" })).toEqual([]);
  });
});

describe("buildVerdictCore — deterministic output", () => {
  it("produces byte-identical counts/lists across two runs on the same input", () => {
    const registry = baseRegistry([
      baseRow({ opId: "A", classification: "COVERED" }),
      baseRow({ opId: "B", classification: "UNPROVED" }),
      baseRow({ opId: "C", classification: "NOT_APPLICABLE" }),
    ]);
    const first = buildVerdictCore({ registry, errors: [] });
    const second = buildVerdictCore({ registry, errors: [] });
    expect(first).toEqual(second);
    expect(first.counts).toEqual({ COVERED: 1, UNPROVED: 1, NOT_APPLICABLE: 1, UNKNOWN: 0 });
  });
});

describe("discoverMoneyAdjacentRoutes — deterministic discovery", () => {
  let tmp;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("finds only route.js/route.ts files whose path matches a keyword, and is deterministic", () => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "ssi-discover-"));
    const apiRoot = path.join(tmp, "src/app/api");
    mkdirSync(path.join(apiRoot, "bank-accounts"), { recursive: true });
    mkdirSync(path.join(apiRoot, "unrelated-feature"), { recursive: true });
    writeFileSync(path.join(apiRoot, "bank-accounts/route.js"), "export async function POST() {}");
    writeFileSync(path.join(apiRoot, "unrelated-feature/route.js"), "export async function GET() {}");
    writeFileSync(path.join(apiRoot, "bank-accounts/route.test.js"), "// not a route file");

    const first = discoverMoneyAdjacentRoutes({ repoRoot: tmp, apiRoot, keywords: ["bank"] });
    const second = discoverMoneyAdjacentRoutes({ repoRoot: tmp, apiRoot, keywords: ["bank"] });
    expect(first).toEqual(second);
    expect(first).toEqual(["src/app/api/bank-accounts/route.js"]);
  });
});

describe("runCheck — end-to-end integration", () => {
  let tmp;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  function buildFixtureRepo({ registryOverrides = {}, rows, removeRouteFile = false } = {}) {
    tmp = mkdtempSync(path.join(os.tmpdir(), "ssi-e2e-"));
    const apiRoot = path.join(tmp, "src/app/api/bank-accounts");
    mkdirSync(apiRoot, { recursive: true });
    const routeSource = "export async function POST() {}\n";
    if (!removeRouteFile) writeFileSync(path.join(apiRoot, "route.js"), routeSource);

    const toolRoot = path.join(tmp, "tools/security-surface-inventory");
    mkdirSync(toolRoot, { recursive: true });
    writeFileSync(
      path.join(toolRoot, "capabilities.json"),
      JSON.stringify({ capabilities: { "list-factors": { supported: true } } })
    );

    const defaultRows = rows ?? [
      baseRow({
        opId: "BANK-ACCOUNTS-POST",
        file: "src/app/api/bank-accounts/route.js",
        fileBlob: "FIXED-BLOB",
      }),
    ];
    const registry = {
      schemaVersion: 1,
      pinnedAt: { head: "FIXED-HEAD", tree: "FIXED-TREE" },
      discoveryKeywords: ["bank"],
      apiRoot: "src/app/api",
      rows: defaultRows,
      ...registryOverrides,
    };
    writeFileSync(path.join(toolRoot, "registry.json"), JSON.stringify(registry));
    return tmp;
  }

  function steadyExec(args) {
    if (args[0] === "rev-parse" && args[1] === "HEAD") return "FIXED-HEAD";
    if (args[0] === "rev-parse" && args[1] === "HEAD^{tree}") return "FIXED-TREE";
    if (args[0] === "rev-parse" && args[1] === "HEAD:src/app/api/bank-accounts/route.js") return "FIXED-BLOB";
    throw new Error(`unexpected git args in fixture: ${args.join(" ")}`);
  }

  it("PASSES on a correctly-pinned, fully-cited, matching-discovery fixture (the known protected action, step 2 of the known-protected-action pair)", () => {
    const repoRoot = buildFixtureRepo();
    const receipt = runCheck({ repoRoot, exec: steadyExec });
    expect(receipt.pass).toBe(true);
    expect(receipt.errors).toEqual([]);
    expect(receipt.counts.UNPROVED).toBe(1);
  });

  it("reports a COVERED row as COVERED when its citations and capability are intact (known protected action)", () => {
    const repoRoot = buildFixtureRepo({
      rows: [
        baseRow({
          opId: "BANK-ACCOUNTS-POST",
          file: "src/app/api/bank-accounts/route.js",
          fileBlob: "FIXED-BLOB",
          classification: "COVERED",
          stepUpEvidence: { symbol: "POST", note: "requireSecurityAssurance enforced" },
          providerCapabilityDependency: { capabilityId: "list-factors", note: "uses supported factor listing" },
        }),
      ],
    });
    const receipt = runCheck({ repoRoot, exec: steadyExec });
    expect(receipt.pass).toBe(true);
    expect(receipt.counts.COVERED).toBe(1);
  });

  it("FAILS closed when the registry's pin is stale relative to the live repo (step 1 of the stale-HEAD pair)", () => {
    const repoRoot = buildFixtureRepo({ registryOverrides: { pinnedAt: { head: "OLD-HEAD", tree: "OLD-TREE" } } });
    const receipt = runCheck({ repoRoot, exec: steadyExec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /stale HEAD/.test(e))).toBe(true);
  });

  it("FAILS closed on concurrent HEAD movement during the run", () => {
    const repoRoot = buildFixtureRepo();
    let call = 0;
    const movingExec = (args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") {
        call += 1;
        return call === 1 ? "FIXED-HEAD" : "MOVED-HEAD";
      }
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec: movingExec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /concurrent movement/.test(e))).toBe(true);
  });

  it("FAILS closed when the registered route file has been renamed/deleted out from under the registry", () => {
    const repoRoot = buildFixtureRepo({ removeRouteFile: true });
    const receipt = runCheck({ repoRoot, exec: steadyExec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /renamed or deleted/.test(e))).toBe(true);
  });

  it("FAILS closed on a duplicate opId across two rows for different files", () => {
    const repoRoot = buildFixtureRepo({
      rows: [
        baseRow({ opId: "SAME-ID", file: "src/app/api/bank-accounts/route.js", fileBlob: "FIXED-BLOB" }),
        baseRow({ opId: "SAME-ID", file: "src/app/api/bank-accounts/route.js", fileBlob: "FIXED-BLOB" }),
      ],
    });
    const receipt = runCheck({ repoRoot, exec: steadyExec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /duplicate opId/.test(e))).toBe(true);
  });

  it("is deterministic: running twice on the same untouched fixture yields the same verdict core", () => {
    const repoRoot = buildFixtureRepo();
    const first = runCheck({ repoRoot, exec: steadyExec, now: () => "T1" });
    const second = runCheck({ repoRoot, exec: steadyExec, now: () => "T2" });
    const { generatedAt: _a, ...firstCore } = first;
    const { generatedAt: _b, ...secondCore } = second;
    expect(firstCore).toEqual(secondCore);
  });
});
