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


def _write_active_enrollment(pdir: Path):
    """Fix round 2 (P1.2 residual): _publish_synthesis_output now
    re-checks enrollment is active under the presenter lock, same as it
    already re-checked consent -- any test exercising the publish gate
    for something OTHER than that new check must set this up too."""
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": pdir.name, "status": "active",
    }))


# --- _publish_synthesis_output: the P1 consent-lifecycle fix ---------------

def test_publish_succeeds_and_renames_atomically_when_consent_is_active(tmp_path, monkeypatch):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _write_active_enrollment(pdir)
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
    _write_active_enrollment(pdir)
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
    _write_active_enrollment(pdir)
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
    _write_active_enrollment(pdir)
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

def test_publish_fails_closed_when_final_wav_already_exists(tmp_path, monkeypatch):
    # Fix round 4 (P1.1 residual): the existence check callers run before
    # even starting synthesis is preflight-only -- two concurrent callers
    # for the same destination can both pass it. This is the check that
    # actually matters, taken under the same presenter_lock as the
    # rename, so it must fire even though the EARLIER preflight check
    # (in synthesize_text) would have let this call through.
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _write_active_enrollment(pdir)
    _stub_duration(monkeypatch)
    partial = root / "out.wav.attempt-race.partial"
    partial.write_bytes(b"RIFF....WAVEfake-new-take")
    final = root / "out.wav"
    final.write_bytes(b"RIFF....WAVEfake-already-there")

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-race", partial, final, "ffprobe")

    assert published is False
    assert reason == "final_already_published"
    assert audio_sha256 is None
    assert final.read_bytes() == b"RIFF....WAVEfake-already-there", \
        "the existing published take must never be clobbered"
    assert not partial.exists(), "the losing attempt's own partial must still be cleaned up"


# --- _publish_synthesis_output: fix round 5, P1.1 residual #3 -- a lock
# shared across presenters, not scoped to one, must serialize the
# existence-check-then-replace for the SAME destination.

def test_publish_serializes_two_different_presenters_racing_the_same_destination(tmp_path, monkeypatch):
    # FR4 finding: presenter_lock(root, presenter_id) is keyed by
    # PRESENTER, so two DIFFERENT presenters racing to publish to the
    # SAME final path each took a DIFFERENT lock and neither excluded
    # the other -- both could see "absent" and both os.replace, the
    # second silently clobbering the first. Forces a genuine overlap:
    # presenter A is paused (via a patched sha256_file) WHILE HOLDING
    # output_authority_lock, so presenter B's publish attempt for the
    # SAME destination must really block on the lock, not merely run
    # sequentially by test-code coincidence.
    import threading

    root = tmp_path
    for presenter_id in ("tyler-welch", "jordan-lee"):
        pdir = root / "presenters" / presenter_id
        _write_consent(pdir)
        _write_active_enrollment(pdir)
    _stub_duration(monkeypatch)

    final = root / "out.wav"
    partial_a = root / "out.wav.attempt-a.partial"
    partial_a.write_bytes(b"RIFF....WAVE-presenter-A-take")
    partial_b = root / "out.wav.attempt-b.partial"
    partial_b.write_bytes(b"RIFF....WAVE-presenter-B-take")

    a_entered_lock = threading.Event()
    b_may_proceed = threading.Event()
    real_sha256_file = runner.sha256_file

    def paced_sha256_file(path):
        # Only presenter A's call (identifiable by its partial file) pauses
        # here, deliberately holding output_authority_lock open long enough
        # for presenter B's concurrent call to actually reach (and block
        # on) the same lock -- not just "run after" by accident.
        if path == partial_a:
            a_entered_lock.set()
            b_may_proceed.wait(timeout=5)
        return real_sha256_file(path)

    monkeypatch.setattr(runner, "sha256_file", paced_sha256_file)

    results = {}

    def run_a():
        results["a"] = runner._publish_synthesis_output(
            root, "tyler-welch", "attempt-a", partial_a, final, "ffprobe")

    def run_b():
        assert a_entered_lock.wait(timeout=5), "presenter A never reached the locked section"
        results["b"] = runner._publish_synthesis_output(
            root, "jordan-lee", "attempt-b", partial_b, final, "ffprobe")

    t_a = threading.Thread(target=run_a)
    t_b = threading.Thread(target=run_b)
    t_a.start()
    t_b.start()
    # Give B a real chance to attempt (and block on) the lock before A
    # is allowed to finish and release it.
    import time as _time
    _time.sleep(0.3)
    b_may_proceed.set()
    t_a.join(timeout=10)
    t_b.join(timeout=10)

    published_a, reason_a, _sha_a, _dur_a = results["a"]
    published_b, reason_b, _sha_b, _dur_b = results["b"]
    assert published_a is True, reason_a
    assert published_b is False
    assert reason_b == "final_already_published"
    assert final.read_bytes() == b"RIFF....WAVE-presenter-A-take", \
        "presenter A's take must not have been clobbered by presenter B"
    assert not partial_b.exists(), "the losing presenter's own partial must still be cleaned up"


