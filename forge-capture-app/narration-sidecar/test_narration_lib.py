"""Tests for narration_lib.py (pure helpers) + stdlib-only runner behavior.

Runs on the dev VM: no torch, no GPU, no model downloads. Tests that need
ffmpeg/ffprobe are skipped when those binaries are absent.
"""

import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import narration_lib as lib
import narration_runner as runner
import managed_output_store as store
from managed_output_test_support import _drive_to_state, fake_final, publish_job

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")


# --- hashing ---------------------------------------------------------------

def test_enroll_presenter_saves_conditionals_via_from_local(tmp_path, monkeypatch):
    # Chatterbox adoption (Dec 21): enrollment must load the model with
    # `from_local` (never `from_pretrained`, which calls hf_hub_download),
    # derive conditioning from the reference clip via
    # `prepare_conditionals`, and persist it with `model.conds.save(...)`
    # to `conditionals.pt` -- never the old OpenVoice `speaker_embedding.json`.
    import types
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    pdir.mkdir(parents=True)
    (pdir / "reference.wav").write_bytes(b"fake reference audio")
    artifact = pdir / "consent-artifact.mp4"
    artifact.write_bytes(b"fake video bytes")
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "scope": ["voice"],
        "artifact_sha256": lib.sha256_bytes(b"fake video bytes"),
        "consent_artifact_path": "consent-artifact.mp4"}))
    monkeypatch.setattr(
        runner, "validate_weights_receipt",
        lambda *a: runner.WEIGHTS_SHA256_PINNED)
    monkeypatch.setattr(runner, "weights_sha256",
                        lambda *a: runner.WEIGHTS_SHA256_PINNED)

    saved = {}

    class FakeConds:
        def save(self, path):
            saved["path"] = Path(path)
            Path(path).write_bytes(b"fake-conditionals")

    class FakeModel:
        def __init__(self):
            self.conds = None
        def prepare_conditionals(self, wav_fpath, exaggeration=0.5):
            saved["prepare_call"] = (wav_fpath, exaggeration)
            self.conds = FakeConds()

    class FakeChatterboxTTS:
        @classmethod
        def from_local(cls, ckpt_dir, device):
            saved["from_local_call"] = (ckpt_dir, device)
            return FakeModel()
        @classmethod
        def from_pretrained(cls, device):
            raise AssertionError(
                "enroll_presenter must never call from_pretrained "
                "(it downloads from the hub)")

    fake_torch = types.ModuleType("torch")
    fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    fake_tts_module = types.ModuleType("chatterbox.tts")
    fake_tts_module.ChatterboxTTS = FakeChatterboxTTS
    fake_chatterbox = types.ModuleType("chatterbox")
    fake_chatterbox.tts = fake_tts_module
    monkeypatch.setitem(sys.modules, "chatterbox", fake_chatterbox)
    monkeypatch.setitem(sys.modules, "chatterbox.tts", fake_tts_module)

    enrollment = runner.enroll_presenter(root, "tyler-welch",
                                         tmp_path / "chatterbox-weights")
    assert enrollment["status"] == "active"
    assert enrollment["presenter_id"] == "tyler-welch"
    assert enrollment["preprocessing_version"] == "chatterbox-prepare-conditionals-v1"
    assert enrollment["speaker_embedding_path"] == "conditionals.pt"
    # #872 fix-forward: enrollment records the artifact digest of the
    # exact bytes saved, and the record on disk carries it too.
    assert enrollment["speaker_embedding_sha256"] == \
        lib.sha256_bytes(b"fake-conditionals")
    on_disk = json.loads((pdir / "enrollment.json").read_text())
    assert on_disk["speaker_embedding_sha256"] == \
        enrollment["speaker_embedding_sha256"]
    # And the fresh enrollment captures under the identity contract.
    snap = store.capture_authorization(root, "tyler-welch")
    assert snap["speaker_embedding_sha256"] == \
        enrollment["speaker_embedding_sha256"]
    assert saved["prepare_call"] == (str(pdir / "reference.wav"),
                                     runner.CHATTERBOX_EXAGGERATION)
    # #902 fix-forward: conditionals are saved to scoped staging
    # inside the presenter dir and atomically replaced into place —
    # never written torn under the final name, never OS temp.
    assert saved["path"].parent == pdir
    assert saved["path"].name.startswith(store.CONDITIONALS_STAGING_PREFIX)
    assert not saved["path"].exists()
    assert (pdir / "conditionals.pt").read_bytes() == b"fake-conditionals"
    assert enrollment["revocable_artifacts"] == [
        "reference.wav", "conditionals.pt"]


def test_prepend_ffmpeg_to_path(monkeypatch):
    # Fix round 6 live-proof find: whisper/pydub spawn bare `ffmpeg`
    # from PATH, so the runner must export its resolved ffmpeg dir.
    monkeypatch.setenv("PATH", os.pathsep.join(["/usr/bin", "/bin"]))
    runner.prepend_ffmpeg_to_path("/opt/ffmpeg/bin/ffmpeg")
    parts = os.environ["PATH"].split(os.pathsep)
    # prepend_ffmpeg_to_path derives the dir via pathlib.Path, which is
    # platform-aware: on real Windows str(Path("/opt/ffmpeg/bin")) is
    # "\\opt\\ffmpeg\\bin", not the Unix literal. Compare against the
    # same platform-normalized form rather than a Unix-only literal
    # (real-Windows evidence, 2026-12-02 battery).
    expected_dir = str(Path("/opt/ffmpeg/bin"))
    assert parts[0] == expected_dir
    assert parts[1:] == ["/usr/bin", "/bin"]
    # Idempotent: a second call does not duplicate the dir.
    runner.prepend_ffmpeg_to_path("/opt/ffmpeg/bin/ffmpeg")
    assert os.environ["PATH"].split(os.pathsep).count(expected_dir) == 1


def test_load_json_reads_utf8_bom_file(tmp_path):
    # Fix round 6 live-proof find: the setup receipt is written by
    # PowerShell Out-File -Encoding utf8, which emits a UTF-8 BOM;
    # load_json with plain utf-8 rejects it ("Unexpected UTF-8 BOM")
    # and the first real enrollment failed on exactly that.
    bom_path = tmp_path / "receipt-bom.json"
    bom_path.write_bytes(b"\xef\xbb\xbf" + json.dumps(
        {"chatterbox_weights_sha256": "ab" * 32}).encode("utf-8"))
    assert runner.load_json(bom_path)["chatterbox_weights_sha256"] == "ab" * 32
    plain_path = tmp_path / "receipt-plain.json"
    plain_path.write_text(json.dumps({"a": 1}), encoding="utf-8")
    assert runner.load_json(plain_path) == {"a": 1}


def test_sha256_bytes_matches_hashlib():
    assert lib.sha256_bytes(b"hello") == hashlib.sha256(b"hello").hexdigest()


def test_sha256_file_matches_bytes(tmp_path):
    p = tmp_path / "a.bin"
    p.write_bytes(b"\x00\x01\x02" * 1000)
    assert lib.sha256_file(p) == lib.sha256_bytes(p.read_bytes())


def test_sha256_file_empty(tmp_path):
    p = tmp_path / "empty"
    p.write_bytes(b"")
    assert lib.sha256_file(p) == hashlib.sha256(b"").hexdigest()


# --- VTT -------------------------------------------------------------------

def test_format_vtt_timestamp_basic():
    assert lib.format_vtt_timestamp(0) == "00:00:00.000"
    assert lib.format_vtt_timestamp(1.5) == "00:00:01.500"
    assert lib.format_vtt_timestamp(61.234) == "00:01:01.234"
    assert lib.format_vtt_timestamp(3661.999) == "01:01:01.999"


def test_format_vtt_timestamp_hour_rollover():
    # 3599.9996 rounds up to exactly 1 hour.
    assert lib.format_vtt_timestamp(3599.9996) == "01:00:00.000"
    # 59.9996 rounds up to 1 minute.
    assert lib.format_vtt_timestamp(59.9996) == "00:01:00.000"
    # Large hour value.
    assert lib.format_vtt_timestamp(7325.25) == "02:02:05.250"


def test_format_vtt_timestamp_rejects_bad_input():
    with pytest.raises(ValueError):
        lib.format_vtt_timestamp(-1)
    with pytest.raises(ValueError):
        lib.format_vtt_timestamp(math.nan)
    with pytest.raises(ValueError):
        lib.format_vtt_timestamp(math.inf)


def test_build_vtt_header_and_cues():
    segs = [
        {"capture_start_sec": 0, "capture_end_sec": 4.2,
         "text": "Open the valve."},
        {"capture_start_sec": 4.2, "capture_end_sec": 12.5,
         "text": "Check the gauge — 150 psi."},
    ]
    vtt = lib.build_vtt(segs)
    assert vtt.startswith("WEBVTT\n\n")
    assert "00:00:00.000 --> 00:00:04.200\nOpen the valve.\n" in vtt
    assert "00:00:04.200 --> 00:00:12.500\nCheck the gauge — 150 psi.\n" in vtt
    # Cues are blank-line separated.
    assert "\n\n00:00:04.200" in vtt


def test_build_vtt_text_verbatim():
    segs = [{"capture_start_sec": 0, "capture_end_sec": 1,
             "text": "  spaced   AND CAPS, punctuation!  "}]
    assert "  spaced   AND CAPS, punctuation!  " in lib.build_vtt(segs)


def test_build_vtt_empty_segments():
    assert lib.build_vtt([]) == "WEBVTT\n"


# --- FFmpeg command --------------------------------------------------------

def test_ffmpeg_command_with_audio():
    cmd = lib.build_ffmpeg_command(
        "cap.mp4",
        [("s0.wav", 1.5), ("s1.wav", 10.0)],
        "out.mp4", capture_has_audio=True)
    assert cmd[0] == "ffmpeg"
    assert cmd[1] == "-y"
    assert cmd.count("-i") == 3
    assert cmd[cmd.index("-i") + 1] == "cap.mp4"
    assert "s0.wav" in cmd and "s1.wav" in cmd
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert "[1:a]adelay=1500[a0]" in fc
    assert "[2:a]adelay=10000[a1]" in fc
    assert "[0:a]volume=0.25[orig]" in fc
    assert "[orig][a0][a1]amix=inputs=3:normalize=0[aout]" in fc
    assert "-c:v" in cmd and cmd[cmd.index("-c:v") + 1] == "copy"
    assert "-c:a" in cmd and cmd[cmd.index("-c:a") + 1] == "aac"
    assert cmd[-1] == "out.mp4"
    assert cmd[cmd.index("-map") + 1] == "0:v"
    assert "[aout]" in cmd


