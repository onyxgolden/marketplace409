// Fixture-fidelity tests for the security-surface-inventory checker: every
// fail-closed rule is first proven to fail on a deliberately broken fixture,
// then proven to pass on the corresponding corrected fixture. A rule this
// suite doesn't break-then-fix isn't trusted.
import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  discoverMoneyAdjacentRoutes,
  discoverRouteSurface,
  extractExportedMethods,
  extractOperationDiscriminants,
  hasMutationSignal,
  hasStateChangingHttpMethod,
  sliceOperationRegion,
} from "../lib/discover.mjs";
import { discoverSqlFunctions, discoverRouteRpcCalls, discoverDirectRpcSurface } from "../lib/discoverRpc.mjs";
import { defaultGitExec, readTextAtCommit, readBlobAtCommit } from "../lib/git.mjs";
import {
  validateSchema,
  validateCapabilitiesManifest,
  validateRpcRegistry,
  checkDuplicateOpIds,
  checkDuplicateRpcIds,
  checkCitationsAndBlobs,
  checkDiscoveryCoverage,
  checkMutationCoverage,
  checkOperationCoverage,
  checkCapabilities,
  checkCoveredEnforcement,
  checkRpcCoverage,
  checkRpcCitationsAndBlobs,
  checkPinSelfConsistency,
  checkCurrentCheckoutConsistency,
  checkConcurrentMovement,
  buildVerdictCore,
} from "../lib/validate.mjs";
import { runCheck } from "../check.mjs";

// The row164 pinned subject commit (registry.json's `pinnedAt.head`) and
// this repo's root — used ONLY by the handful of tests below that
// deliberately read the REAL pinned git objects (never a reduced/synthetic
// stand-in) to prove a fixture is byte-identical to what was actually
// classified, per the fix-round-4 evidence-fidelity correction. Every other
// test in this file reads exclusively from injected in-memory fakes, per
// this module's own "pure, injected discovery" design.
const __testDirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__testDirname, "../../..");
const SUBJECT = "51ae8e703590eed5c18623a996bd67465cff0d34";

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

  it("fails closed on a COVERED row missing stepUpEvidence.guardSymbol (broken fixture)", () => {
    const broken = baseRegistry([
      baseRow({ classification: "COVERED", stepUpEvidence: { symbol: "POST", note: "enforced" } }),
    ]);
    const errors = validateSchema(broken);
    expect(errors.some((e) => /guardSymbol is missing/.test(e))).toBe(true);
  });

  it("fails closed on a COVERED row missing stepUpEvidence.symbol (broken fixture)", () => {
    const broken = baseRegistry([
      baseRow({ classification: "COVERED", stepUpEvidence: { note: "enforced", guardSymbol: "requireGuard" } }),
    ]);
    const errors = validateSchema(broken);
    expect(errors.some((e) => /symbol is missing/.test(e))).toBe(true);
  });

  it("passes a COVERED row that carries both symbol and guardSymbol (corrected fixture)", () => {
    const good = baseRegistry([
      baseRow({ classification: "COVERED", stepUpEvidence: { symbol: "POST", note: "enforced", guardSymbol: "requireGuard" } }),
    ]);
    expect(validateSchema(good)).toEqual([]);
  });
});

describe("validateCapabilitiesManifest", () => {
  it("fails closed when a supported capability has no dependency/version (broken fixture)", () => {
    const errors = validateCapabilitiesManifest({
      capabilities: { "cap-a": { supported: true, note: "trust me" } },
    });
    expect(errors.some((e) => /no non-empty "dependency"/.test(e))).toBe(true);
    expect(errors.some((e) => /no non-empty "version"/.test(e))).toBe(true);
  });

  it("passes when a supported capability names its dependency and version (corrected fixture)", () => {
    const errors = validateCapabilitiesManifest({
      capabilities: { "cap-a": { supported: true, dependency: "some-sdk", version: "1.2.3", note: "ok" } },
    });
    expect(errors).toEqual([]);
  });

  it("does not require dependency/version for an unsupported capability", () => {
    const errors = validateCapabilitiesManifest({
      capabilities: { "cap-a": { supported: false, note: "not supported" } },
    });
    expect(errors).toEqual([]);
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

describe("checkCitationsAndBlobs — reads are fully injected (subject-commit git objects, never the live filesystem)", () => {
  it("fails closed when the cited file is unreadable at the pinned subject commit — renamed/deleted route (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/does-not-exist/route.js" })];
    const errors = checkCitationsAndBlobs({
      rows,
      readBlob: () => {
        throw new Error("fatal: Path does not exist");
      },
      readText: () => "",
    });
    expect(errors.some((e) => /renamed, deleted, or unreadable/.test(e))).toBe(true);
  });

  it("fails closed when the subject commit's blob no longer matches the pinned fileBlob — stale source citation (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/test/route.js", fileBlob: "expected-old-blob" })];
    const errors = checkCitationsAndBlobs({
      rows,
      readBlob: () => "different-current-blob",
      readText: () => "export async function POST() {}",
    });
    expect(errors.some((e) => /stale source citation/.test(e))).toBe(true);
  });

  it("fails closed when a cited symbol is not present in the subject commit's text (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/test/route.js", fileBlob: "b1", stepUpEvidence: { symbol: "POST", note: "x" } })];
    const errors = checkCitationsAndBlobs({
      rows,
      readBlob: () => "b1",
      readText: () => "export async function GET() {}",
    });
    expect(errors.some((e) => /cites symbol "POST" which is not present/.test(e))).toBe(true);
  });

  it("passes when the blob matches and every cited symbol is present (corrected fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/test/route.js", fileBlob: "b1" })];
    const errors = checkCitationsAndBlobs({
      rows,
      readBlob: () => "b1",
      readText: () => "export async function POST() {}",
    });
    expect(errors).toEqual([]);
  });
});

describe("checkDiscoveryCoverage", () => {
  it("fails closed on an unclassified addition — a discovered sensitive route with no registry row (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/known/route.js" })];
    const discovered = ["src/app/api/known/route.js", "src/app/api/new-surprise/route.js"];
    const errors = checkDiscoveryCoverage({ rows, discovered });
    expect(errors.some((e) => /unclassified addition.*new-surprise/.test(e))).toBe(true);
  });

  it("fails closed when a registry row cites a file outside the live sensitive-discovery scan", () => {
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

  it("never requires a row for a non-sensitive route (a file discovery never flags is simply not in `discovered`)", () => {
    const rows = [baseRow({ file: "src/app/api/known/route.js" })];
    const discovered = ["src/app/api/known/route.js"]; // "src/app/api/unrelated/route.js" never appears — no row needed.
    expect(checkDiscoveryCoverage({ rows, discovered })).toEqual([]);
  });
});

describe("checkOperationCoverage — method/discriminant-level completeness (row164 P1-1: stripe-account GET-vs-POST gap)", () => {
  it("fails closed when a sensitive file exports an HTTP method no row cites (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/stripe-account/route.js", methods: ["POST"], ownershipEvidence: { symbol: "POST", note: "x" }, stepUpEvidence: { symbol: "POST", note: "x" } })];
    const fileOperations = [{ file: "src/app/api/stripe-account/route.js", httpMethods: ["GET", "POST"], operationDiscriminants: [] }];
    const errors = checkOperationCoverage({ rows, fileOperations });
    expect(errors.some((e) => /exported HTTP method "GET" is not cited/.test(e))).toBe(true);
  });

  it("passes once a second row cites the previously-uncited GET (corrected fixture)", () => {
    const rows = [
      baseRow({ opId: "A", file: "src/app/api/stripe-account/route.js", methods: ["POST"] }),
      baseRow({ opId: "B", file: "src/app/api/stripe-account/route.js", methods: ["GET"], ownershipEvidence: { symbol: "GET", note: "x" }, stepUpEvidence: { symbol: "GET", note: "x" } }),
    ];
    const fileOperations = [{ file: "src/app/api/stripe-account/route.js", httpMethods: ["GET", "POST"], operationDiscriminants: [] }];
    expect(checkOperationCoverage({ rows, fileOperations })).toEqual([]);
  });

  it("fails closed when a sensitive file has a body-discriminant branch no row's evidence symbol cites (broken fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/portal/route.js", methods: ["POST"], ownershipEvidence: { symbol: "request-autopay", note: "x" }, stepUpEvidence: { symbol: "request-autopay", note: "x" } })];
    const fileOperations = [{ file: "src/app/api/portal/route.js", httpMethods: ["POST"], operationDiscriminants: ["request-autopay", "cancel-autopay"] }];
    const errors = checkOperationCoverage({ rows, fileOperations });
    expect(errors.some((e) => /operation discriminant "cancel-autopay" is not cited/.test(e))).toBe(true);
  });

  it("passes once every discriminant is cited by some row's evidence symbol (corrected fixture)", () => {
    const rows = [
      baseRow({ opId: "A", file: "src/app/api/portal/route.js", methods: ["POST"], ownershipEvidence: { symbol: "request-autopay", note: "x" }, stepUpEvidence: { symbol: "request-autopay", note: "x" } }),
      baseRow({ opId: "B", file: "src/app/api/portal/route.js", methods: ["POST"], ownershipEvidence: { symbol: "cancel-autopay", note: "x" }, stepUpEvidence: { symbol: "cancel-autopay", note: "x" } }),
    ];
    const fileOperations = [{ file: "src/app/api/portal/route.js", httpMethods: ["POST"], operationDiscriminants: ["request-autopay", "cancel-autopay"] }];
    expect(checkOperationCoverage({ rows, fileOperations })).toEqual([]);
  });

  it("skips a file with no registry rows at all (that's checkDiscoveryCoverage's job, not this rule's)", () => {
    const fileOperations = [{ file: "src/app/api/nobody-cites-this/route.js", httpMethods: ["GET"], operationDiscriminants: [] }];
    expect(checkOperationCoverage({ rows: [], fileOperations })).toEqual([]);
  });
});

