"""Tests for narration_runner.py's PPTX Slice 3 synthesis-publish gate
(fix round 1 on PR #872's safety review).

Hermetic: no torch/torchaudio/chatterbox, no real ffprobe -- ``probe_audio_duration_sec``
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
import managed_output_store as store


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
    for something OTHER than that new check must set this up too.
    #872 fix-forward: the fixture is a contract enrollment -- active
    Chatterbox, declaring exactly the contained conditionals.pt with
    its recorded digest -- so capture_authorization binds it."""
    pdir.mkdir(parents=True, exist_ok=True)
    conditionals = b"fake chatterbox conditionals for " + pdir.name.encode()
    (pdir / "conditionals.pt").write_bytes(conditionals)
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": pdir.name, "status": "active",
        "consent_receipt_version": 1,
        "consent_artifact_sha256": lib.sha256_bytes(b"fake video bytes"),
        "model_id": "chatterbox", "model_version": "0.1.7",
        "model_code_commit": "abc123", "weights_sha256": "a" * 64,
        "reference_audio_sha256": "b" * 64,
        "preprocessing_version": "chatterbox-prepare-conditionals-v1",
        "speaker_embedding_path": "conditionals.pt",
        "speaker_embedding_sha256": lib.sha256_bytes(conditionals),
        "reference_clip_path": "reference.wav",
    }))


# --- _publish_synthesis_output: the P1 consent-lifecycle fix ---------------
# Fix round 7 (integrated review, P1 publication authority): the gate now
# publishes through the shared durable store
# (managed_output_store.publish_output(kind="pptx", ...), merged #873).
# The tests below exercise the RUNNER's use of that store -- the store's
# own transaction/recovery semantics are covered by
# test_managed_output_store.py, not re-proven here. Every test uses the
# production-shaped layout (narration root + sibling PptxVideos tree)
# and a dispatch-time authorization snapshot captured before publish.

def _publish_fixture(tmp_path, presenter_id="tyler-welch"):
    """Production-shaped layout for store-backed publish tests: the
    narration root is ``tmp_path/"narration"`` so the store derives the
    app-data root as ``tmp_path`` and the PPTX owner dir as
    ``tmp_path/"PptxVideos"/<project>``; the presenter is active (valid
    consent + enrollment) and the dispatch-time authorization snapshot
    is captured up front. Returns (root, authorization)."""
    root = tmp_path / "narration"
    pdir = root / "presenters" / presenter_id
    _write_consent(pdir)
    _write_active_enrollment(pdir)
    return root, store.capture_authorization(root, presenter_id)


def _take_paths(app_root, project_id="project-a", step_id="step-1", attempt_id="attempt-1"):
    """(final, partial) for one take in the store-owned project tree."""
    final = (app_root / "PptxVideos" / project_id / "takes" / step_id
             / f"{attempt_id}.wav")
    partial = final.parent / f"{attempt_id}.wav.{attempt_id}.partial.wav"
    return final, partial


def _publish(root, presenter_id, attempt_id, partial, final, authorization,
             project_id="project-a", step_id="step-1"):
    """One call to the gate under test, with the store-migration kwargs."""
    return runner._publish_synthesis_output(
        root, presenter_id, attempt_id, partial, final, "ffprobe",
        project_id=project_id, step_id=step_id, authorization=authorization)


def test_publish_succeeds_and_renames_atomically_when_consent_is_active(tmp_path, monkeypatch):
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)

    assert published is True
    assert reason is None
    assert duration_sec == 3.4
    assert audio_sha256 == lib.sha256_bytes(b"RIFF....WAVEfake")
    assert final.is_file()
    assert not partial.is_file(), "the partial file must not survive a successful publish"
    assert final.read_bytes() == b"RIFF....WAVEfake"
    # The take is a v2 store row in the shared registry AND a COMMITTED
    # intent -- and the store's own access gate allows it.
    with store.registry_lock(root):
        doc = store.read_registry(root)
    rows = [o for o in doc["outputs"] if o.get("id") == "attempt-1"]
    assert len(rows) == 1
    row = rows[0]
    assert row["kind"] == "pptx"
    assert row["destination"] == "PptxVideos/project-a/takes/step-1/attempt-1.wav"
    assert row["content_sha256"] == audio_sha256
    assert row["status"] == "active"
    assert row["transaction_id"]
    with store.registry_lock(root):
        intent = store.load_intent(root, row["transaction_id"])
    assert intent["state"] == "COMMITTED"
    assert store.check_access(root, kind="pptx", row_id="attempt-1")["allowed"] is True


