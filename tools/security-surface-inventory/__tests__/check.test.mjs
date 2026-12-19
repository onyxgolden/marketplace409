// Fixture-fidelity tests for the security-surface-inventory checker: every
// fail-closed rule is first proven to fail on a deliberately broken fixture,
// then proven to pass on the corresponding corrected fixture. A rule this
// suite doesn't break-then-fix isn't trusted.
import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  discoverMoneyAdjacentRoutes,
  discoverRouteSurface,
  extractExportedMethods,
  extractOperationDiscriminants,
  hasMutationSignal,
  sliceOperationRegion,
} from "../lib/discover.mjs";
import { discoverSqlFunctions, discoverRouteRpcCalls, discoverDirectRpcSurface } from "../lib/discoverRpc.mjs";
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

  it("discoverDirectRpcSurface excludes an RPC a discovered route file already calls (already surfaced by the existing token-match mechanism)", () => {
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
    expect(surface.requiresDisposition).toEqual([]);
  });

  it("excludes a relevant function with no EXECUTE grant to anon/authenticated (not directly callable by any client)", () => {
    const m = fakeMigrations({
      "supabase/migrations/0001.sql": "CREATE FUNCTION record_owner_disbursement(amount numeric) RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION record_owner_disbursement(numeric) TO service_role;",
    });
    const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
    expect(surface.requiresDisposition).toEqual([]);
  });

  it("excludes a directly-callable function whose name matches no discovery keyword (not relevant)", () => {
    const m = fakeMigrations({
      "supabase/migrations/0001.sql": "CREATE FUNCTION list_widgets() RETURNS void AS $$ $$ LANGUAGE sql;\nGRANT EXECUTE ON FUNCTION list_widgets() TO authenticated;",
    });
    const surface = discoverDirectRpcSurface({ listFiles: m.listFiles, readText: m.readText, migrationsRoot: m.migrationsRoot, routeFiles: [], keywords: ["disburs"] });
    expect(surface.requiresDisposition).toEqual([]);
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