def test_publish_rejects_a_second_destination_for_an_already_registered_attempt_id(tmp_path, monkeypatch):
    # Fix round 5, P1.1 residual #2 enforced at the actual publish boundary
    # (not only inside upsert_pptx_managed_output directly): the SAME
    # attempt_id publishing to a SECOND, different destination must be
    # refused BEFORE os.replace runs, so no orphan (unregistered) final
    # file is ever created at the second destination.
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _write_active_enrollment(pdir)
    _stub_duration(monkeypatch)

    final_1 = root / "project-a" / "step-1" / "out.wav"
    final_1.parent.mkdir(parents=True)
    partial_1 = root / "project-a" / "step-1" / "out.wav.attempt-x.partial"
    partial_1.write_bytes(b"RIFF....WAVE-first-destination")
    published_1, reason_1, _sha_1, _dur_1 = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-x", partial_1, final_1, "ffprobe")
    assert published_1 is True, reason_1

    final_2 = root / "project-b" / "step-9" / "out.wav"
    final_2.parent.mkdir(parents=True)
    partial_2 = root / "project-b" / "step-9" / "out.wav.attempt-x.partial"
    partial_2.write_bytes(b"RIFF....WAVE-second-destination")
    published_2, reason_2, sha_2, dur_2 = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-x", partial_2, final_2, "ffprobe")

    assert published_2 is False
    assert reason_2 == "attempt_id_conflicts_with_different_destination"
    assert sha_2 is None and dur_2 is None
    assert not final_2.exists(), "a rejected conflict must never create an orphan final file"
    assert not partial_2.exists(), "the rejected attempt's own partial must still be cleaned up"
    assert final_1.read_bytes() == b"RIFF....WAVE-first-destination", \
        "the first, genuinely-registered destination must be completely unaffected"


def test_upsert_pptx_managed_output_raises_rather_than_silently_resetting_a_malformed_registry(tmp_path):
    # Fix round 4 (P1.2 residual): a malformed registry file used to be
    # silently treated as empty, which would durably delete every other
    # presenter's/job's previously-recorded output on the very next
    # write. It must now fail loudly instead.
    root = tmp_path
    (root / "managed-outputs.json").write_text("{not valid json at all")
    with pytest.raises(Exception):
        runner.upsert_pptx_managed_output(root, "tyler-welch", "attempt-1",
                                          str(root / "out.wav"), "a" * 64)
    # The malformed file itself must be left exactly as found -- never
    # overwritten with an empty registry as a side effect of the failed
    # attempt to parse it.
    assert (root / "managed-outputs.json").read_text() == "{not valid json at all"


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


# --- synthesize_text: fix round 2, P1.2 residual -- no lazy auto-enroll ----