def test_ffmpeg_command_no_audio():
    cmd = lib.build_ffmpeg_command(
        "cap.mp4", [("s0.wav", 0.0)], "out.mp4", capture_has_audio=False)
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert "[0:a]" not in fc
    assert "[1:a]adelay=0[a0]" in fc
    assert "[a0]amix=inputs=1:normalize=0[aout]" in fc
    assert cmd[cmd.index("-c:v") + 1] == "copy"


def test_ffmpeg_command_adelay_ms_math():
    cmd = lib.build_ffmpeg_command(
        "cap.mp4", [("s.wav", 2.3456)], "out.mp4", capture_has_audio=True)
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert "adelay=2346" in fc  # rounded to nearest ms


def test_ffmpeg_command_rejects_empty_segments():
    with pytest.raises(ValueError):
        lib.build_ffmpeg_command("cap.mp4", [], "out.mp4", True)


# --- Script validation -----------------------------------------------------

def _good_script():
    return {
        "version": 1, "job_id": "narr-abc", "presenter_id": "tyler-welch",
        "capture_duration_sec": 45.0,
        "segments": [
            {"step_id": "s1", "text": "First step.",
             "source_evidence": "transcript", "capture_start_sec": 0.0,
             "capture_end_sec": 10.0, "audio_hash": None, "correction": None},
            {"step_id": "s2", "text": "Second step.",
             "source_evidence": "transcript", "capture_start_sec": 10.0,
             "capture_end_sec": 20.0, "audio_hash": None, "correction": None},
        ],
    }


def test_validate_script_good():
    assert lib.validate_script_dict(_good_script()) == []


def test_validate_script_empty_segments():
    s = _good_script()
    s["segments"] = []
    errs = lib.validate_script_dict(s)
    assert any("non-empty" in e for e in errs)


def test_validate_script_empty_text():
    s = _good_script()
    s["segments"][0]["text"] = "   "
    errs = lib.validate_script_dict(s)
    assert any("text" in e for e in errs)


def test_validate_script_duplicate_step_id():
    s = _good_script()
    s["segments"][1]["step_id"] = "s1"
    errs = lib.validate_script_dict(s)
    assert any("duplicated" in e for e in errs)


def test_validate_script_end_before_start():
    s = _good_script()
    s["segments"][0]["capture_end_sec"] = 0.0
    errs = lib.validate_script_dict(s)
    assert any("capture_end_sec" in e for e in errs)


def test_validate_script_end_beyond_duration():
    s = _good_script()
    s["segments"][1]["capture_end_sec"] = 99.0
    errs = lib.validate_script_dict(s)
    assert any("exceeds" in e for e in errs)


def test_validate_script_overlap():
    s = _good_script()
    s["segments"][1]["capture_start_sec"] = 9.0
    errs = lib.validate_script_dict(s)
    assert any("overlaps" in e for e in errs)


def test_validate_script_unsorted():
    s = _good_script()
    s["segments"] = [s["segments"][1], s["segments"][0]]
    # After swap, s2 (10-20) comes before s1 (0-10): start decreases.
    errs = lib.validate_script_dict(s)
    assert any("sorted" in e for e in errs)


def test_validate_script_not_a_dict():
    assert lib.validate_script_dict("nope")


def test_validate_script_missing_duration():
    s = _good_script()
    del s["capture_duration_sec"]
    assert lib.validate_script_dict(s)


# --- Canonical job id ------------------------------------------------------

def test_canonical_job_id_deterministic():
    args = ("tyler-welch", 1, "openvoice-v2", "checkpoints_v2_0417",
            "w" * 64, "c" * 64, "s" * 64)
    assert lib.canonical_job_id(*args) == lib.canonical_job_id(*args)
    assert lib.canonical_job_id(*args).startswith("narr-")
    assert len(lib.canonical_job_id(*args)) == 5 + 16


def test_canonical_job_id_sensitive_to_each_input():
    base = ["tyler-welch", 1, "openvoice-v2", "checkpoints_v2_0417",
            "w" * 64, "c" * 64, "s" * 64]
    ref = lib.canonical_job_id(*base)
    for i in range(len(base)):
        mutated = list(base)
        mutated[i] = str(mutated[i]) + "x"
        assert lib.canonical_job_id(*mutated) != ref


def test_canonical_job_id_matches_manual_hash():
    joined = "\n".join(["tyler-welch", "1", "openvoice-v2",
                        "checkpoints_v2_0417", "w", "c", "s"])
    expected = "narr-" + hashlib.sha256(joined.encode()).hexdigest()[:16]
    assert lib.canonical_job_id("tyler-welch", 1, "openvoice-v2",
                                "checkpoints_v2_0417", "w", "c", "s") == expected


# --- Result validation -----------------------------------------------------

def _good_result():
    return {
        "version": 1, "job_id": "narr-0123456789abcdef", "status": "done",
        "failure_reason": None,
        "segments": [{"step_id": "s1", "audio_file": "segments/s1.wav",
                      "audio_sha256": "a" * 64, "duration_sec": 3.1,
                      "real_time_factor": 0.8}],
        "render": {"output_file": "output.mp4", "output_sha256": "b" * 64,
                   "output_bytes": 12345, "ffmpeg_version": "ffmpeg 7.1",
                   "ffmpeg_command": ["ffmpeg", "-y"], "captions_file": "captions.vtt",
                   "render_sec": 1.2},
        "resources": {"peak_vram_mib": 4000, "peak_ram_mib": 2000,
                      "gpu": "NVIDIA GeForce RTX 5080"},
        "outbound_requests": [],
        "model": {"model_id": "openvoice-v2",
                  "model_version": "checkpoints_v2_0417",
                  "code_commit": "x", "weights_sha256": "y",
                  "base_tts": "melotts", "base_tts_commit": "z"},
        "consent_receipt_version": 1,
        "completed_at": "2026-11-12T00:00:00Z",
    }


def test_validate_result_good_done():
    assert lib.validate_result_dict(_good_result()) == []


def test_validate_result_good_failed():
    r = _good_result()
    r["status"] = "failed"
    r["failure_reason"] = "consent_revoked"
    r["segments"] = []
    r["render"] = None
    assert lib.validate_result_dict(r) == []


def test_validate_result_done_requires_render():
    r = _good_result()
    r["render"] = None
    assert any("render" in e for e in lib.validate_result_dict(r))


def test_validate_result_done_requires_segments():
    r = _good_result()
    r["segments"] = []
    assert any("segments" in e for e in lib.validate_result_dict(r))


def test_validate_result_failed_requires_reason():
    r = _good_result()
    r["status"] = "failed"
    r["failure_reason"] = None
    r["segments"] = []
    r["render"] = None
    assert any("failure_reason" in e for e in lib.validate_result_dict(r))


def test_validate_result_outbound_must_be_empty():
    r = _good_result()
    r["outbound_requests"] = ["https://example.com"]
    assert any("outbound_requests" in e for e in lib.validate_result_dict(r))


def test_validate_result_bad_status():
    r = _good_result()
    r["status"] = "maybe"
    assert lib.validate_result_dict(r)


# --- Marker precedence -----------------------------------------------------

def test_resolve_marker_precedence(tmp_path):
    d = tmp_path / "job"
    d.mkdir()
    assert lib.resolve_marker(d) is None
    (d / ".queued").touch()
    assert lib.resolve_marker(d) == "queued"
    (d / ".processing").touch()
    assert lib.resolve_marker(d) == "processing"
    (d / ".failed").touch()
    assert lib.resolve_marker(d) == "failed"
    (d / ".done").touch()
    assert lib.resolve_marker(d) == "done"


# --- Runner stdlib-only behavior (no torch needed) -------------------------

def test_runner_weights_pinned_when_no_receipt(tmp_path):
    assert runner.weights_sha256(str(tmp_path / "nope.json")) == \
        runner.WEIGHTS_SHA256_PINNED


def test_runner_weights_from_receipt(tmp_path):
    receipt = tmp_path / "receipt.json"
    receipt.write_text(json.dumps(
        {"chatterbox_weights_sha256": "A" * 64}))
    assert runner.weights_sha256(str(receipt)) == "a" * 64


def test_runner_check_consent_missing(tmp_path):
    ok, reason, consent = runner.check_consent(tmp_path, "nobody")
    assert ok is False and reason == "consent_missing" and consent is None


def test_runner_check_consent_revoked(tmp_path):
    pdir = tmp_path / "presenters" / "tyler-welch"
    pdir.mkdir(parents=True)
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "revoked",
        "scope": ["voice"], "artifact_sha256": "x",
        "consent_artifact_path": "consent-artifact.mp4"}))
    ok, reason, _ = runner.check_consent(tmp_path, "tyler-welch")
    assert ok is False and reason == "consent_revoked"


def test_runner_check_consent_hash_mismatch(tmp_path):
    pdir = tmp_path / "presenters" / "tyler-welch"
    pdir.mkdir(parents=True)
    artifact = pdir / "consent-artifact.mp4"
    artifact.write_bytes(b"fake video bytes")
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "scope": ["voice"], "artifact_sha256": "0" * 64,
        "consent_artifact_path": "consent-artifact.mp4"}))
    ok, reason, _ = runner.check_consent(tmp_path, "tyler-welch")
    assert ok is False and reason == "consent_hash_mismatch"


def test_runner_check_consent_ok(tmp_path):
    pdir = tmp_path / "presenters" / "tyler-welch"
    pdir.mkdir(parents=True)
    artifact = pdir / "consent-artifact.mp4"
    artifact.write_bytes(b"fake video bytes")
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "scope": ["voice"],
        "artifact_sha256": lib.sha256_bytes(b"fake video bytes"),
        "consent_artifact_path": "consent-artifact.mp4"}))
    ok, reason, consent = runner.check_consent(tmp_path, "tyler-welch")
    assert ok is True and reason is None and consent["status"] == "active"


def test_runner_find_queued_skips_done(tmp_path):
    jobs = tmp_path / "jobs"
    done_job = jobs / "narr-aaa"
    done_job.mkdir(parents=True)
    (done_job / ".done").touch()
    (done_job / "job.json").write_text("{}")
    queued = jobs / "narr-bbb"
    queued.mkdir(parents=True)
    (queued / ".queued").touch()
    (queued / "job.json").write_text("{}")
    assert runner.find_queued_job(tmp_path) == queued


def test_runner_fail_job_writes_markers_and_audit(tmp_path):
    job = tmp_path / "jobs" / "narr-ccc"
    job.mkdir(parents=True)
    (job / ".processing").touch()
    runner.fail_job(tmp_path, job, "narr-ccc", "consent_revoked")
    result = json.loads((job / "result.json").read_text())
    assert result["status"] == "failed"
    assert result["failure_reason"] == "consent_revoked"
    assert result["outbound_requests"] == []
    assert (job / ".failed").exists()
    assert not (job / ".processing").exists()
    audit = (tmp_path / "audit" / "audit-log.jsonl").read_text()
    assert "job_failed" in audit and "narr-ccc" in audit