def test_publish_discards_the_partial_and_never_publishes_when_consent_is_revoked(tmp_path, monkeypatch):
    # The exact race the verdict named: synthesis (model work) completed
    # successfully and produced real bytes, but consent was revoked before
    # publication reached the presenter lock. The authorization snapshot
    # is captured at dispatch (while consent is still active), exactly
    # as synthesize_text does; the revocation lands after that.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path, attempt_id="attempt-2")
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir, status="revoked")

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-2", partial, final, authorization)

    assert published is False
    assert "consent_revoked_at_publish" in reason
    assert audio_sha256 is None
    assert not final.exists(), "a revoked attempt must never reach the published path"
    assert not partial.exists(), "the discarded partial must be cleaned up, not left orphaned"
    with store.registry_lock(root):
        doc = store.read_registry(root)
    assert doc["outputs"] == []


def test_publish_records_the_take_in_the_shared_registry_as_a_committed_pptx_row(tmp_path, monkeypatch):
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path, attempt_id="attempt-3")
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")

    _publish(root, "tyler-welch", "attempt-3", partial, final, authorization)

    with store.registry_lock(root):
        doc = store.read_registry(root)
    entries = [o for o in doc["outputs"] if o.get("id") == "attempt-3"]
    assert len(entries) == 1
    assert entries[0]["kind"] == "pptx"
    assert entries[0]["presenter_id"] == "tyler-welch"
    assert entries[0]["status"] == "active"
    # The old v1 "pptx_step" row shape is gone: no row may carry it.
    assert all(o.get("kind") != "pptx_step" for o in doc["outputs"])


def test_publish_rejects_a_path_traversal_presenter_id_before_touching_disk(tmp_path, monkeypatch):
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")

    published, reason, audio_sha256, duration_sec = _publish(
        root, "../../escape", "attempt-1", partial, final, authorization)

    assert published is False
    assert reason == "invalid_presenter_id"
    assert not final.exists(), "a rejected attempt must never reach the published path"
    assert not partial.exists(), "the discarded partial must be cleaned up, not left orphaned"
    assert not (root / "managed-outputs.json").exists(), \
        "a rejected attempt must never create a registry file"


def test_publish_fails_closed_when_the_partial_file_is_missing(tmp_path, monkeypatch):
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    # No partial file written at all.

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)

    assert published is False
    assert reason == "synthesis_output_missing"
    assert not final.exists()


def test_publish_fails_closed_on_zero_duration_audio(tmp_path, monkeypatch):
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch, seconds=0)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)

    assert published is False
    assert "could not measure duration" in reason
    assert not final.exists(), "a zero-duration take must never reach the published path"
    assert not partial.exists(), "the discarded partial must be cleaned up, not left orphaned"


# --- synthesize_text: presenter_id validation at the entry point ----------

def test_publish_fails_closed_when_final_wav_already_exists(tmp_path, monkeypatch):
    # A final already sits at the destination (e.g. another attempt's
    # take, or a stale file). The store refuses inside write_finals, so
    # the refusal maps to the failure tuple -- never a raise, never a
    # clobber -- and the registry gains no row for this attempt. The
    # PREPARED intent stays durable for recovery to own (it is NOT a
    # row, and recovery must not delete the pre-existing file on the
    # strength of this intent alone: it quarantines against a committed
    # take only when one exists).
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    final.write_bytes(b"a pre-existing final take")
    partial.write_bytes(b"RIFF....WAVEfake")

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)

    assert published is False
    assert reason.startswith("publish_failed: ")
    assert "final_already_published" in reason
    assert audio_sha256 is None
    assert final.read_bytes() == b"a pre-existing final take"
    assert not partial.exists()
    with store.registry_lock(root):
        doc = store.read_registry(root)
    assert doc["outputs"] == []
    assert store.durable_intent_state(root, kind="pptx", row_id="attempt-1") == "present"


