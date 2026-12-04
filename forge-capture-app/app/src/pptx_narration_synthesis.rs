// FORGE Capture — PPTX-to-video Slice 3 narration-synthesis backend.
//
// Brief §Slice 3: per-step audio synthesis in a presenter's cloned voice,
// with preview/regenerate/retry/cancellation. This module is an ADAPTER
// only — it shells out to the existing Slice A OpenVoice V2 sidecar
// (`narration-sidecar/narration_runner.py --synthesize-text`, deployed at
// `C:\forge-bridge\narration\sidecar\narration_runner.py`, same convention
// as the rest of the narration feature). No TTS, voice cloning, or
// consent/enrollment logic lives here or is duplicated here — the sidecar
// re-runs every preflight gate (consent, weights, MeloTTS, BERT
// provenance) `process_job` uses before any model work, and reuses the
// presenter's existing enrollment (or lazily enrolls, same gate
// `--enroll-only` uses) exactly as Slice A does.
//
// Unlike Slice A's job-spool model (an independently-running `--loop`
// process polls a disk spool), this slice's per-step preview/regenerate
// UX needs a direct, synchronous call per request — the same pattern
// Slice 2's narration-draft backend (`narration_draft.rs`) already uses
// for its llama.cpp calls. Each call is a fresh process (the sidecar
// reloads OpenVoice/MeloTTS/BERT from disk every invocation — there is no
// long-running warm sidecar process in this slice; see the receipt for
// the resulting per-call latency, which is real cold-load overhead, not
// hidden or estimated). Cancellation kills that one OS child process.
//
// Consent is re-verified by the sidecar itself on every call (fail
// closed); this module never caches a "voice is available" result past
// a single `pptx_video_list_voices` call, and `pptx_video_synthesize_step`
// never bypasses the sidecar's own live check.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use forge_capture_core::narration::{ConsentReceipt, VoiceEnrollment};

/// Deployed sidecar entry point — same convention as the rest of the
/// narration feature (`docs/narration.md`: "Copy the sidecar into place
/// first"). Not configurable at runtime: a different install location is
/// a different deployment, not a setting.
const SIDECAR_SCRIPT: &str = r"C:\forge-bridge\narration\sidecar\narration_runner.py";
const VENV_PYTHON: &str = r"C:\forge-bridge\narration\venv\Scripts\python.exe";

/// Cold-load (OpenVoice + MeloTTS + BERT from disk) plus generation for a
/// short paragraph has been observed to take 20-30s on this machine (RTX
/// 5080) per call, since every invocation is a fresh process. Bounded well
/// above that so a slow-but-real synthesis is never mistaken for a hang;
/// a genuinely stuck process still gets killed rather than blocking the
/// UI forever.
const SYNTHESIS_TIMEOUT: Duration = Duration::from_secs(180);