# --- ffprobe-dependent (skipped without the binary) ------------------------

@pytest.mark.skipif(not FFPROBE or not FFMPEG,
                    reason="ffprobe/ffmpeg not available")
def test_probe_audio_duration_sec(tmp_path):
    wav = tmp_path / "tone.wav"
    subprocess.run([FFMPEG, "-y", "-f", "lavfi", "-i",
                    "sine=frequency=440:duration=1.5",
                    str(wav)], check=True, capture_output=True)
    dur = runner.probe_audio_duration_sec(FFPROBE, wav)
    assert abs(dur - 1.5) < 0.05


@pytest.mark.skipif(not FFPROBE or not FFMPEG,
                    reason="ffprobe/ffmpeg not available")
def test_probe_has_audio_stream(tmp_path):
    silent_video = tmp_path / "novideo.mp4"
    subprocess.run([FFMPEG, "-y", "-f", "lavfi", "-i",
                    "color=c=black:s=64x64:d=1", "-c:v", "libx264",
                    str(silent_video)], check=True, capture_output=True)
    assert runner.probe_has_audio_stream(FFPROBE, silent_video) is False
    with_audio = tmp_path / "withaudio.mp4"
    subprocess.run([FFMPEG, "-y", "-f", "lavfi", "-i",
                    "color=c=black:s=64x64:d=1", "-f", "lavfi", "-i",
                    "sine=frequency=440:duration=1",
                    "-c:v", "libx264", "-c:a", "aac", "-shortest",
                    str(with_audio)], check=True, capture_output=True)
    assert runner.probe_has_audio_stream(FFPROBE, with_audio) is True


# --- Job binding (P1-1) -----------------------------------------------------
#
# ONE fixed fixture script for all binding tests. Its canonical
# empty-job_id JSON and SHA-256 are pinned as literals below so the
# Rust side can pin the same values (same fixture, same hash).
# Fixture JSON (as stored on disk, with the real job_id):
#   {"version": 1, "job_id": "<canonical id>", "presenter_id": "tyler-welch",
#    "capture_duration_sec": 45.0,
#    "segments": [
#      {"step_id": "s1", "text": "Open the valve.",
#       "source_evidence": "transcript 00:00–00:04",
#       "capture_start_sec": 0.0, "capture_end_sec": 4.2,
#       "audio_hash": null, "correction": null},
#      {"step_id": "s2", "text": "Check the gauge.",
#       "source_evidence": "transcript 00:04–00:12",
#       "capture_start_sec": 4.2, "capture_end_sec": 12.5,
#       "audio_hash": null, "correction": null}]}
# Canonical empty-job_id JSON (job_id forced to ""):
#   {"version":1,"job_id":"","presenter_id":"tyler-welch","capture_duration_sec":45.0,
#    "segments":[{"step_id":"s1","text":"Open the valve.",
#    "source_evidence":"transcript 00:00–00:04","capture_start_sec":0.0,
#    "capture_end_sec":4.2,"audio_hash":null,"correction":null},
#    {"step_id":"s2","text":"Check the gauge.",
#    "source_evidence":"transcript 00:04–00:12","capture_start_sec":4.2,
#    "capture_end_sec":12.5,"audio_hash":null,"correction":null}]}
# Canonical script SHA-256:
#   20365a7f6b97b835e373964a13e9498738ca347643f924db08eaf36161c1d34b

_BINDING_SCRIPT_HASH = (
    "20365a7f6b97b835e373964a13e9498738ca347643f924db08eaf36161c1d34b")
_BINDING_CANONICAL_JSON = (
    '{"version":1,"job_id":"","presenter_id":"tyler-welch",'
    '"capture_duration_sec":45.0,"segments":['
    '{"step_id":"s1","text":"Open the valve.",'
    '"source_evidence":"transcript 00:00\u201300:04",'
    '"capture_start_sec":0.0,"capture_end_sec":4.2,'
    '"audio_hash":null,"correction":null},'
    '{"step_id":"s2","text":"Check the gauge.",'
    '"source_evidence":"transcript 00:04\u201300:12",'
    '"capture_start_sec":4.2,"capture_end_sec":12.5,'
    '"audio_hash":null,"correction":null}]}')
_BINDING_WEIGHTS = "w" * 64
_BINDING_CAPTURE_SHA256 = "c" * 64


def _binding_script(job_id):
    """The one fixed binding fixture script, with the given job_id."""
    return {
        "version": 1, "job_id": job_id, "presenter_id": "tyler-welch",
        "capture_duration_sec": 45.0,
        "segments": [
            {"step_id": "s1", "text": "Open the valve.",
             "source_evidence": "transcript 00:00\u201300:04",
             "capture_start_sec": 0.0, "capture_end_sec": 4.2,
             "audio_hash": None, "correction": None},
            {"step_id": "s2", "text": "Check the gauge.",
             "source_evidence": "transcript 00:04\u201300:12",
             "capture_start_sec": 4.2, "capture_end_sec": 12.5,
             "audio_hash": None, "correction": None},
        ],
    }


def _binding_job_id(script_hash=None, weights=_BINDING_WEIGHTS,
                    capture_sha256=_BINDING_CAPTURE_SHA256):
    return lib.canonical_job_id(
        "tyler-welch", 1, "openvoice-v2", "checkpoints_v2_0417",
        weights, capture_sha256,
        script_hash if script_hash is not None else _BINDING_SCRIPT_HASH)


def _binding_manifest(job_id, script_hash=None,
                      capture_sha256=_BINDING_CAPTURE_SHA256):
    return {
        "version": 1, "job_id": job_id, "job_type": "narrate",
        "presenter_id": "tyler-welch", "consent_receipt_version": 1,
        "capture_file": "capture.mp4",
        "capture_path": "C:\\capture.mp4",
        "capture_sha256": capture_sha256,
        "model_id": "openvoice-v2", "model_version": "checkpoints_v2_0417",
        "script_sha256": script_hash if script_hash is not None
        else _BINDING_SCRIPT_HASH,
        "created_at": "2026-11-12T00:00:00Z", "status": "queued",
    }


def test_canonical_script_json_pinned():
    script = _binding_script("narr-0123456789abcdef")
    assert lib.canonical_script_json(script) == _BINDING_CANONICAL_JSON


def test_canonical_script_sha256_pinned():
    script = _binding_script("narr-0123456789abcdef")
    assert lib.canonical_script_sha256(script) == _BINDING_SCRIPT_HASH
    # The stored job_id must not affect the hash (empty-job_id form).
    assert lib.canonical_script_sha256(_binding_script("")) == \
        _BINDING_SCRIPT_HASH


def test_canonical_script_json_drops_unknown_keys_and_coerces_ints():
    script = _binding_script("narr-0123456789abcdef")
    script["extra_top_level"] = "not part of the Rust struct"
    script["capture_duration_sec"] = 45  # int form of the same f64
    script["segments"][0]["extra_segment_key"] = 123
    assert lib.canonical_script_json(script) == _BINDING_CANONICAL_JSON
    assert lib.canonical_script_sha256(script) == _BINDING_SCRIPT_HASH


def test_verify_job_binding_happy_path():
    job_id = _binding_job_id()
    script = _binding_script(job_id)
    assert lib.verify_job_binding(
        _binding_manifest(job_id), script, job_id,
        _BINDING_WEIGHTS) == []


def test_verify_job_binding_tampered_text_fails_hash_check():
    job_id = _binding_job_id()
    script = _binding_script(job_id)
    script["segments"][0]["text"] = "Close the valve."
    errs = lib.verify_job_binding(
        _binding_manifest(job_id), script, job_id, _BINDING_WEIGHTS)
    assert errs
    assert any("script_sha256 mismatch" in e for e in errs)


def test_verify_job_binding_tampered_timing_fails_hash_check():
    job_id = _binding_job_id()
    script = _binding_script(job_id)
    script["segments"][1]["capture_end_sec"] = 13.5
    errs = lib.verify_job_binding(
        _binding_manifest(job_id), script, job_id, _BINDING_WEIGHTS)
    assert errs
    assert any("script_sha256 mismatch" in e for e in errs)


def test_verify_job_binding_different_presenter_fails_job_id_check():
    # Same job_id string, but the script names another presenter.
    # The manifest hash is updated to the new script so (b) passes and
    # the failure lands squarely on the job-id check (c).
    job_id = _binding_job_id()
    script = _binding_script(job_id)
    script["presenter_id"] = "gabby-test"
    new_hash = lib.canonical_script_sha256(script)
    assert new_hash != _BINDING_SCRIPT_HASH
    errs = lib.verify_job_binding(
        _binding_manifest(job_id, script_hash=new_hash), script, job_id,
        _BINDING_WEIGHTS)
    assert errs
    assert any("canonical job id" in e for e in errs)
    assert not any("script_sha256 mismatch" in e for e in errs)


def test_verify_job_binding_different_capture_fails_job_id_check():
    # Same script and job_id string, but the manifest binds a different
    # capture hash: the recomputed canonical id no longer matches.
    job_id = _binding_job_id()
    script = _binding_script(job_id)
    manifest = _binding_manifest(job_id, capture_sha256="d" * 64)
    errs = lib.verify_job_binding(manifest, script, job_id, _BINDING_WEIGHTS)
    assert errs
    assert any("canonical job id" in e for e in errs)


def test_verify_job_binding_manifest_job_id_mismatch():
    job_id = _binding_job_id()
    script = _binding_script(job_id)
    manifest = _binding_manifest(job_id)
    manifest["job_id"] = "narr-0000000000000000"
    errs = lib.verify_job_binding(manifest, script, job_id, _BINDING_WEIGHTS)
    assert len(errs) == 1
    assert "manifest job_id" in errs[0]


def test_verify_job_binding_same_payload_replay_verifies():
    job_id = _binding_job_id()
    script = _binding_script(job_id)
    manifest = _binding_manifest(job_id)
    assert lib.verify_job_binding(
        manifest, script, job_id, _BINDING_WEIGHTS) == []
    assert lib.verify_job_binding(
        manifest, script, job_id, _BINDING_WEIGHTS) == []