describe("checkMutationCoverage — row164 fix-round-2 P1 (keyword-boundary completeness, route-file half)", () => {
  it("fails closed on a neutral-named route with a structural write signal and no registry row (causally sensitive negative fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/known/route.js" })];
    const errors = checkMutationCoverage({ rows, unreviewedMutatingFiles: ["src/app/api/widgets/route.js"] });
    expect(errors.some((e) => /unreviewed mutation outside keyword scope.*widgets/.test(e))).toBe(true);
  });

  it("passes once the flagged file has a registry row, even classified UNKNOWN (corrected fixture)", () => {
    const rows = [baseRow({ file: "src/app/api/widgets/route.js", classification: "UNKNOWN" })];
    const errors = checkMutationCoverage({ rows, unreviewedMutatingFiles: ["src/app/api/widgets/route.js"] });
    expect(errors).toEqual([]);
  });

  it("never requires a row for a file with no mutation signal at all", () => {
    const errors = checkMutationCoverage({ rows: [], unreviewedMutatingFiles: [] });
    expect(errors).toEqual([]);
  });
});

describe("validateRpcRegistry / checkDuplicateRpcIds — rpc-registry.json schema", () => {
  function baseRpcRow(overrides = {}) {
    return {
      rpcId: "RPC-TEST",
      name: "test_function",
      migrationFile: "supabase/migrations/0001_test.sql",
      migrationFileBlob: "blob-abc",
      grantedRoles: ["authenticated"],
      classification: "UNKNOWN",
      classificationReason: "not yet examined",
      ...overrides,
    };
  }

  it("fails on a malformed rpc row missing required fields (broken fixture)", () => {
    const errors = validateRpcRegistry({ rows: [{ rpcId: "RPC-TEST" }] });
    expect(errors.some((e) => /name must be a non-empty string/.test(e))).toBe(true);
    expect(errors.some((e) => /grantedRoles must be a non-empty array/.test(e))).toBe(true);
  });

  it("passes on a well-formed rpc row (corrected fixture)", () => {
    expect(validateRpcRegistry({ rows: [baseRpcRow()] })).toEqual([]);
  });

  it("fails closed on a duplicate rpcId (broken fixture)", () => {
    const rows = [baseRpcRow({ name: "a" }), baseRpcRow({ name: "b" })];
    const errors = checkDuplicateRpcIds(rows);
    expect(errors.some((e) => /duplicate rpcId/.test(e))).toBe(true);
  });

  it("passes when rpcIds are unique (corrected fixture)", () => {
    const rows = [baseRpcRow({ rpcId: "RPC-A", name: "a" }), baseRpcRow({ rpcId: "RPC-B", name: "b" })];
    expect(checkDuplicateRpcIds(rows)).toEqual([]);
  });
});

describe("checkRpcCoverage — row164 fix-round-2 P1 (keyword-boundary completeness, directly-callable-RPC half)", () => {
  it("fails closed on a directly-callable relevant RPC omitted from rpc-registry.json (causally sensitive negative fixture)", () => {
    const requiresDisposition = [{ name: "record_owner_disbursement", grantedRoles: ["authenticated"], migrationFile: "supabase/migrations/0001.sql" }];
    const errors = checkRpcCoverage({ rpcRows: [], requiresDisposition });
    expect(errors.some((e) => /unclassified directly-callable RPC.*record_owner_disbursement/.test(e))).toBe(true);
  });

  it("passes once the RPC has a registry row, even classified UNKNOWN (corrected fixture)", () => {
    const requiresDisposition = [{ name: "record_owner_disbursement", grantedRoles: ["authenticated"], migrationFile: "supabase/migrations/0001.sql" }];
    const rpcRows = [{ name: "record_owner_disbursement", classification: "UNKNOWN" }];
    expect(checkRpcCoverage({ rpcRows, requiresDisposition })).toEqual([]);
  });

  it("fails closed when an rpc-registry row cites a function the live scan no longer requires", () => {
    const rpcRows = [{ name: "stale_function", classification: "UNKNOWN" }];
    const errors = checkRpcCoverage({ rpcRows, requiresDisposition: [] });
    expect(errors.some((e) => /no longer finds in the directly-callable relevant RPC set/.test(e))).toBe(true);
  });
});

describe("checkRpcCitationsAndBlobs — rpc-registry.json citation integrity", () => {
  const row = {
    rpcId: "RPC-TEST",
    name: "record_owner_disbursement",
    migrationFile: "supabase/migrations/0001.sql",
    migrationFileBlob: "FIXED-BLOB",
  };

  it("fails closed when the cited function is not actually defined in the cited migration file (broken fixture)", () => {
    const readBlob = () => "FIXED-BLOB";
    const readText = () => "CREATE OR REPLACE FUNCTION some_other_function() RETURNS void AS $$ $$;";
    const errors = checkRpcCitationsAndBlobs({ rpcRows: [row], readBlob, readText });
    expect(errors.some((e) => /is not defined in/.test(e))).toBe(true);
  });

  it("fails closed on a stale migration-file blob citation (broken fixture)", () => {
    const readBlob = () => "DIFFERENT-BLOB";
    const readText = () => "CREATE OR REPLACE FUNCTION record_owner_disbursement() RETURNS void AS $$ $$;";
    const errors = checkRpcCitationsAndBlobs({ rpcRows: [row], readBlob, readText });
    expect(errors.some((e) => /stale source citation/.test(e))).toBe(true);
  });

  it("passes when the function is defined in the cited, correctly-blobbed migration file (corrected fixture)", () => {
    const readBlob = () => "FIXED-BLOB";
    const readText = () => "CREATE OR REPLACE FUNCTION record_owner_disbursement() RETURNS void AS $$ $$;";
    expect(checkRpcCitationsAndBlobs({ rpcRows: [row], readBlob, readText })).toEqual([]);
  });
});

describe("checkCapabilities — unsupported/untied revocation capability", () => {
  const capabilities = {
    "revoke-by-user-id": { supported: false, note: "not supported by the locked SDK" },
    "list-factors": { supported: true, dependency: "some-sdk", version: "1.0.0", note: "supported" },
    "untied-cap": { supported: true, note: "supported, but no dependency/version recorded" },
  };

  it("fails closed when a COVERED row depends on a capability marked unsupported (broken fixture)", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        stepUpEvidence: { symbol: "POST", note: "enforced", guardSymbol: "requireGuard" },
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

  it("fails closed when a COVERED row depends on a supported capability that is not tied to an actual dependency/version (broken fixture)", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        stepUpEvidence: { symbol: "POST", note: "enforced", guardSymbol: "requireGuard" },
        providerCapabilityDependency: { capabilityId: "untied-cap", note: "x" },
      }),
    ];
    const errors = checkCapabilities({ rows, capabilities });
    expect(errors.some((e) => /not tied to an actual dependency\+version/.test(e))).toBe(true);
  });

  it("passes when a COVERED row depends on a capability tied to a real dependency+version (corrected fixture)", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        stepUpEvidence: { symbol: "POST", note: "enforced", guardSymbol: "requireGuard" },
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

describe("checkCoveredEnforcement — row164 P1-3: a COVERED claim must cite a guard call actually reachable from the operation it covers", () => {
  const FIXTURE_TEXT = `
export async function GET() {
  // GET has no guard at all — unrelated handler.
  return respondOk();
}

export async function POST() {
  await requireSecurityAssuranceFixture();
  return recordMoneyAction();
}
`;

  it("REJECTS the known row164 fake fixture — an empty handler with a guardSymbol that isn't actually present anywhere (broken fixture)", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        stepUpEvidence: { symbol: "POST", note: "requireSecurityAssurance enforced", guardSymbol: "requireSecurityAssuranceFixture" },
      }),
    ];
    const errors = checkCoveredEnforcement({ rows, readText: () => "export async function POST() {}" });
    expect(errors.some((e) => /does not appear within operation "POST"/.test(e))).toBe(true);
  });

  it("REJECTS a bypass fixture — the guard call exists in the file but only inside a DIFFERENT handler (negative control)", () => {
    const bypassText = `
export async function GET() {
  await requireSecurityAssuranceFixture();
  return respondOk();
}

export async function POST() {
  return recordMoneyAction();
}
`;
    const rows = [
      baseRow({
        classification: "COVERED",
        stepUpEvidence: { symbol: "POST", note: "claims enforcement", guardSymbol: "requireSecurityAssuranceFixture" },
      }),
    ];
    const errors = checkCoveredEnforcement({ rows, readText: () => bypassText });
    expect(errors.some((e) => /does not appear within operation "POST"/.test(e))).toBe(true);
  });

  it("ACCEPTS a real enforcing fixture — the guard call is inside the cited operation's own body (corrected fixture)", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        stepUpEvidence: { symbol: "POST", note: "requireSecurityAssurance enforced", guardSymbol: "requireSecurityAssuranceFixture" },
      }),
    ];
    const errors = checkCoveredEnforcement({ rows, readText: () => FIXTURE_TEXT });
    expect(errors).toEqual([]);
  });

  it("is a no-op for non-COVERED rows regardless of guard presence", () => {
    const rows = [baseRow({ classification: "UNPROVED" })];
    const errors = checkCoveredEnforcement({ rows, readText: () => "export async function POST() {}" });
    expect(errors).toEqual([]);
  });

  it("fails closed when the cited operation symbol can't be located at all", () => {
    const rows = [
      baseRow({
        classification: "COVERED",
        stepUpEvidence: { symbol: "PATCH", note: "x", guardSymbol: "requireSecurityAssuranceFixture" },
      }),
    ];
    const errors = checkCoveredEnforcement({ rows, readText: () => FIXTURE_TEXT });
    expect(errors.some((e) => /could not be located/.test(e))).toBe(true);
  });
});

