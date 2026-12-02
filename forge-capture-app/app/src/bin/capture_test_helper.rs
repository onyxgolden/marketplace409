//! Test-controllable helper child for the owned-process W01–W10
//! battery (`forge-capture-app/app/tests/owned_process_windows.rs`).
//!
//! The helper is deliberately dumb: it prints log lines, optionally
//! writes heartbeat/probe files, prints at most one `RESULT::`
//! frame, and exits. It never touches a model, a voice, or real
//! audio. Every mode is driven by argv, so the harness can stage
//! each Windows failure mode deterministically.
//!
//! Argv: `capture_test_helper <attempt_id> <mode> [args...]`
//! RESULT frames use the frozen format
//! `RESULT::<attempt_id>::<json>`.
//!
//! Identity (FR9): the FR3 rule requires a RESULT frame to claim
//! every identity field the expected output claims. Lifecycle
//! modes print their RESULT ok frame through `result_ok`, which
//! binds identity from the environment when the harness provides
//! it — `HELPER_OUTPUT_PATH`, `HELPER_SHA256`,
//! `HELPER_PRESENTER_ID`, `HELPER_KIND` (per-launch LaunchSpec
//! env, never process-global). Unset means no identity fields,
//! exactly as before. `result-identity` instead takes the
//! identity from its argv.
//!
//! Modes:
//!   sleep <ms>                      sleep, then RESULT ok, exit 0
//!   sleep-heartbeat <file> <ms>     heartbeat while sleeping, then RESULT ok
//!   spawn-child <mode...>           spawn a grandchild (self), wait for it, RESULT ok
//!   spawn-detached <file>           spawn a heartbeat grandchild, RESULT ok, exit at once
//!   publish-then-sleep <file> <ms>  create <file>, sleep, RESULT ok
//!   no-result                       exit 0 without a RESULT frame
//!   two-results                     print two RESULT frames, exit 0
//!   bad-result                      print a malformed RESULT frame, exit 0
//!   fail-result <reason>            print RESULT failed, exit 1
//!   huge-stdout                     print >1 MiB of logs, then RESULT ok, exit 0
//!   never-exit                      sleep forever (harness must terminate)
//!   heartbeat <file> <ms>           write timestamps to <file> until killed
//!   probe <outfile>                 write stdin/env observations, RESULT ok, exit 0
//!   many-results                    print 20 RESULT ok frames, exit 0 (sentinel overflow)
//!   oversized-result                print one RESULT line >64 KiB, exit 0
//!   truncated-result-after-cap      print >1 MiB logs, then an unterminated RESULT line
//!   nonzero-ok                      print RESULT ok, exit 3
//!   result-identity <path> <sha> <presenter> [status]
//!                                   print RESULT ok with identity fields, exit 0