# --- _publish_synthesis_output: fix round 5, P1.1 residual #3 -- a lock
# shared across presenters, not scoped to one, must serialize the
# existence-check-then-replace for the SAME destination.
#
# Fix round 7: the destination is now a pure function of the attempt
# identity (PptxVideos/<project>/takes/<step>/<attempt>.wav), so two
# DIFFERENT attempts can no longer target the same destination at all
# -- that hazard is closed structurally. The race that remains is two
# concurrent publishes of the SAME identity: the store must serialize
# them on the registry lock, and the loser must exact-replay (not
# clobber, not duplicate the row).

def test_publish_serializes_two_different_presenters_racing_the_same_registry(tmp_path, monkeypatch):
    # FR5 finding, now under the shared store: two DIFFERENT presenters
    # racing to publish (different attempts, different destinations) must
    # serialize on the registry lock, not merely on their own presenter
    # locks. Forces a genuine overlap: presenter A is paused (via a
    # patched store sha256_file) AFTER its rename, WHILE HOLDING the
    # registry lock, so presenter B's concurrent publish must really
    # block on that lock, not merely run sequentially by test-code
    # coincidence -- and both takes must then land intact, with two
    # rows and no clobber. (Two different presenters racing the SAME
    # attempt identity is a conflict by construction -- presenter is
    # part of the replay identity -- and is covered by the
    # second-destination test; the same-identity concurrent replay is
    # covered by the sequential exact-replay test below.)
    import threading
    import time as _time

    root, authorization_a = _publish_fixture(tmp_path, "tyler-welch")
    _publish_fixture(tmp_path, "jordan-lee")  # second presenter, same root
    authorization_b = store.capture_authorization(root, "jordan-lee")
    _stub_duration(monkeypatch)

    final_a, partial_a = _take_paths(tmp_path, attempt_id="attempt-a")
    final_a.parent.mkdir(parents=True)
    partial_a.write_bytes(b"RIFF....WAVE-presenter-A-take")
    final_b, partial_b = _take_paths(tmp_path, attempt_id="attempt-b")
    partial_b.write_bytes(b"RIFF....WAVE-presenter-B-take")

    a_entered_lock = threading.Event()
    b_may_proceed = threading.Event()
    real_store_sha256_file = store.sha256_file

    def paced_store_sha256_file(path):
        # Only the destination verification (which runs under the
        # registry lock, after the rename) pauses here -- the artifact
        # hashes capture_authorization takes are for other paths and
        # pass straight through.
        if Path(path).resolve() == final_a.resolve():
            a_entered_lock.set()
            b_may_proceed.wait(timeout=5)
        return real_store_sha256_file(path)

    monkeypatch.setattr(store, "sha256_file", paced_store_sha256_file)

    results = {}

    def run_a():
        results["a"] = _publish(
            root, "tyler-welch", "attempt-a", partial_a, final_a, authorization_a)

    def run_b():
        assert a_entered_lock.wait(timeout=5), "presenter A never reached the locked section"
        results["b"] = _publish(
            root, "jordan-lee", "attempt-b", partial_b, final_b, authorization_b)

    t_a = threading.Thread(target=run_a)
    t_b = threading.Thread(target=run_b)
    t_a.start()
    t_b.start()
    # Give B a real chance to attempt (and block on) the lock before A
    # is allowed to finish and release it.
    _time.sleep(0.3)
    b_may_proceed.set()
    t_a.join(timeout=10)
    t_b.join(timeout=10)

    published_a, reason_a, _sha_a, _dur_a = results["a"]
    published_b, reason_b, _sha_b, _dur_b = results["b"]
    assert published_a is True, reason_a
    assert published_b is True, reason_b
    assert final_a.read_bytes() == b"RIFF....WAVE-presenter-A-take", \
        "presenter A's take must not have been clobbered by presenter B"
    assert final_b.read_bytes() == b"RIFF....WAVE-presenter-B-take"
    assert not partial_a.exists()
    assert not partial_b.exists()
    with store.registry_lock(root):
        doc = store.read_registry(root)
        intents, _malformed = store.list_intents(root)
    assert len([o for o in doc["outputs"] if o.get("kind") == "pptx"]) == 2
    assert len([i for i in intents if i.get("kind") == "pptx"]) == 2


