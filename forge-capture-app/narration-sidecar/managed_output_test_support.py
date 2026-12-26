"""Shared fixture/publisher helpers for the managed-output store.

Stdlib only — NO pytest import — so the Rust cross-language tests
(core/tests/managed_output_store_crosslang.rs) can drive these with a
plain ``python3`` on any machine that runs the app. The pytest battery
(test_managed_output_store.py) imports from here; this module doubles
as the subprocess publisher via ``--publish``.

All fixtures are fake (no model, no audio, no network): consent /
enrollment fixtures are synthetic JSON, finals are small byte blobs
with real SHA-256s.
"""

import hashlib
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import managed_output_store as store
from narration_lib import sha256_file

PRESENTER = "tyler-welch"
PRESENTER2 = "josh-morgan"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def make_presenter(root: Path, presenter: str, *, weights="a" * 64,
                   ref_audio="b" * 64) -> dict:
    """Synthetic consent + enrollment fixture. Returns the authorization
    snapshot the store captures (for cross-checking)."""
    pdir = root / "presenters" / presenter
    pdir.mkdir(parents=True, exist_ok=True)
    artifact = pdir / "consent-artifact.txt"
    artifact.write_bytes(b"fake consent statement for " + presenter.encode())
    ahash = sha256_file(artifact)
    consent = {
        "version": 1, "presenter_id": presenter, "display_name": presenter,
        "consent_artifact_path": "consent-artifact.txt",
        "artifact_sha256": ahash, "recorded_at": "2026-12-01T00:00:00Z",
        "reviewed_by": "self", "scope": ["voice"], "status": "active",
        "granted_at": "2026-12-01T00:00:00Z", "revoked_at": None,
        "revoke_reason": None,
        "audit_events": [{"event": "consent_granted", "at": "2026-12-01T00:00:00Z",
                          "by": "self", "detail": "fixture"}],
    }
    write_json(pdir / "consent.json", consent)
    # Current enrollment-artifact identity contract (#872 fix-forward):
    # active Chatterbox enrollment declaring exactly the contained
    # conditionals.pt inference consumes, with its recorded digest.
    conditionals = (b"fake chatterbox conditionals for "
                    + presenter.encode())
    (pdir / "conditionals.pt").write_bytes(conditionals)
    enrollment = {
        "version": 1, "presenter_id": presenter,
        "consent_receipt_version": 1, "consent_artifact_sha256": ahash,
        "model_id": "chatterbox", "model_version": "0.1.7",
        "model_code_commit": "abc123", "weights_sha256": weights,
        "reference_audio_sha256": ref_audio,
        "preprocessing_version": "chatterbox-prepare-conditionals-v1",
        "speaker_embedding_path": "conditionals.pt",
        "speaker_embedding_sha256": sha256_bytes(conditionals),
        "reference_clip_path": "reference.wav",
        "created_at": "2026-12-01T00:00:00Z", "last_used_at": None,
        "status": "active",
    }
    write_json(pdir / "enrollment.json", enrollment)
    return store.capture_authorization(root, presenter)


def fake_final(root: Path, job_id: str, data: bytes = b"fake mp4 bytes") -> dict:
    """Write a job's final file under its owner dir. Returns render info."""
    out = root / "jobs" / job_id / "output.mp4"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    return {"output_sha256": sha256_bytes(data),
            "output_bytes": len(data), "output_file": str(out)}


def publish_job(root, job_id, auth_snapshot, render, *, result_status="done"):
    job_dir = root / "jobs" / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / ".processing").touch(exist_ok=True)
    # FR1: the runner renders into a private staging area and the store
    # publishes from there. Simulate that path: copy the pre-rendered
    # final into staging and hand the staging dir to the store. (Copy,
    # not move: the destination keeps its copy, as the runner's
    # destination already holds the committed final on a replay — a
    # move would destroy the only copy when the publish replays.)
    staging = job_dir / ".staging"
    staging.mkdir(parents=True, exist_ok=True)
    for name in ("output.mp4", "captions.vtt"):
        src = job_dir / name
        if src.is_file():
            shutil.copy2(src, staging / name)
    seg_dir = job_dir / "segments"
    if seg_dir.is_dir():
        shutil.copytree(seg_dir, staging / "segments", dirs_exist_ok=True)
    result = {"status": result_status, "job_id": job_id,
              "segments": [], "render": render}
    return store.publish_job_output(
        root, job_dir=job_dir, job_id=job_id, presenter_id=PRESENTER,
        result=result, render=render, authorization=auth_snapshot,
        staged_dir=staging)