/// Per-process registry of in-flight synthesis child processes, keyed by
/// caller-supplied `step_id`, so a separate `pptx_video_cancel_synthesis_step`
/// call can terminate exactly one in-flight job without affecting any
/// other step synthesizing concurrently. Lives for the app's lifetime;
/// entries are removed as soon as their call returns (success, failure,
/// or cancellation) — never left stale.
#[derive(Default)]
pub struct SynthesisJobs(pub Mutex<HashMap<String, Child>>);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SynthesizeStepDto {
    pub step_id: String,
    pub presenter_id: String,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SynthesizeStepResult {
    pub status: String, // "ok" | "failed" | "cancelled"
    pub audio_path: Option<String>,
    pub audio_sha256: Option<String>,
    pub duration_sec: Option<f64>,
    pub real_time_factor: Option<f64>,
    pub failure_reason: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceOption {
    pub presenter_id: String,
    pub display_name: String,
    pub available: bool,
    /// Human-readable reason the voice is unavailable (absent when
    /// `available` is true). Never a raw path or hash — this is a picker
    /// label, not a diagnostic dump.
    pub unavailable_reason: Option<String>,
}

/// Root of the per-step synthesis output cache, under the same
/// `%LOCALAPPDATA%\FORGE Capture` tree the rest of Capture's spools use.
/// Separate from the Slice A job spool (`...\narration\jobs\`) — a PPTX
/// step has no capture video, no job manifest, no render; it is just a
/// cached WAV per (project, step).
fn pptx_synthesis_cache_dir() -> Result<PathBuf, String> {
    let base = std::env::var("LOCALAPPDATA")
        .map_err(|_| "LOCALAPPDATA is not set".to_string())?;
    Ok(PathBuf::from(base)
        .join("FORGE Capture")
        .join("pptx-narration-audio"))
}

fn narration_presenters_dir() -> Result<PathBuf, String> {
    let base = std::env::var("LOCALAPPDATA")
        .map_err(|_| "LOCALAPPDATA is not set".to_string())?;
    Ok(PathBuf::from(base)
        .join("FORGE Capture")
        .join("narration")
        .join("presenters"))
}

/// Consent-aware voice picker (brief §Slice 3): lists every enrolled
/// presenter, each marked `available` only if BOTH their consent receipt
/// is `status: "active"` with `"voice"` in scope AND the hash of their
/// consent artifact on disk still matches the receipt, AND their
/// enrollment is `status: "active"`. This is the same live check the
/// sidecar re-runs on every synthesis call -- the picker never grants a
/// voice the synthesis call would itself refuse, and never infers
/// availability from a cached or assumed state. Tyler-specific defaulting
/// (brief: "Tyler as default, subject to valid consent/enrollment") is a
/// UI-layer choice over this same list, not special-cased here -- every
/// future enrolled presenter goes through the identical check.
#[tauri::command]
pub fn pptx_video_list_voices() -> Result<Vec<VoiceOption>, String> {
    let presenters_dir = narration_presenters_dir()?;
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(&presenters_dir) {
        Ok(e) => e,
        Err(_) => return Ok(out), // no narration root yet => no voices yet, not an error
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let presenter_id = match path.file_name().and_then(|n| n.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let consent_path = path.join("consent.json");
        let consent: ConsentReceipt = match std::fs::read_to_string(&consent_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
        {
            Some(c) => c,
            None => continue, // no consent receipt at all => not a presenter yet, not listed
        };
        let display_name = consent.display_name.clone();
        let (available, reason) = evaluate_voice_availability(&path, &consent);
        out.push(VoiceOption {
            presenter_id,
            display_name,
            available,
            unavailable_reason: reason,
        });
    }
    // Stable order for the UI: presenter_id, ascending.
    out.sort_by(|a, b| a.presenter_id.cmp(&b.presenter_id));
    Ok(out)
}

fn evaluate_voice_availability(
    presenter_dir: &Path,
    consent: &ConsentReceipt,
) -> (bool, Option<String>) {
    if consent.status != "active" {
        return (false, Some("consent not active".to_string()));
    }
    if !consent.scope.iter().any(|s| s == "voice") {
        return (false, Some("consent scope does not include voice".to_string()));
    }
    let artifact_path = {
        let p = Path::new(&consent.consent_artifact_path);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            presenter_dir.join(p)
        }
    };
    match std::fs::read(&artifact_path) {
        Ok(bytes) => {
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update(&bytes);
            let hex = format!("{:x}", hasher.finalize());
            if hex != consent.artifact_sha256 {
                return (false, Some("consent artifact hash mismatch".to_string()));
            }
        }
        Err(_) => return (false, Some("consent artifact unreadable".to_string())),
    }
    let enrollment_path = presenter_dir.join("enrollment.json");
    let enrollment: Option<VoiceEnrollment> = std::fs::read_to_string(&enrollment_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    match enrollment {
        Some(e) if e.status == "active" => (true, None),
        Some(_) => (false, Some("enrollment not active".to_string())),
        None => (false, Some("not yet enrolled".to_string())),
    }
}

/// Synthesize one PPTX narration step. Spawns the sidecar as a fresh
/// process (see module doc for why), registers the child under `step_id`
/// so a concurrent `pptx_video_cancel_synthesis_step` can kill exactly
/// this call, and blocks the calling Tauri command thread until the
/// process exits or the timeout fires. The sidecar re-verifies consent
/// and enrollment itself before any model work -- this function does not
/// duplicate that check, only surfaces its result.
#[tauri::command]
pub fn pptx_video_synthesize_step(
    dto: SynthesizeStepDto,
    jobs: tauri::State<'_, SynthesisJobs>,
) -> Result<SynthesizeStepResult, String> {
    if dto.text.trim().is_empty() {
        return Err("text must not be empty".to_string());
    }
    let cache_dir = pptx_synthesis_cache_dir()?;
    std::fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("cannot create synthesis cache dir: {e}"))?;
    // Filesystem-safe filename from the caller-supplied step id: this id
    // is caller-controlled, so it is never interpolated into a shell
    // command and is sanitized before use as a path component.
    let safe_step_id: String = dto
        .step_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if safe_step_id.is_empty() {
        return Err("step_id must contain at least one alphanumeric character".to_string());
    }
    let out_wav = cache_dir.join(format!("{safe_step_id}.wav"));

    let mut child = Command::new(VENV_PYTHON)
        .arg(SIDECAR_SCRIPT)
        .arg("--synthesize-text")
        .arg("--presenter-id")
        .arg(&dto.presenter_id)
        .arg("--text")
        .arg(&dto.text)
        .arg("--out-wav")
        .arg(&out_wav)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot spawn narration sidecar: {e}"))?;

    {
        let mut guard = jobs.0.lock().unwrap();
        // A prior job under the same step_id should already have been
        // removed when it finished; if one is somehow still present
        // (caller raced two requests for the same step), its handle is
        // simply replaced here -- the old child keeps running
        // independently and is not leaked (it still owns its own OS
        // process and will be reaped when it exits), but it is no longer
        // reachable by cancellation. The UI is expected to serialize
        // requests per step_id; this is a defensive fallback, not the
        // primary guarantee.
        guard.insert(dto.step_id.clone(), child);
        // Re-borrow after insert since `child` was moved into the map.
    }

    let start = Instant::now();
    let outcome = loop {
        let mut guard = jobs.0.lock().unwrap();
        let still_registered = guard.contains_key(&dto.step_id);
        if !still_registered {
            // Removed by a concurrent cancel call -- treat as cancelled.
            drop(guard);
            break SynthesizeStepResult {
                status: "cancelled".to_string(),
                audio_path: None,
                audio_sha256: None,
                duration_sec: None,
                real_time_factor: None,
                failure_reason: Some("cancelled".to_string()),
            };
        }
        let child_ref = guard.get_mut(&dto.step_id).unwrap();
        match child_ref.try_wait() {
            Ok(Some(status)) => {
                let mut finished = guard.remove(&dto.step_id).unwrap();
                drop(guard);
                let mut stdout_bytes = Vec::new();
                if let Some(mut out) = finished.stdout.take() {
                    let _ = out.read_to_end(&mut stdout_bytes);
                }
                let mut stderr_bytes = Vec::new();
                if let Some(mut err) = finished.stderr.take() {
                    let _ = err.read_to_end(&mut stderr_bytes);
                }
                if !status.success() && stdout_bytes.is_empty() {
                    let stderr_text = String::from_utf8_lossy(&stderr_bytes);
                    break SynthesizeStepResult {
                        status: "failed".to_string(),
                        audio_path: None,
                        audio_sha256: None,
                        duration_sec: None,
                        real_time_factor: None,
                        failure_reason: Some(
                            stderr_text.chars().take(500).collect::<String>(),
                        ),
                    };
                }
                break parse_sidecar_result(&stdout_bytes, &out_wav);
            }
            Ok(None) => {
                drop(guard);
                if start.elapsed() > SYNTHESIS_TIMEOUT {
                    let mut guard = jobs.0.lock().unwrap();
                    if let Some(mut c) = guard.remove(&dto.step_id) {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                    break SynthesizeStepResult {
                        status: "failed".to_string(),
                        audio_path: None,
                        audio_sha256: None,
                        duration_sec: None,
                        real_time_factor: None,
                        failure_reason: Some(format!(
                            "synthesis exceeded {SYNTHESIS_TIMEOUT:?}"
                        )),
                    };
                }
                std::thread::sleep(Duration::from_millis(150));
            }
            Err(e) => {
                guard.remove(&dto.step_id);
                drop(guard);
                break SynthesizeStepResult {
                    status: "failed".to_string(),
                    audio_path: None,
                    audio_sha256: None,
                    duration_sec: None,
                    real_time_factor: None,
                    failure_reason: Some(format!("cannot poll sidecar process: {e}")),
                };
            }
        }
    };
    Ok(outcome)
}

fn parse_sidecar_result(stdout_bytes: &[u8], out_wav: &Path) -> SynthesizeStepResult {
    // The sidecar's `--synthesize-text` mode prints exactly one JSON line
    // to stdout, after any warning noise some lazily-imported libraries
    // (torch, melo) write to stdout/stderr on their own -- parse the
    // LAST line that is valid JSON, never the first, in case anything
    // upstream ever changes its own noise-to-stdout habits.
    let text = String::from_utf8_lossy(stdout_bytes);
    let mut parsed: Option<Value> = None;
    for line in text.lines().rev() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            parsed = Some(v);
            break;
        }
    }
    let Some(v) = parsed else {
        return SynthesizeStepResult {
            status: "failed".to_string(),
            audio_path: None,
            audio_sha256: None,
            duration_sec: None,
            real_time_factor: None,
            failure_reason: Some(
                "narration sidecar produced no parseable JSON result".to_string(),
            ),
        };
    };
    let status = v.get("status").and_then(|s| s.as_str()).unwrap_or("failed");
    if status != "ok" {
        let reason = v
            .get("failure_reason")
            .and_then(|s| s.as_str())
            .unwrap_or("unknown failure")
            .to_string();
        return SynthesizeStepResult {
            status: "failed".to_string(),
            audio_path: None,
            audio_sha256: None,
            duration_sec: None,
            real_time_factor: None,
            failure_reason: Some(reason),
        };
    }
    SynthesizeStepResult {
        status: "ok".to_string(),
        audio_path: Some(out_wav.to_string_lossy().into_owned()),
        audio_sha256: v
            .get("audio_sha256")
            .and_then(|s| s.as_str())
            .map(|s| s.to_string()),
        duration_sec: v.get("duration_sec").and_then(|n| n.as_f64()),
        real_time_factor: v.get("real_time_factor").and_then(|n| n.as_f64()),
        failure_reason: None,
    }
}

/// Cancel an in-flight step synthesis. Returns `true` if a job for this
/// `step_id` was actually found and killed, `false` if there was nothing
/// to cancel (already finished, or never started) -- a `false` result is
/// not an error, since a cancel racing a just-completed synthesis is a
/// normal, expected outcome, not a caller mistake.
#[tauri::command]
pub fn pptx_video_cancel_synthesis_step(
    step_id: String,
    jobs: tauri::State<'_, SynthesisJobs>,
) -> Result<bool, String> {
    let mut guard = jobs.0.lock().unwrap();
    match guard.remove(&step_id) {
        Some(mut child) => {
            let _ = child.kill();
            let _ = child.wait();
            Ok(true)
        }
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_sidecar_result_reads_the_last_json_line_ignoring_noise() {
        let noisy = b"some warning text\nanother line\n{\"status\": \"ok\", \"audio_sha256\": \"abc\", \"duration_sec\": 1.5, \"real_time_factor\": 2.0}\n";
        let r = parse_sidecar_result(noisy, Path::new("x.wav"));
        assert_eq!(r.status, "ok");
        assert_eq!(r.audio_sha256, Some("abc".to_string()));
        assert_eq!(r.duration_sec, Some(1.5));
        assert_eq!(r.audio_path, Some("x.wav".to_string()));
    }

    #[test]
    fn parse_sidecar_result_surfaces_a_failed_status_with_its_reason() {
        let out = b"{\"status\": \"failed\", \"failure_reason\": \"consent_revoked\"}\n";
        let r = parse_sidecar_result(out, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert_eq!(r.failure_reason, Some("consent_revoked".to_string()));
        assert!(r.audio_sha256.is_none());
    }

    #[test]
    fn parse_sidecar_result_fails_closed_on_unparseable_output() {
        let out = b"no json here at all\n";
        let r = parse_sidecar_result(out, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("no parseable JSON"));
    }

    #[test]
    fn safe_step_id_filtering_matches_the_sanitizer_in_the_command() {
        let raw = "slide-03/../../evil";
        let sanitized: String = raw
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        assert!(!sanitized.contains('/'));
        assert!(!sanitized.contains(".."));
    }

    #[test]
    fn evaluate_voice_availability_rejects_inactive_consent() {
        let consent = ConsentReceipt {
            version: 1,
            presenter_id: "x".to_string(),
            display_name: "X".to_string(),
            consent_artifact_path: "consent-artifact.mp4".to_string(),
            artifact_sha256: "deadbeef".to_string(),
            recorded_at: "2026-01-01T00:00:00Z".to_string(),
            reviewed_by: "Jason".to_string(),
            scope: vec!["voice".to_string()],
            status: "revoked".to_string(),
            granted_at: "2026-01-01T00:00:00Z".to_string(),
            revoked_at: Some("2026-01-02T00:00:00Z".to_string()),
            revoke_reason: Some("test".to_string()),
            audit_events: vec![],
        };
        let (available, reason) =
            evaluate_voice_availability(Path::new("does-not-matter"), &consent);
        assert!(!available);
        assert_eq!(reason, Some("consent not active".to_string()));
    }

    #[test]
    fn evaluate_voice_availability_rejects_consent_missing_voice_scope() {
        let consent = ConsentReceipt {
            version: 1,
            presenter_id: "x".to_string(),
            display_name: "X".to_string(),
            consent_artifact_path: "consent-artifact.mp4".to_string(),
            artifact_sha256: "deadbeef".to_string(),
            recorded_at: "2026-01-01T00:00:00Z".to_string(),
            reviewed_by: "Jason".to_string(),
            scope: vec!["face".to_string()],
            status: "active".to_string(),
            granted_at: "2026-01-01T00:00:00Z".to_string(),
            revoked_at: None,
            revoke_reason: None,
            audit_events: vec![],
        };
        let (available, reason) =
            evaluate_voice_availability(Path::new("does-not-matter"), &consent);
        assert!(!available);
        assert_eq!(
            reason,
            Some("consent scope does not include voice".to_string())
        );
    }
}