def test_publish_rejects_a_second_destination_for_an_already_registered_attempt_id(tmp_path, monkeypatch):
    # Fix round 5 (P1.1 residual #2) enforced at the actual publish
    # boundary through the shared store: the SAME attempt_id publishing
    # to a SECOND, different destination must be refused BEFORE any
    # rename runs, so no orphan (unregistered) final file is ever
    # created at the second destination.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)

    final_1, partial_1 = _take_paths(tmp_path, project_id="project-a",
                                     step_id="step-1", attempt_id="attempt-x")
    final_1.parent.mkdir(parents=True)
    partial_1.write_bytes(b"RIFF....WAVE-first-destination")
    published_1, reason_1, _sha_1, _dur_1 = _publish(
        root, "tyler-welch", "attempt-x", partial_1, final_1, authorization,
        project_id="project-a", step_id="step-1")
    assert published_1 is True, reason_1

    final_2, partial_2 = _take_paths(tmp_path, project_id="project-b",
                                     step_id="step-9", attempt_id="attempt-x")
    final_2.parent.mkdir(parents=True)
    partial_2.write_bytes(b"RIFF....WAVE-second-destination")
    published_2, reason_2, sha_2, dur_2 = _publish(
        root, "tyler-welch", "attempt-x", partial_2, final_2, authorization,
        project_id="project-b", step_id="step-9")

    assert published_2 is False
    assert reason_2.startswith("publish_failed: ")
    assert sha_2 is None and dur_2 is None
    assert not final_2.exists(), "a rejected conflict must never create an orphan final file"
    assert not partial_2.exists(), "the rejected attempt's own partial must still be cleaned up"
    assert final_1.read_bytes() == b"RIFF....WAVE-first-destination", \
        "the first, genuinely-registered destination must be completely unaffected"
    # Exactly one intent for this attempt (the refusal created none) and
    # the row still names the first destination.
    with store.registry_lock(root):
        doc = store.read_registry(root)
        intents, _malformed = store.list_intents(root)
    assert [o for o in doc["outputs"] if o.get("id") == "attempt-x"][0]["destination"] == \
        "PptxVideos/project-a/takes/step-1/attempt-x.wav"
    assert len([i for i in intents if i.get("id") == "attempt-x"]) == 1


def test_publish_fails_closed_rather_than_raising_on_a_malformed_registry(tmp_path, monkeypatch):
    # Fix round 4 (P1.2 residual), fix round 7 form: a malformed registry
    # file used to be silently treated as empty (data loss); the local
    # upsert then failed loudly. Under the shared store the same
    # condition must map to the never-raises failure tuple -- never an
    # exception past this boundary, never a silent reset.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")
    (root / "managed-outputs.json").write_text("{not valid json at all")

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)

    assert published is False
    assert reason.startswith("publish_failed: ")
    assert not final.exists()
    assert not partial.exists()
    # The malformed file itself must be left exactly as found -- never
    # overwritten with an empty registry as a side effect of the failed
    # attempt to parse it.
    assert (root / "managed-outputs.json").read_text() == "{not valid json at all"
    assert store.durable_intent_state(root, kind="pptx", row_id="attempt-1") == "absent"


def test_publish_refuses_a_fenced_project_and_leaves_registry_and_cache_unchanged(tmp_path, monkeypatch):
    # Fix round 7 (integrated review, P1): the project fence is
    # re-checked under the shared registry guard -- a fence written
    # between dispatch and publish is caught here, before any intent
    # exists and before any final is visible.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")
    store.fence_project(root, "project-a", "test fence")

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)

    assert published is False
    assert reason.startswith("publish_failed: ")
    assert "fenced" in reason
    assert not final.exists()
    assert not partial.exists()
    with store.registry_lock(root):
        doc = store.read_registry(root)
    assert doc["outputs"] == []
    assert store.durable_intent_state(root, kind="pptx", row_id="attempt-1") == "absent"