describe("checkPinSelfConsistency — subject commit must be real and internally consistent (row164 P1-2)", () => {
  it("fails closed when the subject commit is not readable (broken fixture)", () => {
    const registry = baseRegistry([]);
    const errors = checkPinSelfConsistency({ registry, subjectCommitExists: false, subjectTreeAtPin: null });
    expect(errors.some((e) => /unreadable subject commit/.test(e))).toBe(true);
  });

  it("fails closed when pinnedAt.tree does not match the actual tree of pinnedAt.head (broken fixture)", () => {
    const registry = baseRegistry([]);
    const errors = checkPinSelfConsistency({ registry, subjectCommitExists: true, subjectTreeAtPin: "SOME-OTHER-TREE" });
    expect(errors.some((e) => /inconsistent pin/.test(e))).toBe(true);
  });

  it("passes when the subject commit is readable and its tree matches (corrected fixture)", () => {
    const registry = baseRegistry([]);
    expect(checkPinSelfConsistency({ registry, subjectCommitExists: true, subjectTreeAtPin: "TREE1" })).toEqual([]);
  });
});

describe("checkCurrentCheckoutConsistency — dirty tree / subject-vs-tool-revision drift (row164 P1-2)", () => {
  it("fails closed on a dirty working tree (broken fixture)", () => {
    const errors = checkCurrentCheckoutConsistency({
      subjectHead: "SUBJECT", toolRevisionHead: "SUBJECT", workingTreeStatus: " M some/file.js\n", relevantPathDiff: [],
    });
    expect(errors.some((e) => /dirty working tree/.test(e))).toBe(true);
  });

  it("fails closed when the tool revision differs from the subject and a relevant path changed between them (broken fixture)", () => {
    const errors = checkCurrentCheckoutConsistency({
      subjectHead: "SUBJECT", toolRevisionHead: "TOOL", workingTreeStatus: "", relevantPathDiff: ["src/app/api/rental/route.js"],
    });
    expect(errors.some((e) => /current-mode drift/.test(e))).toBe(true);
  });

  it("passes when the subject and tool revision are the same commit (trivially no drift)", () => {
    expect(
      checkCurrentCheckoutConsistency({ subjectHead: "SAME", toolRevisionHead: "SAME", workingTreeStatus: "", relevantPathDiff: [] })
    ).toEqual([]);
  });

  it("passes when the tool revision is a clean descendant of the subject with zero relevant-path drift (corrected fixture)", () => {
    expect(
      checkCurrentCheckoutConsistency({ subjectHead: "SUBJECT", toolRevisionHead: "TOOL", workingTreeStatus: "", relevantPathDiff: [] })
    ).toEqual([]);
  });
});

describe("checkConcurrentMovement", () => {
  it("fails closed when the tool/delivery HEAD moved between the start and end of the run (broken fixture)", () => {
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
      baseRow({ opId: "A", classification: "COVERED", stepUpEvidence: { symbol: "POST", note: "x", guardSymbol: "g" } }),
      baseRow({ opId: "B", classification: "UNPROVED" }),
      baseRow({ opId: "C", classification: "NOT_APPLICABLE" }),
    ]);
    const first = buildVerdictCore({ registry, errors: [] });
    const second = buildVerdictCore({ registry, errors: [] });
    expect(first).toEqual(second);
    expect(first.counts).toEqual({ COVERED: 1, UNPROVED: 1, NOT_APPLICABLE: 1, UNKNOWN: 0 });
  });
});