def test_runner_process_job_rejects_tampered_script(tmp_path, monkeypatch):
    """End-to-end wiring: a tampered script fails the job closed in
    process_job BEFORE capture checks (the capture file does not even
    exist here, yet the failure reason is the binding, not the
    missing capture), with the weights source named. The weights
    receipt is valid here so the job reaches the binding check."""
    # Consent preflight must pass so the job reaches the binding check.
    pdir = tmp_path / "presenters" / "tyler-welch"
    pdir.mkdir(parents=True)
    artifact = pdir / "consent-artifact.mp4"
    artifact.write_bytes(b"fake video bytes")
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "scope": ["voice"],
        "artifact_sha256": lib.sha256_bytes(b"fake video bytes"),
        "consent_artifact_path": "consent-artifact.mp4"}))
    receipt_path = _weights_fixture(tmp_path, monkeypatch, tmp_path / "ckpt")
    # Job created with the pinned weights, then the script text
    # tampered after creation.
    script_hash = _BINDING_SCRIPT_HASH
    job_id = lib.canonical_job_id(
        "tyler-welch", 1, "openvoice-v2", "checkpoints_v2_0417",
        runner.WEIGHTS_SHA256_PINNED, _BINDING_CAPTURE_SHA256,
        script_hash)
    job_dir = tmp_path / "jobs" / job_id
    job_dir.mkdir(parents=True)
    (job_dir / ".processing").touch()
    (job_dir / "job.json").write_text(json.dumps(
        _binding_manifest(job_id, capture_sha256=_BINDING_CAPTURE_SHA256)))
    script = _binding_script(job_id)
    script["segments"][0]["text"] = "Tampered after creation."
    (job_dir / "script.json").write_text(json.dumps(script))
    rc = runner.process_job(tmp_path, job_dir, tmp_path / "ckpt",
                            "ffmpeg", "ffprobe", receipt_path)
    assert rc == 2
    result = json.loads((job_dir / "result.json").read_text())
    assert result["status"] == "failed"
    assert "job binding verification failed" in result["failure_reason"]
    assert "script_sha256 mismatch" in result["failure_reason"]
    assert "setup receipt (receipt.json)" in result["failure_reason"]
    assert (job_dir / ".failed").exists()


# --- presenter lock (fix round 2) -------------------------------------------

def test_presenter_id_valid_accepts_good_ids():
    for good in ("tyler-welch", "josh-morgan", "a", "abc-123"):
        assert lib.presenter_id_valid(good), good


def test_presenter_id_valid_rejects_bad_ids():
    for bad in ("", "-abc", "abc-", "Tyler-Welch", "a/b", "a\\b", "..",
                "a" * 65, "a_b", "a b", "a.b"):
        assert not lib.presenter_id_valid(bad), bad


def test_presenter_lock_acquire_release(tmp_path):
    root = tmp_path
    with lib.presenter_lock(root, "tyler-welch"):
        assert (root / "presenters" / "tyler-welch"
                / lib.PRESENTER_LOCK_FILE).is_file()
    # Re-acquiring after release succeeds.
    with lib.presenter_lock(root, "tyler-welch"):
        pass


# --- attempt_id_valid / resolve_contained_path (fix round 2/3, P1.1) -------

def test_attempt_id_valid_accepts_good_ids():
    for good in ("att-1", "att_2", "ATTEMPT123", "a", "a" * 128):
        assert lib.attempt_id_valid(good), good


def test_attempt_id_valid_rejects_bad_ids():
    for bad in ("", ".", "..", "../../evil", "a/b", "a\\b", "a" * 129,
                "con", "CON", "con.wav", "NUL", "com1", "lpt9.wav", "a b"):
        assert not lib.attempt_id_valid(bad), bad


def test_attempt_id_valid_rejects_non_string_input():
    assert not lib.attempt_id_valid(None)
    assert not lib.attempt_id_valid(123)


def test_resolve_contained_path_accepts_a_path_inside_root(tmp_path):
    root = tmp_path / "cache-root"
    root.mkdir()
    candidate = root / "project-a" / "step-1" / "att-1.wav"
    candidate.parent.mkdir(parents=True)
    resolved = lib.resolve_contained_path(candidate, root)
    assert resolved is not None
    assert resolved == candidate.resolve()


def test_resolve_contained_path_rejects_a_path_outside_root(tmp_path):
    root = tmp_path / "cache-root"
    root.mkdir()
    outside = tmp_path / "somewhere-else" / "att-1.wav"
    outside.parent.mkdir(parents=True)
    assert lib.resolve_contained_path(outside, root) is None


def test_resolve_contained_path_rejects_a_traversal_escape(tmp_path):
    root = tmp_path / "cache-root"
    root.mkdir()
    # Looks like it's under root textually, but ../.. walks back out.
    escaping = root / "project-a" / ".." / ".." / "escape" / "att-1.wav"
    escaping.parent.mkdir(parents=True)
    assert lib.resolve_contained_path(escaping, root) is None


def test_resolve_contained_path_rejects_a_symlinked_escape(tmp_path):
    root = tmp_path / "cache-root"
    root.mkdir()
    outside_real = tmp_path / "real-outside-dir"
    outside_real.mkdir()
    link = root / "project-a"
    try:
        link.symlink_to(outside_real, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation not permitted in this environment")
    candidate = link / "att-1.wav"
    assert lib.resolve_contained_path(candidate, root) is None


# --- fix round 30 (P1): \\?\-prefixed candidate vs. a plain root ----------
#
# Real regression, reproduced with the real repro shape: the Rust side's
# resolve_attempt_wav_path hands this function a verbatim \\?\-prefixed
# path (std::fs::canonicalize always returns that form on real Windows);
# the takes root here is a plain, non-prefixed Path.resolve(). Before this
# fix, those two representations of the identical real directory never
# compared equal, so every real synthesis call failed with
# out_wav_escapes_pptx_takes_root -- not a hypothetical, this is the exact
# shape captured live against a1880a74 in
# results/claude/pr872-narration-staging-dec17.md.

def test_resolve_contained_path_accepts_a_real_verbatim_prefixed_candidate_inside_root(tmp_path):
    root = tmp_path / "cache-root"
    root.mkdir()
    candidate = root / "project-a" / "step-1" / "att-1.wav"
    candidate.parent.mkdir(parents=True)
    # The real repro: candidate is already \\?\-prefixed (as
    # resolve_attempt_wav_path's return value is on real Windows), root is
    # plain. Build the prefixed form from the SAME real directory rather
    # than a synthetic string, so this is the real repro, not a lookalike.
    verbatim_candidate = Path("\\\\?\\" + str(candidate.parent.resolve())) / candidate.name
    resolved = lib.resolve_contained_path(verbatim_candidate, root)
    assert resolved is not None
    assert resolved == candidate.resolve()


def test_resolve_contained_path_still_rejects_a_real_verbatim_prefixed_candidate_outside_root(tmp_path):
    root = tmp_path / "cache-root"
    root.mkdir()
    outside = tmp_path / "somewhere-else" / "att-1.wav"
    outside.parent.mkdir(parents=True)
    verbatim_outside = Path("\\\\?\\" + str(outside.parent.resolve())) / outside.name
    assert lib.resolve_contained_path(verbatim_outside, root) is None


def test_resolve_contained_path_accepts_a_verbatim_prefixed_root_too(tmp_path):
    # The prefix can land on either side depending on which code path
    # resolved it first -- both directions must normalize the same way.
    root = tmp_path / "cache-root"
    root.mkdir()
    candidate = root / "project-a" / "step-1" / "att-1.wav"
    candidate.parent.mkdir(parents=True)
    verbatim_root = Path("\\\\?\\" + str(root.resolve()))
    resolved = lib.resolve_contained_path(candidate, verbatim_root)
    assert resolved is not None
    assert resolved == candidate.resolve()


def test_presenter_lock_rejects_invalid_id(tmp_path):
    with pytest.raises(ValueError, match="invalid presenter id"):
        with lib.presenter_lock(tmp_path, "../escape"):
            pass


def test_presenter_lock_is_per_presenter(tmp_path):
    with lib.presenter_lock(tmp_path, "tyler-welch"):
        with lib.presenter_lock(tmp_path, "josh-morgan"):
            pass


def test_presenter_lock_times_out_when_held(tmp_path):
    import threading

    # Hold the lock in a thread; a second acquisition with a short
    # timeout must fail closed instead of waiting out the 30 s default.
    acquired = threading.Event()
    release = threading.Event()

    def holder():
        with lib.presenter_lock(tmp_path, "tyler-welch"):
            acquired.set()
            release.wait(timeout=10)

    t = threading.Thread(target=holder, daemon=True)
    t.start()
    assert acquired.wait(timeout=5)
    try:
        with pytest.raises(TimeoutError, match="timed out"):
            with lib.presenter_lock(tmp_path, "tyler-welch", timeout=0.3):
                pass
    finally:
        release.set()
        t.join(timeout=5)


def test_presenter_lock_released_on_exception(tmp_path):
    with pytest.raises(RuntimeError, match="boom"):
        with lib.presenter_lock(tmp_path, "tyler-welch"):
            raise RuntimeError("boom")
    # The lock is free again.
    with lib.presenter_lock(tmp_path, "tyler-welch", timeout=1):
        pass


# --- output_authority_lock: fix round 5, P1.1 residual #3 -----------------
# (keyed by destination, not presenter, so two DIFFERENT presenters racing
# on the SAME final path genuinely exclude each other).

def test_output_authority_lock_times_out_when_held_for_the_same_destination(tmp_path):
    import threading

    dest = str(tmp_path / "out" / "att-1.wav")
    acquired = threading.Event()
    release = threading.Event()

    def holder():
        with lib.output_authority_lock(tmp_path, dest):
            acquired.set()
            release.wait(timeout=10)

    t = threading.Thread(target=holder, daemon=True)
    t.start()
    try:
        assert acquired.wait(timeout=5)
        with pytest.raises(TimeoutError, match="timed out"):
            with lib.output_authority_lock(tmp_path, dest, timeout=0.3):
                pass
    finally:
        release.set()
        t.join(timeout=5)


def test_output_authority_lock_is_per_destination_not_per_presenter(tmp_path):
    # The whole point of this lock (fix round 5, P1.1 residual #3): two
    # callers racing on DIFFERENT destinations must never contend on it,
    # even though `presenter_lock` alone cannot tell two presenters
    # targeting the SAME destination apart from two presenters targeting
    # different ones.
    with lib.output_authority_lock(tmp_path, str(tmp_path / "out" / "att-1.wav")):
        with lib.output_authority_lock(tmp_path, str(tmp_path / "out" / "att-2.wav")):
            pass


def test_output_authority_lock_released_on_exception(tmp_path):
    dest = str(tmp_path / "out" / "att-1.wav")
    with pytest.raises(RuntimeError, match="boom"):
        with lib.output_authority_lock(tmp_path, dest):
            raise RuntimeError("boom")
    with lib.output_authority_lock(tmp_path, dest, timeout=1):
        pass


def test_presenter_lock_cross_process_contention(tmp_path):
    """A second PROCESS holding the lock must block this process.

    flock/msvcrt locks are per open-file description, so a thread-only
    test cannot prove the cross-process exclusion the revocation
    protocol depends on (Tauri app vs runner are separate processes).
    """
    script = tmp_path / "hold_lock.py"
    script.write_text(
        "import sys, time\n"
        f"sys.path.insert(0, {str(Path(__file__).resolve().parent)!r})\n"
        "from narration_lib import presenter_lock\n"
        f"with presenter_lock({str(tmp_path)!r}, 'tyler-welch'):\n"
        "    print('holding', flush=True)\n"
        "    time.sleep(3)\n"
    )
    proc = subprocess.Popen(
        [sys.executable, str(script)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        assert proc.stdout.readline().strip() == "holding"
        with pytest.raises(TimeoutError, match="timed out"):
            with lib.presenter_lock(tmp_path, "tyler-welch", timeout=0.5):
                pass
        # After the holder exits, acquisition succeeds.
        proc.wait(timeout=10)
        with lib.presenter_lock(tmp_path, "tyler-welch", timeout=2):
            pass
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=5)


# --- runner completion publication (fix round 2) -----------------------------

def _weights_fixture(tmp_path, monkeypatch, weights_dir):
    """Fake-but-valid Chatterbox weights installation for tests.

    Writes the five manifest files with small fake contents under
    ``weights_dir``, a setup receipt bound to that directory carrying
    the pinned hash + HF revision, and monkeypatches the runner's
    per-file manifest to the fake files' real hashes. Returns the
    receipt path (str). The production manifest (the real staged
    weight bytes) is NOT used here — the validation logic, not the
    weights bytes, is under test.
    """
    fake_hashes = {}
    for rel in sorted(runner.CHATTERBOX_WEIGHTS_FILES):
        dest = Path(weights_dir) / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(f"fake chatterbox weights bytes for {rel}".encode())
        fake_hashes[rel] = lib.sha256_file(dest)
    monkeypatch.setattr(runner, "CHATTERBOX_WEIGHTS_FILES", fake_hashes)
    receipt_data = {
        "chatterbox_weights_sha256": runner.WEIGHTS_SHA256_PINNED,
        "chatterbox_weights_dir": str(weights_dir),
        "chatterbox_hf_revision": runner.CHATTERBOX_HF_REVISION,
    }
    for rel, digest in fake_hashes.items():
        receipt_data[runner._chatterbox_receipt_key(rel)] = digest
    receipt = tmp_path / "receipt.json"
    receipt.write_text(json.dumps(receipt_data))
    return str(receipt)


def _completion_spool(tmp_path, monkeypatch):
    """Spool with active consent + a valid processing job ready to run.

    Returns (root, job_dir, job_id, receipt_path). Heavy work
    (probe/enroll/TTS/render) is stubbed by the caller via
    monkeypatch; only the consent checks, binding verification,
    weights validation, and completion publication run for real.
    """
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    pdir.mkdir(parents=True)
    artifact = pdir / "consent-artifact.mp4"
    artifact.write_bytes(b"fake video bytes")
    artifact_sha = lib.sha256_bytes(b"fake video bytes")
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "scope": ["voice"],
        "artifact_sha256": artifact_sha,
        "consent_artifact_path": "consent-artifact.mp4"}))
    # The shared managed-output store captures the exact dispatch
    # authorization (consent + enrollment + model identity) after
    # enrollment and re-checks it at publication, so the spool needs a
    # real enrollment file — the stubbed enroll_presenter does not
    # write one.
    conditionals = b"fake chatterbox conditionals"
    (pdir / "conditionals.pt").write_bytes(conditionals)
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch",
        "consent_receipt_version": 1,
        "consent_artifact_sha256": artifact_sha,
        "model_id": "chatterbox",
        "model_version": runner.MODEL_VERSION,
        "model_code_commit": runner.MODEL_CODE_COMMIT,
        "weights_sha256": runner.WEIGHTS_SHA256_PINNED,
        "reference_audio_sha256": "a" * 64,
        "preprocessing_version": "chatterbox-prepare-conditionals-v1",
        "speaker_embedding_path": "conditionals.pt",
        "speaker_embedding_sha256": lib.sha256_bytes(conditionals),
        "reference_clip_path": "reference.wav",
        "created_at": "2026-12-01T00:00:00Z", "last_used_at": None,
        "status": "active"}))
    capture = tmp_path / "capture.mp4"
    capture.write_bytes(b"fake capture bytes")
    capture_sha = lib.sha256_file(capture)
    job_id = lib.canonical_job_id(
        "tyler-welch", 1, "openvoice-v2", "checkpoints_v2_0417",
        runner.WEIGHTS_SHA256_PINNED, capture_sha, _BINDING_SCRIPT_HASH)
    job_dir = root / "jobs" / job_id
    job_dir.mkdir(parents=True)
    (job_dir / ".processing").touch()
    manifest = _binding_manifest(job_id, capture_sha256=capture_sha)
    manifest["capture_path"] = str(capture)
    (job_dir / "job.json").write_text(json.dumps(manifest))
    (job_dir / "script.json").write_text(json.dumps(_binding_script(job_id)))
    receipt_path = _weights_fixture(tmp_path, monkeypatch, tmp_path / "ckpt")
    return root, job_dir, job_id, receipt_path