def test_synthesize_text_refuses_rather_than_lazily_enrolling_a_missing_voice(tmp_path):
    # Consent is active, but there is no enrollment.json at all. The
    # explicit prior blocker: this must NEVER trigger enroll_presenter()
    # as a side effect -- it must fail closed with a clear reason.
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    out_wav = root / "out.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe")
    assert result == {"status": "failed", "failure_reason": "not_enrolled"}
    assert not out_wav.exists()
    # No enrollment.json must have been created as a side effect.
    assert not (pdir / "enrollment.json").is_file()


def test_synthesize_text_refuses_an_inactive_enrollment_without_reactivating_it(tmp_path):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    (pdir / "enrollment.json").write_text(json.dumps(
        {"version": 1, "presenter_id": "tyler-welch", "status": "revoked"}))
    out_wav = root / "out.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe")
    assert result == {"status": "failed", "failure_reason": "not_enrolled"}
    assert not out_wav.exists()


# --- synthesize_text: fix round 2, P1.1 residual -- standalone-CLI path ----
# validation (attempt_id grammar, cache-root containment, no-clobber), all
# enforced INSIDE synthesize_text so the standalone CLI can never bypass
# it the way the Rust-mediated path never could.

def _active_voice(root: Path, presenter_id="tyler-welch"):
    pdir = root / "presenters" / presenter_id
    _write_consent(pdir)
    _write_active_enrollment(pdir)
    return pdir


def _owned_project_step(local_app_data: Path, project_id="project-a", step_id="step-1",
                        slide_id="1"):
    """Fix round 5 (P1.1 residual #1): writes a real, well-formed
    ``project.json`` at the exact location/shape
    ``verify_project_owns_step`` reads (see ``narration_lib.py``), so a
    test exercising ``synthesize_text`` past the ownership check can use
    a project/step pair that is genuinely owned, not merely syntactically
    valid. ``step_id`` must be ``step-cover``, ``step-ending``, or
    ``f"step-{slide_id}"`` to actually be owned by the written manifest."""
    project_dir = local_app_data / "FORGE Capture" / "PptxVideos" / project_id
    project_dir.mkdir(parents=True, exist_ok=True)
    (project_dir / "project.json").write_text(json.dumps({
        "schemaVersion": "PptxVideoProjectV1",
        "id": project_id,
        "source": {"sha256": "a" * 64},
        "slides": [{"id": slide_id, "selected": True}],
    }))
    return project_dir