def test_publish_exact_replay_returns_the_existing_row_without_touching_finals(tmp_path, monkeypatch):
    # The SAME attempt published twice with the SAME bytes and the SAME
    # authorization snapshot is an exact replay: the second call returns
    # success without creating a new intent or touching the finals (the
    # store's own replay rule), and the redundant partial is cleaned up.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")
    published_1, reason_1, _s, _d = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)
    assert published_1 is True, reason_1

    partial_2 = final.parent / "attempt-1.wav.attempt-1.partial.wav"
    partial_2.write_bytes(b"RIFF....WAVEfake")
    published_2, reason_2, sha_2, dur_2 = _publish(
        root, "tyler-welch", "attempt-1", partial_2, final, authorization)
    assert published_2 is True, reason_2
    assert sha_2 == lib.sha256_bytes(b"RIFF....WAVEfake")
    assert not partial_2.exists()
    assert final.read_bytes() == b"RIFF....WAVEfake"
    with store.registry_lock(root):
        doc = store.read_registry(root)
        intents, _malformed = store.list_intents(root)
    rows = [o for o in doc["outputs"] if o.get("id") == "attempt-1"]
    assert len(rows) == 1
    assert len([i for i in intents if i.get("id") == "attempt-1"]) == 1


def test_publish_refuses_a_republish_with_different_bytes_for_the_same_attempt(tmp_path, monkeypatch):
    # Takes are immutable: the same attempt_id with DIFFERENT bytes is
    # a conflict, not an update -- the store refuses it and the first
    # take stays exactly as published.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVE-first-bytes")
    published_1, reason_1, _s, _d = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)
    assert published_1 is True, reason_1

    partial_2 = final.parent / "attempt-1.wav.attempt-1.partial.wav"
    partial_2.write_bytes(b"RIFF....WAVE-DIFFERENT-bytes")
    published_2, reason_2, sha_2, dur_2 = _publish(
        root, "tyler-welch", "attempt-1", partial_2, final, authorization)
    assert published_2 is False
    assert reason_2.startswith("publish_failed: ")
    assert sha_2 is None and dur_2 is None
    assert final.read_bytes() == b"RIFF....WAVE-first-bytes"
    assert not partial_2.exists()


def test_publish_refuses_when_the_authorization_identity_changed_mid_synthesis(tmp_path, monkeypatch):
    # The dispatch-time snapshot binds the enrollment's model identity;
    # the runner's own pre-checks only re-check consent/enrollment
    # STATUS, so a model-identity change (same active enrollment, new
    # weights digest) must be caught by the store's re-verification
    # under the registry guard -- never published on a stale snapshot.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")
    pdir = root / "presenters" / "tyler-welch"
    enrollment = json.loads((pdir / "enrollment.json").read_text())
    enrollment["weights_sha256"] = "c" * 64
    (pdir / "enrollment.json").write_text(json.dumps(enrollment))

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-1", partial, final, authorization)

    assert published is False
    assert reason.startswith("publish_failed: ")
    assert "authorization changed during generation" in reason
    assert not final.exists()
    assert not partial.exists()
    with store.registry_lock(root):
        doc = store.read_registry(root)
    assert doc["outputs"] == []


def test_recovery_commits_a_pptx_take_whose_rename_completed_before_the_crash(tmp_path, monkeypatch):
    # The crash window the integrated review named: the rename into the
    # store-owned destination completed, but the process died before the
    # intent reached COMMITTED. Recovery must finish it idempotently --
    # row written from the intent, intent COMMITTED, access allowed --
    # never leave it a visible unregistered output.
    root, authorization = _publish_fixture(tmp_path)
    data = b"RIFF....WAVEfake"
    final, _partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    final.write_bytes(data)
    with store.registry_lock(root):
        intent = store.create_intent(
            root, kind="pptx", row_id="attempt-1", presenter_id="tyler-welch",
            project_id="project-a", step_id="step-1",
            destination="PptxVideos/project-a/takes/step-1/attempt-1.wav",
            content_sha256=lib.sha256_bytes(data), content_bytes=len(data),
            authorization=authorization)
    assert intent["state"] == "PREPARED"

    report = store.recover_unresolved_intents(root)
    assert report["committed"] == [intent["transaction_id"]]
    assert store.check_access(root, kind="pptx", row_id="attempt-1")["allowed"] is True