def _stub_heavy_runner(monkeypatch, revoke_during_render=False):
    """Stub the model/ffmpeg work out of process_job. When
    ``revoke_during_render`` is set, the fake render flips consent to
    revoked first — the verdict's interleaving: the render finished
    while consent was active, revocation landed before publication.
    """
    monkeypatch.setattr(runner, "probe_audio_duration_sec",
                        lambda *a: 45.0)
    monkeypatch.setattr(runner, "enroll_presenter",
                        lambda *a, **k: {"reference_audio_sha256": "a" * 64,
                                         "status": "active"})

    def fake_segments(*a, **k):
        # The real generator writes the segment wavs into the dir it is
        # given (the staging dir once process_job stages renders): the
        # stub must do the same, with hashes that match the bytes, or
        # the store's staged-derivative verification would refuse every
        # stubbed publication for the wrong reason.
        job_dir = Path(a[1])
        seg_dir = job_dir / "segments"
        seg_dir.mkdir(parents=True, exist_ok=True)
        results = []
        for step_id, dur in (("s1", 4.2), ("s2", 8.3)):
            data = f"fake wav {step_id}".encode()
            (seg_dir / f"{step_id}.wav").write_bytes(data)
            results.append({"step_id": step_id,
                            "audio_file": f"segments/{step_id}.wav",
                            "audio_sha256": lib.sha256_bytes(data),
                            "duration_sec": dur,
                            "real_time_factor": 0.5})
        return results, []

    monkeypatch.setattr(runner, "_generate_segments", fake_segments)

    def fake_render(root, job_dir, manifest, script, capture_path,
                    segment_wavs, captions_path, ffmpeg_bin, ffprobe_bin,
                    weights, verified_script_sha256, job_id=None):
        if revoke_during_render:
            consent_path = (root / "presenters" / "tyler-welch"
                            / "consent.json")
            consent = json.loads(consent_path.read_text())
            consent["status"] = "revoked"
            consent["revoked_at"] = "2026-11-12T09:00:00Z"
            consent["revoke_reason"] = "test revocation"
            consent_path.write_text(json.dumps(consent))
        out = job_dir / "output.mp4"
        out.write_bytes(b"fake narrated mp4")
        sha = lib.sha256_file(out)
        render = {"output_file": "output.mp4", "output_sha256": sha,
                  "output_bytes": out.stat().st_size,
                  "ffmpeg_version": "test", "ffmpeg_command": ["ffmpeg"],
                  "captions_file": "captions.vtt", "render_sec": 0.1}
        (job_dir / "render-manifest.json").write_text(json.dumps({
            "version": 1, "job_id": manifest.get("job_id", job_dir.name),
            "output_hash": sha}))
        return render, {"version": 1}

    monkeypatch.setattr(runner, "_render", fake_render)


def test_runner_completion_publishes_under_active_consent(tmp_path, monkeypatch):
    root, job_dir, job_id, receipt_path = _completion_spool(tmp_path, monkeypatch)
    _stub_heavy_runner(monkeypatch)
    rc = runner.process_job(root, job_dir, tmp_path / "ckpt",
                            "ffmpeg", "ffprobe", receipt_path)
    assert rc == 0
    result = json.loads((job_dir / "result.json").read_text())
    assert result["status"] == "done"
    assert result["render"]["output_sha256"] == lib.sha256_file(
        job_dir / "output.mp4")
    assert (job_dir / ".done").exists()
    assert not (job_dir / ".processing").exists()
    assert not (job_dir / ".failed").exists()
    outputs = json.loads(
        (root / "managed-outputs.json").read_text())["outputs"]
    assert len(outputs) == 1
    assert outputs[0]["job_id"] == job_id
    assert outputs[0]["status"] == "active"


def test_runner_completion_revoked_mid_render_fails_closed(tmp_path, monkeypatch):
    """The verdict's interleaving at the runner level: the render
    finished while consent was active, revocation landed before
    publication. The job must fail as consent_revoked and publish
    NOTHING — no result success, no managed output, no .done."""
    root, job_dir, job_id, receipt_path = _completion_spool(tmp_path, monkeypatch)
    _stub_heavy_runner(monkeypatch, revoke_during_render=True)
    rc = runner.process_job(root, job_dir, tmp_path / "ckpt",
                            "ffmpeg", "ffprobe", receipt_path)
    assert rc == 2
    result = json.loads((job_dir / "result.json").read_text())
    assert result["status"] == "failed"
    assert "consent_revoked" in result["failure_reason"]
    assert (job_dir / ".failed").exists()
    assert not (job_dir / ".done").exists()
    assert not (job_dir / "output.mp4").exists()
    assert not (job_dir / "captions.vtt").exists()
    assert not (root / "managed-outputs.json").exists()


def test_runner_completion_holds_presenter_lock(tmp_path, monkeypatch):
    """Publication happens UNDER the presenter lock: a nested lock
    acquisition attempted while result.json is being written must
    time out — proving the completion critical section is serialized
    against revocation, not merely checked before it. (The store
    writes result.json through its own atomic writer now, so the spy
    hooks that writer instead of the runner's write_json.)"""
    root, job_dir, job_id, receipt_path = _completion_spool(tmp_path, monkeypatch)
    _stub_heavy_runner(monkeypatch)
    real_atomic_write = runner.store._atomic_write_json
    lock_seen_held = []

    def spying_atomic_write(path, data):
        if Path(path).name == "result.json" and Path(path).parent == job_dir:
            try:
                with lib.presenter_lock(root, "tyler-welch", timeout=0.3):
                    lock_seen_held.append(False)
            except TimeoutError:
                lock_seen_held.append(True)
        return real_atomic_write(path, data)

    monkeypatch.setattr(runner.store, "_atomic_write_json", spying_atomic_write)
    rc = runner.process_job(root, job_dir, tmp_path / "ckpt",
                            "ffmpeg", "ffprobe", receipt_path)
    assert rc == 0
    assert lock_seen_held == [True]