use std::io::Write;
use std::path::PathBuf;
use std::process::{exit, Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn log(line: &str) {
    println!("{line}");
    let _ = std::io::stdout().flush();
}

/// Identity fields the harness may bind into RESULT frames
/// (FR9). The FR3 rule requires a RESULT frame to claim every
/// identity field the expected output claims, so a lifecycle-mode
/// child (sleep, probe, ...) that exits ok must print the
/// identity its attempt was launched with — the harness passes
/// it per-launch via these environment variables (LaunchSpec
/// env, never process-global). When unset, the frame carries no
/// identity fields, exactly as before.
fn identity_fields_from_env() -> Vec<(&'static str, String)> {
    let mut fields = Vec::new();
    for (key, env) in [
        ("output_path", "HELPER_OUTPUT_PATH"),
        ("sha256", "HELPER_SHA256"),
        ("presenter_id", "HELPER_PRESENTER_ID"),
        ("kind", "HELPER_KIND"),
    ] {
        if let Ok(value) = std::env::var(env) {
            if !value.is_empty() {
                fields.push((key, value));
            }
        }
    }
    fields
}

/// Build one RESULT line. The JSON is built with serde_json,
/// never by string interpolation: a Windows path contains
/// backslashes, and raw interpolation emits invalid JSON (`\U`
/// is not an escape) — the old `result-identity` format could
/// not even parse on real Windows (FR9).
fn result_line(attempt_id: &str, status: &str, identity: &[(&str, String)]) -> String {
    let mut frame = serde_json::json!({"status": status, "job_id": "helper-job"});
    for (key, value) in identity {
        frame[key] = serde_json::Value::String(value.clone());
    }
    format!("RESULT::{attempt_id}::{frame}")
}

fn result_ok(attempt_id: &str) {
    let identity = identity_fields_from_env();
    println!("{}", result_line(attempt_id, "ok", &identity));
    let _ = std::io::stdout().flush();
}

fn heartbeat_loop(file: &PathBuf, interval_ms: u64) -> ! {
    loop {
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(file)
        {
            let _ = writeln!(f, "{}", now_ms());
        }
        std::thread::sleep(Duration::from_millis(interval_ms));
    }
}

fn self_exe() -> PathBuf {
    std::env::current_exe().expect("helper must know its own path")
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let attempt_id = args
        .first()
        .cloned()
        .unwrap_or_else(|| "att-unknown".to_string());
    let mode = args.get(1).cloned().unwrap_or_else(|| "sleep".to_string());
    let rest: Vec<String> = args.iter().skip(2).cloned().collect();
    match mode.as_str() {
        "sleep" => {
            let ms: u64 = rest.first().and_then(|s| s.parse().ok()).unwrap_or(100);
            log("helper: sleeping");
            std::thread::sleep(Duration::from_millis(ms));
            result_ok(&attempt_id);
        }
        "sleep-heartbeat" => {
            let file = PathBuf::from(rest.first().cloned().unwrap_or_default());
            let ms: u64 = rest.get(1).and_then(|s| s.parse().ok()).unwrap_or(60_000);
            let file2 = file.clone();
            std::thread::spawn(move || heartbeat_loop(&file2, 100));
            log("helper: sleeping with heartbeat");
            std::thread::sleep(Duration::from_millis(ms));
            result_ok(&attempt_id);
        }
        "spawn-child" => {
            // Grandchild argv keeps the same convention:
            // <attempt_id> <mode> [args...].
            log("helper: spawning grandchild");
            let mut cmd_args: Vec<String> = vec![attempt_id.clone()];
            cmd_args.extend(rest.iter().cloned());
            let mut child = Command::new(self_exe())
                .args(&cmd_args)
                .stdin(Stdio::null())
                .spawn()
                .expect("spawn grandchild");
            let status = child.wait().expect("wait grandchild");
            log(&format!("helper: grandchild exited {status}"));
            result_ok(&attempt_id);
        }
        "spawn-detached" => {
            let file = PathBuf::from(rest.first().cloned().unwrap_or_default());
            log("helper: spawning detached heartbeat grandchild");
            let _child = Command::new(self_exe())
                .arg(&attempt_id)
                .arg("heartbeat")
                .arg(file.to_string_lossy().into_owned())
                .arg("100")
                .stdin(Stdio::null())
                .spawn()
                .expect("spawn detached grandchild");
            // Exit at once: the grandchild outlives the direct child.
            result_ok(&attempt_id);
        }
        "publish-then-sleep" => {
            let file = PathBuf::from(rest.first().cloned().unwrap_or_default());
            let ms: u64 = rest.get(1).and_then(|s| s.parse().ok()).unwrap_or(60_000);
            std::fs::write(&file, b"published-bytes").expect("write published file");
            log("helper: published, now sleeping");
            std::thread::sleep(Duration::from_millis(ms));
            result_ok(&attempt_id);
        }
        "no-result" => {
            log("helper: exiting without a RESULT frame");
        }
        "two-results" => {
            result_ok(&attempt_id);
            result_ok(&attempt_id);
        }
        "bad-result" => {
            println!("RESULT::{attempt_id}::{{not json");
            let _ = std::io::stdout().flush();
        }
        "fail-result" => {
            let reason = rest
                .first()
                .cloned()
                .unwrap_or_else(|| "synthetic failure".to_string());
            println!("RESULT::{attempt_id}::{{\"status\":\"failed\",\"reason\":\"{reason}\"}}");
            let _ = std::io::stdout().flush();
            exit(1);
        }
        "huge-stdout" => {
            for i in 0..40_000 {
                println!("helper log line {i} padding padding padding padding");
            }
            let _ = std::io::stdout().flush();
            result_ok(&attempt_id);
        }
        "never-exit" => {
            log("helper: never exiting");
            loop {
                std::thread::sleep(Duration::from_secs(3600));
            }
        }
        "heartbeat" => {
            let file = PathBuf::from(rest.first().cloned().unwrap_or_default());
            let interval: u64 = rest.get(1).and_then(|s| s.parse().ok()).unwrap_or(100);
            heartbeat_loop(&file, interval);
        }
        "probe" => {
            let outfile = PathBuf::from(rest.first().cloned().unwrap_or_default());
            // stdin: the harness launches with a null stdin, so a
            // read must fail immediately (or hit EOF at once).
            let mut stdin_buf = String::new();
            let stdin_read = match std::io::stdin().read_line(&mut stdin_buf) {
                Ok(0) => "eof".to_string(),
                Ok(_) => "data".to_string(),
                Err(e) => format!("error:{e}"),
            };
            let env_foo =
                std::env::var("HELPER_PROBE_FOO").unwrap_or_else(|_| "<unset>".to_string());
            let content = format!("stdin_read={stdin_read}\nenv_HELPER_PROBE_FOO={env_foo}\n");
            let _ = std::fs::write(&outfile, content);
            result_ok(&attempt_id);
        }
        "many-results" => {
            // More RESULT lines than the retained sentinel channel
            // holds (16): the drain must flag sentinel overflow.
            for _ in 0..20 {
                result_ok(&attempt_id);
            }
        }
        "oversized-result" => {
            // One RESULT line far past the 64 KiB sentinel buffer:
            // the drain must flag it oversized, never silently
            // split it into a false line start.
            let pad = "x".repeat(70_000);
            println!(
                "RESULT::{attempt_id}::{{\"status\":\"ok\",\"job_id\":\"helper-job\",\"pad\":\"{pad}\"}}"
            );
            let _ = std::io::stdout().flush();
        }
        "truncated-result-after-cap" => {
            // Flood past the 1 MiB general log cap, then emit an
            // unterminated RESULT line: the drain must flag the
            // truncated sentinel instead of silently dropping it.
            for i in 0..30_000 {
                println!("helper log line {i} padding padding padding padding");
            }
            let _ = std::io::stdout().flush();
            print!("RESULT::{attempt_id}::{{\"status\":\"ok\",\"job_id\":\"helper-job\"}}");
            let _ = std::io::stdout().flush();
        }
        "nonzero-ok" => {
            result_ok(&attempt_id);
            exit(3);
        }
        "result-identity" => {
            // RESULT ok carrying the identity fields the reconciler
            // binds: output_path / sha256 / presenter_id / kind.
            // Built with serde_json (see `result_line`): a raw
            // interpolation of a Windows path is invalid JSON.
            let path = rest.first().cloned().unwrap_or_default();
            let sha = rest.get(1).cloned().unwrap_or_default();
            let presenter = rest.get(2).cloned().unwrap_or_default();
            let status = rest.get(3).cloned().unwrap_or_else(|| "ok".to_string());
            let identity = [
                ("output_path", path),
                ("sha256", sha),
                ("presenter_id", presenter),
                ("kind", "pptx_step".to_string()),
            ];
            println!("{}", result_line(&attempt_id, &status, &identity));
            let _ = std::io::stdout().flush();
        }
        other => {
            eprintln!("helper: unknown mode {other}");
            exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // FR9: a Windows path must survive RESULT-frame construction —
    // the old raw-interpolation format emitted invalid JSON
    // (`\U` is not an escape) so the frame never parsed and the
    // strict identity check never even ran.
    #[test]
    fn result_line_escapes_windows_paths() {
        let path = r"C:\Users\jason\AppData\Local\Temp\owned-process-fr2-frame-1-2.bin".to_string();
        let line = result_line(
            "att-x",
            "ok",
            &[
                ("output_path", path.clone()),
                ("sha256", "sha-aaa".to_string()),
                ("presenter_id", "tyler".to_string()),
                ("kind", "pptx_step".to_string()),
            ],
        );
        let json = line
            .strip_prefix("RESULT::att-x::")
            .expect("frozen RESULT prefix");
        let parsed: serde_json::Value = serde_json::from_str(json).expect("the frame must parse");
        assert_eq!(parsed["output_path"].as_str(), Some(path.as_str()));
        assert_eq!(parsed["sha256"].as_str(), Some("sha-aaa"));
        assert_eq!(parsed["presenter_id"].as_str(), Some("tyler"));
        assert_eq!(parsed["kind"].as_str(), Some("pptx_step"));
    }

    // FR9: without identity the frame is exactly the old shape —
    // status + job_id only, no identity keys.
    #[test]
    fn result_line_without_identity_has_no_identity_keys() {
        let line = result_line("att-x", "ok", &[]);
        let json = line
            .strip_prefix("RESULT::att-x::")
            .expect("frozen RESULT prefix");
        let parsed: serde_json::Value = serde_json::from_str(json).expect("the frame must parse");
        assert_eq!(parsed["status"].as_str(), Some("ok"));
        assert_eq!(parsed["job_id"].as_str(), Some("helper-job"));
        assert!(parsed.get("output_path").is_none());
        assert!(parsed.get("sha256").is_none());
        assert!(parsed.get("presenter_id").is_none());
        assert!(parsed.get("kind").is_none());
    }

    // FR9: a frame carrying every field the expected output claims
    // matches under the strict FR3 rule — the shape the W battery's
    // lifecycle modes must now print (see `result_ok`).
    #[test]
    fn result_line_with_full_identity_matches_expected() {
        let path = r"C:\Users\jason\AppData\Local\Temp\owned-process-w01-1-2.bin".to_string();
        let line = result_line(
            "att-x",
            "ok",
            &[
                ("output_path", path.clone()),
                ("presenter_id", "tyler".to_string()),
                ("kind", "pptx_step".to_string()),
            ],
        );
        let json = line
            .strip_prefix("RESULT::att-x::")
            .expect("frozen RESULT prefix");
        let parsed: serde_json::Value = serde_json::from_str(json).expect("the frame must parse");
        assert_eq!(parsed["output_path"].as_str(), Some(path.as_str()));
        assert_eq!(parsed["presenter_id"].as_str(), Some("tyler"));
        assert_eq!(parsed["kind"].as_str(), Some("pptx_step"));
        assert!(parsed.get("sha256").is_none());
    }
}
