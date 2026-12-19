// Deterministic discovery of the money-adjacent API route surface.
//
// This is the ONLY place the keyword list and walk order live — both the
// registry author (scripts/buildRegistry, run by hand when the tree changes)
// and the checker (check.mjs) import this module, so they can never drift
// against each other. Discovery never reads git state and never follows
// symlinks outside apiRoot; it only lists `route.js`/`route.ts` files.
import { readdirSync } from "node:fs";
import path from "node:path";

export const DISCOVERY_KEYWORDS = Object.freeze([
  "bank", "payout", "autopay", "refund", "payment", "vendor", "invoice", "charge", "ach",
  "stripe", "plaid", "reissue", "wire", "transfer", "billing", "withdraw", "deposit",
  "disburs", "mfa", "passkey", "webauthn", "session", "revoke", "factor", "reconcile",
  "financing", "1099", "payee", "ledger", "escrow", "fee",
]);

function toPosix(p) {
  return p.split(path.sep).join("/");
}

/** Depth-first walk collecting every `route.js`/`route.ts` under `apiRoot`. Skips node_modules. */
export function walkRouteFiles(apiRoot) {
  const results = [];
  const stack = [apiRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // Sort for determinism: readdirSync order is platform-dependent.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (/^route\.(js|ts)$/.test(entry.name)) results.push(full);
    }
  }
  return results;
}

/**
 * Returns the sorted list of repo-relative, posix-separated route file paths
 * whose path contains one of `keywords` (case-insensitive substring match).
 */
export function discoverMoneyAdjacentRoutes({ repoRoot, apiRoot, keywords = DISCOVERY_KEYWORDS }) {
  const resolvedApiRoot = apiRoot ?? path.join(repoRoot, "src/app/api");
  const all = walkRouteFiles(resolvedApiRoot);
  const rel = all.map((f) => toPosix(path.relative(repoRoot, f)));
  const candidates = rel.filter((r) => {
    const lower = r.toLowerCase();
    return keywords.some((k) => lower.includes(k));
  });
  return candidates.sort();
}