# --- FR1: runner write-ahead boundary + uncertain-state preservation -----
# P1.1: the runner must render into private staging and persist the
# intent BEFORE any final is visible; a RegistryError after publication
# must preserve the durable state, never delete finals or overwrite the
# done result. P1.2: a startup recovery failure must fail closed.


def _stub_heavy_runner_crashing_render(monkeypatch):
    """Like _stub_heavy_runner, but the fake render writes its files
    then raises — a crash after render, before any publication."""
    _stub_heavy_runner(monkeypatch)

    def crashing_render(root, job_dir, manifest, script, capture_path,
                        segment_wavs, captions_path, ffmpeg_bin, ffprobe_bin,
                        weights, verified_script_sha256, job_id=None):
        out = job_dir / "output.mp4"
        out.write_bytes(b"fake narrated mp4")
        sha = lib.sha256_file(out)
        (job_dir / "render-manifest.json").write_text(json.dumps({
            "version": 1, "job_id": manifest.get("job_id", job_dir.name),
            "output_hash": sha}))
        raise RuntimeError("simulated crash after render")

    monkeypatch.setattr(runner, "_render", crashing_render)


def test_runner_crash_after_render_leaves_no_visible_final(tmp_path, monkeypatch):
    """The render finished but the process crashed before publication:
    no final may be visible at the job's public paths. The render went
    to private staging and stays there as evidence."""
    root, job_dir, job_id, receipt_path = _completion_spool(tmp_path, monkeypatch)
    _stub_heavy_runner_crashing_render(monkeypatch)
    rc = runner.process_job(root, job_dir, tmp_path / "ckpt",
                            "ffmpeg", "ffprobe", receipt_path)
    assert rc == 2
    assert not (job_dir / "output.mp4").exists()
    assert not (job_dir / "captions.vtt").exists()
    assert not (job_dir / "render-manifest.json").exists()
    assert not (job_dir / "segments").exists()
    assert not (job_dir / ".done").exists()
    assert (job_dir / ".failed").exists()
    result = json.loads((job_dir / "result.json").read_text())
    assert result["status"] == "failed"
    # The staged render is preserved as evidence, not deleted.
    staging = job_dir / ".staging"
    assert (staging / "output.mp4").exists()
    assert (staging / "captions.vtt").exists()
    assert (staging / "render-manifest.json").exists()
    assert (staging / "segments" / "s1.wav").exists()
    # Nothing was published: no intent, no registry row.
    assert store.list_intents(root)[0] == []
    assert not (root / "managed-outputs.json").exists()


def test_runner_registry_error_after_publication_preserves_state(tmp_path, monkeypatch):
    """A RegistryError raised by publication AFTER the durable intent
    exists must not destroy the committed publication: the finals, the
    done result, the .done marker and the intent all survive, and no
    failure marker overwrites them."""
    root, job_dir, job_id, receipt_path = _completion_spool(tmp_path, monkeypatch)
    _stub_heavy_runner(monkeypatch)
    # Pre-publish the job through the real store path so it is
    # COMMITTED with a done result, a .done marker and a registry row.
    auth = store.capture_authorization(root, "tyler-welch")
    render = fake_final(root, job_id)
    publish_job(root, job_id, auth, render)
    assert (job_dir / ".done").exists()
    assert store.check_access(root, kind="job", row_id=job_id)["allowed"]

    def failing_publish(*a, **k):
        raise store.RegistryError("simulated failure after registry write")

    monkeypatch.setattr(runner.store, "publish_job_output", failing_publish)
    rc = runner.process_job(root, job_dir, tmp_path / "ckpt",
                            "ffmpeg", "ffprobe", receipt_path)
    assert rc == 2
    assert (job_dir / "output.mp4").exists()
    result = json.loads((job_dir / "result.json").read_text())
    assert result["status"] == "done"
    assert (job_dir / ".done").exists()
    assert not (job_dir / ".failed").exists()
    intents, _ = store.list_intents(root)
    assert len(intents) == 1 and intents[0]["state"] == "COMMITTED"
    assert store.check_access(root, kind="job", row_id=job_id)["allowed"]


def test_runner_startup_recovery_failure_is_fail_closed(tmp_path, monkeypatch):
    """A registry that startup recovery cannot read must stop the run
    before any job is claimed — not log a warning and process the job
    against a broken inventory."""
    root, job_dir, job_id, receipt_path = _completion_spool(tmp_path, monkeypatch)
    _stub_heavy_runner(monkeypatch)
    # Leave an unresolved intent whose recovery must read the registry,
    # then corrupt the registry itself.
    auth = store.capture_authorization(root, "tyler-welch")
    _drive_to_state(root, job_id, auth, "FILES_PUBLISHED")
    (root / "managed-outputs.json").write_text("{not json")
    # Queue the job for main() to claim.
    (job_dir / ".processing").unlink()
    (job_dir / ".queued").touch()
    rc = runner.main(["--once", "--narration-root", str(root),
                      "--chatterbox-weights-dir", str(tmp_path / "ckpt"),
                      "--receipt-path", receipt_path])
    assert rc == 2
    # The job was never claimed: still queued, no failure recorded.
    assert (job_dir / ".queued").exists()
    assert not (job_dir / ".failed").exists()
    assert not (job_dir / "result.json").exists() or \
        json.loads((job_dir / "result.json").read_text())["status"] == "done"


# --- Weights receipt validation (moved-head re-review P1) ----------------
# The runner must not claim the pinned weights hash for bytes it did
# not verify. validate_weights_receipt requires a setup receipt with
# the pinned hash bound to the resolved checkpoint directory, and
# hashes the installed files against the pinned per-file manifest.


def test_weights_receipt_happy_path(tmp_path, monkeypatch):
    """Verified happy path: receipt carries the pinned hash, is bound
    to the resolved directory, carries the pinned HF revision, and
    all five files hash to the pinned manifest. Returns the pinned
    hash."""
    weights_dir = tmp_path / "chatterbox-weights"
    receipt_path = _weights_fixture(tmp_path, monkeypatch, weights_dir)
    assert runner.validate_weights_receipt(receipt_path, weights_dir) == \
        runner.WEIGHTS_SHA256_PINNED


def test_weights_receipt_custom_checkpoint_directory(tmp_path, monkeypatch):
    """resolve_chatterbox_weights_dir accepts an env/CLI directory —
    and the receipt must be bound to THAT directory. A receipt bound
    to the custom directory validates; the same receipt fails when
    the job resolves a different directory."""
    custom = tmp_path / "custom-weights"
    receipt_path = _weights_fixture(tmp_path, monkeypatch, custom)
    assert runner.validate_weights_receipt(receipt_path, custom) == \
        runner.WEIGHTS_SHA256_PINNED
    other = tmp_path / "other-weights"
    other.mkdir()
    with pytest.raises(RuntimeError, match="bound to chatterbox_weights_dir"):
        runner.validate_weights_receipt(receipt_path, other)


def test_weights_receipt_no_receipt(tmp_path, monkeypatch):
    """No receipt at all: fail closed. The pinned hash is expected
    metadata, not evidence of the installed bytes."""
    weights_dir = tmp_path / "chatterbox-weights"
    _weights_fixture(tmp_path, monkeypatch, weights_dir)
    missing = str(tmp_path / "no-such-receipt.json")
    with pytest.raises(RuntimeError, match="no setup receipt"):
        runner.validate_weights_receipt(missing, weights_dir)


def test_weights_receipt_malformed(tmp_path, monkeypatch):
    """Receipt that is not JSON, or not an object, or carries no
    usable hash: fail closed."""
    weights_dir = tmp_path / "chatterbox-weights"
    _weights_fixture(tmp_path, monkeypatch, weights_dir)
    bad = tmp_path / "bad-receipt.json"
    bad.write_text("{ not json")
    with pytest.raises(RuntimeError, match="malformed setup receipt"):
        runner.validate_weights_receipt(str(bad), weights_dir)
    empty = tmp_path / "empty-receipt.json"
    empty.write_text(json.dumps({"something_else": 1}))
    with pytest.raises(RuntimeError, match="no valid chatterbox_weights_sha256"):
        runner.validate_weights_receipt(str(empty), weights_dir)


def test_weights_receipt_mismatched_hash(tmp_path, monkeypatch):
    """Receipt hash that is not the pinned digest — a different hash,
    a short hash, or an uppercase hash: fail closed. A receipt's
    nonempty string is no longer accepted on its own."""
    weights_dir = tmp_path / "chatterbox-weights"
    receipt_path = _weights_fixture(tmp_path, monkeypatch, weights_dir)
    for bad_hash in ("0" * 64, "abc",
                     runner.WEIGHTS_SHA256_PINNED.upper()):
        receipt = tmp_path / "mismatch-receipt.json"
        receipt.write_text(json.dumps({
            "chatterbox_weights_sha256": bad_hash,
            "chatterbox_weights_dir": str(weights_dir)}))
        with pytest.raises(RuntimeError):
            runner.validate_weights_receipt(str(receipt), weights_dir)


def test_weights_receipt_wrong_directory(tmp_path, monkeypatch):
    """Receipt bound to one directory, weights resolved to another:
    fail closed. Also covers a receipt that records no directory at
    all."""
    weights_dir = tmp_path / "chatterbox-weights"
    receipt_path = _weights_fixture(tmp_path, monkeypatch, weights_dir)
    other_dir = tmp_path / "elsewhere"
    other_dir.mkdir()
    bound_elsewhere = tmp_path / "bound-elsewhere.json"
    bound_elsewhere.write_text(json.dumps({
        "chatterbox_weights_sha256": runner.WEIGHTS_SHA256_PINNED,
        "chatterbox_weights_dir": str(other_dir),
        "chatterbox_hf_revision": runner.CHATTERBOX_HF_REVISION}))
    with pytest.raises(RuntimeError, match="bound to chatterbox_weights_dir"):
        runner.validate_weights_receipt(str(bound_elsewhere), weights_dir)
    no_dir = tmp_path / "no-dir.json"
    no_dir.write_text(json.dumps({
        "chatterbox_weights_sha256": runner.WEIGHTS_SHA256_PINNED}))
    with pytest.raises(RuntimeError, match="does not record chatterbox_weights_dir"):
        runner.validate_weights_receipt(str(no_dir), weights_dir)


def test_weights_receipt_missing_checkpoint_file(tmp_path, monkeypatch):
    """An incomplete tree — one manifest file absent — fails closed,
    even with a valid receipt."""
    weights_dir = tmp_path / "chatterbox-weights"
    receipt_path = _weights_fixture(tmp_path, monkeypatch, weights_dir)
    (weights_dir / "t3_cfg.safetensors").unlink()
    with pytest.raises(RuntimeError, match="weight file missing"):
        runner.validate_weights_receipt(receipt_path, weights_dir)