def test_synthesize_text_rejects_an_invalid_attempt_id(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = (tmp_path / "AppData" / "Local" / "FORGE Capture"
               / "pptx-narration-audio" / "../../evil.wav")
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="../../evil")
    assert result["status"] == "failed"
    assert result["failure_reason"] == "invalid_attempt_id"
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_outside_the_synthesis_cache_root(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    # Entirely outside the FORGE Capture / pptx-narration-audio tree.
    out_wav = tmp_path / "somewhere-else" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result["status"] == "failed"
    assert result["failure_reason"] == "out_wav_escapes_synthesis_cache_root"
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_name_that_does_not_match_the_attempt_id(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    cache_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = cache_root / "project-a" / "step-1" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-DIFFERENT")
    assert result["status"] == "failed"
    assert result["failure_reason"] == "out_wav_name_does_not_match_attempt_id"
    assert not out_wav.exists()


def test_synthesize_text_rejects_a_missing_attempt_id(tmp_path, monkeypatch):
    # Fix round 4 (P1.1 residual): attempt_id was previously only
    # validated IF SUPPLIED -- a caller that simply omitted it bypassed
    # the boundary entirely rather than failing it. Every invocation now
    # requires one.
    root = tmp_path
    _active_voice(root)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = (tmp_path / "AppData" / "Local" / "FORGE Capture"
               / "pptx-narration-audio" / "att-1.wav")
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe")
    assert result == {"status": "failed", "failure_reason": "invalid_attempt_id"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_a_missing_localappdata_rather_than_skipping_containment(tmp_path, monkeypatch):
    # Fix round 4 (P1.1 residual): the containment check was previously
    # CONDITIONAL on LOCALAPPDATA being set -- an environment where it is
    # absent (or deliberately unset by a caller) bypassed the containment
    # boundary entirely instead of failing it.
    root = tmp_path
    _active_voice(root)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    out_wav = tmp_path / "anywhere" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "synthesis_cache_root_unavailable"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_a_concurrent_duplicate_attempt_sharing_a_tmp_dir(tmp_path, monkeypatch):
    # Fix round 4 (P1.1 residual): `tmp_dir.mkdir(..., exist_ok=True)`
    # could not tell legitimate reentry apart from a second concurrent
    # caller racing on the exact same attempt_id. Simulates the race
    # directly: the tmp dir this call is about to create already exists
    # (as it would if another in-flight call for the same attempt_id got
    # there first).
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-1", slide_id="1")
    out_dir = cache_root / "project-a" / "step-1"
    out_wav = out_dir / "att-1.wav"
    (out_dir / ".tmp-att-1").mkdir(parents=True)

    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "attempt_tmp_dir_already_exists"}
    assert not out_wav.exists()


def test_synthesize_text_refuses_to_clobber_an_existing_final_take(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-1", slide_id="1")
    out_dir = cache_root / "project-a" / "step-1"
    out_dir.mkdir(parents=True)
    out_wav = out_dir / "att-1.wav"
    out_wav.write_bytes(b"an existing published take")
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result["status"] == "failed"
    assert result["failure_reason"] == "out_wav_already_exists"
    # The existing file must be completely untouched.
    assert out_wav.read_bytes() == b"an existing published take"


def test_synthesize_text_rejects_an_out_wav_hierarchy_that_is_too_shallow(tmp_path, monkeypatch):
    # Fix round 4 (P1.1 residual): containment alone accepted ANY in-root
    # hierarchy, including one with no project/step nesting at all. The
    # Rust layer only ever constructs <cache_root>/<project>/<step>/<attempt>.wav;
    # a direct CLI caller pointing straight at the cache root must be
    # refused the same way.
    root = tmp_path
    _active_voice(root)
    cache_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = cache_root / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_shape_invalid"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_hierarchy_that_is_too_deep(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    cache_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = cache_root / "project-a" / "step-1" / "extra-level" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_shape_invalid"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_hierarchy_with_a_reserved_device_name_component(tmp_path, monkeypatch):
    # A project/step segment shaped like a Windows reserved device name
    # must be refused the same way attempt_id itself already is.
    root = tmp_path
    _active_voice(root)
    cache_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = cache_root / "con" / "step-1" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_shape_invalid"}
    assert not out_wav.exists()


# --- synthesize_text: fix round 5, P1.1 residual #1 -- real project/step --
# ownership, not merely syntactically-valid path shape.

def test_synthesize_text_rejects_an_out_wav_under_a_project_that_does_not_exist_at_all(tmp_path, monkeypatch):
    # FR4 finding: "<cache>/made-up-project/made-up-step/<attempt>.wav"
    # passed every prior check even though neither the project nor the
    # step exists -- no project.json is written at all here.
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    out_wav = cache_root / "made-up-project" / "made-up-step" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_not_owned"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_whose_manifest_id_does_not_match_the_project_dir(tmp_path, monkeypatch):
    # A project.json exists, but its own embedded "id" does not match the
    # project_id directory it was found under (e.g. a copied/renamed
    # project on disk) -- must still be refused, not trusted on path
    # location alone.
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    project_dir = local_app_data / "FORGE Capture" / "PptxVideos" / "project-a"
    project_dir.mkdir(parents=True)
    (project_dir / "project.json").write_text(json.dumps({
        "schemaVersion": "PptxVideoProjectV1",
        "id": "a-completely-different-project-id",
        "source": {"sha256": "a" * 64},
        "slides": [{"id": "1", "selected": True}],
    }))
    out_wav = cache_root / "project-a" / "step-1" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_not_owned"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_a_syntactically_valid_step_not_owned_by_the_real_project(tmp_path, monkeypatch):
    # The project is real, but the step_id does not correspond to any
    # slide, cover, or ending step actually in its manifest.
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-1", slide_id="1")
    out_wav = cache_root / "project-a" / "step-99" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_not_owned"}
    assert not out_wav.exists()


def test_synthesize_text_accepts_cover_and_ending_steps_for_any_real_project(tmp_path, monkeypatch):
    # step-cover/step-ending are always owned by any real project
    # (mirrors the Rust side's verify_project_owns_step) -- this must
    # pass the ownership gate and reach the next (no-clobber) check,
    # not be refused as unowned.
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-cover", slide_id="1")
    out_dir = cache_root / "project-a" / "step-cover"
    out_dir.mkdir(parents=True)
    out_wav = out_dir / "att-1.wav"
    out_wav.write_bytes(b"an existing published take")
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    # Ownership passed; the next real check (no-clobber) is what actually
    # refuses this call -- proves the ownership gate did not itself block
    # a legitimately-owned step-cover.
    assert result == {"status": "failed", "failure_reason": "out_wav_already_exists"}


def _project_with_raw_slides(local_app_data: Path, project_id: str, slides: list):
    """Writes a project.json with an arbitrary, possibly-malformed
    ``slides`` list verbatim -- for exercising verify_project_owns_step's
    manifest-shape validation directly (fix round 6, P1.1 residual #1:
    it must mirror Rust's check_manifest_shape exactly, not just coerce
    whatever is in each slide's ``id`` field into a matchable string)."""
    project_dir = local_app_data / "FORGE Capture" / "PptxVideos" / project_id
    project_dir.mkdir(parents=True, exist_ok=True)
    (project_dir / "project.json").write_text(json.dumps({
        "schemaVersion": "PptxVideoProjectV1",
        "id": project_id,
        "source": {"sha256": "a" * 64},
        "slides": slides,
    }))


@pytest.mark.parametrize("slides,asked_step", [
    # Numeric id: the old f"step-{slide.get('id')}" coercion turned this
    # into the matchable string "step-5" instead of refusing it outright.
    ([{"id": 5, "selected": True}], "step-5"),
    # Missing id entirely: the old coercion produced "step-None", which
    # could only ever match a request for literally "step-None" -- but
    # the manifest itself is still malformed and must be rejected, not
    # silently treated as merely "that slide doesn't match".
    ([{"id": None, "selected": True}], "step-1"),
    # Duplicate ids: Rust's check_manifest_shape rejects this manifest
    # outright via its HashSet::insert check -- must refuse the whole
    # manifest, not just deduplicate and proceed.
    ([{"id": "1", "selected": True}, {"id": "1", "selected": False}], "step-1"),
    # selected present but not a bool (Rust checks v.is_boolean(), not
    # merely presence) -- must reject the whole manifest.
    ([{"id": "1", "selected": "yes"}], "step-1"),
    # selected missing entirely.
    ([{"id": "1"}], "step-1"),
    # A slide entry that is not even an object.
    (["not-a-dict"], "step-1"),
])
def test_synthesize_text_rejects_a_malformed_manifest_even_for_a_syntactically_matching_step(
        tmp_path, monkeypatch, slides, asked_step):
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _project_with_raw_slides(local_app_data, "project-a", slides)
    out_wav = cache_root / "project-a" / asked_step / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_not_owned"}
    assert not out_wav.exists()


def test_synthesize_text_still_accepts_a_well_formed_multi_slide_manifest(tmp_path, monkeypatch):
    # Positive control: a manifest with several genuinely well-formed,
    # uniquely-identified slides (unlike the single-slide helper used
    # elsewhere) must still be accepted for a real slide id -- the
    # stricter fix round 6 validation must not have become so strict it
    # rejects legitimately well-formed manifests.
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    cache_root = local_app_data / "FORGE Capture" / "pptx-narration-audio"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _project_with_raw_slides(local_app_data, "project-a", [
        {"id": "1", "selected": True},
        {"id": "2", "selected": False},
        {"id": "3", "selected": True},
    ])
    out_dir = cache_root / "project-a" / "step-2"
    out_dir.mkdir(parents=True)
    out_wav = out_dir / "att-1.wav"
    out_wav.write_bytes(b"an existing published take")
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    # Ownership passed; the no-clobber check is what refuses this call --
    # proves the manifest-shape validation did not itself block a real,
    # well-formed multi-slide manifest.
    assert result == {"status": "failed", "failure_reason": "out_wav_already_exists"}


def test_upsert_pptx_managed_output_rejects_the_same_attempt_id_at_a_different_destination(tmp_path):
    # Fix round 4 (P1.1 residual, WRONG DIRECTION) keyed dedup on
    # (job_id, output_file) specifically SO THAT a colliding attempt_id
    # across two different destinations would coexist as two active
    # rows, reasoning that was explicitly rejected by the FR4 review:
    # "That converts an identity collision into two active rows instead
    # of refusing it." Fix round 5 reverses that direction entirely --
    # attempt identity must be globally unambiguous: the SAME attempt_id
    # claiming a SECOND, different destination is a genuine conflict and
    # must now be REFUSED (raise), not silently accepted as two
    # coexisting rows. This is the exact test FR4 asked to be rewritten
    # from an assert-coexistence shape to an assert-reject shape.
    root = tmp_path
    runner.upsert_pptx_managed_output(root, "tyler-welch", "att-1",
                                      str(root / "project-a" / "step-1" / "att-1.wav"), "a" * 64)
    with pytest.raises(RuntimeError):
        runner.upsert_pptx_managed_output(root, "tyler-welch", "att-1",
                                          str(root / "project-b" / "step-9" / "att-1.wav"), "b" * 64)
    # The first, genuinely-registered destination must be completely
    # unaffected by the rejected second call.
    doc = json.loads((root / "managed-outputs.json").read_text())
    output_files = {o["output_file"] for o in doc["outputs"]}
    assert output_files == {str(root / "project-a" / "step-1" / "att-1.wav")}


def test_upsert_pptx_managed_output_replaces_the_same_destination_on_re_publish(tmp_path):
    # The SAME take (same attempt_id AND same output_file) republished
    # must still correctly replace its own prior row, not accumulate
    # duplicates.
    root = tmp_path
    out_path = str(root / "project-a" / "step-1" / "att-1.wav")
    runner.upsert_pptx_managed_output(root, "tyler-welch", "att-1", out_path, "a" * 64)
    runner.upsert_pptx_managed_output(root, "tyler-welch", "att-1", out_path, "b" * 64)
    doc = json.loads((root / "managed-outputs.json").read_text())
    matching = [o for o in doc["outputs"] if o["output_file"] == out_path]
    assert len(matching) == 1
    assert matching[0]["output_sha256"] == "b" * 64


# --- _publish_synthesis_output: fix round 2, P1.2 residual -- enrollment --
# must be re-checked live under the lock too, same discipline as consent.

def test_publish_fails_closed_when_enrollment_is_missing_even_with_active_consent(tmp_path, monkeypatch):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)  # consent active, but no enrollment.json at all
    _stub_duration(monkeypatch)
    partial = root / "out.wav.attempt-9.partial"
    partial.write_bytes(b"RIFF....WAVEfake")
    final = root / "out.wav"

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-9", partial, final, "ffprobe")

    assert published is False
    assert reason == "enrollment_not_active_at_publish"
    assert not final.exists()
    assert not partial.exists(), "a failed publish must clean up its own private partial file"


def test_publish_fails_closed_when_enrollment_was_revoked_during_synthesis(tmp_path, monkeypatch):
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    (pdir / "enrollment.json").write_text(json.dumps(
        {"version": 1, "presenter_id": "tyler-welch", "status": "revoked"}))
    _stub_duration(monkeypatch)
    partial = root / "out.wav.attempt-10.partial"
    partial.write_bytes(b"RIFF....WAVEfake")
    final = root / "out.wav"

    published, reason, audio_sha256, duration_sec = runner._publish_synthesis_output(
        root, "tyler-welch", "attempt-10", partial, final, "ffprobe")

    assert published is False
    assert reason == "enrollment_not_active_at_publish"
    assert not final.exists()