def test_recovery_aborts_a_pptx_take_whose_rename_never_happened(tmp_path, monkeypatch):
    # The other side of the crash window: the intent was persisted
    # (PREPARED) but the rename never ran, so no bytes exist at the
    # destination. Recovery aborts it and certifies the abort -- no row,
    # no file, no dangling intent.
    root, authorization = _publish_fixture(tmp_path)
    data = b"RIFF....WAVEfake"
    final, _partial = _take_paths(tmp_path)
    final.parent.mkdir(parents=True)
    with store.registry_lock(root):
        intent = store.create_intent(
            root, kind="pptx", row_id="attempt-1", presenter_id="tyler-welch",
            project_id="project-a", step_id="step-1",
            destination="PptxVideos/project-a/takes/step-1/attempt-1.wav",
            content_sha256=lib.sha256_bytes(data), content_bytes=len(data),
            authorization=authorization)

    report = store.recover_unresolved_intents(root)
    assert report["aborted"] == [intent["transaction_id"]]
    assert not final.exists()
    with store.registry_lock(root):
        doc = store.read_registry(root)
    assert doc["outputs"] == []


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
    # preflight check, long before torch/torchaudio/chatterbox would be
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
# validation (attempt_id grammar, takes-root containment, no-clobber), all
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
               / "PptxVideos" / "project-a" / "takes" / "../../evil.wav")
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="../../evil")
    assert result["status"] == "failed"
    assert result["failure_reason"] == "invalid_attempt_id"
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_outside_the_pptx_takes_root(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    # Entirely outside the FORGE Capture / PptxVideos tree.
    out_wav = tmp_path / "somewhere-else" / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result["status"] == "failed"
    assert result["failure_reason"] == "out_wav_escapes_pptx_takes_root"
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_name_that_does_not_match_the_attempt_id(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    takes_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = takes_root / "project-a" / "takes" / "step-1" / "att-1.wav"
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
               / "PptxVideos" / "att-1.wav")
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
    assert result == {"status": "failed", "failure_reason": "synthesis_takes_root_unavailable"}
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-1", slide_id="1")
    out_dir = takes_root / "project-a" / "takes" / "step-1"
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-1", slide_id="1")
    out_dir = takes_root / "project-a" / "takes" / "step-1"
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
    # Rust layer only ever constructs <takes_root>/<project>/takes/<step>/<attempt>.wav;
    # a direct CLI caller pointing straight at the cache root must be
    # refused the same way.
    root = tmp_path
    _active_voice(root)
    takes_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = takes_root / "att-1.wav"
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result == {"status": "failed", "failure_reason": "out_wav_hierarchy_shape_invalid"}
    assert not out_wav.exists()


def test_synthesize_text_rejects_an_out_wav_hierarchy_that_is_too_deep(tmp_path, monkeypatch):
    root = tmp_path
    _active_voice(root)
    takes_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = takes_root / "project-a" / "takes" / "step-1" / "extra-level" / "att-1.wav"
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
    takes_root = tmp_path / "AppData" / "Local" / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "AppData" / "Local"))
    out_wav = takes_root / "con" / "takes" / "step-1" / "att-1.wav"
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    out_wav = takes_root / "made-up-project" / "takes" / "made-up-step" / "att-1.wav"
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    project_dir = local_app_data / "FORGE Capture" / "PptxVideos" / "project-a"
    project_dir.mkdir(parents=True)
    (project_dir / "project.json").write_text(json.dumps({
        "schemaVersion": "PptxVideoProjectV1",
        "id": "a-completely-different-project-id",
        "source": {"sha256": "a" * 64},
        "slides": [{"id": "1", "selected": True}],
    }))
    out_wav = takes_root / "project-a" / "takes" / "step-1" / "att-1.wav"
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-1", slide_id="1")
    out_wav = takes_root / "project-a" / "takes" / "step-99" / "att-1.wav"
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-cover", slide_id="1")
    out_dir = takes_root / "project-a" / "takes" / "step-cover"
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _project_with_raw_slides(local_app_data, "project-a", slides)
    out_wav = takes_root / "project-a" / "takes" / asked_step / "att-1.wav"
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
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _project_with_raw_slides(local_app_data, "project-a", [
        {"id": "1", "selected": True},
        {"id": "2", "selected": False},
        {"id": "3", "selected": True},
    ])
    out_dir = takes_root / "project-a" / "takes" / "step-2"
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


# Fix round 7: the two upsert_pptx_managed_output tests that lived here
# are deleted with the function itself. Their behavior now belongs to
# the shared store and is covered at the publish boundary above
# (second-destination conflict, exact replay, different-bytes
# republish) and in test_managed_output_store.py -- a local upsert that
# rewrites managed-outputs.json directly no longer exists to test.


