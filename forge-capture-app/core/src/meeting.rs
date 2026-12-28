//! Meeting-mode transcription job contract — the local spool side of
//! "Meeting mode".
//!
//! Same honest, local-first design as [`crate::ai_edit`]: the Tauri app
//! never touches the network. Recording happens in the webview with the
//! platform MediaRecorder; the backend writes the audio bytes to the
//! library directory and spools a *transcription* job to the local
//! ai-spool. An *external* runner (documented in
//! `forge-capture-app/docs/meeting-mode.md`) carries jobs to the AI team
//! (local Whisper) and drops `result.json` back. This module owns the pure
//! half of that contract:
//!
//! - the `transcribe` job manifest (`job.json`) schema
//! - the `result.json` transcript schema + validated parsing
//! - the `summarize` job manifest + `result.json` summary schema
//!   (Slice 1: summary / decisions / action items from a transcript,
//!   produced by a LOCAL model via the same spool — never cloud)
//! - language-hint validation
//! - transcript/summary text assembly (timestamps + search + copy)
//!
//! The Tauri shell (`app/src/main.rs`) performs the filesystem moves and
//! the chunked audio upload; the runner contract lives in docs. Nothing
//! here invents credentials. The transcriber itself is Koe Jr's lane —
//! this crate only defines what the runner must read and write.

use crate::ai_edit;
use serde::{Deserialize, Serialize};

/// Job-type discriminator written into every meeting manifest so the
/// runner (and any future job kinds sharing the spool) can tell
/// transcription jobs apart from AI Edit jobs.
pub const JOB_TYPE_TRANSCRIBE: &str = "transcribe";

/// Job-type discriminator for summary jobs sharing the same spool.
/// The runner MUST run these on a local model only; Capture never
/// sends a transcript to a cloud service (that would need Jason's
/// explicit word — see docs/meeting-mode.md).
pub const JOB_TYPE_SUMMARIZE: &str = "summarize";

/// Audio file carried inside the job directory (the runner's input).
pub const JOB_INPUT_AUDIO: &str = "input";
/// Transcript segments carried inside a summarize job directory.
pub const JOB_INPUT_TRANSCRIPT: &str = "input.transcript.json";
/// Transcript (or summary) produced by the runner.
pub const JOB_RESULT_JSON: &str = "result.json";

/// Language hint meaning "let the model detect the language".
pub const LANGUAGE_AUTO: &str = "auto";

/// Hard cap on transcript segments accepted from a runner result.
pub const MAX_SEGMENTS: usize = 100_000;
/// Hard cap on a single segment's text (chars).
pub const MAX_SEGMENT_TEXT_CHARS: usize = 10_000;

/// Byte bound on a summary `result.json`, checked BEFORE any JSON
/// parsing so a hostile/broken runner cannot make the app parse an
/// unbounded file. Generous vs the char caps below (worst case is
/// well under this in UTF-8), still a hard bound.
pub const MAX_SUMMARY_RESULT_BYTES: usize = 4 * 1024 * 1024;
/// Byte bound on the stored `<stem>.transcript.json` read back when
/// enqueueing a summarize job (checked before parsing, same reason).
pub const MAX_SUMMARY_INPUT_BYTES: usize = 32 * 1024 * 1024;
/// Hard cap on the summary prose (chars).
pub const MAX_SUMMARY_CHARS: usize = 20_000;
/// Hard caps on extracted lists and their entries (chars).
pub const MAX_ACTION_ITEMS: usize = 200;
pub const MAX_DECISIONS: usize = 200;
pub const MAX_ACTION_ITEM_TEXT_CHARS: usize = 1_000;
pub const MAX_DECISION_CHARS: usize = 1_000;
pub const MAX_ACTION_OWNER_CHARS: usize = 120;
pub const MAX_ACTION_DUE_CHARS: usize = 64;
pub const MAX_SUMMARY_MODEL_CHARS: usize = 200;

/// The `job.json` manifest written with every spooled transcription job.
/// The runner reads `input.<ext>` + this manifest; the app resolves
/// `status` from directory presence via [`ai_edit::status_from_presence`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TranscribeJobManifest {
    pub job_id: String,
    pub job_type: String,
    pub meeting_id: String,
    /// Library-relative audio filename (e.g. `meeting-20260925-000500.webm`)
    /// — provenance for the app and the runner alike.
    pub audio_file: String,
    /// "auto" or a 2-3 letter language code ("en", "es", …).
    pub language_hint: String,
    /// ISO-8601 UTC, `YYYY-MM-DDTHH:MM:SSZ`.
    pub created_at: String,
    pub status: String,
}

