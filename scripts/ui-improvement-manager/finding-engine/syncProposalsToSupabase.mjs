#!/usr/bin/env node
// Sync the local findings manifest into Supabase so the UI Improvement
// Manager panel works on Jason's phone (Dec 29, 2026). Owner-invoked
// only, same as the FB-UI-1/FB-UI-2 CLIs. Usage:
//
//   node scripts/ui-improvement-manager/finding-engine/syncProposalsToSupabase.mjs \
//     [--evidence-dir ui-improvement-manager/evidence/latest]
//
// Reads findings-manifest.json from the evidence dir, validates it with
// the same fail-closed contract the local store uses, then calls the
// forge_ui_proposals_sync RPC with a service-role client (the
// established CLI pattern -- see
// scripts/engineering-brain/persistence/syncManifestToSupabase.mjs).
// Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in
// the environment; the key is never read from a file or argument.
//
// The RPC preserves each existing row's status only when the synced
// content is identical (same content revision, fix980), so re-running
// this after a fresh finding-engine pass refreshes finding payloads
// without resetting review decisions made in the panel -- but a sync
// that changes a finding's content resets its decision to 'new', so
// no approval ever carries onto content the reviewer did not see. A finding the server
// has never seen always starts as 'new' (fix979): a status recorded
// only in the local manifest is never imported as a review decision
// -- decisions are made in the panel, by a programmer, or not at all. This CLI never edits
// an application file, never touches Git, and cannot commit, push,
// open a PR, merge, deploy, or migrate.

import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { readProposals } from "./proposalStore.mjs";

export const DEFAULT_EVIDENCE_DIR = path.join(
  "ui-improvement-manager", "evidence", "latest",
);

export function parseArgs(argv) {
  const args = { evidenceDir: DEFAULT_EVIDENCE_DIR };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--evidence-dir") args.evidenceDir = argv[++i];
    else throw new Error(`Unknown argument "${argv[i]}" -- usage: syncProposalsToSupabase.mjs [--evidence-dir <dir>]`);
  }
  if (!args.evidenceDir) {
    throw new Error("Usage: syncProposalsToSupabase.mjs [--evidence-dir <dir>]");
  }
  return args;
}

export function createSupabaseServiceClient({
  url = process.env.NEXT_PUBLIC_SUPABASE_URL,
  serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
} = {}) {
  if (!url || !serviceRoleKey) {
    throw new Error("Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// `supabaseClient` and `readManifest` are injectable so tests exercise
// argument parsing, validation, and the RPC contract without a network.
export async function syncProposals({
  evidenceDir = DEFAULT_EVIDENCE_DIR,
  supabaseClient,
  readManifest = readProposals,
} = {}) {
  const manifest = readManifest(evidenceDir);
  const client = supabaseClient ?? createSupabaseServiceClient();
  const { data, error } = await client.rpc("forge_ui_proposals_sync", {
    p_manifest: manifest,
  });
  if (error) {
    throw new Error(`forge_ui_proposals_sync failed: ${error.message}`);
  }
  return { synced: data, findings: manifest.findings.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  Promise.resolve()
    .then(() => syncProposals(parseArgs(process.argv.slice(2))))
    .then(({ synced }) => {
      console.log(`Synced ${synced} UI improvement proposal(s) to Supabase.`);
    })
    .catch((error) => {
      console.error(`Proposal sync failed closed: ${error.name}: ${error.message}`);
      process.exitCode = 1;
    });
}