# --- _publish_synthesis_output: fix round 2, P1.2 residual -- enrollment --
# must be re-checked live under the lock too, same discipline as consent.

def test_publish_fails_closed_when_enrollment_is_missing_even_with_active_consent(tmp_path, monkeypatch):
    # The authorization snapshot is captured at dispatch (enrollment
    # active); the enrollment record is then deleted before publish --
    # the live re-check under the presenter lock must still refuse,
    # never publish on a stale snapshot.
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path, attempt_id="attempt-9")
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")
    (root / "presenters" / "tyler-welch" / "enrollment.json").unlink()

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-9", partial, final, authorization)

    assert published is False
    assert reason == "enrollment_not_active_at_publish"
    assert not final.exists()
    assert not partial.exists(), "a failed publish must clean up its own private partial file"


def test_publish_fails_closed_when_enrollment_was_revoked_during_synthesis(tmp_path, monkeypatch):
    root, authorization = _publish_fixture(tmp_path)
    _stub_duration(monkeypatch)
    final, partial = _take_paths(tmp_path, attempt_id="attempt-10")
    final.parent.mkdir(parents=True)
    partial.write_bytes(b"RIFF....WAVEfake")
    pdir = root / "presenters" / "tyler-welch"
    (pdir / "enrollment.json").write_text(json.dumps(
        {"version": 1, "presenter_id": "tyler-welch", "status": "revoked"}))

    published, reason, audio_sha256, duration_sec = _publish(
        root, "tyler-welch", "attempt-10", partial, final, authorization)

    assert published is False
    assert reason == "enrollment_not_active_at_publish"
    assert not final.exists()
    assert not partial.exists()


# --- synthesize_text: fix round 7 -- dispatch-time authorization capture --

def test_synthesize_text_maps_a_failed_authorization_capture_to_a_failure_tuple(tmp_path, monkeypatch):
    # The dispatch-time capture itself is the store's job (covered in
    # test_managed_output_store.py); the RUNNER's job is to refuse the
    # synthesis outright when the capture fails -- before any model
    # work, before any tmp/partial reservation -- and to map the
    # RegistryError to the documented never-raises failure tuple. The
    # capture is forced to fail here (a consent identity that cannot be
    # compared), standing in for the race where the identity changes
    # between the entry gates and the capture.
    root = tmp_path
    _active_voice(root)
    local_app_data = tmp_path / "AppData" / "Local"
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a", step_id="step-1", slide_id="1")
    out_wav = takes_root / "project-a" / "takes" / "step-1" / "att-1.wav"

    def failing_capture(_root, _presenter_id):
        raise store.RegistryError("consent artifact unreadable for presenter 'tyler-welch'")

    monkeypatch.setattr(runner.store, "capture_authorization", failing_capture)
    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints", "ffprobe",
                                    attempt_id="att-1")
    assert result["status"] == "failed"
    assert result["failure_reason"].startswith("authorization_capture_failed: ")
    assert not out_wav.exists()
    assert not (takes_root / "project-a" / "takes" / "step-1" / ".tmp-att-1").exists(), \
        "a failed capture must not reserve any working area"


# --- #872 fix-forward: inference consumes digest-verified bytes only ------
# The receipt must attest the exact bytes Conditionals.load consumes:
# load_target_conditionals re-verifies the dispatch snapshot under the
# presenter lock, reads conditionals.pt once, checks its digest
# against the snapshot, and loads a private copy of those bytes. The
# fake Conditionals loader records the real bytes of the path it is
# handed (the model stack itself is not the seam under test).

def _fake_conditionals_module(monkeypatch, consumed):
    import types

    class FakeConditionals:
        @staticmethod
        def load(path, map_location=None):
            consumed["path"] = Path(path)
            consumed["bytes"] = Path(path).read_bytes()
            consumed["map_location"] = map_location
            return {"conds": consumed["bytes"]}

    fake_tts = types.ModuleType("chatterbox.tts")
    fake_tts.Conditionals = FakeConditionals
    fake_chatterbox = types.ModuleType("chatterbox")
    fake_chatterbox.tts = fake_tts
    monkeypatch.setitem(sys.modules, "chatterbox", fake_chatterbox)
    monkeypatch.setitem(sys.modules, "chatterbox.tts", fake_tts)