describe("discover.mjs — pure, injected discovery (no fs/git of its own)", () => {
  function fakeApi(filesByPath) {
    const apiRoot = "src/app/api";
    return {
      apiRoot,
      listFiles: () => Object.keys(filesByPath),
      readText: (file) => filesByPath[file],
    };
  }

  it("extractExportedMethods finds every exported HTTP method handler shape", () => {
    const text = `
export async function GET() {}
export function POST() {}
export const PATCH = async () => {};
`;
    expect(extractExportedMethods(text).sort()).toEqual(["GET", "PATCH", "POST"]);
  });

  it("extractOperationDiscriminants finds body.operation===/!== branches and excludes typeof-result literals", () => {
    const text = `
if (typeof body.operation === "string") {}
if (body?.operation === "request-autopay") {}
if (body.operation !== "cancel-autopay") {}
`;
    expect(extractOperationDiscriminants(text).sort()).toEqual(["cancel-autopay", "request-autopay"]);
  });

  it("sliceOperationRegion bounds a method/discriminant region at the next top-level export", () => {
    const text = `export async function GET() {\n  await guardInGet();\n}\n\nexport async function POST() {\n  await guardInPost();\n}\n`;
    const postRegion = sliceOperationRegion(text, "POST");
    expect(postRegion).toContain("guardInPost");
    expect(postRegion).not.toContain("guardInGet");
  });

  it("sliceOperationRegion returns null when the symbol isn't present", () => {
    expect(sliceOperationRegion("export async function GET() {}", "POST")).toBeNull();
  });

  it("discoverRouteSurface reports the full route-file denominator and marks a file sensitive by PATH OR by a source TOKEN (row164 P1-1 fix)", () => {
    const api = fakeApi({
      "src/app/api/bank-accounts/route.js": "export async function POST() {}",
      "src/app/api/owner-movements/route.js": 'export async function POST() {\n  await db.rpc("record_owner_disbursement", {});\n}',
      "src/app/api/unrelated-feature/route.js": "export async function GET() {}",
    });
    const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs"] });
    expect(surface.totalRouteFiles).toBe(3);
    expect(surface.sensitiveFiles).toEqual(["src/app/api/bank-accounts/route.js", "src/app/api/owner-movements/route.js"]);
  });

  it("discoverMoneyAdjacentRoutes is deterministic and path-keyword-only still works for simple cases", () => {
    const api = fakeApi({
      "src/app/api/bank-accounts/route.js": "export async function POST() {}",
      "src/app/api/unrelated-feature/route.js": "export async function GET() {}",
    });
    const first = discoverMoneyAdjacentRoutes({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank"] });
    const second = discoverMoneyAdjacentRoutes({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank"] });
    expect(first).toEqual(second);
    expect(first).toEqual(["src/app/api/bank-accounts/route.js"]);
  });

  it("negative fixture: a non-keyword route with no money-text content is never flagged sensitive", () => {
    const api = fakeApi({ "src/app/api/widgets/route.js": "export async function GET() { return listWidgets(); }" });
    const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs", "autopay"] });
    expect(surface.sensitiveFiles).toEqual([]);
  });

  describe("hasMutationSignal / discoverRouteSurface's mutationSignal — row164 fix-round-2 P1 (keyword-boundary completeness)", () => {
    it("flags a structural write call even with neutral path/operation/call/table names (causally sensitive positive signal)", () => {
      const text = 'export async function POST() {\n  await db.from("widgets").insert({ name: "x" });\n}';
      expect(hasMutationSignal(text)).toBe(true);
    });

    it("does not flag a pure read with no write call at all", () => {
      expect(hasMutationSignal("export async function GET() { return listWidgets(); }")).toBe(false);
    });

    it("discoverRouteSurface reports a neutral-named, neutral-content route with a real write as mutationSignal:true, sensitive:false, and surfaces it in unreviewedMutatingFiles", () => {
      const api = fakeApi({
        "src/app/api/widgets/route.js": 'export async function POST() {\n  await db.from("widgets").insert({ name: "x" });\n}',
      });
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs", "autopay"] });
      const widget = surface.files.find((f) => f.file === "src/app/api/widgets/route.js");
      expect(widget.sensitive).toBe(false);
      expect(widget.mutationSignal).toBe(true);
      expect(surface.sensitiveFiles).toEqual([]);
      expect(surface.unreviewedMutatingFiles).toEqual(["src/app/api/widgets/route.js"]);
    });

    it("never flags a route already sensitive by keyword as ALSO needing mutation-coverage disposition", () => {
      const api = fakeApi({
        "src/app/api/bank-accounts/route.js": 'export async function POST() {\n  await db.from("bank_accounts").insert({});\n}',
      });
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank"] });
      expect(surface.unreviewedMutatingFiles).toEqual([]);
    });
  });

  describe("row164 fix-round-3 P1: the mutation-call-name signal alone is not a conservative enough gate — stateChangingSignal (any non-GET exported HTTP method) now also gates disposition", () => {
    it("hasStateChangingHttpMethod presumes every HTTP method except GET is state-changing", () => {
      expect(hasStateChangingHttpMethod(["GET"])).toBe(false);
      expect(hasStateChangingHttpMethod(["GET", "POST"])).toBe(true);
      expect(hasStateChangingHttpMethod(["DELETE"])).toBe(true);
      expect(hasStateChangingHttpMethod([])).toBe(false);
    });

    // Causally sensitive negative fixture, MODELED ON the real tree —
    // src/app/api/property-valuations/route.js @ the row164 pinned subject
    // commit 51ae8e703590eed5c18623a996bd67465cff0d34, blob
    // cdcfa9f177a1494a0ee22de4cd5fad2fb6b46d4f. Fix-round-4 evidence-fidelity
    // correction (2026-12-19 re-re-review): fix-round-3's own request/
    // report/README/this-comment previously claimed this literal was
    // installed VERBATIM from that file and that the blob hash cited above
    // proved it. That claim was false — the real pinned file is 4,576 bytes;
    // the literal below is 2,627 — real error handling (`error: "x"` stands
    // in for the actual error messages), validation branches, and a third
    // switch case (`preview-spreadsheet`) were simplified/dropped for
    // readability. Blob identity of the REAL file at that commit is not
    // equality of this reduced literal, and citing the hash without the
    // literal actually matching it is exactly the defect the re-review
    // caught. This reduced fixture is kept — it is still useful, readable
    // coverage of the same call-shape gap below — but is no longer claimed
    // to be the real bytes; see the dedicated test right after this
    // describe block's fixture-fidelity tests, which reads the REAL pinned
    // bytes via git and independently reproduces the same result from them,
    // with an explicit blob-hash equality assertion proving it really is
    // byte-identical to the pinned source (the fix-round-4 standard this
    // fixture itself failed to meet).
    //
    // What this reduced literal still correctly preserves: its DELETE
    // handler calls `application.remove(...)` and its POST handler
    // dispatches `record-manual` to `application.recordManual(...)` and
    // `import-spreadsheet` to `application.importSpreadsheetRows(...)` —
    // none of those three call names appear in MUTATION_CALL_RE's fixed
    // list, so `mutationSignal` is false for this exact shape; only the
    // broadened `stateChangingSignal` (POST + DELETE are exported) catches
    // it. This is the exact seam the fix-round-2 fixture (a synthetic
    // `.insert(`-calling "widgets" route) never exercised.
    const PROPERTY_VALUATIONS_ROUTE_SOURCE = `import {
  NextResponse,
} from "next/server";

import {
  createAuthenticatedPropertyValuationApplication,
} from "@/lib/supabase/createAuthenticatedPropertyValuationApplication";

export async function GET() {
  try {
    const authenticatedApplication =
      await createAuthenticatedPropertyValuationApplication();

    if (authenticatedApplication.response) {
      return authenticatedApplication.response;
    }

    const valuations =
      await authenticatedApplication.application
        .listLatest(
          authenticatedApplication.user.id,
        );

    return NextResponse.json({
      success: true,
      valuations,
    });
  } catch (error) {
    return NextResponse.json({ error: "x" }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    const authenticatedApplication =
      await createAuthenticatedPropertyValuationApplication();

    if (authenticatedApplication.response) {
      return authenticatedApplication.response;
    }

    const body =
      await request.json();

    const valuation =
      await authenticatedApplication
        .application.remove(
          body.valuationId,
          authenticatedApplication.user.id,
        );

    return NextResponse.json({ success: true, valuation });
  } catch (error) {
    return NextResponse.json({ error: "x" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticatedApplication =
      await createAuthenticatedPropertyValuationApplication();

    if (authenticatedApplication.response) {
      return authenticatedApplication.response;
    }

    const body =
      await request.json();

    const {
      application,
      user,
    } = authenticatedApplication;

    switch (body?.operation) {
      case "record-manual": {
        const valuation =
          await application.recordManual(
            body.valuation,
            user.id,
          );

        return NextResponse.json({ success: true, valuation });
      }

      case "preview-spreadsheet": {
        const preview =
          application.previewSpreadsheetRows(
            body.rows,
          );

        return NextResponse.json({ success: true, preview });
      }

      case "import-spreadsheet": {
        const result =
          await application.importSpreadsheetRows(
            body.rows,
            user.id,
          );

        return NextResponse.json({ success: result.valid, result });
      }

      default:
        return NextResponse.json({ error: "x" }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json({ error: "x" }, { status: 500 });
  }
}
`;

    it("broken-fixture half: the real property-valuations route has mutationSignal:false (no call name in the fixed list) — proves the OLD gate would have missed it", () => {
      expect(hasMutationSignal(PROPERTY_VALUATIONS_ROUTE_SOURCE)).toBe(false);
    });

    it("causally sensitive negative fixture: discoverRouteSurface flags the real property-valuations route via stateChangingSignal (not mutationSignal, not keyword) and checkMutationCoverage fails closed with no registry row", () => {
      const api = fakeApi({ "src/app/api/property-valuations/route.js": PROPERTY_VALUATIONS_ROUTE_SOURCE });
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs", "autopay"] });
      const file = surface.files.find((f) => f.file === "src/app/api/property-valuations/route.js");
      expect(file.sensitive).toBe(false);
      expect(file.mutationSignal).toBe(false);
      expect(file.stateChangingSignal).toBe(true);
      expect(surface.unreviewedMutatingFiles).toEqual(["src/app/api/property-valuations/route.js"]);

      const errors = checkMutationCoverage({ rows: [], unreviewedMutatingFiles: surface.unreviewedMutatingFiles });
      expect(errors.some((e) => /unreviewed mutation outside keyword scope.*property-valuations/.test(e))).toBe(true);
    });

    it("corrected fixture: passes once property-valuations has a registry row, even classified UNKNOWN", () => {
      const api = fakeApi({ "src/app/api/property-valuations/route.js": PROPERTY_VALUATIONS_ROUTE_SOURCE });
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs", "autopay"] });
      const rows = [baseRow({ file: "src/app/api/property-valuations/route.js", classification: "UNKNOWN" })];
      const errors = checkMutationCoverage({ rows, unreviewedMutatingFiles: surface.unreviewedMutatingFiles });
      expect(errors).toEqual([]);
    });

    it("fix-round-4 evidence-fidelity correction: reads the REAL pinned property-valuations bytes via git (not the reduced literal above), proves byte-identity with a blob-hash equality assertion, and independently reproduces the same mutationSignal:false/stateChangingSignal:true/sensitive:false result from those real bytes", () => {
      const REAL_FILE = "src/app/api/property-valuations/route.js";
      const readTextAtSubject = (relFile) => readTextAtCommit({ cwd: REPO_ROOT, exec: defaultGitExec, commit: SUBJECT, relFile });
      const readBlobAtSubject = (relFile) => readBlobAtCommit({ cwd: REPO_ROOT, exec: defaultGitExec, commit: SUBJECT, relFile });
      const realBlob = readBlobAtSubject(REAL_FILE);
      // The pinned blob hash the fix-round-3 request/report/README/comment
      // all cited — proven here to actually BE what the pinned source hashes
      // to, rather than merely asserted.
      expect(realBlob).toBe("cdcfa9f177a1494a0ee22de4cd5fad2fb6b46d4f");
      // Raw blob size (`git cat-file -s`, no trimming) — the figure the
      // re-review's "2,627 vs 4,576 characters" comparison is actually
      // about. `readTextAtCommit` below trims trailing whitespace for the
      // discovery scan (same as check.mjs's own reads always do), so it is
      // deliberately NOT used for this specific byte-count assertion.
      const rawBlobSize = Number(
        defaultGitExec(["cat-file", "-s", `${SUBJECT}:${REAL_FILE}`], REPO_ROOT)
      );
      expect(rawBlobSize).toBe(4576);
      const realText = readTextAtSubject(REAL_FILE);
      // Proves the reduced literal above really was reduced (the exact gap
      // the re-review found): the real pinned source is NOT the same length
      // as the fixture literal.
      expect(realText.length).not.toBe(PROPERTY_VALUATIONS_ROUTE_SOURCE.length);
      expect(realText).toContain("application.remove(");
      expect(realText).toContain("application.recordManual(");
      expect(realText).toContain("application.importSpreadsheetRows(");

      const api = { apiRoot: "src/app/api", listFiles: () => [REAL_FILE], readText: (f) => (f === REAL_FILE ? realText : "") };
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs", "autopay"] });
      const file = surface.files.find((f) => f.file === REAL_FILE);
      // Same result the reduced fixture already demonstrated — now proven
      // against the actual pinned bytes, not a stand-in for them.
      expect(file.sensitive).toBe(false);
      expect(file.mutationSignal).toBe(false);
      expect(file.stateChangingSignal).toBe(true);
      expect(file.httpMethods.sort()).toEqual(["DELETE", "GET", "POST"]);
      expect(surface.unreviewedMutatingFiles).toEqual([REAL_FILE]);
    });

    it("a second, distinct neutral custom repository-method write (not .insert/.update/etc, not GET) is also caught — proves this isn't a one-off fix for a single named file", () => {
      const api = fakeApi({
        "src/app/api/widgets/route.js": 'export async function PATCH(request) {\n  const body = await request.json();\n  return repository.applyAdjustment(body);\n}',
      });
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs", "autopay"] });
      const file = surface.files.find((f) => f.file === "src/app/api/widgets/route.js");
      expect(file.mutationSignal).toBe(false);
      expect(file.stateChangingSignal).toBe(true);
      expect(surface.unreviewedMutatingFiles).toEqual(["src/app/api/widgets/route.js"]);
    });

    it("still never flags a GET-only file with no write call and no non-GET method (read-only files remain excluded) — from unreviewedMutatingFiles specifically; see the fix-round-4 describe block below for the SEPARATE, broader allRouteFiles requirement that now catches this class of file anyway", () => {
      const api = fakeApi({ "src/app/api/widgets/route.js": "export async function GET() { return listWidgets(); }" });
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank", "disburs", "autopay"] });
      expect(surface.unreviewedMutatingFiles).toEqual([]);
    });
  });

  describe("row164 fix-round-4 P1-1 (2026-12-19 re-re-review): GET-only is not proof of read-only — allRouteFiles requires EVERY route file to carry a disposition, regardless of sensitive/mutationSignal/stateChangingSignal", () => {
    it("allRouteFiles is the full, unconditional denominator — includes a GET-only, non-sensitive, no-structural-signal file that checkDiscoveryCoverage must now require a row for", () => {
      const api = fakeApi({
        "src/app/api/widgets/route.js": "export async function GET() { return listWidgets(); }",
        "src/app/api/bank-accounts/route.js": "export async function GET() { return listAccounts(); }",
      });
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot, keywords: ["bank"] });
      expect(surface.allRouteFiles.sort()).toEqual(["src/app/api/bank-accounts/route.js", "src/app/api/widgets/route.js"]);
      // sensitive/mutationSignal/stateChangingSignal/unreviewedMutatingFiles
      // all still exist and are unchanged — see the two describe blocks
      // above — but none of them is the thing check.mjs now wires into
      // checkDiscoveryCoverage. Confirm the neutral widgets file really has
      // every one of those signals false:
      const widgets = surface.files.find((f) => f.file === "src/app/api/widgets/route.js");
      expect(widgets.sensitive).toBe(false);
      expect(widgets.mutationSignal).toBe(false);
      expect(widgets.stateChangingSignal).toBe(false);
      expect(surface.unreviewedMutatingFiles).toEqual([]);
      expect(surface.sensitiveFiles).toEqual(["src/app/api/bank-accounts/route.js"]);
    });

    it("causally sensitive negative fixture, read from the REAL pinned subject commit via git (not a reduced/synthetic stand-in): the real src/app/api/forge/scheduling/[projectId]/cost-rollup/route.js is GET-only and calls computeAndPersistCpm (an imported helper that performs a real schedule_blocks.update write the route's own text never names) — sensitive, mutationSignal, AND stateChangingSignal are all false, exactly ChatGPT's fixround3 re-re-review finding; checkDiscoveryCoverage wired against sensitiveFiles alone (the fix-round-3 wiring) lets the omission pass, wired against allRouteFiles (fix-round-4) it fails, and an explicit UNKNOWN row makes it pass again", () => {
      const COST_ROLLUP_FILE = "src/app/api/forge/scheduling/[projectId]/cost-rollup/route.js";
      const readTextAtSubject = (relFile) => readTextAtCommit({ cwd: REPO_ROOT, exec: defaultGitExec, commit: SUBJECT, relFile });
      const readBlobAtSubject = (relFile) => readBlobAtCommit({ cwd: REPO_ROOT, exec: defaultGitExec, commit: SUBJECT, relFile });
      const text = readTextAtSubject(COST_ROLLUP_FILE);
      // Prove this is really the pinned byte content, not a transcription —
      // the fix-round-4 evidence-fidelity correction's own standard applied
      // to this new fixture too.
      expect(readBlobAtSubject(COST_ROLLUP_FILE)).toBe("812aa9721e27618ba8cf7d0d8cbc648b3da1ec17");
      expect(text).toContain("computeAndPersistCpm");

      const api = { apiRoot: "src/app/api", listFiles: () => [COST_ROLLUP_FILE], readText: (f) => (f === COST_ROLLUP_FILE ? text : "") };
      const surface = discoverRouteSurface({ listFiles: api.listFiles, readText: api.readText, apiRoot: api.apiRoot });
      const file = surface.files.find((f) => f.file === COST_ROLLUP_FILE);
      expect(file.sensitive).toBe(false);
      expect(file.mutationSignal).toBe(false);
      expect(file.stateChangingSignal).toBe(false);
      expect(surface.unreviewedMutatingFiles).toEqual([]);

      // Broken-fixture half (fix-round-3 wiring): omission passes with no
      // error at all against either coverage rule.
      const omittedErrorsOld = [
        ...checkDiscoveryCoverage({ rows: [], discovered: surface.sensitiveFiles, allowed: surface.sensitiveFiles }),
        ...checkMutationCoverage({ rows: [], unreviewedMutatingFiles: surface.unreviewedMutatingFiles }),
      ];
      expect(omittedErrorsOld).toEqual([]);

      // Corrected (fix-round-4) wiring: omission fails closed...
      const omittedErrorsNew = checkDiscoveryCoverage({ rows: [], discovered: surface.allRouteFiles, allowed: surface.allRouteFiles });
      expect(omittedErrorsNew.some((e) => e.includes(COST_ROLLUP_FILE) && /unclassified addition/.test(e))).toBe(true);

      // ...and an explicit UNKNOWN disposition passes, same as any other row.
      const rows = [baseRow({ file: COST_ROLLUP_FILE, methods: ["GET"], mutatingMethods: [], classification: "UNKNOWN" })];
      const dispositionedErrors = checkDiscoveryCoverage({ rows, discovered: surface.allRouteFiles, allowed: surface.allRouteFiles });
      expect(dispositionedErrors).toEqual([]);
    });
  });
});

describe("lib/discoverRpc.mjs — directly-callable RPC discovery (row164 fix-round-2 P1, RPC half)", () => {
  function fakeMigrations(filesByPath, routesByPath = {}) {
    const migrationsRoot = "supabase/migrations";
    const all = { ...filesByPath, ...routesByPath };
    return {
      migrationsRoot,
      listFiles: (root) => Object.keys(all).filter((f) => f.startsWith(root)),
      readText: (file) => all[file],
      routeFiles: Object.keys(routesByPath),
    };
  }

  it("discoverSqlFunctions finds every CREATE FUNCTION and its GRANTed roles, using the LAST definition across migration history", () => {
    const m = fakeMigrations({
      "supabase/migrations/0001_create.sql": "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;",
      "supabase/migrations/0002_replace.sql": "CREATE OR REPLACE FUNCTION record_owner_disbursement(amount numeric, note text) RETURNS void AS $$ $$ LANGUAGE sql;",
    });
    const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
    const fn = fns.find((f) => f.name === "record_owner_disbursement");
    expect(fn.migrationFile).toBe("supabase/migrations/0002_replace.sql");
    expect(fn.grantedRoles).toEqual(["authenticated"]);
  });

  it("discoverRouteRpcCalls finds every .rpc(\"name\") target across route files", () => {
    const m = fakeMigrations({}, { "src/app/api/owner-movements/route.js": 'await db.rpc("record_owner_disbursement", {});' });
    const called = discoverRouteRpcCalls({ routeFiles: m.routeFiles, readText: m.readText });
    expect(called.has("record_owner_disbursement")).toBe(true);
  });

  it("discoverDirectRpcSurface requires disposition for a directly-callable, relevant RPC no route file ever calls (causally sensitive negative fixture)", () => {
    const m = fakeMigrations({
      "supabase/migrations/0001.sql":
        "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;",
    });
    const surface = discoverDirectRpcSurface({
      listFiles: m.listFiles,
      readText: m.readText,
      migrationsRoot: m.migrationsRoot,
      routeFiles: [],
      keywords: ["disburs"],
    });
    expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
  });

  it("row164 fix-round-3 P1 negative fixture: discoverDirectRpcSurface does NOT exclude an authenticated-granted money RPC just because a classified route also calls it (the route's classification never establishes the RPC's own authorization contract)", () => {
    const m = fakeMigrations(
      {
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;",
      },
      { "src/app/api/owner-movements/route.js": 'await db.rpc("record_owner_disbursement", {});' }
    );
    const surface = discoverDirectRpcSurface({
      listFiles: m.listFiles,
      readText: m.readText,
      migrationsRoot: m.migrationsRoot,
      routeFiles: m.routeFiles,
      keywords: ["disburs"],
    });
    // Broken-fixture half of this negative control: before the fix, this
    // exact scenario (omitted from rpc-registry.json) silently passed with
    // requiresDisposition === [] because the route call subtracted it.
    expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
    const fn = surface.requiresDisposition[0];
    expect(fn.calledByRoute).toBe(true);
    expect(fn.effectiveState.authenticated).toBe("granted");
    // checkRpcCoverage must still fail closed on this function when
    // rpc-registry.json omits it, exactly as if no route called it at all.
    const errors = checkRpcCoverage({ rpcRows: [], requiresDisposition: surface.requiresDisposition });
    expect(errors.some((e) => /unclassified directly-callable RPC.*record_owner_disbursement/.test(e))).toBe(true);
    // Corrected-fixture half: passes once classified, same as any other row.
    const rpcRows = [{ name: "record_owner_disbursement", classification: "UNKNOWN" }];
    expect(checkRpcCoverage({ rpcRows, requiresDisposition: surface.requiresDisposition })).toEqual([]);
  });

  describe("row164 fix-round-3 P1: conservative effective-reachability model (no naive GRANT-only exclusion)", () => {
    it("requires disposition for a relevant function with NO explicit grant/revoke naming anon/authenticated at all (ambient default-privilege state is unresolved, never excluded) — this is the broken-fixture half: the old GRANT-only model silently excluded this", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO service_role;",
      });
      const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
      expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
      expect(surface.requiresDisposition[0].effectiveState).toEqual({ anon: "unknown", authenticated: "unknown" });
    });

    it("requires disposition for a function with an explicit PUBLIC/default grant — PUBLIC-granted EXECUTE is available to every role, including anon and authenticated directly", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql": "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO public;",
      });
      const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
      expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
      expect(surface.requiresDisposition[0].effectiveState).toEqual({ anon: "granted", authenticated: "granted" });
    });

    it("confidently excludes a function from directlyCallableFunctions (informational only) when an explicit REVOKE names BOTH public and anon/authenticated with no later grant to either — but fix-round-4's bounded inclusion option still requires its own disposition regardless", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "REVOKE ALL ON FUNCTION record_owner_disbursement(numeric) FROM public, anon, authenticated, service_role;\n" +
          "GRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO service_role;",
      });
      const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
      // Informational diagnostic: both public and direct paths are
      // confidently revoked, so the fix-round-3 effectiveState-based filter
      // (kept as `directlyCallableFunctions`, no longer the gate) still
      // excludes it here.
      expect(surface.directlyCallableFunctions).toEqual([]);
      // Fix-round-4 bounded inclusion: requiresDisposition no longer excludes
      // ANY keyword-relevant function by privilege state — see module header
      // (a bare-name-keyed exclusion proof cannot soundly survive overload/
      // DROP-recreate identity changes, so this round drops the exclusion
      // rather than trying to make it signature/lifecycle-aware).
      expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
      expect(surface.requiresDisposition[0].effectiveState).toEqual({ anon: "revoked", authenticated: "revoked" });
    });

    it("a revoke naming only one of anon/authenticated leaves the other role's (unresolved or granted) state untouched — only revoking BOTH excludes the function", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "REVOKE ALL ON FUNCTION record_owner_disbursement(numeric) FROM public, anon, service_role;\n" +
          "GRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;",
      });
      const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
      expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
      expect(surface.requiresDisposition[0].effectiveState).toEqual({ anon: "revoked", authenticated: "granted" });
    });

    it("quoted and multi-role grant lists are parsed correctly (role list robustness)", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          'CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO "anon", "authenticated", service_role;',
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      const fn = fns.find((f) => f.name === "record_owner_disbursement");
      expect(fn.grantedRoles).toEqual(["anon", "authenticated", "service_role"]);
      expect(fn.effectiveState).toEqual({ anon: "granted", authenticated: "granted" });
    });

    it("the LAST explicit action naming a role wins, in true source order, regardless of grant/revoke statement order", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "GRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;\n" +
          "REVOKE ALL ON FUNCTION record_owner_disbursement(numeric) FROM anon, authenticated, public, service_role;",
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      const fn = fns.find((f) => f.name === "record_owner_disbursement");
      // Grant came first, revoke came after -> authenticated ends up revoked
      // (the opposite of the usual revoke-then-grant idiom in this codebase).
      expect(fn.effectiveState).toEqual({ anon: "revoked", authenticated: "revoked" });
    });

    it("parses the real dynamic foreach/format grammar this codebase uses (supabase/migrations/20261014060000_mfa_recovery_completion_fencing.sql's shape): revoke-from-public-anon-and-authenticated, grant-to-service_role-only across every signature in the array, confidently excludes all of them from directlyCallableFunctions (informational) but still requires disposition under fix-round-4's bounded inclusion", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION mfa_recovery_begin_completion(a uuid) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "CREATE FUNCTION mfa_recovery_finalize(a uuid) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "do $$\n" +
          "declare\n" +
          "  sig text;\n" +
          "begin\n" +
          "  foreach sig in array array[\n" +
          "    'public.mfa_recovery_begin_completion(uuid)',\n" +
          "    'public.mfa_recovery_finalize(uuid)'\n" +
          "  ] loop\n" +
          "    execute format('revoke all on function %s from public', sig);\n" +
          "    execute format('revoke all on function %s from anon', sig);\n" +
          "    execute format('revoke all on function %s from authenticated', sig);\n" +
          "    execute format('grant execute on function %s to service_role', sig);\n" +
          "  end loop;\n" +
          "end\n" +
          "$$;",
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      for (const name of ["mfa_recovery_begin_completion", "mfa_recovery_finalize"]) {
        const fn = fns.find((f) => f.name === name);
        expect(fn.effectiveState).toEqual({ anon: "revoked", authenticated: "revoked" });
        expect(fn.grantedRoles).toEqual(["service_role"]);
      }
      const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["mfa"] });
      expect(surface.directlyCallableFunctions).toEqual([]);
      expect(surface.requiresDisposition.map((f) => f.name).sort()).toEqual(["mfa_recovery_begin_completion", "mfa_recovery_finalize"]);
    });
  });

  it("excludes a directly-callable function whose name matches no discovery keyword (not relevant)", () => {
    const m = fakeMigrations({
      "supabase/migrations/0001.sql": "CREATE FUNCTION list_widgets() RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION list_widgets() TO authenticated;",
    });
    const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
    expect(surface.requiresDisposition).toEqual([]);
  });

  describe("row164 fix-round-4 P1 (2026-12-19 re-re-review): PUBLIC/direct-role conflation, bare-name lifecycle reuse, and the compact-syntax regex gap", () => {
    it("causally sensitive negative fixture: a GRANT TO public followed by a direct REVOKE FROM anon/authenticated must NOT read as revoked — PUBLIC-level EXECUTE access is untouched by a role-specific revoke (the exact record_owner_disbursement false-pass the re-review proved)", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "GRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO public;\n" +
          "REVOKE EXECUTE ON FUNCTION record_owner_disbursement(numeric) FROM anon, authenticated;",
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      const fn = fns.find((f) => f.name === "record_owner_disbursement");
      // Broken-fixture behavior (pre-fix-round-4): this exact scenario
      // produced effectiveState {anon:"revoked",authenticated:"revoked"} and
      // requiresDisposition=[] — a direct false pass. The PUBLIC grant was
      // projected into anon/authenticated's own state at grant time, then
      // silently overwritten by the later direct revoke, even though a
      // revoke naming only anon/authenticated never touches the function's
      // separate PUBLIC-level grant.
      expect(fn.effectiveState).toEqual({ anon: "granted", authenticated: "granted" });
      const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
      expect(surface.directlyCallableFunctions.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
      expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["record_owner_disbursement"]);
    });

    it("the reverse direction still holds: a REVOKE FROM public never erases an explicit direct GRANT to anon/authenticated", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "GRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;\n" +
          "REVOKE EXECUTE ON FUNCTION record_owner_disbursement(numeric) FROM public;",
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      const fn = fns.find((f) => f.name === "record_owner_disbursement");
      expect(fn.effectiveState).toEqual({ anon: "unknown", authenticated: "granted" });
    });

    it("causally sensitive negative fixture: an overload / DROP-and-recreate that changes a function's identity with no new explicit grant/revoke action reuses a stale revoke recorded against the earlier definition — bare-name keying cannot soundly exclude this, so fix-round-4's bounded inclusion still requires its own disposition", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION disburse_adjustment(a numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "GRANT EXECUTE ON FUNCTION disburse_adjustment(numeric) TO authenticated;\n" +
          "REVOKE ALL ON FUNCTION disburse_adjustment(numeric) FROM public, anon, authenticated;\n" +
          "DROP FUNCTION disburse_adjustment(numeric);\n" +
          // A distinct overload/signature, recreated with no new explicit
          // grant/revoke action naming IT — the tool has no way to know this
          // is a different identity than the dropped one above, because
          // history is keyed by bare name only.
          "CREATE FUNCTION disburse_adjustment(a numeric, note text) RETURNS void AS $$ $$ LANGUAGE sql;",
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      const fn = fns.find((f) => f.name === "disburse_adjustment");
      // The stale revoke is still what gets reported — this is the
      // unsoundness itself, documented here rather than hidden: the
      // informational effectiveState below is NOT a trustworthy claim about
      // the recreated disburse_adjustment(numeric, text)'s own privilege
      // state.
      expect(fn.effectiveState).toEqual({ anon: "revoked", authenticated: "revoked" });
      expect(fn.migrationFile).toBe("supabase/migrations/0001.sql");
      const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
      // directlyCallableFunctions (informational, privilege-state-filtered)
      // excludes it, same unsoundness as above — but requiresDisposition,
      // under the bounded inclusion option, does not depend on that filter
      // at all, so the recreated function still gets its own required row.
      expect(surface.directlyCallableFunctions).toEqual([]);
      expect(surface.requiresDisposition.map((f) => f.name)).toEqual(["disburse_adjustment"]);
    });

    it("causally sensitive negative fixture: this codebase's actual compact GRANT syntax (no whitespace before TO, e.g. '...)to authenticated;') is no longer missed by the static regex — a missed compact re-grant must not leave an old revoke trusted", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION bar_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "REVOKE EXECUTE ON FUNCTION bar_disbursement(numeric) FROM authenticated;\n" +
          // Real pinned-migration shape (see module header for the two cited
          // migrations): zero whitespace between the closing paren and TO.
          "GRANT EXECUTE ON FUNCTION bar_disbursement(numeric)to authenticated;",
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      const fn = fns.find((f) => f.name === "bar_disbursement");
      // Broken-fixture behavior (pre-fix-round-4): the compact GRANT was
      // invisible to the whitespace-requiring regex, so only the earlier
      // REVOKE was ever recorded and authenticated stayed "revoked" — a
      // missed re-grant leaving a stale revoke trusted as current.
      expect(fn.effectiveState.authenticated).toBe("granted");
    });

    it("causally sensitive negative fixture: this codebase's actual compact REVOKE syntax (no whitespace before FROM, e.g. '...)from authenticated;') is no longer missed by the static regex", () => {
      const m = fakeMigrations({
        "supabase/migrations/0001.sql":
          "CREATE FUNCTION baz_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\n" +
          "GRANT EXECUTE ON FUNCTION baz_disbursement(numeric) TO authenticated;\n" +
          "REVOKE EXECUTE ON FUNCTION baz_disbursement(numeric)from authenticated;",
      });
      const fns = discoverSqlFunctions({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot });
      const fn = fns.find((f) => f.name === "baz_disbursement");
      // Broken-fixture behavior (pre-fix-round-4): the compact REVOKE was
      // invisible to the regex, so the earlier GRANT stood unrevoked and
      // effectiveState.authenticated read "granted". Fixed behavior: the
      // direct revoke is now seen, moving authenticated's own direct state
      // to "revoked" — and since `public` was never mentioned at all here
      // (still "unknown", not confidently excluded either), the correctly
      // conservative combined result is "unknown" (no longer the wrongly
      // confident "granted"), per `combineRoleState`'s rule that a direct
      // revoke alone, with no information about the PUBLIC path, can prove
      // access is no longer confidently OPEN without yet proving it is
      // confidently CLOSED.
      expect(fn.effectiveState.authenticated).toBe("unknown");
    });
  });
});