impl TranscribeJobManifest {
    pub fn new(
        job_id: &str,
        meeting_id: &str,
        audio_file: &str,
        language_hint: &str,
        created_at: &str,
    ) -> Self {
        TranscribeJobManifest {
            job_id: job_id.to_string(),
            job_type: JOB_TYPE_TRANSCRIBE.to_string(),
            meeting_id: meeting_id.to_string(),
            audio_file: audio_file.to_string(),
            language_hint: language_hint.to_string(),
            created_at: created_at.to_string(),
            status: ai_edit::AiJobStatus::Queued.as_str().to_string(),
        }
    }
}

/// Validate a language hint: "auto" or 2-3 lowercase ASCII letters.
pub fn validate_language_hint(hint: &str) -> Result<(), &'static str> {
    if hint == LANGUAGE_AUTO {
        return Ok(());
    }
    let ok = (2..=3).contains(&hint.len())
        && hint.chars().all(|c| c.is_ascii_lowercase());
    if ok {
        Ok(())
    } else {
        Err("language hint must be \"auto\" or a 2-3 letter code like \"en\"")
    }
}

/// One transcript segment, as produced by the runner.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TranscriptSegment {
    /// Seconds from the start of the audio.
    pub start: f64,
    pub end: f64,
    pub text: String,
}

/// The runner's `result.json`, validated on import.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TranscriptResult {
    pub job_id: String,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub duration_sec: Option<f64>,
    pub segments: Vec<TranscriptSegment>,
    #[serde(default)]
    pub model: Option<String>,
}

/// Parse and validate a runner-produced `result.json`.
///
/// Validation is strict but honest: a silent meeting may legitimately
/// produce zero segments, so an empty array is accepted. Every segment
/// must have finite, non-negative timestamps with `start <= end`, and
/// text within the length cap. Anything else fails closed with a reason.
pub fn parse_transcript_result(
    job_id: &str,
    bytes: &[u8],
) -> Result<TranscriptResult, String> {
    let result: TranscriptResult = serde_json::from_slice(bytes)
        .map_err(|e| format!("transcript result.json is not valid JSON: {e}"))?;
    if result.job_id != job_id {
        return Err(format!(
            "transcript job_id mismatch: expected {job_id}, got {}",
            result.job_id
        ));
    }
    if !ai_edit::validate_job_id(&result.job_id) {
        return Err("transcript job_id is not a valid job id".to_string());
    }
    if result.segments.len() > MAX_SEGMENTS {
        return Err(format!(
            "transcript has {} segments, over the {} cap",
            result.segments.len(),
            MAX_SEGMENTS
        ));
    }
    if let Some(d) = result.duration_sec {
        if !d.is_finite() || d < 0.0 {
            return Err("transcript duration_sec must be a finite non-negative number".to_string());
        }
    }
    for (i, seg) in result.segments.iter().enumerate() {
        if !seg.start.is_finite() || !seg.end.is_finite() {
            return Err(format!("segment {i}: timestamps must be finite numbers"));
        }
        if seg.start < 0.0 || seg.end < 0.0 {
            return Err(format!("segment {i}: timestamps must be non-negative"));
        }
        if seg.end < seg.start {
            return Err(format!("segment {i}: end ({}) is before start ({})", seg.end, seg.start));
        }
        if seg.text.chars().count() > MAX_SEGMENT_TEXT_CHARS {
            return Err(format!(
                "segment {i}: text exceeds the {MAX_SEGMENT_TEXT_CHARS}-character cap"
            ));
        }
    }
    Ok(result)
}

/// The `job.json` manifest written with every spooled summarize job.
/// The runner reads `input.transcript.json` (the validated transcript
/// segments) + this manifest; the app resolves `status` from
/// directory presence exactly like transcription jobs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SummarizeJobManifest {
    pub job_id: String,
    pub job_type: String,
    pub meeting_id: String,
    /// Library-relative audio filename (provenance; the summary is
    /// stored beside it as `<audio-stem>.summary.json`).
    pub audio_file: String,
    /// Library-relative transcript filename the segments came from
    /// (`<audio-stem>.transcript.json`).
    pub transcript_file: String,
    /// ISO-8601 UTC, `YYYY-MM-DDTHH:MM:SSZ`.
    pub created_at: String,
    pub status: String,
}

