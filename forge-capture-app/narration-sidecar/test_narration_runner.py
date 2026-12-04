"""Tests for narration_runner.py's PPTX Slice 3 synthesis-publish gate
(fix round 1 on PR #872's safety review).

Hermetic: no torch/melo/openvoice, no real ffprobe -- ``probe_audio_duration_sec``
is monkeypatched so these tests run on any dev box. The TTS/conversion call
chain (``synthesize_text``'s heavy-import body) is exercised separately by
the real smoke test recorded in the fix-round receipt; these tests target
the consent-revocation-race and ownership fix specifically, via the
extracted ``_publish_synthesis_output`` gate, which is exactly what changed.
"""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import narration_lib as lib
import narration_runner as runner


def _write_consent(pdir: Path, status="active", scope=("voice",)):
    pdir.mkdir(parents=True, exist_ok=True)
    artifact = pdir / "consent-artifact.mp4"
    artifact.write_bytes(b"fake video bytes")
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": pdir.name, "status": status,
        "scope": list(scope),
        "artifact_sha256": lib.sha256_bytes(b"fake video bytes"),
        "consent_artifact_path": "consent-artifact.mp4",
    }))


def _stub_duration(monkeypatch, seconds=3.4):
    monkeypatch.setattr(runner, "probe_audio_duration_sec",
                        lambda ffprobe_bin, path: seconds)


# --- _publish_synthesis_output: the P1 consent-lifecycle fix ---------------

def test_publish_succeeds_and_renames_atomically_when_consent_is_active(tmp_path, monkeypatch):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _stub_duration(monkeypatch)
    partial = root / "out.wav.attempt-1.partial"
    partial.write_bytes(b"RIFF....WAVEfake")
    final = root / "out.wav"

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-1", partial, final, "ffprobe")

    assert published is True
    assert reason is None
    assert duration_sec == 3.4
    assert audio_sha256 == lib.sha256_bytes(b"RIFF....WAVEfake")
    assert final.is_file()
    assert not partial.is_file(), "the partial file must not survive a successful publish"
    assert final.read_bytes() == b"RIFF....WAVEfake"


def test_publish_discards_the_partial_and_never_publishes_when_consent_is_revoked(tmp_path, monkeypatch):
    # The exact race the verdict named: synthesis (model work) completed
    # successfully and produced real bytes, but consent was revoked before
    # publication reached the presenter lock.
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir, status="revoked")
    _stub_duration(monkeypatch)
    partial = root / "out.wav.attempt-2.partial"
    partial.write_bytes(b"RIFF....WAVEfake")
    final = root / "out.wav"

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-2", partial, final, "ffprobe")

    assert published is False
    assert "consent_revoked_at_publish" in reason
    assert audio_sha256 is None
    assert not final.exists(), "a revoked attempt must never reach the published path"
    assert not partial.exists(), "the discarded partial must be cleaned up, not left orphaned"


def test_publish_records_the_take_in_the_same_managed_outputs_registry(tmp_path, monkeypatch):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _stub_duration(monkeypatch)
    partial = root / "out.wav.attempt-3.partial"
    partial.write_bytes(b"RIFF....WAVEfake")
    final = root / "out.wav"

    runner._publish_synthesis_output(root, "tyler-welch", "attempt-3", partial, final, "ffprobe")

    registry = runner.load_json(root / "managed-outputs.json")
    entries = [o for o in registry["outputs"] if o["job_id"] == "attempt-3"]
    assert len(entries) == 1
    assert entries[0]["kind"] == "pptx_step"
    assert entries[0]["presenter_id"] == "tyler-welch"
    assert entries[0]["status"] == "active"


def test_publish_rejects_a_path_traversal_presenter_id_before_touching_disk(tmp_path, monkeypatch):
    root = tmp_path
    _stub_duration(monkeypatch)
    partial = root / "out.wav.attempt-4.partial"
    partial.write_bytes(b"RIFF....WAVEfake")
    final = root / "out.wav"

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "../../evil", "attempt-4", partial, final, "ffprobe")

    assert published is False
    assert reason == "invalid_presenter_id"
    assert not final.exists()
    assert not partial.exists(), "even the rejection path must clean up its own partial file"
    # No presenter directory should ever have been created for the
    # malicious id -- presenter_lock's own validation must fire before
    # any filesystem side effect.
    assert not (root / "presenters").exists() or not any(
        "evil" in p.name for p in (root / "presenters").iterdir())


def test_publish_fails_closed_when_the_partial_file_is_missing(tmp_path, monkeypatch):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _stub_duration(monkeypatch)
    partial = root / "never-written.wav.partial"
    final = root / "out.wav"

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-5", partial, final, "ffprobe")

    assert published is False
    assert reason == "synthesis_output_missing"
    assert not final.exists()


def test_publish_fails_closed_on_zero_duration_audio(tmp_path, monkeypatch):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    monkeypatch.setattr(runner, "probe_audio_duration_sec",
                        lambda ffprobe_bin, path: 0.0)
    partial = root / "out.wav.attempt-6.partial"
    partial.write_bytes(b"not really audio")
    final = root / "out.wav"

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-6", partial, final, "ffprobe")

    assert published is False
    assert "could not measure duration" in reason
    assert not final.exists()
    assert not partial.exists()


# --- synthesize_text: presenter_id validation at the entry point ----------

def test_synthesize_text_rejects_an_invalid_presenter_id_before_any_consent_read(tmp_path, monkeypatch):
    root = tmp_path
    out_wav = root / "out.wav"
    # If this reached check_consent/path construction with the raw
    # traversal string, it would attempt to read outside root -- assert
    # it never gets that far by confirming no "presenters" dir error and
    # a clean, immediate rejection instead.
    result = runner.synthesize_text(root, "../../escape", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe")
    assert result == {"status": "failed", "failure_reason": "invalid_presenter_id"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_without_consent_before_any_model_import(tmp_path):
    # No consent.json at all for this presenter -- must fail at the
    # preflight check, long before torch/melo/openvoice would be
    # imported (those imports are lazy specifically so this path stays
    # import-free on a machine without the model stack).
    root = tmp_path
    out_wav = root / "out.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe")
    assert result["status"] == "failed"
    assert result["failure_reason"] == "consent_missing"
    assert not out_wav.exists()