def test_weights_receipt_changed_checkpoint_file(tmp_path, monkeypatch):
    """A changed weight file — same name, different bytes — fails
    closed and names the file. This is the verdict's 'replaced tree'
    leg: the receipt hash alone cannot catch it, the per-file
    manifest does."""
    weights_dir = tmp_path / "chatterbox-weights"
    receipt_path = _weights_fixture(tmp_path, monkeypatch, weights_dir)
    changed = weights_dir / "t3_cfg.safetensors"
    changed.write_bytes(b"replaced weights bytes")
    with pytest.raises(RuntimeError) as excinfo:
        runner.validate_weights_receipt(receipt_path, weights_dir)
    assert "weight file changed" in str(excinfo.value)
    assert "t3_cfg.safetensors" in str(excinfo.value)


def test_runner_process_job_rejects_missing_receipt(tmp_path, monkeypatch):
    """End-to-end: a job with active consent and a valid script fails
    closed with the weights reason when no setup receipt exists —
    before enrollment or any model work. Nothing is rendered and no
    result claims the pinned hash."""
    root, job_dir, job_id, _receipt = _completion_spool(tmp_path, monkeypatch)
    (tmp_path / "receipt.json").unlink()  # spool built a valid one
    weights_dir = tmp_path / "chatterbox-weights"
    _stub_heavy_runner(monkeypatch)
    rc = runner.process_job(root, job_dir, weights_dir,
                            "ffmpeg", "ffprobe", str(tmp_path / "receipt.json"))
    assert rc == 2
    result = json.loads((job_dir / "result.json").read_text())
    assert result["status"] == "failed"
    assert "no setup receipt" in result["failure_reason"]
    assert (job_dir / ".failed").exists()
    assert not (job_dir / ".done").exists()
    assert not (job_dir / "output.mp4").exists()



# --- #872 fix-forward: enrollment reuse / legacy migration ----------------

def _fake_enroll_stack(monkeypatch, saved):
    import types

    class FakeConds:
        def save(self, path):
            saved["path"] = Path(path)
            Path(path).write_bytes(b"re-derived-conditionals")

    class FakeModel:
        def __init__(self):
            self.conds = None

        def prepare_conditionals(self, wav_fpath, exaggeration=0.5):
            saved["prepare_call"] = (wav_fpath, exaggeration)
            self.conds = FakeConds()

    class FakeChatterboxTTS:
        @classmethod
        def from_local(cls, ckpt_dir, device):
            saved["from_local_call"] = (ckpt_dir, device)
            return FakeModel()

    fake_torch = types.ModuleType("torch")
    fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    fake_tts = types.ModuleType("chatterbox.tts")
    fake_tts.ChatterboxTTS = FakeChatterboxTTS
    fake_chatterbox = types.ModuleType("chatterbox")
    fake_chatterbox.tts = fake_tts
    monkeypatch.setitem(sys.modules, "chatterbox", fake_chatterbox)
    monkeypatch.setitem(sys.modules, "chatterbox.tts", fake_tts)
    monkeypatch.setattr(runner, "validate_weights_receipt",
                        lambda *a: runner.WEIGHTS_SHA256_PINNED)
    monkeypatch.setattr(runner, "weights_sha256",
                        lambda *a: runner.WEIGHTS_SHA256_PINNED)


def _enroll_fixture_presenter(root):
    pdir = root / "presenters" / "tyler-welch"
    pdir.mkdir(parents=True)
    (pdir / "reference.wav").write_bytes(b"fake reference audio")
    (pdir / "consent-artifact.mp4").write_bytes(b"fake video bytes")
    (pdir / "consent.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "scope": ["voice"],
        "artifact_sha256": lib.sha256_bytes(b"fake video bytes"),
        "consent_artifact_path": "consent-artifact.mp4"}))
    return pdir


def test_enroll_presenter_reenrolls_legacy_enrollment(tmp_path, monkeypatch):
    # A legacy OpenVoice enrollment marked active must not be reused:
    # enroll_presenter re-derives Chatterbox conditionals and records
    # the artifact digest (the migration/re-enroll disposition).
    root = tmp_path
    pdir = _enroll_fixture_presenter(root)
    (pdir / "speaker_embedding.json").write_bytes(b'{"se": [0.1]}')
    (pdir / "conditionals.pt").write_bytes(b"stale-conditionals")
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "model_id": "openvoice-v2",
        "speaker_embedding_path": "speaker_embedding.json"}))
    saved = {}
    _fake_enroll_stack(monkeypatch, saved)

    enrollment = runner.enroll_presenter(root, "tyler-welch",
                                         tmp_path / "weights")
    assert enrollment["model_id"] == "chatterbox"
    assert enrollment["speaker_embedding_path"] == "conditionals.pt"
    assert enrollment["speaker_embedding_sha256"] == \
        lib.sha256_bytes(b"re-derived-conditionals")
    assert (pdir / "conditionals.pt").read_bytes() == \
        b"re-derived-conditionals"
    snap = store.capture_authorization(root, "tyler-welch")
    assert snap["speaker_embedding_sha256"] == \
        enrollment["speaker_embedding_sha256"]
    # #902 fix-forward: the legacy embedding is deleted during
    # migration, not orphaned behind the new record, and the
    # revocable inventory names exactly the current assets.
    assert not (pdir / "speaker_embedding.json").exists()
    assert enrollment["revocable_artifacts"] == [
        "reference.wav", "conditionals.pt"]
    assert not [p for p in pdir.iterdir()
                if p.name.startswith(store.CONDITIONALS_STAGING_PREFIX)]


def test_enroll_presenter_migration_deletes_nested_legacy_and_staging(
        tmp_path, monkeypatch):
    # A legacy declared contained asset at a nested path, plus stale
    # enrollment staging from a killed process: both are inventoried
    # and deleted by the migration commit.
    root = tmp_path
    pdir = _enroll_fixture_presenter(root)
    (pdir / "legacy").mkdir()
    (pdir / "legacy" / "embedding.json").write_bytes(b'{"se": [0.2]}')
    (pdir / ".conditionals-staging-111-killed.pt").write_bytes(b"stale")
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "model_id": "openvoice-v2",
        "speaker_embedding_path": "legacy/embedding.json",
        "reference_clip_path": "reference.wav"}))
    saved = {}
    _fake_enroll_stack(monkeypatch, saved)

    enrollment = runner.enroll_presenter(root, "tyler-welch",
                                         tmp_path / "weights")
    assert not (pdir / "legacy" / "embedding.json").exists()
    assert not (pdir / ".conditionals-staging-111-killed.pt").exists()
    assert enrollment["revocable_artifacts"] == [
        "reference.wav", "conditionals.pt"]


def test_enroll_presenter_refuses_escaping_or_protected_legacy(
        tmp_path, monkeypatch):
    # Migration must fail closed — old record and assets intact —
    # rather than overwrite enrollment.json and orphan (or delete)
    # an asset outside the presenter dir / the consent artifact.
    for declared in ("../outside-embedding.json", "consent-artifact.mp4",
                     "consent.json"):
        root = tmp_path / declared.replace("/", "_").replace(".", "_")
        pdir = _enroll_fixture_presenter(root)
        outside = root / "presenters" / "outside-embedding.json"
        outside.write_bytes(b"outside")
        (pdir / "conditionals.pt").write_bytes(b"stale-conditionals")
        legacy_record = {
            "version": 1, "presenter_id": "tyler-welch", "status": "active",
            "model_id": "openvoice-v2",
            "speaker_embedding_path": declared}
        (pdir / "enrollment.json").write_text(json.dumps(legacy_record))
        saved = {}
        _fake_enroll_stack(monkeypatch, saved)

        with pytest.raises(RuntimeError):
            runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
        assert json.loads((pdir / "enrollment.json").read_text()) == \
            legacy_record
        assert (pdir / "conditionals.pt").read_bytes() == \
            b"stale-conditionals"
        assert outside.read_bytes() == b"outside"
        assert (pdir / "consent-artifact.mp4").is_file()
        assert (pdir / "consent.json").is_file()


def _alias_fixture(tmp_path, monkeypatch, declared, setup=None):
    root = tmp_path
    pdir = _enroll_fixture_presenter(root)
    (pdir / "conditionals.pt").write_bytes(b"stale-conditionals")
    if setup is not None:
        setup(pdir)
    legacy_record = {
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "model_id": "openvoice-v2",
        "speaker_embedding_path": declared}
    (pdir / "enrollment.json").write_text(json.dumps(legacy_record))
    saved = {}
    _fake_enroll_stack(monkeypatch, saved)
    with pytest.raises(RuntimeError):
        runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
    # Fail closed BEFORE mutation: old record, consent record and
    # artifact, and current conditionals all intact.
    assert json.loads((pdir / "enrollment.json").read_text()) == legacy_record
    assert (pdir / "consent.json").is_file()
    assert (pdir / "consent-artifact.mp4").read_bytes() == b"fake video bytes"
    assert (pdir / "conditionals.pt").read_bytes() == b"stale-conditionals"
    return pdir


def test_enroll_presenter_refuses_case_alias_of_protected(tmp_path, monkeypatch):
    # Windows case-insensitive alias: CONSENT.JSON names consent.json
    # there while bypassing an exact case-sensitive protected check.
    # Refuse conservatively on every platform.
    _alias_fixture(tmp_path / "a", monkeypatch, "CONSENT.JSON")
    _alias_fixture(tmp_path / "b", monkeypatch, "Consent-Artifact.MP4")
    _alias_fixture(tmp_path / "c", monkeypatch, "REVOCATION-20261228.JSON")


def test_enroll_presenter_refuses_parent_symlink_alias(tmp_path, monkeypatch):
    # alias -> presenter root, so alias/consent.json resolves to the
    # protected record and alias/<blob> resolves inside: containment
    # alone must not bless either.
    def setup(pdir):
        (pdir / "derived-blob.json").write_bytes(b"derived bytes")
        try:
            (pdir / "alias").symlink_to(pdir, target_is_directory=True)
        except OSError:
            pytest.skip("symlink creation not permitted in this environment")
    pdir = _alias_fixture(tmp_path / "a", monkeypatch,
                          "alias/consent.json", setup)
    assert (pdir / "derived-blob.json").read_bytes() == b"derived bytes"
    pdir = _alias_fixture(tmp_path / "b", monkeypatch,
                          "alias/derived-blob.json", setup)
    assert (pdir / "derived-blob.json").read_bytes() == b"derived bytes"


