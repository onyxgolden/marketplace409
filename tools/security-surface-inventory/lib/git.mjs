// Thin, injectable wrapper around the git state this tool reads. Every
// caller passes its own `exec` in tests so the checker's fail-closed rules
// (stale pin, drifted subject, concurrent movement) can be proven without
// touching real git.
//
// Two distinct commits matter to this tool and must never be confused:
//   - the SUBJECT commit (`registry.pinnedAt.head`) — the immutable commit
//     whose route/auth source was actually read and classified. Discovery
//     and citation checks read bytes from THIS commit's git objects, never
//     from the live working tree, so they are correct regardless of what is
//     currently checked out.
//   - the TOOL/delivery commit (live `HEAD` at run time) — the commit that
//     is running the checker itself. It may equal the subject commit, or be
//     a descendant of it (e.g. a fix round that only touches
//     tools/security-surface-inventory/ and re-runs against the same,
//     unmoved subject). `checkCurrentCheckoutConsistency` in lib/validate.mjs
//     is what proves the two have not drifted apart on the paths that matter.
import { execFileSync } from "node:child_process";

/** Default git executor — shells out for real. Tests inject a fake instead. */
export function defaultGitExec(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** Current (live) HEAD commit SHA — the tool/delivery commit, NOT the pinned subject. */
export function readHead({ cwd, exec = defaultGitExec }) {
  return exec(["rev-parse", "HEAD"], cwd);
}

/** Tree SHA of `commit` (`<commit>^{tree}`). Used to verify a pin's internal self-consistency. */
export function readTreeAt({ cwd, exec = defaultGitExec, commit }) {
  return exec(["rev-parse", `${commit}^{tree}`], cwd);
}

/**
 * True when `commit` is a real, readable commit object in this repo.
 * Never throws — a missing/garbled subject pin is reported by the caller as
 * a fail-closed error, not an uncaught exception.
 */
export function commitExists({ cwd, exec = defaultGitExec, commit }) {
  if (typeof commit !== "string" || commit.trim() === "") return false;
  try {
    exec(["cat-file", "-e", `${commit}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/** Blob SHA of `relFile` as it exists in `commit` (`git rev-parse <commit>:path`). Throws if absent. */
export function readBlobAtCommit({ cwd, exec = defaultGitExec, commit, relFile }) {
  return exec(["rev-parse", `${commit}:${relFile}`], cwd);
}

/** Full text content of `relFile` as it exists in `commit` (`git show <commit>:path`). Throws if absent. */
export function readTextAtCommit({ cwd, exec = defaultGitExec, commit, relFile }) {
  return exec(["show", `${commit}:${relFile}`], cwd);
}

/**
 * Every file path under `root` (posix, repo-relative) as recorded in
 * `commit`'s tree — `git ls-tree`, so this reflects exactly what is
 * COMMITTED at that SHA, independent of the live working tree's state
 * (dirty edits, untracked files, deletions-on-disk can never change this
 * list). Throws on an unreadable commit/root instead of returning a partial
 * list — incomplete discovery must fail closed, never silently skip.
 */
export function listFilesAtCommit({ cwd, exec = defaultGitExec, commit, root }) {
  const out = exec(["ls-tree", "-r", "--name-only", "-z", commit, "--", root], cwd);
  return out
    .split("\0")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** `git status --porcelain` — empty string means a clean working tree. */
export function workingTreeStatus({ cwd, exec = defaultGitExec }) {
  return exec(["status", "--porcelain"], cwd);
}

/**
 * Repo-relative paths that differ between `fromCommit` and `toCommit`,
 * restricted to `paths` (an explicit allowlist — never a bare `git diff`
 * over the whole repo, so an unrelated change elsewhere can never be
 * mistaken for subject-source drift). Empty array means no drift.
 */
export function diffPaths({ cwd, exec = defaultGitExec, fromCommit, toCommit, paths }) {
  if (!paths || paths.length === 0) return [];
  const out = exec(["diff", "--name-only", "-z", fromCommit, toCommit, "--", ...paths], cwd);
  return out
    .split("\0")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