describe("runCheck — end-to-end integration against a fully-faked git object store", () => {
  let tmp;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  // Only registry.json/capabilities.json are real files on disk — every
  // route-source read goes through the fake `exec`, proving the checker
  // never touches the live filesystem for subject-commit content.
  function buildFixtureRepo({ registryOverrides = {}, rows, rpcRows, capabilitiesOverrides = {} } = {}) {
    tmp = mkdtempSync(path.join(os.tmpdir(), "ssi-e2e-"));
    const toolRoot = path.join(tmp, "tools/security-surface-inventory");
    mkdirSync(toolRoot, { recursive: true });
    writeFileSync(
      path.join(toolRoot, "capabilities.json"),
      JSON.stringify({ capabilities: { "list-factors": { supported: true, dependency: "some-sdk", version: "1.0.0" } }, ...capabilitiesOverrides })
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
      pinnedAt: { head: "SUBJECT-HEAD", tree: "SUBJECT-TREE" },
      discoveryKeywords: ["bank"],
      apiRoot: "src/app/api",
      rows: defaultRows,
      ...registryOverrides,
    };
    writeFileSync(path.join(toolRoot, "registry.json"), JSON.stringify(registry));
    writeFileSync(path.join(toolRoot, "rpc-registry.json"), JSON.stringify({ schemaVersion: 1, rows: rpcRows ?? [] }));
    return tmp;
  }

  const ROUTE_SOURCE = "export async function POST() {}\n";

  function steadyExec(args) {
    const joined = args.join(" ");
    if (joined === "rev-parse HEAD") return "SUBJECT-HEAD";
    if (joined === "cat-file -e SUBJECT-HEAD^{commit}") return "";
    if (joined === "rev-parse SUBJECT-HEAD^{tree}") return "SUBJECT-TREE";
    if (args[0] === "ls-tree" && args[args.length - 1] === "src/app/api") return "src/app/api/bank-accounts/route.js\0";
    if (args[0] === "ls-tree" && args[args.length - 1] === "supabase/migrations") return "";
    if (joined === "show SUBJECT-HEAD:src/app/api/bank-accounts/route.js") return ROUTE_SOURCE;
    if (joined === "rev-parse SUBJECT-HEAD:src/app/api/bank-accounts/route.js") return "FIXED-BLOB";
    if (joined === "status --porcelain") return "";
    throw new Error(`unexpected git args in fixture: ${joined}`);
  }

  it("PASSES on a correctly-pinned, fully-cited, matching-discovery fixture", () => {
    const repoRoot = buildFixtureRepo();
    const receipt = runCheck({ repoRoot, exec: steadyExec });
    expect(receipt.pass).toBe(true);
    expect(receipt.errors).toEqual([]);
    expect(receipt.counts.UNPROVED).toBe(1);
    expect(receipt.subjectHead).toBe("SUBJECT-HEAD");
    expect(receipt.toolRevisionHead).toBe("SUBJECT-HEAD");
    expect(receipt.totalRouteFilesAtSubject).toBe(1);
  });

  it("reports a COVERED row as COVERED when its citations, capability, and guard scope are all intact", () => {
    const coveredSource = "export async function POST() {\n  await requireSecurityAssuranceFixture();\n}\n";
    const repoRoot = buildFixtureRepo({
      rows: [
        baseRow({
          opId: "BANK-ACCOUNTS-POST",
          file: "src/app/api/bank-accounts/route.js",
          fileBlob: "FIXED-BLOB",
          classification: "COVERED",
          stepUpEvidence: { symbol: "POST", note: "requireSecurityAssurance enforced", guardSymbol: "requireSecurityAssuranceFixture" },
          providerCapabilityDependency: { capabilityId: "list-factors", note: "uses supported factor listing" },
        }),
      ],
    });
    const exec = (args) => {
      const joined = args.join(" ");
      if (joined === "show SUBJECT-HEAD:src/app/api/bank-accounts/route.js") return coveredSource;
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(true);
    expect(receipt.counts.COVERED).toBe(1);
  });

  it("FAILS closed when a COVERED row's guard call is not actually inside the cited operation (the row164 fake-fixture bug)", () => {
    const fakeCoveredSource = "export async function POST() {}\n"; // empty — the exact bug row164's first round shipped.
    const repoRoot = buildFixtureRepo({
      rows: [
        baseRow({
          opId: "BANK-ACCOUNTS-POST",
          file: "src/app/api/bank-accounts/route.js",
          fileBlob: "FIXED-BLOB",
          classification: "COVERED",
          stepUpEvidence: { symbol: "POST", note: "requireSecurityAssurance enforced", guardSymbol: "requireSecurityAssuranceFixture" },
          providerCapabilityDependency: { capabilityId: "list-factors", note: "uses supported factor listing" },
        }),
      ],
    });
    const exec = (args) => {
      const joined = args.join(" ");
      if (joined === "show SUBJECT-HEAD:src/app/api/bank-accounts/route.js") return fakeCoveredSource;
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /does not appear within operation "POST"/.test(e))).toBe(true);
  });

  it("FAILS closed when the registry's pin is internally inconsistent (tree doesn't match its own head)", () => {
    const repoRoot = buildFixtureRepo({ registryOverrides: { pinnedAt: { head: "SUBJECT-HEAD", tree: "WRONG-TREE" } } });
    const receipt = runCheck({ repoRoot, exec: steadyExec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /inconsistent pin/.test(e))).toBe(true);
  });

  it("FAILS closed when the subject commit is not readable at all", () => {
    const repoRoot = buildFixtureRepo({ registryOverrides: { pinnedAt: { head: "GHOST-SHA", tree: "SUBJECT-TREE" } } });
    const exec = (args) => {
      if (args.join(" ") === "cat-file -e GHOST-SHA^{commit}") throw new Error("fatal: Not a valid object name");
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /unreadable subject commit/.test(e))).toBe(true);
  });

  it("FAILS closed on a dirty working tree even when the subject pin itself is fine", () => {
    const repoRoot = buildFixtureRepo();
    const exec = (args) => (args.join(" ") === "status --porcelain" ? " M some/file.js\n" : steadyExec(args));
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /dirty working tree/.test(e))).toBe(true);
  });

  it("PASSES when the tool/delivery HEAD is a clean descendant of the subject with zero drift on relevant paths (fix-round shape: tool-only commit on top of an unmoved subject)", () => {
    const repoRoot = buildFixtureRepo();
    const exec = (args) => {
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return "TOOL-REVISION-HEAD"; // descendant of the pinned subject.
      if (joined === "diff --name-only -z SUBJECT-HEAD TOOL-REVISION-HEAD -- src/app/api supabase/migrations") return "";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(true);
    expect(receipt.subjectHead).toBe("SUBJECT-HEAD");
    expect(receipt.toolRevisionHead).toBe("TOOL-REVISION-HEAD");
  });

  it("FAILS closed when the tool/delivery HEAD has drifted from the subject on a relevant path", () => {
    const repoRoot = buildFixtureRepo();
    const exec = (args) => {
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") return "TOOL-REVISION-HEAD";
      if (joined === "diff --name-only -z SUBJECT-HEAD TOOL-REVISION-HEAD -- src/app/api supabase/migrations") return "src/app/api/bank-accounts/route.js\0";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /current-mode drift/.test(e))).toBe(true);
  });

  it("FAILS closed when discovery finds an unclassified sensitive route (unclassified addition)", () => {
    const repoRoot = buildFixtureRepo();
    const exec = (args) => {
      if (args[0] === "ls-tree") return "src/app/api/bank-accounts/route.js\0src/app/api/bank-transfers/route.js\0";
      if (args.join(" ") === "show SUBJECT-HEAD:src/app/api/bank-transfers/route.js") return "export async function POST() {}\n";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /unclassified addition.*bank-transfers/.test(e))).toBe(true);
  });

  it("FAILS closed when a sensitive file's exported method is missing an operation-level citation", () => {
    const repoRoot = buildFixtureRepo();
    const exec = (args) => {
      const joined = args.join(" ");
      if (joined === "show SUBJECT-HEAD:src/app/api/bank-accounts/route.js") return "export async function GET() {}\nexport async function POST() {}\n";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /exported HTTP method "GET" is not cited/.test(e))).toBe(true);
  });

  it("FAILS closed on concurrent tool/delivery HEAD movement during the run", () => {
    const repoRoot = buildFixtureRepo();
    let call = 0;
    const movingExec = (args) => {
      const joined = args.join(" ");
      if (joined === "rev-parse HEAD") {
        call += 1;
        return call === 1 ? "SUBJECT-HEAD" : "MOVED-HEAD";
      }
      if (joined === "diff --name-only -z SUBJECT-HEAD MOVED-HEAD -- src/app/api supabase/migrations") return "";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec: movingExec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /concurrent movement/.test(e))).toBe(true);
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

  it("FAILS closed on a neutral-path, neutral-operation/call/table-name route that performs a repository write with no registry row (row164 fix-round-2 causally sensitive negative fixture)", () => {
    const repoRoot = buildFixtureRepo();
    const widgetSource = 'export async function POST() {\n  await db.from("widgets").insert({ name: "x" });\n}\n';
    const exec = (args) => {
      if (args[0] === "ls-tree" && args[args.length - 1] === "src/app/api") {
        return "src/app/api/bank-accounts/route.js\0src/app/api/widgets/route.js\0";
      }
      if (args.join(" ") === "show SUBJECT-HEAD:src/app/api/widgets/route.js") return widgetSource;
      if (args.join(" ") === "rev-parse SUBJECT-HEAD:src/app/api/widgets/route.js") return "WIDGETS-BLOB";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /unreviewed mutation outside keyword scope.*widgets/.test(e))).toBe(true);
  });

  it("PASSES once the neutral-but-mutating route has a registry row, even classified UNKNOWN (corrected fixture)", () => {
    const widgetSource = 'export async function POST() {\n  await db.from("widgets").insert({ name: "x" });\n}\n';
    const repoRoot = buildFixtureRepo({
      rows: [
        baseRow({ opId: "BANK-ACCOUNTS-POST", file: "src/app/api/bank-accounts/route.js", fileBlob: "FIXED-BLOB" }),
        baseRow({
          opId: "WIDGETS-POST-PENDING-REVIEW",
          file: "src/app/api/widgets/route.js",
          fileBlob: "WIDGETS-BLOB",
          classification: "UNKNOWN",
          classificationReason: "not yet examined",
        }),
      ],
    });
    const exec = (args) => {
      if (args[0] === "ls-tree" && args[args.length - 1] === "src/app/api") {
        return "src/app/api/bank-accounts/route.js\0src/app/api/widgets/route.js\0";
      }
      if (args.join(" ") === "show SUBJECT-HEAD:src/app/api/widgets/route.js") return widgetSource;
      if (args.join(" ") === "rev-parse SUBJECT-HEAD:src/app/api/widgets/route.js") return "WIDGETS-BLOB";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(true);
  });

  it("FAILS closed on a directly-callable, money-relevant RPC no route file calls, omitted from rpc-registry.json (row164 fix-round-2 causally sensitive negative fixture)", () => {
    const repoRoot = buildFixtureRepo({ registryOverrides: { discoveryKeywords: ["bank", "disburs"] } });
    const migrationSource =
      "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;\n";
    const exec = (args) => {
      if (args[0] === "ls-tree" && args[args.length - 1] === "supabase/migrations") {
        return "supabase/migrations/0001_disbursement.sql\0";
      }
      if (args.join(" ") === "show SUBJECT-HEAD:supabase/migrations/0001_disbursement.sql") return migrationSource;
      if (args.join(" ") === "rev-parse SUBJECT-HEAD:supabase/migrations/0001_disbursement.sql") return "MIGRATION-BLOB";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec: (a) => exec(a) });
    expect(receipt.pass).toBe(false);
    expect(receipt.errors.some((e) => /unclassified directly-callable RPC.*record_owner_disbursement/.test(e))).toBe(true);
  });

  it("PASSES once the directly-callable RPC has an rpc-registry.json row, even classified UNKNOWN (corrected fixture)", () => {
    const migrationSource =
      "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO authenticated;\n";
    const repoRoot = buildFixtureRepo({
      registryOverrides: { discoveryKeywords: ["bank", "disburs"] },
      rpcRows: [
        {
          rpcId: "RPC-RECORD-OWNER-DISBURSEMENT",
          name: "record_owner_disbursement",
          migrationFile: "supabase/migrations/0001_disbursement.sql",
          migrationFileBlob: "MIGRATION-BLOB",
          grantedRoles: ["authenticated"],
          classification: "UNKNOWN",
          classificationReason: "not yet examined",
        },
      ],
    });
    const exec = (args) => {
      if (args[0] === "ls-tree" && args[args.length - 1] === "supabase/migrations") {
        return "supabase/migrations/0001_disbursement.sql\0";
      }
      if (args.join(" ") === "show SUBJECT-HEAD:supabase/migrations/0001_disbursement.sql") return migrationSource;
      if (args.join(" ") === "rev-parse SUBJECT-HEAD:supabase/migrations/0001_disbursement.sql") return "MIGRATION-BLOB";
      return steadyExec(args);
    };
    const receipt = runCheck({ repoRoot, exec });
    expect(receipt.pass).toBe(true);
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