def _drive_to_state(root, job_id, auth, target_state):
    """Drive a job publication manually to a persisted state, then
    'crash' (stop without finishing). Returns (intent, render).
    The manual walk uses only the public store API. For PREPARED the
    finals are NOT written (the crash happened before any final
    existed); for later states the finals + result record exist."""
    data = b"fake mp4 bytes"
    render = {"output_sha256": sha256_bytes(data), "output_bytes": len(data)}
    job_dir = root / "jobs" / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / ".processing").touch(exist_ok=True)
    with store.registry_lock(root):
        intent = store.create_intent(
            root, kind="job", row_id=job_id, presenter_id=PRESENTER,
            destination=f"jobs/{job_id}/output.mp4",
            content_sha256=render["output_sha256"],
            content_bytes=render["output_bytes"], authorization=auth,
            derivatives=[{"path": f"jobs/{job_id}/output.mp4", "kind": "file"}])
        tx = intent["transaction_id"]
        if target_state == "PREPARED":
            return intent, render
        fake_final(root, job_id, data)
        store._atomic_write_json(
            job_dir / "result.json",
            {"status": "done", "job_id": job_id, "render": render})
        store.transition_intent(root, tx, "FILES_PUBLISHED")
        if target_state == "FILES_PUBLISHED":
            return store.load_intent(root, tx), render
        doc = store.read_registry(root)
        row = {"kind": "job", "id": job_id, "presenter_id": PRESENTER,
               "destination": f"jobs/{job_id}/output.mp4",
               "content_sha256": render["output_sha256"],
               "content_bytes": render["output_bytes"],
               "status": "active", "transaction_id": tx,
               "publication_state": "committed", "authorization": auth,
               "job_id": job_id, "output_file": f"jobs/{job_id}/output.mp4",
               "output_sha256": render["output_sha256"]}
        doc["outputs"].append(row)
        store.write_registry(root, doc)
        store.transition_intent(root, tx, "REGISTERED")
        if target_state == "REGISTERED":
            return store.load_intent(root, tx), render
        store._append_audit_locked(root, {
            "event": "job_completed", "job_id": job_id,
            "presenter_id": PRESENTER,
            "output_sha256": render["output_sha256"],
            "transaction_id": tx,
            "destination": f"jobs/{job_id}/output.mp4",
            "content_sha256": render["output_sha256"]})
        store.transition_intent(root, tx, "AUDITED")
        return store.load_intent(root, tx), render


def _publish_cli(root: Path, presenter: str, kind: str, row_id: str,
                 project: str, step: str) -> int:
    auth_snapshot = store.capture_authorization(root, presenter)
    if kind == "job":
        data = f"fake mp4 {row_id} {presenter}".encode()
        job_dir = root / "jobs" / row_id
        staging = job_dir / ".staging"
        staging.mkdir(parents=True, exist_ok=True)
        out = staging / "output.mp4"
        out.write_bytes(data)
        render = {"output_sha256": sha256_bytes(data),
                  "output_bytes": len(data), "output_file": str(out)}
        job_dir.mkdir(parents=True, exist_ok=True)
        (job_dir / ".processing").touch(exist_ok=True)
        store.publish_job_output(
            root, job_dir=job_dir, job_id=row_id, presenter_id=presenter,
            result={"status": "done", "job_id": row_id, "segments": [],
                    "render": render},
            render=render, authorization=auth_snapshot,
            staged_dir=staging)
    else:
        data = f"fake wav {row_id} {presenter}".encode()
        wav = root.parent / "PptxVideos" / project / "takes" / f"{row_id}.wav"
        wav.parent.mkdir(parents=True, exist_ok=True)
        wav.write_bytes(data)
        store.publish_output(
            root, kind="pptx", row_id=row_id, presenter_id=presenter,
            project_id=project, step_id=step,
            destination=f"PptxVideos/{project}/takes/{row_id}.wav",
            content_sha256=sha256_bytes(data), content_bytes=len(data),
            authorization=auth_snapshot, write_finals=lambda: None,
            mark_committed=lambda: None,
            audit_event={"event": "pptx_output_published"})
    return 0


if __name__ == "__main__" and len(sys.argv) > 1 and sys.argv[1] == "--publish":
    # python managed_output_test_support.py --publish <root> <presenter>
    #        <kind> <id> <project> <step>
    # Single-shot publisher for the cross-process tests (R01) and for
    # producing Rust-consumer fixtures (R06). Exits non-zero on any
    # store failure — fail closed, no partial success.
    _root = Path(sys.argv[2])
    sys.exit(_publish_cli(_root, sys.argv[3], sys.argv[4], sys.argv[5],
                          sys.argv[6], sys.argv[7]))