impl SummarizeJobManifest {
    pub fn new(
        job_id: &str,
        meeting_id: &str,
        audio_file: &str,
        transcript_file: &str,
        created_at: &str,
    ) -> Self {
        SummarizeJobManifest {
            job_id: job_id.to_string(),
            job_type: JOB_TYPE_SUMMARIZE.to_string(),
            meeting_id: meeting_id.to_string(),
            audio_file: audio_file.to_string(),
            transcript_file: transcript_file.to_string(),
            created_at: created_at.to_string(),
            status: ai_edit::AiJobStatus::Queued.as_str().to_string(),
        }
    }
}

/// One action item extracted by the local model. `owner`/`due` are
/// model-extracted claims, NOT verified facts — the UI labels them
/// as such and nothing auto-creates tasks from them.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SummaryActionItem {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
}

/// The runner's summary `result.json`, validated on import.
/// `model` is required: a summary with no named local model behind
/// it is not provenance the app will render.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SummaryResult {
    pub job_id: String,
    pub summary: String,
    #[serde(default)]
    pub action_items: Vec<SummaryActionItem>,
    #[serde(default)]
    pub decisions: Vec<String>,
    pub model: String,
}

fn validate_summary_field(
    label: &str,
    value: &str,
    max_chars: usize,
) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("summary {label} must not be empty"));
    }
    if value.contains('\0') {
        return Err(format!("summary {label} must not contain NUL bytes"));
    }
    if value.chars().count() > max_chars {
        return Err(format!(
            "summary {label} exceeds the {max_chars}-character cap"
        ));
    }
    Ok(())
}

/// Parse and validate a runner-produced summary `result.json`.
///
/// Mirrors [`parse_transcript_result`]'s strictness, plus a byte
/// bound checked before parsing: oversized input is refused without
/// ever handing it to the JSON parser. Unknown fields are rejected
/// (`deny_unknown_fields`) so the runner contract stays exact.
/// Empty `action_items`/`decisions` are valid (a meeting may decide
/// nothing); an empty summary or unnamed model is not.
pub fn parse_summary_result(job_id: &str, bytes: &[u8]) -> Result<SummaryResult, String> {
    if bytes.len() > MAX_SUMMARY_RESULT_BYTES {
        return Err(format!(
            "summary result.json is {} bytes, over the {} byte cap",
            bytes.len(),
            MAX_SUMMARY_RESULT_BYTES
        ));
    }
    let result: SummaryResult = serde_json::from_slice(bytes)
        .map_err(|e| format!("summary result.json is not valid JSON: {e}"))?;
    if result.job_id != job_id {
        return Err(format!(
            "summary job_id mismatch: expected {job_id}, got {}",
            result.job_id
        ));
    }
    if !ai_edit::validate_job_id(&result.job_id) {
        return Err("summary job_id is not a valid job id".to_string());
    }
    validate_summary_field("summary", &result.summary, MAX_SUMMARY_CHARS)?;
    validate_summary_field("model", &result.model, MAX_SUMMARY_MODEL_CHARS)?;
    if result.action_items.len() > MAX_ACTION_ITEMS {
        return Err(format!(
            "summary has {} action items, over the {} cap",
            result.action_items.len(),
            MAX_ACTION_ITEMS
        ));
    }
    if result.decisions.len() > MAX_DECISIONS {
        return Err(format!(
            "summary has {} decisions, over the {} cap",
            result.decisions.len(),
            MAX_DECISIONS
        ));
    }
    for (i, item) in result.action_items.iter().enumerate() {
        validate_summary_field(
            &format!("action item {i} text"),
            &item.text,
            MAX_ACTION_ITEM_TEXT_CHARS,
        )?;
        if let Some(owner) = &item.owner {
            validate_summary_field(
                &format!("action item {i} owner"),
                owner,
                MAX_ACTION_OWNER_CHARS,
            )?;
        }
        if let Some(due) = &item.due {
            validate_summary_field(
                &format!("action item {i} due"),
                due,
                MAX_ACTION_DUE_CHARS,
            )?;
        }
    }
    for (i, decision) in result.decisions.iter().enumerate() {
        validate_summary_field(
            &format!("decision {i}"),
            decision,
            MAX_DECISION_CHARS,
        )?;
    }
    Ok(result)
}

/// A library filename the shell may join onto the captures dir:
/// exactly one path component, no separators, no `..`, no leading
/// dot, no NUL. Anything else is refused before it touches a path —
/// manifest fields come from disk and are treated as untrusted.
pub fn is_path_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
        && name != ".."
}

