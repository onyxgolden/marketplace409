// Thin, injectable wrapper around the git state this tool pins to. Every
// caller passes its own `exec` in tests so the checker's fail-closed rules
// (stale pin, concurrent movement) can be proven without touching real git.
import { execFileSync } from "node:child_process";

/** Default git executor — shells out for real. Tests inject a fake instead. */
export function defaultGitExec(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Current HEAD commit SHA. */
export function readHead({ cwd, exec = defaultGitExec }) {
  return exec(["rev-parse", "HEAD"], cwd);
}

/** Current HEAD tree SHA (`HEAD^{tree}`). */
export function readTree({ cwd, exec = defaultGitExec }) {
  return exec(["rev-parse", "HEAD^{tree}"], cwd);
}

/** Blob SHA of `relFile` as committed at HEAD (`git rev-parse HEAD:path`). Throws if absent. */
export function readBlobAtHead({ cwd, relFile, exec = defaultGitExec }) {
  return exec(["rev-parse", `HEAD:${relFile}`], cwd);
}