def test_enroll_presenter_refuses_leaf_symlink_to_contained_blob(
        tmp_path, monkeypatch):
    # Leaf symlink to a contained but UNLISTED derived blob: unlinking
    # the link only would leave the target bytes behind while the
    # inventory trim declares them gone.
    def setup(pdir):
        (pdir / "derived-blob.json").write_bytes(b"derived bytes")
        try:
            (pdir / "linked.json").symlink_to(pdir / "derived-blob.json")
        except OSError:
            pytest.skip("symlink creation not permitted in this environment")
    pdir = _alias_fixture(tmp_path, monkeypatch, "linked.json", setup)
    assert (pdir / "derived-blob.json").read_bytes() == b"derived bytes"
    assert os.path.lexists(pdir / "linked.json")


def test_enroll_presenter_refuses_hardlink_alias(tmp_path, monkeypatch):
    # Hardlink alias: deleting the declared name leaves the same
    # bytes alive under the other name (here the consent record
    # itself, and an unlisted second name for a derived blob).
    def setup_consent(pdir):
        try:
            os.link(pdir / "consent.json", pdir / "legacy.json")
        except OSError:
            pytest.skip("hardlink creation not permitted in this environment")
    _alias_fixture(tmp_path / "a", monkeypatch, "legacy.json", setup_consent)

    def setup_blob(pdir):
        (pdir / "derived-blob.json").write_bytes(b"derived bytes")
        try:
            os.link(pdir / "derived-blob.json", pdir / "legacy.json")
        except OSError:
            pytest.skip("hardlink creation not permitted in this environment")
    pdir = _alias_fixture(tmp_path / "b", monkeypatch, "legacy.json",
                          setup_blob)
    assert (pdir / "derived-blob.json").read_bytes() == b"derived bytes"
    assert (pdir / "legacy.json").read_bytes() == b"derived bytes"


def test_enroll_presenter_deletes_distinct_case_variant_legacy(
        tmp_path, monkeypatch):
    # #959 P1-B: legacy/extra.bin and legacy/EXTRA.bin are distinct
    # single-link files on a case-sensitive filesystem. The prior
    # inventory naming both must keep both entries through
    # re-enrollment so both are deleted — a casefold dedupe dropped
    # one and lost the only durable record of its bytes. On a
    # case-insensitive volume the second write names the same file;
    # then it is deleted once under either spelling.
    root = tmp_path
    pdir = _enroll_fixture_presenter(root)
    (pdir / "legacy").mkdir()
    (pdir / "legacy" / "extra.bin").write_bytes(b"lower derived bytes")
    (pdir / "legacy" / "EXTRA.bin").write_bytes(b"upper derived bytes")
    lower_id = runner._artifact_identity(pdir / "legacy" / "extra.bin")
    upper_id = runner._artifact_identity(pdir / "legacy" / "EXTRA.bin")
    distinct = lower_id != upper_id
    if distinct:
        assert (pdir / "legacy" / "extra.bin").read_bytes() == \
            b"lower derived bytes"
        assert (pdir / "legacy" / "EXTRA.bin").read_bytes() == \
            b"upper derived bytes"
    (pdir / "conditionals.pt").write_bytes(b"stale-conditionals")
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "model_id": "openvoice-v2",
        "speaker_embedding_path": "conditionals.pt",
        "reference_clip_path": "reference.wav",
        "revocable_artifacts": [
            "reference.wav", "conditionals.pt",
            "legacy/extra.bin", "legacy/EXTRA.bin"]}))
    saved = {}
    _fake_enroll_stack(monkeypatch, saved)

    enrollment = runner.enroll_presenter(root, "tyler-welch",
                                         tmp_path / "weights")
    assert not (pdir / "legacy" / "extra.bin").exists()
    assert not (pdir / "legacy" / "EXTRA.bin").exists()
    assert (pdir / "reference.wav").read_bytes() == b"fake reference audio"
    assert enrollment["revocable_artifacts"] == [
        "reference.wav", "conditionals.pt"]


def test_collect_inventory_case_alias_of_current_never_superseded(
        tmp_path):
    # Insensitive-alias control + distinct-name proof at the
    # inventory seam: a prior REFERENCE.WAV entry is superseded
    # (deleted after commit) only when it is a proven distinct file
    # from the current reference.wav; when both names are the same
    # proven file it collapses and is never superseded, so cleanup
    # cannot delete the current reference under its alias.
    pdir = _enroll_fixture_presenter(tmp_path)
    (pdir / "conditionals.pt").write_bytes(b"stale-conditionals")
    alias_path = pdir / "REFERENCE.WAV"
    if not alias_path.exists():
        # Case-sensitive volume: a distinct REFERENCE.WAV file.
        alias_path.write_bytes(b"distinct upper reference bytes")
    same_file = os.path.samefile(alias_path, pdir / "reference.wav")
    existing = {
        "revocable_artifacts": ["REFERENCE.WAV"],
        "reference_clip_path": "reference.wav",
    }
    inventory, superseded = runner._collect_revocable_inventory(
        pdir, existing, "reference.wav",
        runner._protected_artifacts(
            {"consent_artifact_path": "consent-artifact.mp4"}))
    assert "reference.wav" in inventory
    if same_file:
        assert "REFERENCE.WAV" not in inventory
        assert "REFERENCE.WAV" not in superseded
        assert "reference.wav" not in superseded
    else:
        assert "REFERENCE.WAV" in inventory
        assert "REFERENCE.WAV" in superseded
        assert "reference.wav" not in superseded


def test_collect_inventory_unprovable_case_variant_identity_refuses(
        tmp_path, monkeypatch):
    # Identity uncertainty fails closed (#959 P1-B): present
    # case-variant files whose filesystem identity cannot be proven
    # must not be collapsed (dropping evidence) or superseded
    # (deleting a possible current asset under its alias). The
    # monkeypatched probe simulates a filesystem with no usable
    # inode/file index; the refusal is the logic under test.
    pdir = _enroll_fixture_presenter(tmp_path)
    (pdir / "conditionals.pt").write_bytes(b"stale-conditionals")
    (pdir / "legacy").mkdir()
    (pdir / "legacy" / "extra.bin").write_bytes(b"lower derived bytes")
    (pdir / "legacy" / "EXTRA.bin").write_bytes(b"upper derived bytes")
    if runner._artifact_identity(pdir / "legacy" / "extra.bin") == \
            runner._artifact_identity(pdir / "legacy" / "EXTRA.bin"):
        pytest.skip("case-insensitive volume: no distinct case variants")
    real_identity = runner._artifact_identity

    def unprovable(path):
        if Path(path).name.casefold() == "extra.bin":
            return False
        return real_identity(path)

    monkeypatch.setattr(runner, "_artifact_identity", unprovable)
    existing = {
        "revocable_artifacts": ["legacy/extra.bin", "legacy/EXTRA.bin"],
    }
    with pytest.raises(RuntimeError, match="identity"):
        runner._collect_revocable_inventory(
            pdir, existing, "reference.wav", frozenset())
    # Nothing was deleted or collapsed: both files intact.
    assert (pdir / "legacy" / "extra.bin").read_bytes() == \
        b"lower derived bytes"
    assert (pdir / "legacy" / "EXTRA.bin").read_bytes() == \
        b"upper derived bytes"


def test_enroll_presenter_reuse_heals_orphaned_legacy(tmp_path, monkeypatch):
    # Pre-fix migration already replaced the record: contract
    # enrollment + orphaned speaker_embedding.json. The reuse path
    # deletes the orphan instead of leaving it for revocation to miss.
    root = tmp_path
    pdir = _enroll_fixture_presenter(root)
    saved = {}
    _fake_enroll_stack(monkeypatch, saved)
    runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
    (pdir / "speaker_embedding.json").write_bytes(b'{"se": [0.3]}')
    saved.clear()

    again = runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
    assert "prepare_call" not in saved, "contract enrollment must be reused"
    assert not (pdir / "speaker_embedding.json").exists()
    assert again["revocable_artifacts"] == [
        "reference.wav", "conditionals.pt"]


def test_enroll_presenter_cleanup_failure_retains_inventory(
        tmp_path, monkeypatch):
    # Deletion failure after the inventory commit: enrollment raises,
    # the durable inventory still names the legacy asset, and the
    # next enroll (reuse path) retries and completes the cleanup.
    root = tmp_path
    pdir = _enroll_fixture_presenter(root)
    (pdir / "speaker_embedding.json").write_bytes(b'{"se": [0.4]}')
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "model_id": "openvoice-v2",
        "speaker_embedding_path": "speaker_embedding.json"}))
    saved = {}
    _fake_enroll_stack(monkeypatch, saved)
    real_delete = runner._delete_revocable_artifact

    def failing_delete(presenter_dir, rel, protected=frozenset()):
        if rel == "speaker_embedding.json":
            raise RuntimeError("cannot delete derived asset "
                               "speaker_embedding.json: locked")
        return real_delete(presenter_dir, rel)

    monkeypatch.setattr(runner, "_delete_revocable_artifact", failing_delete)
    with pytest.raises(RuntimeError, match="cleanup incomplete"):
        runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
    on_disk = json.loads((pdir / "enrollment.json").read_text())
    assert on_disk["speaker_embedding_path"] == "conditionals.pt"
    assert "speaker_embedding.json" in on_disk["revocable_artifacts"]
    assert (pdir / "speaker_embedding.json").exists()

    monkeypatch.setattr(runner, "_delete_revocable_artifact", real_delete)
    again = runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
    assert not (pdir / "speaker_embedding.json").exists()
    assert again["revocable_artifacts"] == [
        "reference.wav", "conditionals.pt"]


def test_enroll_presenter_reuses_only_contract_enrollment(
        tmp_path, monkeypatch):
    # A consistent contract enrollment is reused without re-deriving;
    # the same record with its recorded digest stripped (pre-fix
    # Chatterbox record) is re-enrolled instead of trusted.
    root = tmp_path
    pdir = _enroll_fixture_presenter(root)
    saved = {}
    _fake_enroll_stack(monkeypatch, saved)
    first = runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
    assert saved["prepare_call"][0] == str(pdir / "reference.wav")

    saved.clear()
    again = runner.enroll_presenter(root, "tyler-welch", tmp_path / "weights")
    assert again["speaker_embedding_sha256"] == \
        first["speaker_embedding_sha256"]
    assert "prepare_call" not in saved, "contract enrollment must be reused"

    record = json.loads((pdir / "enrollment.json").read_text())
    del record["speaker_embedding_sha256"]
    (pdir / "enrollment.json").write_text(json.dumps(record))
    saved.clear()
    migrated = runner.enroll_presenter(root, "tyler-welch",
                                       tmp_path / "weights")
    assert "prepare_call" in saved, "digest-less record must re-enroll"
    assert migrated["speaker_embedding_sha256"] == \
        lib.sha256_bytes(b"re-derived-conditionals")