/// Validate the (audio, transcript) filename pair a summarize job
/// names, and return the shared stem. The transcript must be exactly
/// `<stem>.transcript.json` for a `.webm`/`.m4a` audio file, so a
/// tampered manifest cannot point the summary write at another
/// recording (or outside the library).
pub fn summary_source_stem(audio_file: &str, transcript_file: &str) -> Result<String, String> {
    if !is_path_safe_file_name(audio_file) {
        return Err(format!("audio file name is not path-safe: {audio_file}"));
    }
    if !is_path_safe_file_name(transcript_file) {
        return Err(format!(
            "transcript file name is not path-safe: {transcript_file}"
        ));
    }
    let stem = audio_file
        .strip_suffix(".webm")
        .or_else(|| audio_file.strip_suffix(".m4a"))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("audio file must end in .webm or .m4a: {audio_file}"))?;
    if transcript_file != format!("{stem}.transcript.json") {
        return Err(format!(
            "transcript file {transcript_file} does not belong to audio file {audio_file}"
        ));
    }
    Ok(stem.to_string())
}

/// Assemble the summary's plain text for copy-to-clipboard. Owner/due
/// are labeled model-extracted here too, so a pasted summary never
/// presents them as verified assignments. Mirror of `summaryText`
/// in ui/meeting-core.js — keep them in lockstep.
pub fn summary_text(result: &SummaryResult) -> String {
    let mut out = format!("Summary (local model: {})\n{}", result.model.trim(), result.summary.trim());
    if !result.decisions.is_empty() {
        out.push_str("\n\nDecisions:");
        for decision in &result.decisions {
            out.push_str(&format!("\n- {}", decision.trim()));
        }
    }
    if !result.action_items.is_empty() {
        out.push_str("\n\nAction items (owner/due model-extracted, not verified):");
        for item in &result.action_items {
            out.push_str(&format!("\n- {}", item.text.trim()));
            let mut extras: Vec<String> = Vec::new();
            if let Some(owner) = &item.owner {
                extras.push(format!("owner: {}", owner.trim()));
            }
            if let Some(due) = &item.due {
                extras.push(format!("due: {}", due.trim()));
            }
            if !extras.is_empty() {
                out.push_str(&format!(" ({})", extras.join("; ")));
            }
        }
    }
    out
}

/// Format seconds as `m:ss` (or `h:mm:ss` past an hour) for segment
/// timestamps in the transcript view.
pub fn format_timestamp(total_sec: f64) -> String {
    let s = total_sec.max(0.0).floor() as u64;
    let h = s / 3600;
    let m = (s % 3600) / 60;
    let rest = s % 60;
    if h > 0 {
        format!("{h}:{m:02}:{rest:02}")
    } else {
        format!("{m}:{rest:02}")
    }
}