def test_load_target_conditionals_consumes_exactly_the_verified_bytes(
        tmp_path, monkeypatch):
    root = tmp_path / "narration"
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _write_active_enrollment(pdir)
    authorization = store.capture_authorization(root, "tyler-welch")
    consumed = {}
    _fake_conditionals_module(monkeypatch, consumed)

    conds = runner.load_target_conditionals(
        root, "tyler-welch", "cpu", authorization)

    expected = (pdir / "conditionals.pt").read_bytes()
    assert consumed["bytes"] == expected
    assert lib.sha256_bytes(consumed["bytes"]) == \
        authorization["speaker_embedding_sha256"]
    assert conds == {"conds": expected}
    # A private copy, not the presenter-dir file itself: a later swap
    # of conditionals.pt cannot change bytes already handed to load,
    # and the copy is cleaned up after loading. #902 fix-forward: the
    # copy is scoped staging inside the presenter dir (revocation's
    # staging scan is the locator if the loader is killed), never
    # OS temp.
    assert consumed["path"] != pdir / "conditionals.pt"
    assert consumed["path"].parent == pdir
    assert consumed["path"].name.startswith(
        store.CONDITIONALS_LOAD_STAGING_PREFIX)
    assert not consumed["path"].exists()


def test_load_target_conditionals_refuses_artifact_swapped_after_binding(
        tmp_path, monkeypatch):
    root = tmp_path / "narration"
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _write_active_enrollment(pdir)
    authorization = store.capture_authorization(root, "tyler-welch")
    # Changed between binding and load: inference must refuse, never
    # consume the swapped bytes under the old receipt.
    (pdir / "conditionals.pt").write_bytes(b"swapped-conditionals")
    consumed = {}
    _fake_conditionals_module(monkeypatch, consumed)

    with pytest.raises(store.RegistryError,
                       match="enrollment_artifact_digest_mismatch"):
        runner.load_target_conditionals(
            root, "tyler-welch", "cpu", authorization)
    assert consumed == {}, "loader must never run on unverified bytes"


def test_load_target_conditionals_refuses_without_a_bound_digest(
        tmp_path, monkeypatch):
    root = tmp_path / "narration"
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    _write_active_enrollment(pdir)
    consumed = {}
    _fake_conditionals_module(monkeypatch, consumed)
    for authorization in (None, {}, {"speaker_embedding_sha256": None}):
        with pytest.raises(RuntimeError,
                           match="enrollment_artifact_digest_missing"):
            runner.load_target_conditionals(
                root, "tyler-welch", "cpu", authorization)
    assert consumed == {}


def test_synthesize_text_refuses_legacy_enrollment_with_reenroll_reason(
        tmp_path, monkeypatch):
    # Legacy OpenVoice enrollment, still marked active, conditionals.pt
    # present: synthesis must refuse at authorization capture with the
    # re-enroll disposition -- never synthesize under a receipt that
    # hashes speaker_embedding.json while loading conditionals.pt.
    root = tmp_path
    pdir = root / "presenters" / "tyler-welch"
    _write_consent(pdir)
    (pdir / "speaker_embedding.json").write_bytes(b'{"se": [0.1]}')
    (pdir / "conditionals.pt").write_bytes(b"conds")
    (pdir / "enrollment.json").write_text(json.dumps({
        "version": 1, "presenter_id": "tyler-welch", "status": "active",
        "model_id": "openvoice-v2",
        "speaker_embedding_path": "speaker_embedding.json"}))
    local_app_data = tmp_path / "AppData" / "Local"
    takes_root = local_app_data / "FORGE Capture" / "PptxVideos"
    monkeypatch.setenv("LOCALAPPDATA", str(local_app_data))
    _owned_project_step(local_app_data, project_id="project-a",
                        step_id="step-1", slide_id="1")
    out_wav = takes_root / "project-a" / "takes" / "step-1" / "att-1.wav"

    result = runner.synthesize_text(root, "tyler-welch", "hello world",
                                    out_wav, root / "checkpoints",
                                    "ffprobe", attempt_id="att-1")
    assert result["status"] == "failed"
    assert "enrollment_wrong_engine" in result["failure_reason"]
    assert "re-enroll" in result["failure_reason"]
    assert not out_wav.exists()