/// Assemble the transcript's plain text: one `[m:ss] text` line per
/// segment. Used for copy-to-clipboard and search indexing.
pub fn transcript_text(result: &TranscriptResult) -> String {
    result
        .segments
        .iter()
        .map(|s| format!("[{}] {}", format_timestamp(s.start), s.text.trim()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Case-insensitive substring search over segments. Returns the indices
/// of matching segments; an empty query matches everything.
pub fn search_segments(result: &TranscriptResult, query: &str) -> Vec<usize> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return (0..result.segments.len()).collect();
    }
    result
        .segments
        .iter()
        .enumerate()
        .filter(|(_, s)| s.text.to_lowercase().contains(&q))
        .map(|(i, _)| i)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_marks_job_type_transcribe() {
        let m = TranscribeJobManifest::new(
            "tr-1",
            "mtg-2",
            "meeting-20260925-000500.webm",
            "en",
            "2026-09-25T05:00:00Z",
        );
        assert_eq!(m.job_type, "transcribe");
        assert_eq!(m.status, "queued");
        let json = serde_json::to_string(&m).unwrap();
        let back: TranscribeJobManifest = serde_json::from_str(&json).unwrap();
        assert_eq!(m, back);
    }

    #[test]
    fn language_hint_validation() {
        assert!(validate_language_hint("auto").is_ok());
        assert!(validate_language_hint("en").is_ok());
        assert!(validate_language_hint("es").is_ok());
        assert!(validate_language_hint("eng").is_ok());
        assert!(validate_language_hint("").is_err());
        assert!(validate_language_hint("e").is_err());
        assert!(validate_language_hint("engl").is_err());
        assert!(validate_language_hint("EN").is_err());
        assert!(validate_language_hint("en-US").is_err());
    }

    fn sample_result_json(job_id: &str) -> String {
        format!(
            r#"{{"job_id":"{job_id}","language":"en","duration_sec":12.5,
                "segments":[{{"start":0.0,"end":4.2,"text":"Hello everyone"}},
                            {{"start":4.2,"end":12.5,"text":"Let's review."}}],
                "model":"faster-whisper large-v3"}}"#
        )
    }

    #[test]
    fn result_parses_and_validates() {
        let r = parse_transcript_result("tr-9", sample_result_json("tr-9").as_bytes()).unwrap();
        assert_eq!(r.segments.len(), 2);
        assert_eq!(r.language, "en");
        assert_eq!(r.duration_sec, Some(12.5));
    }

    #[test]
    fn result_rejects_job_id_mismatch() {
        let err = parse_transcript_result("tr-9", sample_result_json("tr-OTHER").as_bytes())
            .unwrap_err();
        assert!(err.contains("mismatch"), "{err}");
    }

    #[test]
    fn result_rejects_bad_segments() {
        // end before start
        let bad = r#"{"job_id":"tr-1","segments":[{"start":5.0,"end":2.0,"text":"x"}]}"#;
        assert!(parse_transcript_result("tr-1", bad.as_bytes()).is_err());
        // NaN timestamp
        let nan = r#"{"job_id":"tr-1","segments":[{"start":"NaN","end":2.0,"text":"x"}]}"#;
        assert!(parse_transcript_result("tr-1", nan.as_bytes()).is_err());
        // negative
        let neg = r#"{"job_id":"tr-1","segments":[{"start":-1.0,"end":2.0,"text":"x"}]}"#;
        assert!(parse_transcript_result("tr-1", neg.as_bytes()).is_err());
        // not JSON at all
        assert!(parse_transcript_result("tr-1", b"nope").is_err());
    }

    #[test]
    fn empty_segments_are_a_valid_silent_meeting() {
        let r = parse_transcript_result("tr-1", br#"{"job_id":"tr-1","segments":[]}"#).unwrap();
        assert!(r.segments.is_empty());
        assert_eq!(transcript_text(&r), "");
    }

    #[test]
    fn timestamp_formatting() {
        assert_eq!(format_timestamp(0.0), "0:00");
        assert_eq!(format_timestamp(4.2), "0:04");
        assert_eq!(format_timestamp(65.0), "1:05");
        assert_eq!(format_timestamp(3723.0), "1:02:03");
        assert_eq!(format_timestamp(-3.0), "0:00");
    }

    #[test]
    fn transcript_text_and_search() {
        let r = parse_transcript_result("tr-9", sample_result_json("tr-9").as_bytes()).unwrap();
        let text = transcript_text(&r);
        assert!(text.contains("[0:00] Hello everyone"));
        assert!(text.contains("[0:04] Let's review."));
        assert_eq!(search_segments(&r, ""), vec![0, 1]);
        assert_eq!(search_segments(&r, "hello"), vec![0]);
        assert_eq!(search_segments(&r, "REVIEW"), vec![1]);
        assert!(search_segments(&r, "nothing here").is_empty());
    }

    #[test]
    fn segment_text_cap_is_enforced() {
        let long = "x".repeat(MAX_SEGMENT_TEXT_CHARS + 1);
        let json = format!(r#"{{"job_id":"tr-1","segments":[{{"start":0.0,"end":1.0,"text":"{long}"}}]}}"#);
        assert!(parse_transcript_result("tr-1", json.as_bytes()).is_err());
    }

    #[test]
    fn summarize_manifest_marks_job_type() {
        let m = SummarizeJobManifest::new(
            "sum-1",
            "mtg-2",
            "meeting-x.webm",
            "meeting-x.transcript.json",
            "2026-12-28T12:00:00Z",
        );
        assert_eq!(m.job_type, "summarize");
        assert_eq!(m.status, "queued");
        let json = serde_json::to_string(&m).unwrap();
        let back: SummarizeJobManifest = serde_json::from_str(&json).unwrap();
        assert_eq!(m, back);
    }

    fn sample_summary_json(job_id: &str) -> String {
        format!(
            r#"{{"job_id":"{job_id}","summary":"Budget reviewed.",
                "action_items":[{{"text":"Send the quote","owner":"Jason","due":"Friday"}},
                                {{"text":"Book the room"}}],
                "decisions":["Ship Friday"],
                "model":"qwen3-30b local"}}"#
        )
    }

    #[test]
    fn summary_parses_and_validates() {
        let r = parse_summary_result("sum-9", sample_summary_json("sum-9").as_bytes()).unwrap();
        assert_eq!(r.action_items.len(), 2);
        assert_eq!(r.action_items[0].owner.as_deref(), Some("Jason"));
        assert_eq!(r.action_items[1].owner, None);
        assert_eq!(r.decisions, vec!["Ship Friday"]);
        // Empty lists are valid; defaults fill them in.
        let bare = parse_summary_result(
            "sum-9",
            br#"{"job_id":"sum-9","summary":"Quiet.","model":"m"}"#,
        )
        .unwrap();
        assert!(bare.action_items.is_empty() && bare.decisions.is_empty());
    }

    #[test]
    fn summary_rejects_mismatch_unknown_and_empty() {
        let err = parse_summary_result("sum-9", sample_summary_json("sum-OTHER").as_bytes())
            .unwrap_err();
        assert!(err.contains("mismatch"), "{err}");
        // Unknown field: contract is exact.
        let extra = r#"{"job_id":"sum-1","summary":"s","model":"m","tasks":[]}"#;
        assert!(parse_summary_result("sum-1", extra.as_bytes()).is_err());
        // Empty summary / unnamed model / blank owner are refused.
        let empty = r#"{"job_id":"sum-1","summary":"  ","model":"m"}"#;
        assert!(parse_summary_result("sum-1", empty.as_bytes()).is_err());
        let no_model = r#"{"job_id":"sum-1","summary":"s","model":""}"#;
        assert!(parse_summary_result("sum-1", no_model.as_bytes()).is_err());
        let blank_owner =
            r#"{"job_id":"sum-1","summary":"s","model":"m","action_items":[{"text":"t","owner":" "}]}"#;
        assert!(parse_summary_result("sum-1", blank_owner.as_bytes()).is_err());
        assert!(parse_summary_result("sum-1", b"nope").is_err());
    }

    #[test]
    fn summary_byte_bound_checked_before_parse() {
        // Not JSON at all AND over the cap: the byte bound must be
        // the reported reason, proving parse never ran.
        let huge = vec![b'x'; MAX_SUMMARY_RESULT_BYTES + 1];
        let err = parse_summary_result("sum-1", &huge).unwrap_err();
        assert!(err.contains("byte cap"), "{err}");
    }

    #[test]
    fn summary_caps_are_enforced() {
        let long_summary = "x".repeat(MAX_SUMMARY_CHARS + 1);
        let json = format!(r#"{{"job_id":"sum-1","summary":"{long_summary}","model":"m"}}"#);
        assert!(parse_summary_result("sum-1", json.as_bytes()).is_err());
        let many: Vec<String> = (0..=MAX_DECISIONS).map(|i| format!("\"d{i}\"")).collect();
        let json = format!(
            r#"{{"job_id":"sum-1","summary":"s","model":"m","decisions":[{}]}}"#,
            many.join(",")
        );
        assert!(parse_summary_result("sum-1", json.as_bytes()).is_err());
    }

    #[test]
    fn summary_source_stem_is_path_safe() {
        assert_eq!(
            summary_source_stem("meeting-x.webm", "meeting-x.transcript.json").unwrap(),
            "meeting-x"
        );
        assert_eq!(
            summary_source_stem("meeting-x.m4a", "meeting-x.transcript.json").unwrap(),
            "meeting-x"
        );
        // Traversal, separators, mismatched pair, wrong extension.
        assert!(summary_source_stem("../evil.webm", "../evil.transcript.json").is_err());
        assert!(summary_source_stem("a/b.webm", "a/b.transcript.json").is_err());
        assert!(summary_source_stem("a\\b.webm", "a\\b.transcript.json").is_err());
        assert!(summary_source_stem("meeting-x.webm", "other.transcript.json").is_err());
        assert!(summary_source_stem("meeting-x.mp3", "meeting-x.transcript.json").is_err());
        assert!(summary_source_stem(".webm", ".transcript.json").is_err());
    }

    #[test]
    fn summary_text_labels_model_extracted_fields() {
        let r = parse_summary_result("sum-9", sample_summary_json("sum-9").as_bytes()).unwrap();
        let text = summary_text(&r);
        assert!(text.contains("Summary (local model: qwen3-30b local)"));
        assert!(text.contains("- Ship Friday"));
        assert!(text.contains("owner/due model-extracted, not verified"));
        assert!(text.contains("- Send the quote (owner: Jason; due: Friday)"));
        assert!(text.contains("- Book the room"));
    }
}
