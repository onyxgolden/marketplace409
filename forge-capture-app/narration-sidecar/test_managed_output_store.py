"""Tests for the shared managed-output store (managed_output_store.py).

R01-R10 acceptance battery, Python half. All fixtures are fake (no model,
no audio, no network): consent/enrollment fixtures are synthetic JSON,
finals are small byte blobs with real SHA-256s. Cross-process tests use
real subprocesses (managed_output_test_support.py doubles as the
subprocess publisher via ``--publish``), never mocked lock helpers.

Run: pytest test_managed_output_store.py -q
"""

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import managed_output_store as store
from managed_output_test_support import (
    PRESENTER, PRESENTER2, _drive_to_state, fake_final, make_presenter,
    publish_job, sha256_bytes, write_json,
)
from narration_lib import presenter_lock, sha256_file


@pytest.fixture
def root(tmp_path):
    """A narration root named 'narration' (the production layout, so the
    PPTX sibling root derives as <parent>/PptxVideos)."""
    r = tmp_path / "narration"
    r.mkdir()
    return r


@pytest.fixture
def auth(root):
    return make_presenter(root, PRESENTER)




# --- R04: strict schema, no filtering/reset ----------------------------------

class TestRegistryStrictness:
    def test_missing_registry_is_empty(self, root):
        doc = store.read_registry(root)
        assert doc == {"version": 2, "outputs": []}

    def test_malformed_json_holds_and_preserves_bytes(self, root):
        path = root / "managed-outputs.json"
        raw = b'{"version": 2, "outputs": [broken'
        path.write_bytes(raw)
        with pytest.raises(store.RegistryError, match="cannot parse"):
            store.read_registry(root)
        assert path.read_bytes() == raw

    def test_wrong_version_holds(self, root):
        path = root / "managed-outputs.json"
        raw = b'{"version": 3, "outputs": []}\n'
        path.write_bytes(raw)
        with pytest.raises(store.RegistryError, match="version must be 1 or 2"):
            store.read_registry(root)
        assert path.read_bytes() == raw

    def test_missing_outputs_holds(self, root):
        write_json(root / "managed-outputs.json", {"version": 2})
        with pytest.raises(store.RegistryError, match="'outputs' must be a list"):
            store.read_registry(root)

    def test_nonobject_row_holds(self, root):
        write_json(root / "managed-outputs.json",
                   {"version": 2, "outputs": ["not-a-row"]})
        with pytest.raises(store.RegistryError, match="must be an object"):
            store.read_registry(root)

    def test_duplicate_identity_holds(self, root):
        row = {"kind": "job", "id": "j1", "presenter_id": PRESENTER,
               "destination": "jobs/j1/output.mp4",
               "content_sha256": "a" * 64, "content_bytes": 1,
               "status": "active", "transaction_id": "t1",
               "authorization": {}}
        write_json(root / "managed-outputs.json",
                   {"version": 2, "outputs": [row, dict(row)]})
        with pytest.raises(store.RegistryError, match="duplicate registry identity"):
            store.read_registry(root)

    def test_unreadable_registry_holds(self, root):
        (root / "managed-outputs.json").mkdir()
        with pytest.raises(store.RegistryError):
            store.read_registry(root)

    def test_legacy_v1_rows_preserved_losslessly(self, root):
        row = {"job_id": "j1", "presenter_id": PRESENTER,
               "output_file": "jobs/j1/output.mp4",
               "output_sha256": "c" * 64, "status": "active",
               "published_at": None, "saved_to_forge": False,
               "future_unknown_field": {"nested": [1, 2, 3]}}
        write_json(root / "managed-outputs.json",
                   {"version": 1, "outputs": [row]})
        doc = store.read_registry(root)
        assert store.find_row(doc, "job", "j1")["future_unknown_field"] == \
            {"nested": [1, 2, 3]}
        # A write-back keeps every field, including the unknown one.
        with store.registry_lock(root):
            store.write_registry(root, doc)
        back = store.read_registry(root)
        assert back["outputs"][0]["future_unknown_field"] == {"nested": [1, 2, 3]}
        assert back["version"] == 1

    def test_write_invalid_registry_refused_before_any_byte(self, root):
        with store.registry_lock(root):
            with pytest.raises(store.RegistryError):
                store.write_registry(root, {"version": 2, "outputs": "nope"})
        assert not (root / "managed-outputs.json").exists()


# --- fix round 30 (blocker): legacy registry migration on publish ------------
#
# Real production repro: narration/managed-outputs.json on the actual
# machine held exactly this row (job_id/output_file/output_sha256/
# presenter_id/published_at/saved_to_forge/status, version 1, written
# 2026-11-13, before PR #873/#874's shared store introduced kind/id/
# destination/content_sha256/transaction_id). publish_output used to bump
# the whole document to version 2 and re-validate the OLD row under the
# v2 field rules, which it never satisfied -- "refusing to write an
# invalid registry: outputs[0].kind must be one of (...)" on every single
# publish attempt, forever, until someone hand-edited the file. This class
# proves the fix with the REAL row bytes, not a simplified stand-in.

REAL_LEGACY_ROW = {
    "job_id": "narr-11f89dc6758134c6",
    "output_file": "jobs/narr-11f89dc6758134c6/output.mp4",
    "output_sha256":
        "42ffac3e55cca31e092eabd833b7baa0da98edfb564a5c608b6e2b27a8b868fe",
    "presenter_id": PRESENTER,
    "published_at": None,
    "saved_to_forge": False,
    "status": "active",
}


class TestLegacyRegistryMigration:
    def test_publish_succeeds_with_a_real_legacy_file_present(self, root, auth):
        write_json(root / "managed-outputs.json",
                   {"outputs": [dict(REAL_LEGACY_ROW)], "version": 1})

        render = fake_final(root, "job-new")
        committed = publish_job(root, "job-new", auth, render)
        assert committed["status"] == "active"

        doc = store.read_registry(root)
        assert doc["version"] == 2

        migrated = store.find_row(doc, "job", "narr-11f89dc6758134c6")
        assert migrated is not None
        # Original v1 fields preserved losslessly (additive, never
        # rewritten/dropped).
        assert migrated["job_id"] == "narr-11f89dc6758134c6"
        assert migrated["output_file"] == "jobs/narr-11f89dc6758134c6/output.mp4"
        assert migrated["output_sha256"] == REAL_LEGACY_ROW["output_sha256"]
        assert migrated["published_at"] is None
        assert migrated["saved_to_forge"] is False
        # New v2 fields added, lossless migration, no fabricated
        # transaction_id.
        assert migrated["kind"] == "job"
        assert migrated["id"] == "narr-11f89dc6758134c6"
        assert migrated["destination"] == "jobs/narr-11f89dc6758134c6/output.mp4"
        assert migrated["content_sha256"] == REAL_LEGACY_ROW["output_sha256"]
        assert "transaction_id" not in migrated

        new_row = store.find_row(doc, "job", "job-new")
        assert new_row is not None
        assert new_row["kind"] == "job"
        assert new_row.get("transaction_id")

        # A subsequent read (not just the in-memory doc) must also
        # succeed -- the written bytes themselves are valid, not just
        # the pre-write in-memory value.
        store.read_registry(root)

    def test_corrupt_legacy_file_still_holds_and_is_never_silently_migrated(
            self, root, auth):
        corrupt_row = dict(REAL_LEGACY_ROW)
        corrupt_row["output_sha256"] = "not-a-real-hash"
        write_json(root / "managed-outputs.json",
                   {"outputs": [corrupt_row], "version": 1})
        before = (root / "managed-outputs.json").read_bytes()

        render = fake_final(root, "job-new-2")
        with pytest.raises(store.RegistryError, match="output_sha256"):
            publish_job(root, "job-new-2", auth, render)

        after = (root / "managed-outputs.json").read_bytes()
        assert before == after, "a failed migration must never touch the on-disk bytes"

    def test_check_access_for_a_legacy_row_still_works_after_migration(
            self, root, auth):
        # Self-consistent synthetic bytes (unlike REAL_LEGACY_ROW, whose
        # real production mp4 bytes this fixture does not have) so the
        # live-bytes half of check_access's legacy policy can actually
        # run end to end, before AND after migration.
        data = b"legacy job final bytes, pre-dating the shared store"
        legacy_job_id = "legacy-job-pre-874"
        out = root / "jobs" / legacy_job_id / "output.mp4"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(data)
        legacy_row = {
            "job_id": legacy_job_id,
            "output_file": f"jobs/{legacy_job_id}/output.mp4",
            "output_sha256": sha256_bytes(data),
            "presenter_id": PRESENTER,
            "published_at": None,
            "saved_to_forge": False,
            "status": "active",
        }
        write_json(root / "managed-outputs.json",
                   {"outputs": [legacy_row], "version": 1})

        before = store.check_access(root, kind="job", row_id=legacy_job_id)
        assert before["allowed"] is True
        assert before["reason"] == "legacy row + live bytes + consent active"

        render = fake_final(root, "job-new-3")
        publish_job(root, "job-new-3", auth, render)

        after = store.check_access(root, kind="job", row_id=legacy_job_id)
        assert after["allowed"] is True
        assert after["reason"] == "legacy row + live bytes + consent active"


# --- fix round 31 (P1): transaction_id required for every current-shaped
# row except the one explicit migrated-legacy-job shape. FR30's P1
# finding: a real, committed v2 PPTX row with its transaction_id field
# removed used to validate fine and check_access then granted access
# through the weaker legacy policy -- bypassing COMMITTED-intent
# checking, full identity binding, and live authorization re-check.

def _build_pptx_row(tx="tx-1"):
    return {"kind": "pptx", "id": "att-1", "presenter_id": PRESENTER,
            "project_id": "proj-1", "step_id": "step-1",
            "destination": "PptxVideos/proj-1/takes/step-1/att-1.wav",
            "content_sha256": "a" * 64, "content_bytes": 10,
            "status": "active", "transaction_id": tx,
            "authorization": {}}


class TestTransactionIdRequiredOnCurrentRows:
    def test_pptx_row_missing_transaction_id_is_rejected(self):
        row = _build_pptx_row()
        del row["transaction_id"]
        errors = store.validate_registry_doc({"version": 2, "outputs": [row]})
        assert any("transaction_id is required" in e for e in errors), errors

    def test_pptx_row_null_transaction_id_is_rejected(self):
        row = _build_pptx_row()
        row["transaction_id"] = None
        errors = store.validate_registry_doc({"version": 2, "outputs": [row]})
        assert any("transaction_id is required" in e for e in errors), errors

    def test_pptx_row_empty_transaction_id_is_rejected(self):
        row = _build_pptx_row()
        row["transaction_id"] = ""
        errors = store.validate_registry_doc({"version": 2, "outputs": [row]})
        assert any("transaction_id is required" in e for e in errors), errors

    def test_fresh_job_row_missing_transaction_id_is_rejected_without_migration_marker(self):
        # A brand-new job-kind row (no migrated_from_legacy marker) gets
        # NO exemption just because it is kind="job" -- only the exact
        # migrated-legacy shape is exempt.
        row = _build_pptx_row()
        row["kind"] = "job"
        row["project_id"] = None
        row["step_id"] = None
        del row["transaction_id"]
        errors = store.validate_registry_doc({"version": 2, "outputs": [row]})
        assert any("transaction_id is required" in e for e in errors), errors

    def test_migrated_legacy_job_row_without_transaction_id_is_accepted(self):
        row = {"kind": "job", "id": "narr-1", "presenter_id": PRESENTER,
               "destination": "jobs/narr-1/output.mp4",
               "content_sha256": "b" * 64, "content_bytes": 4,
               "status": "active", "migrated_from_legacy": True,
               "job_id": "narr-1", "output_file": "jobs/narr-1/output.mp4",
               "output_sha256": "b" * 64}
        errors = store.validate_registry_doc({"version": 2, "outputs": [row]})
        assert errors == [], errors

    def test_migrated_marker_on_a_pptx_row_never_exempts_it(self):
        # Migration only ever produces job-shaped rows (true legacy rows
        # are always job_id/output_file/output_sha256); a crafted row
        # claiming the marker on kind="pptx" gets no exemption either --
        # "especially all PPTX" never skips the transaction_id rule.
        row = _build_pptx_row()
        del row["transaction_id"]
        row["migrated_from_legacy"] = True
        errors = store.validate_registry_doc({"version": 2, "outputs": [row]})
        assert any("transaction_id is required" in e for e in errors), errors

    def test_migrated_legacy_row_missing_original_v1_fields_is_rejected(self):
        row = {"kind": "job", "id": "narr-1", "presenter_id": PRESENTER,
               "destination": "jobs/narr-1/output.mp4",
               "content_sha256": "b" * 64, "content_bytes": 4,
               "status": "active", "migrated_from_legacy": True}
        errors = store.validate_registry_doc({"version": 2, "outputs": [row]})
        assert any("output_file is required" in e for e in errors), errors
        assert any("output_sha256 is required" in e for e in errors), errors
        assert any("job_id is required" in e for e in errors), errors


class TestDamagedModernRowNeverDowngradesToLegacy:
    """Fix round 31 (P1): reproduces the exact independent controlled
    check the FR30 review ran -- a real, committed v2 PPTX row with its
    transaction_id field removed (or set to null) used to validate fine
    and check_access then granted access through the weaker legacy
    policy. Now the whole registry HOLDs instead (fail closed, exactly
    this module's own standing rule: "anything malformed is a HOLD,
    never a filter or reset") and check_access denies."""

    def _publish_real_pptx_take(self, root, auth):
        data = b"real pptx take bytes for fr31"
        wav = root.parent / "PptxVideos" / "proj-fr31" / "takes" / "step-1" / "att-fr31.wav"
        wav.parent.mkdir(parents=True, exist_ok=True)
        wav.write_bytes(data)
        return store.publish_output(
            root, kind="pptx", row_id="att-fr31", presenter_id=PRESENTER,
            project_id="proj-fr31", step_id="step-1",
            destination="PptxVideos/proj-fr31/takes/step-1/att-fr31.wav",
            content_sha256=sha256_bytes(data), content_bytes=len(data),
            authorization=auth, write_finals=lambda: None,
            mark_committed=lambda: None,
            audit_event={"event": "pptx_output_published"})

    def test_removing_transaction_id_now_holds_the_whole_registry(self, root, auth):
        self._publish_real_pptx_take(root, auth)
        before = store.check_access(root, kind="pptx", row_id="att-fr31")
        assert before["allowed"] is True
        assert before["reason"] == "committed + live bytes + authorization verified"

        # Tamper exactly as the review's independent controlled check
        # did: delete only the transaction_id field of the live active
        # row, nothing else.
        path = root / "managed-outputs.json"
        raw = json.loads(path.read_text(encoding="utf-8"))
        for r in raw["outputs"]:
            if r.get("kind") == "pptx" and r.get("id") == "att-fr31":
                del r["transaction_id"]
        path.write_text(json.dumps(raw, indent=2) + "\n", encoding="utf-8")

        with pytest.raises(store.RegistryError, match="transaction_id is required"):
            store.read_registry(root)

        after = store.check_access(root, kind="pptx", row_id="att-fr31")
        assert after["allowed"] is False
        assert "registry HOLD" in after["reason"]

    def test_setting_transaction_id_to_null_also_holds(self, root, auth):
        self._publish_real_pptx_take(root, auth)
        path = root / "managed-outputs.json"
        raw = json.loads(path.read_text(encoding="utf-8"))
        for r in raw["outputs"]:
            if r.get("kind") == "pptx" and r.get("id") == "att-fr31":
                r["transaction_id"] = None
        path.write_text(json.dumps(raw, indent=2) + "\n", encoding="utf-8")

        with pytest.raises(store.RegistryError, match="transaction_id is required"):
            store.read_registry(root)
        after = store.check_access(root, kind="pptx", row_id="att-fr31")
        assert after["allowed"] is False

    def test_recovery_still_finishes_a_pptx_publication_with_a_legacy_row_present(
            self, root, auth):
        # "the genuine old row still migrates/publishes and recovery
        # agrees with normal publication" -- a real legacy job row
        # coexists with a crashed-then-recovered PPTX publication under
        # the stricter rule; both must still validate afterward.
        render = fake_final(root, "job-done-fr31")
        row_done = {"job_id": "job-done-fr31", "presenter_id": PRESENTER,
                    "output_file": "jobs/job-done-fr31/output.mp4",
                    "output_sha256": render["output_sha256"],
                    "status": "active", "published_at": None,
                    "saved_to_forge": False}
        write_json(root / "managed-outputs.json",
                   {"version": 1, "outputs": [row_done]})

        intent = _drive_pptx_to_state(
            root, "proj-fr31-recovery", "att-fr31-recovery", "step-1", auth,
            "REGISTERED")
        report = store.recover_unresolved_intents(root)
        assert intent["transaction_id"] in report["committed"]

        doc = store.read_registry(root)  # must not raise: both rows valid
        new_row = store.find_row(doc, "pptx", "att-fr31-recovery")
        assert new_row["transaction_id"] == intent["transaction_id"]
        # The pre-existing legacy row was written directly to the
        # registry by the test fixture (simulating a row that already
        # existed before this recovery ran), so it is untouched by this
        # recovery call and stays in its original raw v1 shape -- it is
        # not migrated in place unless something rewrites `outputs`
        # (e.g. a later publish_output/recovery call for a DIFFERENT
        # identity, which runs `_migrate_legacy_row` over every other
        # row as it rewrites the list). It must still validate under
        # the legacy branch (no "kind" key) and still grant access.
        old_row = store.find_row(doc, "job", "job-done-fr31")
        assert "kind" not in old_row
        assert "transaction_id" not in old_row
        assert store.check_access(
            root, kind="pptx", row_id="att-fr31-recovery")["allowed"]
        assert store.check_access(
            root, kind="job", row_id="job-done-fr31")["allowed"]


# --- intent state machine -----------------------------------------------------

class TestIntentStateMachine:
    def test_create_and_walk_states(self, root, auth):
        intent = store.create_intent(
            root, kind="job", row_id="j1", presenter_id=PRESENTER,
            destination="jobs/j1/output.mp4",
            content_sha256="d" * 64, content_bytes=4, authorization=auth)
        assert intent["state"] == "PREPARED"
        for nxt in ("FILES_PUBLISHED", "REGISTERED", "AUDITED", "COMMITTED"):
            intent = store.transition_intent(
                root, intent["transaction_id"], nxt)
            assert intent["state"] == nxt
        assert len(intent["history"]) == 5

    def test_illegal_transition_refused_and_file_untouched(self, root, auth):
        intent = store.create_intent(
            root, kind="job", row_id="j1", presenter_id=PRESENTER,
            destination="jobs/j1/output.mp4",
            content_sha256="d" * 64, content_bytes=4, authorization=auth)
        tx = intent["transaction_id"]
        before = (root / "publication-intents" / f"{tx}.json").read_bytes()
        with pytest.raises(store.RegistryError, match="cannot move PREPARED -> COMMITTED"):
            store.transition_intent(root, tx, "COMMITTED")
        assert (root / "publication-intents" / f"{tx}.json").read_bytes() == before

    def test_terminal_states_cannot_move(self, root, auth):
        intent = store.create_intent(
            root, kind="job", row_id="j1", presenter_id=PRESENTER,
            destination="jobs/j1/output.mp4",
            content_sha256="d" * 64, content_bytes=4, authorization=auth)
        tx = intent["transaction_id"]
        store.transition_intent(root, tx, "ABORTED")
        with pytest.raises(store.RegistryError, match="cannot move ABORTED"):
            store.transition_intent(root, tx, "PREPARED")

    def test_uncertain_resolves_only_to_aborted_or_revoked(self, root, auth):
        intent = store.create_intent(
            root, kind="job", row_id="j1", presenter_id=PRESENTER,
            destination="jobs/j1/output.mp4",
            content_sha256="d" * 64, content_bytes=4, authorization=auth)
        tx = intent["transaction_id"]
        store.transition_intent(root, tx, "UNCERTAIN")
        with pytest.raises(store.RegistryError, match="cannot move UNCERTAIN -> COMMITTED"):
            store.transition_intent(root, tx, "COMMITTED")
        out = store.transition_intent(root, tx, "ABORTED")
        assert out["state"] == "ABORTED"

    def test_create_intent_is_create_exclusive(self, root, auth):
        # Two intents for the same identity get distinct transaction ids.
        a = store.create_intent(
            root, kind="job", row_id="j1", presenter_id=PRESENTER,
            destination="jobs/j1/output.mp4",
            content_sha256="d" * 64, content_bytes=4, authorization=auth)
        b = store.create_intent(
            root, kind="job", row_id="j1", presenter_id=PRESENTER,
            destination="jobs/j1/output.mp4",
            content_sha256="d" * 64, content_bytes=4, authorization=auth)
        assert a["transaction_id"] != b["transaction_id"]


# --- R02: lock contention, timeout, death --------------------------------------

class TestRegistryLock:
    def test_lock_timeout_fails_closed(self, root):
        with store.registry_lock(root):
            start = time.monotonic()
            with pytest.raises(store.RegistryError, match="timed out"):
                with store.registry_lock(root, timeout=0.3):
                    pass
            assert time.monotonic() - start < 2.0

    def test_lock_released_on_exception(self, root):
        try:
            with store.registry_lock(root):
                raise RuntimeError("boom")
        except RuntimeError:
            pass
        # Re-acquire must succeed immediately.
        with store.registry_lock(root, timeout=1):
            pass

    def test_process_death_releases_lock(self, root, tmp_path):
        # A subprocess that acquires the lock and is killed must not
        # leave the lock held: the OS releases it on process death.
        script = tmp_path / "hold_lock.py"
        script.write_text(
            "import sys, time\n"
            "sys.path.insert(0, %r)\n"
            "from managed_output_store import registry_lock\n"
            "with registry_lock(%r):\n"
            "    time.sleep(30)\n"
            % (str(Path(__file__).parent), str(root)), encoding="utf-8")
        proc = subprocess.Popen([sys.executable, str(script)])
        try:
            # Wait until the lock is actually held (contended acquire
            # would time out while the child holds it).
            deadline = time.monotonic() + 10
            held = False
            while time.monotonic() < deadline:
                try:
                    with store.registry_lock(root, timeout=0.2):
                        pass
                except store.RegistryError:
                    held = True
                    break
            assert held, "child never acquired the lock"
            proc.kill()
            proc.wait(timeout=5)
            # After the kill the lock must be acquirable again.
            with store.registry_lock(root, timeout=5):
                pass
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    def test_lock_file_never_deleted(self, root):
        with store.registry_lock(root):
            pass
        assert store.registry_lock_path(root).is_file()


# --- R01: concurrent distinct presenters, real processes ----------------------

def _publisher_script_args(root, presenter, kind, row_id, project=None,
                           step=None):
    return [sys.executable,
            str(Path(__file__).parent / "managed_output_test_support.py"),
            "--publish", str(root), presenter, kind, row_id,
            project or "", step or ""]


class TestConcurrentPublishers:
    def test_four_subprocesses_publish_without_loss(self, root, tmp_path, auth):
        # Four real processes, distinct presenters and kinds (job/job,
        # job/PPTX, PPTX/PPTX), publishing concurrently. No lost entries,
        # no audit corruption, every audit event present exactly once.
        # (The `auth` fixture builds PRESENTER's consent/enrollment.)
        make_presenter(root, PRESENTER2)
        jobs = [
            (PRESENTER, "job", "job-a", None, None),
            (PRESENTER2, "job", "job-b", None, None),
            (PRESENTER, "pptx", "take-1", "proj-one", "step-1"),
            (PRESENTER2, "pptx", "take-2", "proj-one", "step-1"),
        ]
        procs = [subprocess.Popen(_publisher_script_args(root, *j))
                 for j in jobs]
        try:
            for p in procs:
                rc = p.wait(timeout=30)
                assert rc == 0, f"publisher failed rc={rc}"
        finally:
            for p in procs:
                if p.poll() is None:
                    p.kill()
        doc = store.read_registry(root)
        assert len(doc["outputs"]) == 4
        ids = {(r["kind"], r["id"]) for r in doc["outputs"]}
        assert ids == {("job", "job-a"), ("job", "job-b"),
                       ("pptx", "take-1"), ("pptx", "take-2")}
        tx_ids = [r["transaction_id"] for r in doc["outputs"]]
        assert len(set(tx_ids)) == 4
        events, torn = store.read_audit_events(root)
        assert torn == 0
        pub_events = [e for e in events if e.get("transaction_id") in tx_ids]
        assert len(pub_events) == 4
        # Every committed row is accessible.
        for kind, row_id in ids:
            assert store.check_access(root, kind=kind, row_id=row_id)["allowed"]

    def test_same_identity_duplicate_refused_without_clobber(self, root, auth):
        render = fake_final(root, "job-a")
        row = publish_job(root, "job-a", auth, render)
        # A second publish for the same identity with DIFFERENT bytes
        # must fail BEFORE any final is written and leave the first
        # publication fully intact (row, result, bytes, access).
        # (The render bytes are deliberately never written to disk here:
        # the refusal happens at the registry conflict check.)
        render2 = {"output_sha256": sha256_bytes(b"different bytes"),
                   "output_bytes": 15}
        with pytest.raises(store.RegistryError, match="conflicting active"):
            publish_job(root, "job-a", auth, render2)
        doc = store.read_registry(root)
        assert store.find_row(doc, "job", "job-a")["content_sha256"] == \
            row["content_sha256"]
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"]
        result = json.loads((root / "jobs" / "job-a" / "result.json").read_text())
        assert result["render"]["output_sha256"] == row["content_sha256"]


# --- R03: fault / kill at every persisted state --------------------------------



class TestCrashRecovery:
    def test_prepared_with_no_finals_aborts(self, root, auth):
        intent, _ = _drive_to_state(root, "job-a", auth, "PREPARED")
        report = store.recover_unresolved_intents(root)
        assert intent["transaction_id"] in report["aborted"]
        assert store.load_intent(root, intent["transaction_id"])["state"] == "ABORTED"

    @pytest.mark.parametrize("state", ["FILES_PUBLISHED", "REGISTERED", "AUDITED"])
    def test_crash_after_finals_finishes_idempotently(self, root, auth, state):
        intent, render = _drive_to_state(root, "job-a", auth, state)
        tx = intent["transaction_id"]
        # Restart twice: the second recovery must be a no-op.
        report1 = store.recover_unresolved_intents(root)
        assert tx in report1["committed"]
        report2 = store.recover_unresolved_intents(root)
        assert report2 == {"committed": [], "aborted": [],
                           "revoked": [], "uncertain": []}
        assert store.load_intent(root, tx)["state"] == "COMMITTED"
        assert (root / "jobs" / "job-a" / ".done").is_file()
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"]
        events, torn = store.read_audit_events(root)
        assert torn == 0
        assert sum(1 for e in events
                   if e.get("transaction_id") == tx
                   and e.get("event") == "job_completed") == 1

    def test_crash_after_done_marker_finishes(self, root, auth):
        intent, render = _drive_to_state(root, "job-a", auth, "AUDITED")
        tx = intent["transaction_id"]
        # Crash between mark_committed and the COMMITTED transition.
        (root / "jobs" / "job-a" / ".done").touch(exist_ok=True)
        report = store.recover_unresolved_intents(root)
        assert tx in report["committed"]
        assert store.load_intent(root, tx)["state"] == "COMMITTED"

    def test_failed_job_aborts_and_deletes_finals(self, root, auth):
        intent, render = _drive_to_state(root, "job-a", auth, "FILES_PUBLISHED")
        tx = intent["transaction_id"]
        # The runner failed the job (failed result + .failed marker).
        job_dir = root / "jobs" / "job-a"
        store._atomic_write_json(
            job_dir / "result.json",
            {"status": "failed", "job_id": "job-a", "error": "boom"})
        (job_dir / ".failed").touch(exist_ok=True)
        report = store.recover_unresolved_intents(root)
        assert tx in report["aborted"]
        assert not (job_dir / "output.mp4").exists()
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"] is False

    def test_unprovable_state_quarantines_uncertain(self, root, auth):
        # Finals exist with the right hash, but result.json is missing
        # entirely — the store cannot prove the render completed, so it
        # must quarantine, not finish and not delete.
        render = fake_final(root, "job-a")
        job_dir = root / "jobs" / "job-a"
        job_dir.mkdir(parents=True, exist_ok=True)
        with store.registry_lock(root):
            intent = store.create_intent(
                root, kind="job", row_id="job-a", presenter_id=PRESENTER,
                destination="jobs/job-a/output.mp4",
                content_sha256=render["output_sha256"],
                content_bytes=render["output_bytes"], authorization=auth)
            store.transition_intent(
                root, intent["transaction_id"], "FILES_PUBLISHED")
        report = store.recover_unresolved_intents(root)
        assert intent["transaction_id"] in report["uncertain"]
        assert store.load_intent(root, intent["transaction_id"])["state"] == "UNCERTAIN"
        assert (job_dir / "output.mp4").exists()
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"] is False


# --- R05: revoke at every stage -------------------------------------------------

class TestRevokeDuringPublication:
    @pytest.mark.parametrize("state", ["PREPARED", "FILES_PUBLISHED",
                                       "REGISTERED", "AUDITED"])
    def test_revoke_unresolved_intent_deletes_finals(self, root, auth, state):
        intent, render = _drive_to_state(root, "job-a", auth, state)
        tx = intent["transaction_id"]
        report = store.revoke_presenter_intents(
            root, PRESENTER, "2026-12-01T10:00:00Z", "test revocation")
        assert tx in report["revoked"]
        assert store.load_intent(root, tx)["state"] == "REVOKED"
        assert not (root / "jobs" / "job-a" / "output.mp4").exists()

    def test_revoke_then_regrant_invalidates_old_authorization(self, root, auth):
        # Publish once (committed). Then revoke the consent and regrant
        # with a NEW receipt (new artifact hash): the old authorization
        # snapshot no longer verifies, so the old work can never publish
        # again as current, and access is denied.
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        pdir = root / "presenters" / PRESENTER
        consent = json.loads((pdir / "consent.json").read_text())
        consent["status"] = "revoked"
        consent["revoked_at"] = "2026-12-01T10:00:00Z"
        write_json(pdir / "consent.json", consent)
        # Access must fail on the revoked consent.
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"] is False
        # A fresh capture now fails (no active consent) — nothing can
        # publish under the old snapshot.
        with pytest.raises(store.RegistryError, match="consent_revoked"):
            store.capture_authorization(root, PRESENTER)

    def test_enrollment_replacement_invalidates_publication(self, root, auth):
        # Replace the enrollment (new weights) mid-generation: the
        # captured snapshot no longer verifies at publication.
        render = fake_final(root, "job-a")
        pdir = root / "presenters" / PRESENTER
        enrollment = json.loads((pdir / "enrollment.json").read_text())
        enrollment["weights_sha256"] = "e" * 64
        write_json(pdir / "enrollment.json", enrollment)
        with pytest.raises(store.RegistryError, match="authorization changed"):
            publish_job(root, "job-a", auth, render)
        # The old attempt was never published as current.
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"] is False
        doc = store.read_registry(root)
        assert doc["outputs"] == []


# --- R07: canonical owned paths, fences -----------------------------------------

class TestOwnedPathsAndFences:
    @pytest.mark.skipif(os.name == "nt",
                         reason="on Windows the escape primitive is a "
                         "junction, proven by the Rust #[cfg(windows)] "
                         "junction_escape_rejected test (same precedent as "
                         "test_case_alias_destination_rejected below)")
    def test_symlink_escape_rejected(self, root, auth):
        outside = root.parent / "outside"
        outside.mkdir()
        (outside / "evil.mp4").write_bytes(b"evil")
        job_dir = root / "jobs" / "job-a"
        job_dir.mkdir(parents=True)
        (job_dir / "link.mp4").symlink_to(outside / "evil.mp4")
        with pytest.raises(store.RegistryError, match="outside its owner"):
            store.create_intent(
                root, kind="job", row_id="job-a", presenter_id=PRESENTER,
                destination="jobs/job-a/link.mp4",
                content_sha256=sha256_bytes(b"evil"), content_bytes=4,
                authorization=auth)

    def test_wrong_project_destination_rejected(self, root, auth):
        # A PPTX intent for project A may not name a destination under
        # project B.
        with pytest.raises(store.RegistryError, match="outside its owner"):
            store.create_intent(
                root, kind="pptx", row_id="take-1", presenter_id=PRESENTER,
                project_id="proj-a", step_id="step-1",
                destination="PptxVideos/proj-b/takes/take-1.wav",
                content_sha256="a" * 64, content_bytes=1, authorization=auth)

    @pytest.mark.skipif(os.name == "nt",
                         reason="on Windows a case variant names the same "
                         "file; the Windows alias threat is a junction, "
                         "proven by the Rust #[cfg(windows)] test")
    def test_case_alias_destination_rejected(self, root, auth):
        # 'Jobs' is a different spelling of the owner dir 'jobs' — on a
        # case-sensitive filesystem it is a different (nonexistent)
        # path, so the store only ever accepts the exact owned path.
        with pytest.raises(store.RegistryError, match="outside its owner"):
            store.create_intent(
                root, kind="job", row_id="job-a", presenter_id=PRESENTER,
                destination="Jobs/job-a/output.mp4",
                content_sha256="a" * 64, content_bytes=1, authorization=auth)

    def test_final_appeared_before_publish_refused(self, root, auth):
        # A file already sitting at the destination with different bytes
        # is not adopted: the publish hash check fails.
        out = root / "jobs" / "job-a" / "output.mp4"
        out.parent.mkdir(parents=True)
        out.write_bytes(b"someone else's file")
        render = {"output_sha256": sha256_bytes(b"my render"),
                  "output_bytes": 9}
        with pytest.raises(store.RegistryError, match="finals do not match"):
            publish_job(root, "job-a", auth, render)

    def test_fence_blocks_publish_and_unfence_needs_reconciliation(self, root, auth):
        fence = store.fence_project(root, "proj-a", "deletion in progress")
        assert fence["project_id"] == "proj-a"
        assert store.is_project_fenced(root, "proj-a")
        assert not store.is_project_fenced(root, "proj-b")
        wav = root.parent / "PptxVideos" / "proj-a" / "takes" / "take-1.wav"
        wav.parent.mkdir(parents=True)
        wav.write_bytes(b"fake wav")
        with pytest.raises(store.RegistryError, match="is fenced"):
            store.publish_output(
                root, kind="pptx", row_id="take-1", presenter_id=PRESENTER,
                project_id="proj-a", step_id="step-1",
                destination="PptxVideos/proj-a/takes/take-1.wav",
                content_sha256=sha256_bytes(b"fake wav"), content_bytes=8,
                authorization=auth, write_finals=lambda: None,
                mark_committed=lambda: None,
                audit_event={"event": "pptx_output_published"})
        # Unfence with no in-flight work succeeds; the publish then works.
        store.unfence_project(root, "proj-a")
        assert not store.is_project_fenced(root, "proj-a")
        row = store.publish_output(
            root, kind="pptx", row_id="take-1", presenter_id=PRESENTER,
            project_id="proj-a", step_id="step-1",
            destination="PptxVideos/proj-a/takes/take-1.wav",
            content_sha256=sha256_bytes(b"fake wav"), content_bytes=8,
            authorization=auth, write_finals=lambda: None,
            mark_committed=lambda: None,
            audit_event={"event": "pptx_output_published"})
        assert row["status"] == "active"

    def test_unfence_blocked_by_in_flight_intent(self, root, auth):
        store.fence_project(root, "proj-a", "deletion in progress")
        wav = root.parent / "PptxVideos" / "proj-a" / "takes" / "take-1.wav"
        wav.parent.mkdir(parents=True)
        wav.write_bytes(b"fake wav")
        with store.registry_lock(root):
            store.create_intent(
                root, kind="pptx", row_id="take-1", presenter_id=PRESENTER,
                project_id="proj-a", step_id="step-1",
                destination="PptxVideos/proj-a/takes/take-1.wav",
                content_sha256=sha256_bytes(b"fake wav"), content_bytes=8,
                authorization=auth)
        with pytest.raises(store.RegistryError, match="in-flight intents"):
            store.unfence_project(root, "proj-a")
        report = store.reconcile_project(root, "proj-a")
        assert report["fenced"] is True
        assert len(report["unresolved_intents"]) == 1
        assert report["rows"] == []

    def test_reconcile_touches_only_the_named_project(self, root, auth):
        # Two projects with committed rows; reconciling one must not
        # disturb the other's rows or files.
        for proj, take in (("proj-a", "take-1"), ("proj-b", "take-2")):
            wav = root.parent / "PptxVideos" / proj / "takes" / f"{take}.wav"
            wav.parent.mkdir(parents=True)
            wav.write_bytes(f"fake wav {take}".encode())
            store.publish_output(
                root, kind="pptx", row_id=take, presenter_id=PRESENTER,
                project_id=proj, step_id="step-1",
                destination=f"PptxVideos/{proj}/takes/{take}.wav",
                content_sha256=sha256_bytes(f"fake wav {take}".encode()),
                content_bytes=len(f"fake wav {take}"),
                authorization=auth, write_finals=lambda: None,
                mark_committed=lambda: None,
                audit_event={"event": "pptx_output_published"})
        report = store.reconcile_project(root, "proj-a")
        assert report["verified"] == ["take-1"]
        assert report["problems"] == []
        assert store.check_access(root, kind="pptx", row_id="take-2")["allowed"]


# --- R08: access check -----------------------------------------------------------

class TestAccessCheck:
    def test_committed_proof_allows(self, root, auth):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        out = store.check_access(root, kind="job", row_id="job-a")
        assert out["allowed"] is True

    def test_wrong_digest_denies(self, root, auth):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        (root / "jobs" / "job-a" / "output.mp4").write_bytes(b"tampered")
        out = store.check_access(root, kind="job", row_id="job-a")
        assert out["allowed"] is False
        assert "hash differs" in out["reason"]

    def test_missing_file_denies(self, root, auth):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        (root / "jobs" / "job-a" / "output.mp4").unlink()
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"] is False

    def test_stale_revoked_entry_denies(self, root, auth):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        with store.registry_lock(root):
            doc = store.read_registry(root)
            row = store.find_row(doc, "job", "job-a")
            row["status"] = "consent_revoked"
            store.write_registry(root, doc)
        out = store.check_access(root, kind="job", row_id="job-a")
        assert out["allowed"] is False
        assert "consent_revoked" in out["reason"]

    def test_uncommitted_intent_denies(self, root, auth):
        intent, _ = _drive_to_state(root, "job-a", auth, "REGISTERED")
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"] is False

    def test_legacy_v1_row_allows_when_bytes_and_consent_agree(self, root, auth):
        render = fake_final(root, "job-a")
        row = {"job_id": "job-a", "presenter_id": PRESENTER,
               "output_file": "jobs/job-a/output.mp4",
               "output_sha256": render["output_sha256"],
               "status": "active", "published_at": None,
               "saved_to_forge": False}
        write_json(root / "managed-outputs.json",
                   {"version": 1, "outputs": [row]})
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"] is True

    def test_previous_take_preserved_by_new_attempt(self, root, auth):
        # A second take for the same step uses a new identity, so the
        # first committed take stays intact and accessible.
        for take, data in (("take-1", b"take one"), ("take-2", b"take two")):
            wav = root.parent / "PptxVideos" / "proj-a" / "takes" / f"{take}.wav"
            wav.parent.mkdir(parents=True, exist_ok=True)
            wav.write_bytes(data)
            store.publish_output(
                root, kind="pptx", row_id=take, presenter_id=PRESENTER,
                project_id="proj-a", step_id="step-1",
                destination=f"PptxVideos/proj-a/takes/{take}.wav",
                content_sha256=sha256_bytes(data), content_bytes=len(data),
                authorization=auth, write_finals=lambda: None,
                mark_committed=lambda: None,
                audit_event={"event": "pptx_output_published"})
        doc = store.read_registry(root)
        assert len(doc["outputs"]) == 2
        assert store.check_access(root, kind="pptx", row_id="take-1")["allowed"]
        assert store.check_access(root, kind="pptx", row_id="take-2")["allowed"]


# --- R10: recovery / rollback rehearsal on synthetic history ----------------------

class TestRecoveryRehearsal:
    def test_synthetic_historical_root_recovers_with_exact_hashes(self, root, auth):
        # A synthetic "historical" root: a legacy v1 registry, a job
        # whose publication crashed after the registry write, and an
        # unrelated job that must be untouched. Recovery finishes the
        # crashed publication; every file hash is identical before and
        # after (no reset, no delete-to-fix).
        render = fake_final(root, "job-old")
        job_dir = root / "jobs" / "job-old"
        job_dir.mkdir(parents=True, exist_ok=True)
        before = {str(p): sha256_file(p)
                  for p in root.rglob("*") if p.is_file()}
        # Historical v1 row for an unrelated completed job.
        render2 = fake_final(root, "job-done")
        row_done = {"job_id": "job-done", "presenter_id": PRESENTER,
                    "output_file": "jobs/job-done/output.mp4",
                    "output_sha256": render2["output_sha256"],
                    "status": "active", "published_at": None,
                    "saved_to_forge": False}
        write_json(root / "managed-outputs.json",
                   {"version": 1, "outputs": [row_done]})
        before = {str(p): sha256_file(p)
                  for p in root.rglob("*") if p.is_file()}
        intent, _ = _drive_to_state(root, "job-old", auth, "REGISTERED")
        report = store.recover_unresolved_intents(root)
        assert intent["transaction_id"] in report["committed"]
        after = {str(p): sha256_file(p)
                 for p in root.rglob("*") if p.is_file()}
        # Nothing that existed before was modified or deleted — except
        # the registry itself, which legitimately gains the finished
        # row (the historical v1 row inside it must be field-identical).
        for path, digest in before.items():
            if path.endswith("managed-outputs.json"):
                continue
            assert after.get(path) == digest, f"historical file changed: {path}"
        after_doc = store.read_registry(root)
        old_row = store.find_row(after_doc, "job", "job-done")
        assert old_row is not None
        assert old_row["output_sha256"] == render2["output_sha256"]
        assert old_row["status"] == "active"
        assert old_row["saved_to_forge"] is False
        assert store.check_access(root, kind="job", row_id="job-old")["allowed"]
        assert store.check_access(root, kind="job", row_id="job-done")["allowed"]


# --- FR1: deletion certification, access binding, fences, recovery ---------

def _drive_pptx_to_state(root, project, take, step, auth, target):
    """Drive a PPTX publication manually to a persisted state, then
    'crash'. Mirrors _drive_to_state for the pptx kind."""
    data = f"fake wav {take}".encode()
    wav = root.parent / "PptxVideos" / project / "takes" / f"{take}.wav"
    wav.parent.mkdir(parents=True, exist_ok=True)
    with store.registry_lock(root):
        intent = store.create_intent(
            root, kind="pptx", row_id=take, presenter_id=PRESENTER,
            project_id=project, step_id=step,
            destination=f"PptxVideos/{project}/takes/{take}.wav",
            content_sha256=sha256_bytes(data), content_bytes=len(data),
            authorization=auth)
        tx = intent["transaction_id"]
        if target == "PREPARED":
            return intent
        wav.write_bytes(data)
        store.transition_intent(root, tx, "FILES_PUBLISHED")
        if target == "FILES_PUBLISHED":
            return store.load_intent(root, tx)
        doc = store.read_registry(root)
        row = {"kind": "pptx", "id": take, "presenter_id": PRESENTER,
               "project_id": project, "step_id": step,
               "destination": f"PptxVideos/{project}/takes/{take}.wav",
               "content_sha256": sha256_bytes(data),
               "content_bytes": len(data),
               "status": "active", "transaction_id": tx,
               "publication_state": "committed", "authorization": auth}
        doc["outputs"].append(row)
        store.write_registry(root, doc)
        store.transition_intent(root, tx, "REGISTERED")
        if target == "REGISTERED":
            return store.load_intent(root, tx)
        store._append_audit_locked(root, {
            "event": "pptx_output_published", "project_id": project,
            "step_id": step, "presenter_id": PRESENTER,
            "transaction_id": tx,
            "destination": f"PptxVideos/{project}/takes/{take}.wav",
            "content_sha256": sha256_bytes(data)})
        store.transition_intent(root, tx, "AUDITED")
        return store.load_intent(root, tx)


def _regrant_consent(root, presenter):
    """Replace the presenter's consent with a NEW active receipt (new
    artifact bytes/hash, same scope). The old authorization snapshot
    must no longer verify."""
    pdir = root / "presenters" / presenter
    artifact = pdir / "consent-artifact.txt"
    artifact.write_bytes(b"re-granted consent statement for " + presenter.encode())
    ahash = sha256_bytes(artifact.read_bytes())
    consent = json.loads((pdir / "consent.json").read_text())
    consent["artifact_sha256"] = ahash
    consent["granted_at"] = "2026-12-01T11:00:00Z"
    write_json(pdir / "consent.json", consent)
    return ahash


class TestFR1DeletionCertification:
    """P1.2 — deletion must be verified per path, never silently certified."""

    def test_invalid_derivative_path_is_uncertain_not_silent(self, root, auth):
        intent, _ = _drive_to_state(root, "job-a", auth, "PREPARED")
        # A derivative that fails owned-path validation: the old code
        # silently skipped it and reported the deletion as complete.
        intent["derivatives"] = [
            {"path": "jobs/job-a/output.mp4", "kind": "file"},
            {"path": "../escape.mp4", "kind": "file"},
        ]
        outcome = store._delete_owned_derivatives(root, intent)
        assert isinstance(outcome, dict)
        assert len(outcome["uncertain"]) == 1
        assert outcome["uncertain"][0]["path"] == "../escape.mp4"

    @pytest.mark.skipif(os.name == "nt",
                         reason="this test's lock simulation is "
                         "os.chmod(dir, 0o555), a Unix permission-bit "
                         "mechanism that os.geteuid()/chmod do not have "
                         "a Windows equivalent for; the real Windows "
                         "file/directory-lock durability path is proven "
                         "on the Rust side (real-Windows evidence, "
                         "2026-12-02 battery) — unverified here, not "
                         "claimed equivalent")
    def test_locked_file_quarantines_instead_of_certifying(self, root, auth):
        # A derivative exists but the destination never matched, so the
        # publication never completed and recovery must abort — but the
        # delete is blocked by a locked directory. The abort must NOT
        # be certified while the file remains; a restart after the
        # lock clears retries the delete and aborts.
        if os.geteuid() == 0:
            pytest.skip("root bypasses file permissions")
        intent, _ = _drive_to_state(root, "job-a", auth, "PREPARED")
        tx = intent["transaction_id"]
        job_dir = root / "jobs" / "job-a"
        (job_dir / "captions.vtt").write_bytes(b"fake captions")
        with store.registry_lock(root):
            store._atomic_write_json(
                store._intent_path(root, tx),
                {**store.load_intent(root, tx),
                 "derivatives": [
                     {"path": "jobs/job-a/output.mp4", "kind": "file"},
                     {"path": "jobs/job-a/captions.vtt", "kind": "file"},
                 ]})
        os.chmod(job_dir, 0o555)
        try:
            report = store.recover_unresolved_intents(root)
        finally:
            os.chmod(job_dir, 0o755)
        assert tx in report["uncertain"]
        assert store.load_intent(root, tx)["state"] == "UNCERTAIN"
        # The file is still there: nothing was certified deleted.
        assert (job_dir / "captions.vtt").exists()
        # A restart after the lock clears retries and aborts.
        report2 = store.recover_unresolved_intents(root)
        assert tx in report2["aborted"]
        assert not (job_dir / "captions.vtt").exists()

    def test_partial_deletion_quarantines_intent(self, root, auth):
        # A file derivative that is really a directory cannot be
        # unlinked as a file: the old code skipped it silently and
        # marked the intent ABORTED.
        intent, _ = _drive_to_state(root, "job-a", auth, "PREPARED")
        tx = intent["transaction_id"]
        job_dir = root / "jobs" / "job-a"
        (job_dir / "captions.vtt").mkdir(exist_ok=True)
        intent["derivatives"] = [
            {"path": "jobs/job-a/output.mp4", "kind": "file"},
            {"path": "jobs/job-a/captions.vtt", "kind": "file"},
        ]
        with store.registry_lock(root):
            store._atomic_write_json(
                store._intent_path(root, tx),
                {**store.load_intent(root, tx),
                 "derivatives": intent["derivatives"]})
        report = store.recover_unresolved_intents(root)
        assert tx in report["uncertain"]
        assert store.load_intent(root, tx)["state"] == "UNCERTAIN"

    def test_revoke_with_uncertain_deletion_reports_uncertain(self, root, auth):
        intent, _ = _drive_to_state(root, "job-a", auth, "REGISTERED")
        tx = intent["transaction_id"]
        intent["derivatives"] = [
            {"path": "jobs/job-a/output.mp4", "kind": "file"},
            {"path": "../escape.mp4", "kind": "file"},
        ]
        with store.registry_lock(root):
            store._atomic_write_json(
                store._intent_path(root, tx),
                {**store.load_intent(root, tx),
                 "derivatives": intent["derivatives"]})
        report = store.revoke_presenter_intents(
            root, PRESENTER, "2026-12-01T10:00:00Z", "test revocation")
        assert tx in report["uncertain"]
        assert tx not in report["revoked"]
        assert store.load_intent(root, tx)["state"] == "UNCERTAIN"


class TestFR1AccessBinding:
    """P1.3 — committed access must bind the exact row, intent and live
    authorization, not just a hash and an active consent flag."""

    def test_regranted_consent_with_new_artifact_denies(self, root, auth):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"]
        _regrant_consent(root, PRESENTER)
        out = store.check_access(root, kind="job", row_id="job-a")
        assert out["allowed"] is False
        assert "authorization" in out["reason"]

    def test_regranted_consent_with_new_scope_denies(self, root, auth):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        pdir = root / "presenters" / PRESENTER
        consent = json.loads((pdir / "consent.json").read_text())
        consent["scope"] = ["voice", "face"]
        write_json(pdir / "consent.json", consent)
        out = store.check_access(root, kind="job", row_id="job-a")
        assert out["allowed"] is False
        assert "authorization" in out["reason"]

    def test_row_pointing_at_other_intent_with_same_bytes_denies(self, root, auth):
        data = b"same bytes for both jobs"
        render_a = fake_final(root, "job-a", data)
        publish_job(root, "job-a", auth, render_a)
        render_b = fake_final(root, "job-b", data)
        publish_job(root, "job-b", auth, render_b)
        with store.registry_lock(root):
            doc = store.read_registry(root)
            row_a = store.find_row(doc, "job", "job-a")
            row_b = store.find_row(doc, "job", "job-b")
            assert row_a["content_sha256"] == row_b["content_sha256"]
            # Point job-a's row at job-b's committed intent.
            row_a["transaction_id"] = row_b["transaction_id"]
            store.write_registry(root, doc)
        out = store.check_access(root, kind="job", row_id="job-a")
        assert out["allowed"] is False
        assert "job-b" in out["reason"] or "intent" in out["reason"]

    @pytest.mark.parametrize("field,value", [
        ("presenter_id", PRESENTER2),
        ("destination", "jobs/job-a/other.mp4"),
        ("content_bytes", 999999),
        ("authorization", {"forged": True}),
    ])
    def test_intent_field_mismatch_denies(self, root, auth, field, value):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        with store.registry_lock(root):
            doc = store.read_registry(root)
            row = store.find_row(doc, "job", "job-a")
            row[field] = value
            store.write_registry(root, doc)
        out = store.check_access(root, kind="job", row_id="job-a")
        assert out["allowed"] is False, f"row {field} tamper must deny"


class TestFR1RealPathCrashes:
    """P1.1 — crashes at each real publication transition, driven through
    the actual publish_output (not the synthetic state driver)."""

    def test_crash_during_finals_leaves_prepared_for_abort(self, root, auth):
        data = b"fake mp4 bytes"
        render = {"output_sha256": sha256_bytes(data), "output_bytes": len(data)}
        job_dir = root / "jobs" / "job-a"
        job_dir.mkdir(parents=True, exist_ok=True)
        (job_dir / ".processing").touch(exist_ok=True)

        def write_finals():
            (job_dir / "output.mp4").write_bytes(b"partial junk")
            raise RuntimeError("simulated crash during finals")

        with pytest.raises(store.RegistryError, match="failed writing finals"):
            store.publish_output(
                root, kind="job", row_id="job-a", presenter_id=PRESENTER,
                destination="jobs/job-a/output.mp4",
                content_sha256=render["output_sha256"],
                content_bytes=render["output_bytes"],
                authorization=auth, write_finals=write_finals,
                mark_committed=lambda: None,
                audit_event={"event": "job_completed"})
        intents, _ = store.list_intents(root)
        assert len(intents) == 1
        assert intents[0]["state"] == "PREPARED"
        report = store.recover_unresolved_intents(root)
        assert intents[0]["transaction_id"] in report["aborted"]
        assert not (job_dir / "output.mp4").exists()

    def test_crash_after_registry_write_finishes_via_recovery(self, root, auth, monkeypatch):
        data = b"fake mp4 bytes"
        render = {"output_sha256": sha256_bytes(data), "output_bytes": len(data)}
        job_dir = root / "jobs" / "job-a"
        job_dir.mkdir(parents=True, exist_ok=True)
        (job_dir / ".processing").touch(exist_ok=True)
        real_append = store._append_audit_locked
        calls = {"n": 0}

        def flaky_append(root_arg, event):
            calls["n"] += 1
            if calls["n"] == 1:
                raise RuntimeError("simulated crash appending the audit event")
            return real_append(root_arg, event)

        monkeypatch.setattr(store, "_append_audit_locked", flaky_append)

        def write_finals():
            (job_dir / "output.mp4").write_bytes(data)
            store._atomic_write_json(
                job_dir / "result.json",
                {"status": "done", "job_id": "job-a", "render": render})

        with pytest.raises(RuntimeError, match="simulated crash"):
            store.publish_output(
                root, kind="job", row_id="job-a", presenter_id=PRESENTER,
                destination="jobs/job-a/output.mp4",
                content_sha256=render["output_sha256"],
                content_bytes=render["output_bytes"],
                authorization=auth, write_finals=write_finals,
                mark_committed=lambda: None,
                audit_event={"event": "job_completed"})
        intents, _ = store.list_intents(root)
        assert intents[0]["state"] == "REGISTERED"
        report = store.recover_unresolved_intents(root)
        assert intents[0]["transaction_id"] in report["committed"]
        assert store.load_intent(root, intents[0]["transaction_id"])["state"] == "COMMITTED"
        assert (job_dir / ".done").is_file()
        events, _ = store.read_audit_events(root)
        assert sum(1 for e in events
                   if e.get("transaction_id") == intents[0]["transaction_id"]
                   and e.get("event") == "job_completed") == 1

    def test_crash_after_audit_finishes_via_recovery(self, root, auth, monkeypatch):
        data = b"fake mp4 bytes"
        render = {"output_sha256": sha256_bytes(data), "output_bytes": len(data)}
        job_dir = root / "jobs" / "job-a"
        job_dir.mkdir(parents=True, exist_ok=True)
        (job_dir / ".processing").touch(exist_ok=True)
        orig_touch = Path.touch

        def flaky_touch(self, *args, **kwargs):
            if self.name == ".done":
                raise RuntimeError("simulated crash flipping the marker")
            return orig_touch(self, *args, **kwargs)

        monkeypatch.setattr(Path, "touch", flaky_touch)

        # FR1: the render is staged before publication; the store moves
        # it to the visible final path as part of the transaction.
        staging = job_dir / ".staging"
        staging.mkdir(parents=True, exist_ok=True)
        (staging / "output.mp4").write_bytes(data)

        with pytest.raises(RuntimeError, match="simulated crash"):
            store.publish_job_output(
                root, job_dir=job_dir, job_id="job-a", presenter_id=PRESENTER,
                result={"status": "done", "job_id": "job-a", "render": render},
                render=render, authorization=auth, staged_dir=staging)
        # The crash injector must stop here: recovery itself flips the
        # .done marker and must not hit the flaky touch.
        monkeypatch.undo()
        intents, _ = store.list_intents(root)
        assert intents[0]["state"] == "AUDITED"
        report = store.recover_unresolved_intents(root)
        assert intents[0]["transaction_id"] in report["committed"]
        assert (job_dir / ".done").is_file()

    def test_crash_prepared_with_complete_finals_finishes(self, root, auth):
        # The intent is PREPARED but every final (bytes + done result +
        # all derivatives) provably matches it: recovery finishes the
        # publication instead of quarantining a completed render.
        intent, render = _drive_to_state(root, "job-a", auth, "PREPARED")
        tx = intent["transaction_id"]
        job_dir = root / "jobs" / "job-a"
        (job_dir / "output.mp4").write_bytes(b"fake mp4 bytes")
        store._atomic_write_json(
            job_dir / "result.json",
            {"status": "done", "job_id": "job-a", "render": render})
        report = store.recover_unresolved_intents(root)
        assert tx in report["committed"]
        assert store.load_intent(root, tx)["state"] == "COMMITTED"


class TestFR1FenceRecovery:
    """P1.4 — fences are real shared lifecycle gates, not advisory notes."""

    def test_fence_waits_for_in_flight_publication(self, root, auth):
        # A publication holds the registry lock through write_finals; a
        # fence requested mid-publication must wait for the lock, not
        # land underneath the in-flight commit. The publication runs in
        # its own thread and signals when it is inside write_finals
        # (holding the lock); only then is the fence requested.
        wav = root.parent / "PptxVideos" / "proj-a" / "takes" / "take-1.wav"
        wav.parent.mkdir(parents=True)
        wav.write_bytes(b"fake wav")
        entered = threading.Event()
        published = {}

        def slow_finals():
            entered.set()
            time.sleep(1.0)

        def do_publish():
            published["row"] = store.publish_output(
                root, kind="pptx", row_id="take-1", presenter_id=PRESENTER,
                project_id="proj-a", step_id="step-1",
                destination="PptxVideos/proj-a/takes/take-1.wav",
                content_sha256=sha256_bytes(b"fake wav"), content_bytes=8,
                authorization=auth, write_finals=slow_finals,
                mark_committed=lambda: None,
                audit_event={"event": "pptx_output_published"})

        pub_thread = threading.Thread(target=do_publish)
        pub_thread.start()
        assert entered.wait(timeout=10), \
            "publication never entered write_finals"
        fenced = {}

        def do_fence():
            fenced["record"] = store.fence_project(root, "proj-a", "deletion")

        fence_thread = threading.Thread(target=do_fence)
        fence_thread.start()
        # The fence must still be pending 0.3s into the 1s publication.
        time.sleep(0.3)
        assert fence_thread.is_alive(), \
            "fence must wait for the in-flight publication's lock"
        pub_thread.join(timeout=35)
        assert not pub_thread.is_alive()
        assert published["row"]["status"] == "active"
        fence_thread.join(timeout=35)
        assert not fence_thread.is_alive()
        assert store.is_project_fenced(root, "proj-a")
        # The next publication for the fenced project is refused.
        with pytest.raises(store.RegistryError, match="is fenced"):
            store.publish_output(
                root, kind="pptx", row_id="take-2", presenter_id=PRESENTER,
                project_id="proj-a", step_id="step-1",
                destination="PptxVideos/proj-a/takes/take-2.wav",
                content_sha256=sha256_bytes(b"fake wav"), content_bytes=8,
                authorization=auth, write_finals=lambda: None,
                mark_committed=lambda: None,
                audit_event={"event": "pptx_output_published"})

    def test_malformed_fence_holds_publication(self, root, auth):
        fence_dir = root / "project-fences"
        fence_dir.mkdir(parents=True, exist_ok=True)
        write_json(fence_dir / "proj-a.json",
                   {"version": 1, "project_id": "proj-B",
                    "fenced_at": "2026-12-01T00:00:00Z", "reason": "x"})
        wav = root.parent / "PptxVideos" / "proj-a" / "takes" / "take-1.wav"
        wav.parent.mkdir(parents=True)
        wav.write_bytes(b"fake wav")
        with pytest.raises(store.RegistryError, match="malformed"):
            store.publish_output(
                root, kind="pptx", row_id="take-1", presenter_id=PRESENTER,
                project_id="proj-a", step_id="step-1",
                destination="PptxVideos/proj-a/takes/take-1.wav",
                content_sha256=sha256_bytes(b"fake wav"), content_bytes=8,
                authorization=auth, write_finals=lambda: None,
                mark_committed=lambda: None,
                audit_event={"event": "pptx_output_published"})

    def test_recovery_does_not_commit_fenced_project(self, root, auth):
        intent = _drive_pptx_to_state(
            root, "proj-a", "take-1", "step-1", auth, "FILES_PUBLISHED")
        tx = intent["transaction_id"]
        store.fence_project(root, "proj-a", "deletion in progress")
        report = store.recover_unresolved_intents(root)
        assert tx in report["uncertain"]
        assert store.load_intent(root, tx)["state"] == "UNCERTAIN"
        assert store.check_access(root, kind="pptx", row_id="take-1")["allowed"] is False

    def test_recovery_conflicting_row_quarantines(self, root, auth):
        render = fake_final(root, "job-a")
        publish_job(root, "job-a", auth, render)
        with store.registry_lock(root):
            doc = store.read_registry(root)
            committed_tx = store.find_row(doc, "job", "job-a")["transaction_id"]
        # A second, crashed attempt for the same identity.
        intent2, _ = _drive_to_state(root, "job-a", auth, "FILES_PUBLISHED")
        tx2 = intent2["transaction_id"]
        assert tx2 != committed_tx
        report = store.recover_unresolved_intents(root)
        assert tx2 in report["uncertain"]
        assert store.load_intent(root, tx2)["state"] == "UNCERTAIN"
        # The committed row is untouched: still the first transaction.
        doc = store.read_registry(root)
        assert store.find_row(doc, "job", "job-a")["transaction_id"] == committed_tx

    def test_recovery_same_transaction_row_mismatch_quarantines(self, root, auth):
        intent, _ = _drive_to_state(root, "job-a", auth, "REGISTERED")
        tx = intent["transaction_id"]
        with store.registry_lock(root):
            doc = store.read_registry(root)
            row = store.find_row(doc, "job", "job-a")
            row["destination"] = "jobs/job-a/other.mp4"
            store.write_registry(root, doc)
        report = store.recover_unresolved_intents(root)
        assert tx in report["uncertain"]
        assert store.load_intent(root, tx)["state"] == "UNCERTAIN"
        # The tampered row was not silently "fixed" by recovery.
        doc = store.read_registry(root)
        assert store.find_row(doc, "job", "job-a")["destination"] == \
            "jobs/job-a/other.mp4"

    def test_exact_retry_replays_without_new_intent(self, root, auth):
        render = fake_final(root, "job-a")
        row1 = publish_job(root, "job-a", auth, render)
        intents_before, _ = store.list_intents(root)
        assert len(intents_before) == 1
        row2 = publish_job(root, "job-a", auth, render)
        assert row2["transaction_id"] == row1["transaction_id"]
        intents_after, _ = store.list_intents(root)
        assert len(intents_after) == 1
        assert store.check_access(root, kind="job", row_id="job-a")["allowed"]

    def test_exact_retry_different_presenter_conflicts(self, root, auth):
        render = fake_final(root, "job-a")
        row1 = publish_job(root, "job-a", auth, render)
        auth2 = make_presenter(root, PRESENTER2)
        with pytest.raises(store.RegistryError, match="conflict"):
            store.publish_job_output(
                root, job_dir=root / "jobs" / "job-a", job_id="job-a",
                presenter_id=PRESENTER2,
                result={"status": "done", "job_id": "job-a", "render": render},
                render=render, authorization=auth2)
        intents_after, _ = store.list_intents(root)
        assert len(intents_after) == 1
        doc = store.read_registry(root)
        row = store.find_row(doc, "job", "job-a")
        assert row["transaction_id"] == row1["transaction_id"]
        assert row["presenter_id"] == PRESENTER

    def test_exact_retry_different_destination_conflicts(self, root, auth):
        render = fake_final(root, "job-a")
        row1 = publish_job(root, "job-a", auth, render)
        with pytest.raises(store.RegistryError, match="conflict"):
            store.publish_output(
                root, kind="job", row_id="job-a", presenter_id=PRESENTER,
                destination="jobs/job-a/output2.mp4",
                content_sha256=render["output_sha256"],
                content_bytes=render["output_bytes"],
                authorization=auth, write_finals=lambda: None,
                mark_committed=lambda: None,
                audit_event={"event": "job_completed"})
        doc = store.read_registry(root)
        row = store.find_row(doc, "job", "job-a")
        assert row["transaction_id"] == row1["transaction_id"]
        assert row["destination"] == "jobs/job-a/output.mp4"

    def test_malformed_intent_blocks_publication(self, root, auth):
        bad = root / "publication-intents" / "deadbeef.json"
        bad.parent.mkdir(parents=True, exist_ok=True)
        bad.write_bytes(b"{not json")
        render = fake_final(root, "job-a")
        with pytest.raises(store.RegistryError, match="malformed"):
            publish_job(root, "job-a", auth, render)

    def test_unfence_refuses_when_problems_exist(self, root, auth):
        store.fence_project(root, "proj-a", "deletion in progress")
        bad = root / "publication-intents" / "deadbeef.json"
        bad.parent.mkdir(parents=True, exist_ok=True)
        bad.write_bytes(b"{not json")
        with pytest.raises(store.RegistryError, match="problem"):
            store.unfence_project(root, "proj-a")
        assert store.is_project_fenced(root, "proj-a")


# --- FR2 helpers ---------------------------------------------------------------

def _drive_job_for(root, job_id, auth, presenter, target_state):
    """Like _drive_to_state but for an explicit presenter (FR2 two-
    presenter tests). Drives a job publication manually to a persisted
    state, then 'crashes'. Returns (intent, render)."""
    data = b"fake mp4 bytes"
    render = {"output_sha256": sha256_bytes(data), "output_bytes": len(data)}
    job_dir = root / "jobs" / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / ".processing").touch(exist_ok=True)
    with store.registry_lock(root):
        intent = store.create_intent(
            root, kind="job", row_id=job_id, presenter_id=presenter,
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
        row = {"kind": "job", "id": job_id, "presenter_id": presenter,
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
            "presenter_id": presenter,
            "output_sha256": render["output_sha256"],
            "transaction_id": tx,
            "destination": f"jobs/{job_id}/output.mp4",
            "content_sha256": render["output_sha256"]})
        store.transition_intent(root, tx, "AUDITED")
        return store.load_intent(root, tx), render


def _publish_job_for(root, job_id, auth, presenter):
    """Publish one committed job for an explicit presenter (FR2)."""
    render = fake_final(root, job_id)
    job_dir = root / "jobs" / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / ".processing").touch(exist_ok=True)
    staging = job_dir / ".staging"
    staging.mkdir(parents=True, exist_ok=True)
    import shutil
    shutil.copy2(job_dir / "output.mp4", staging / "output.mp4")
    result = {"status": "done", "job_id": job_id,
              "segments": [], "render": render}
    return store.publish_job_output(
        root, job_dir=job_dir, job_id=job_id, presenter_id=presenter,
        result=result, render=render, authorization=auth,
        staged_dir=staging)


def _conflicting_intent_for_committed_job(root, job_id, auth, presenter,
                                         target_state="FILES_PUBLISHED"):
    """A second, unresolved intent for an ALREADY COMMITTED job: same
    identity, same destination and bytes, a different transaction.
    Returns (intent, render)."""
    return _drive_job_for(root, job_id, auth, presenter, target_state)


class TestFR2RecoveryLockOrder:
    """P1.1 — recovery honors the declared lock order (presenter, then
    registry), one identity at a time, under that identity's own
    presenter lock."""

    def test_global_recovery_uses_each_presenters_own_lock(self, root, auth):
        # A: revoked authorization -> REVOKED with its bytes deleted.
        # B: complete finals -> COMMITTED with its bytes intact.
        # Recovery of A must not touch B (no unrelated recovery).
        auth2 = make_presenter(root, PRESENTER2)
        intent_a, _ = _drive_job_for(root, "job-a", auth, PRESENTER,
                                     "FILES_PUBLISHED")
        intent_b, _ = _drive_job_for(root, "job-b", auth2, PRESENTER2,
                                     "FILES_PUBLISHED")
        tx_a, tx_b = (intent_a["transaction_id"],
                      intent_b["transaction_id"])
        # Revoke A's authorization only (re-grant with new weights).
        make_presenter(root, PRESENTER, weights="f" * 64)
        bytes_b_before = (root / "jobs" / "job-b" / "output.mp4").read_bytes()
        report = store.recover_unresolved_intents(root)
        assert tx_a in report["revoked"]
        assert tx_b in report["committed"]
        assert store.load_intent(root, tx_a)["state"] == "REVOKED"
        assert store.load_intent(root, tx_b)["state"] == "COMMITTED"
        assert not (root / "jobs" / "job-a" / "output.mp4").exists()
        assert (root / "jobs" / "job-b" / "output.mp4").read_bytes() == \
            bytes_b_before

    def test_publish_under_wrong_presenter_lock_holds(self, root, auth):
        # An unresolved intent for (job, job-a) belongs to PRESENTER.
        # A new publication for the same identity from PRESENTER2 must
        # HOLD — never recover another presenter's intent under the
        # wrong lock.
        intent_a, render_a = _drive_job_for(
            root, "job-a", auth, PRESENTER, "FILES_PUBLISHED")
        tx_a = intent_a["transaction_id"]
        auth2 = make_presenter(root, PRESENTER2)
        job_dir = root / "jobs" / "job-a"
        with presenter_lock(root, PRESENTER2):
            with pytest.raises(store.RegistryError, match="conflicting"):
                store.publish_output(
                    root, kind="job", row_id="job-a", presenter_id=PRESENTER2,
                    destination="jobs/job-a/output.mp4",
                    content_sha256=render_a["output_sha256"],
                    content_bytes=render_a["output_bytes"],
                    authorization=auth2, write_finals=lambda: None,
                    mark_committed=lambda: None,
                    audit_event={"event": "job_completed"})
        # A's intent is still unresolved, its files untouched.
        assert store.load_intent(root, tx_a)["state"] == "FILES_PUBLISHED"
        assert (job_dir / "output.mp4").is_file()

    def test_recovery_holds_presenter_lock_through_deletion(
            self, root, auth, monkeypatch):
        # Barrier: while recovery is deleting an intent's derivatives
        # it must hold that presenter's lock, so a cooperating consent
        # writer cannot change authorization mid-deletion.
        intent, _ = _drive_job_for(root, "job-a", auth, PRESENTER,
                                   "FILES_PUBLISHED")
        tx = intent["transaction_id"]
        make_presenter(root, PRESENTER, weights="f" * 64)
        real_delete = store._delete_owned_derivatives
        entered = threading.Event()

        def slow_delete(root_arg, intent_arg):
            entered.set()
            time.sleep(0.6)
            return real_delete(root_arg, intent_arg)

        monkeypatch.setattr(store, "_delete_owned_derivatives", slow_delete)
        report = {}
        t = threading.Thread(
            target=lambda: report.update(
                store.recover_unresolved_intents(root)))
        t.start()
        assert entered.wait(timeout=10), \
            "recovery never entered deletion"
        # The presenter lock is held THROUGH the deletion: a second
        # acquire must time out, not slip in between check and delete.
        with pytest.raises(TimeoutError):
            with presenter_lock(root, PRESENTER, timeout=0.2):
                pass
        t.join(timeout=35)
        assert not t.is_alive()
        assert tx in report["revoked"]
        # The lock is free again once recovery finishes.
        with presenter_lock(root, PRESENTER, timeout=1):
            pass

    def test_recovery_does_not_deadlock_against_concurrent_publication(
            self, root, auth):
        # No lock inversion: a publication-shaped thread (presenter
        # lock, then registry lock) and recovery (registry enumerate,
        # release, presenter, registry) must both complete. With the
        # inverted order they would deadlock holding one lock each.
        intent, _ = _drive_job_for(root, "job-a", auth, PRESENTER,
                                   "PREPARED")
        tx = intent["transaction_id"]
        done = {}

        def publisher():
            with presenter_lock(root, PRESENTER):
                time.sleep(0.3)
                with store.registry_lock(root):
                    pass
            done["publisher"] = True

        def recoverer():
            done["report"] = store.recover_unresolved_intents(root)

        pub = threading.Thread(target=publisher)
        rec = threading.Thread(target=recoverer)
        pub.start()
        time.sleep(0.05)
        rec.start()
        pub.join(timeout=15)
        rec.join(timeout=15)
        assert not pub.is_alive(), "publication thread deadlocked"
        assert not rec.is_alive(), "recovery thread deadlocked"
        assert done.get("publisher") is True
        assert tx in done["report"]["aborted"]

    def test_recovery_presenter_lock_timeout_reports_uncertain_and_continues(
            self, root, auth):
        # A's presenter lock is held by a live writer: recovery of A
        # reports uncertain without blocking B's recovery.
        auth2 = make_presenter(root, PRESENTER2)
        intent_a, _ = _drive_job_for(root, "job-a", auth, PRESENTER,
                                     "FILES_PUBLISHED")
        intent_b, _ = _drive_job_for(root, "job-b", auth2, PRESENTER2,
                                     "FILES_PUBLISHED")
        tx_a, tx_b = (intent_a["transaction_id"],
                      intent_b["transaction_id"])
        with presenter_lock(root, PRESENTER):
            report = store.recover_unresolved_intents(
                root, presenter_lock_timeout=0.3)
        assert tx_a in report["uncertain"]
        assert store.load_intent(root, tx_a)["state"] == "FILES_PUBLISHED"
        assert tx_b in report["committed"]
        assert store.load_intent(root, tx_b)["state"] == "COMMITTED"


class TestFR2DestructiveRecoveryOwnership:
    """P1.2 — no destructive recovery step runs before the ownership /
    conflict check, and UNCERTAIN never auto-aborts."""

    def test_revoked_conflicting_intent_does_not_delete_committed_bytes(
            self, root, auth):
        # Committed job A; conflicting unresolved intent B names the
        # same destination. B's authorization is revoked: recovery
        # must quarantine B WITHOUT deleting A's committed bytes.
        row_a = _publish_job_for(root, "job-a", auth, PRESENTER)
        tx_a = row_a["transaction_id"]
        intent_b, _ = _conflicting_intent_for_committed_job(
            root, "job-a", auth, PRESENTER)
        tx_b = intent_b["transaction_id"]
        assert tx_b != tx_a
        make_presenter(root, PRESENTER, weights="f" * 64)
        dest = root / "jobs" / "job-a" / "output.mp4"
        assert dest.is_file()
        report = store.recover_unresolved_intents(root)
        assert tx_b in report["uncertain"]
        assert store.load_intent(root, tx_b)["state"] == "UNCERTAIN"
        assert dest.is_file()
        assert sha256_file(dest) == row_a["content_sha256"]
        doc = store.read_registry(root)
        assert store.find_row(doc, "job", "job-a")["transaction_id"] == tx_a

    def test_failed_conflicting_intent_does_not_delete_committed_bytes(
            self, root, auth):
        row_a = _publish_job_for(root, "job-a", auth, PRESENTER)
        tx_a = row_a["transaction_id"]
        intent_b, _ = _conflicting_intent_for_committed_job(
            root, "job-a", auth, PRESENTER)
        tx_b = intent_b["transaction_id"]
        job_dir = root / "jobs" / "job-a"
        (job_dir / ".failed").touch(exist_ok=True)
        (job_dir / ".done").unlink(missing_ok=True)
        store._atomic_write_json(
            job_dir / "result.json",
            {"status": "failed", "job_id": "job-a", "render": {}})
        report = store.recover_unresolved_intents(root)
        assert tx_b in report["uncertain"]
        assert store.load_intent(root, tx_b)["state"] == "UNCERTAIN"
        dest = job_dir / "output.mp4"
        assert dest.is_file()
        assert sha256_file(dest) == row_a["content_sha256"]
        doc = store.read_registry(root)
        assert store.find_row(doc, "job", "job-a")["transaction_id"] == tx_a

    def test_incomplete_conflicting_intent_after_quarantine_does_not_delete(
            self, root, auth):
        # B quarantined for the row conflict; its evidence then becomes
        # incomplete (result.json gone). A later recovery must still
        # not delete A's bytes — quarantine, not abort.
        row_a = _publish_job_for(root, "job-a", auth, PRESENTER)
        intent_b, _ = _conflicting_intent_for_committed_job(
            root, "job-a", auth, PRESENTER)
        tx_b = intent_b["transaction_id"]
        report = store.recover_unresolved_intents(root)
        assert tx_b in report["uncertain"]
        job_dir = root / "jobs" / "job-a"
        (job_dir / "result.json").unlink()
        report2 = store.recover_unresolved_intents(root)
        assert tx_b in report2["uncertain"]
        assert store.load_intent(root, tx_b)["state"] == "UNCERTAIN"
        dest = job_dir / "output.mp4"
        assert dest.is_file()
        assert sha256_file(dest) == row_a["content_sha256"]

    def test_uncertain_registered_intent_with_incomplete_evidence_stays_uncertain(
            self, root, auth):
        # UNCERTAIN that originated REGISTERED must not be treated as
        # "never published" when its evidence goes missing: no
        # deletion, no auto-abort, forward state preserved durably.
        intent, _ = _drive_to_state(root, "job-a", auth, "REGISTERED")
        tx = intent["transaction_id"]
        store.transition_intent(root, tx, "UNCERTAIN",
                                note="test quarantine")
        (root / "jobs" / "job-a" / "output.mp4").unlink()
        report = store.recover_unresolved_intents(root)
        assert tx in report["uncertain"]
        after = store.load_intent(root, tx)
        assert after["state"] == "UNCERTAIN"
        assert after.get("last_forward_state") == "REGISTERED"
        assert after.get("quarantine_reason") == "test quarantine"

    def test_uncertain_audited_intent_preserves_forward_state(
            self, root, auth):
        intent, _ = _drive_to_state(root, "job-a", auth, "AUDITED")
        tx = intent["transaction_id"]
        store.transition_intent(root, tx, "UNCERTAIN",
                                note="test quarantine")
        (root / "jobs" / "job-a" / "output.mp4").unlink()
        report = store.recover_unresolved_intents(root)
        assert tx in report["uncertain"]
        after = store.load_intent(root, tx)
        assert after["state"] == "UNCERTAIN"
        assert after.get("last_forward_state") == "AUDITED"

    def test_uncertain_prepared_intent_aborts_after_obstruction_clears(
            self, root, auth):
        # Mirror of the Rust FR1 retry test: a PREPARED intent
        # quarantined by an uncertain cleanup (a directory declared
        # as a file derivative) retries to ABORTED once the
        # obstruction clears — its durable last forward state proves
        # it never got past PREPARED. An UNCERTAIN intent with no
        # such proof must stay uncertain (see the two tests above).
        intent, _ = _drive_to_state(root, "job-a", auth, "PREPARED")
        tx = intent["transaction_id"]
        job_dir = root / "jobs" / "job-a"
        (job_dir / "captions.vtt").mkdir(exist_ok=True)
        with store.registry_lock(root):
            store._atomic_write_json(
                store._intent_path(root, tx),
                {**store.load_intent(root, tx),
                 "derivatives": [
                     {"path": "jobs/job-a/output.mp4", "kind": "file"},
                     {"path": "jobs/job-a/captions.vtt", "kind": "file"},
                 ]})
        report = store.recover_unresolved_intents(root)
        assert tx in report["uncertain"], report
        reloaded = store.load_intent(root, tx)
        assert reloaded["state"] == "UNCERTAIN"
        assert reloaded.get("last_forward_state") == "PREPARED"
        (job_dir / "captions.vtt").rmdir()
        report = store.recover_unresolved_intents(root)
        assert tx in report["aborted"], report
        assert store.load_intent(root, tx)["state"] == "ABORTED"

    def test_check_authorization_distinguishes_mismatch_from_unavailable(
            self, root, auth):
        status, _why = store.check_authorization(root, PRESENTER, auth)
        assert status == "ok"
        # Regrant with new weights: the live identity definitively
        # differs -> mismatch.
        make_presenter(root, PRESENTER, weights="f" * 64)
        status, why = store.check_authorization(root, PRESENTER, auth)
        assert status == "mismatch"
        assert "weights_sha256" in why
        # Corrupt consent file: the identity cannot be compared at
        # all -> unavailable (quarantine, never delete).
        (root / "presenters" / PRESENTER / "consent.json").write_bytes(
            b"{not json")
        status, _why = store.check_authorization(root, PRESENTER, auth)
        assert status == "unavailable"
        # Missing consent file is unavailable, not a mismatch.
        (root / "presenters" / PRESENTER / "consent.json").unlink()
        status, _why = store.check_authorization(root, PRESENTER, auth)
        assert status == "unavailable"

    def test_unreadable_authorization_quarantines_without_deleting(
            self, root, auth):
        intent, _ = _drive_job_for(root, "job-a", auth, PRESENTER,
                                   "FILES_PUBLISHED")
        tx = intent["transaction_id"]
        (root / "presenters" / PRESENTER / "consent.json").write_bytes(
            b"{not json")
        report = store.recover_unresolved_intents(root)
        assert tx in report["uncertain"]
        assert store.load_intent(root, tx)["state"] == "UNCERTAIN"
        assert (root / "jobs" / "job-a" / "output.mp4").is_file()
        # Restoring the identity lets the later recovery finish it.
        make_presenter(root, PRESENTER)
        report2 = store.recover_unresolved_intents(root)
        assert tx in report2["committed"]

    def test_durable_intent_state_unknown_on_lock_failure_and_malformed(
            self, root, auth):
        # No intent at all -> absent.
        assert store.durable_intent_state(
            root, kind="job", row_id="job-a") == "absent"
        assert store.has_durable_intent(
            root, kind="job", row_id="job-a") is False
        # Lock unavailable -> unknown, and has_durable_intent fails
        # closed (True) instead of authorizing cleanup.
        with store.registry_lock(root):
            assert store.durable_intent_state(
                root, kind="job", row_id="job-a", timeout=0.3) == "unknown"
            assert store.has_durable_intent(
                root, kind="job", row_id="job-a", timeout=0.3) is True
        # A malformed intent file is unattributable: it may belong to
        # this identity, so the state is unknown, never absent.
        bad = root / "publication-intents" / "deadbeef.json"
        bad.parent.mkdir(parents=True, exist_ok=True)
        bad.write_bytes(b"{not json")
        assert store.durable_intent_state(
            root, kind="job", row_id="job-a") == "unknown"
        assert store.has_durable_intent(
            root, kind="job", row_id="job-a") is True
        # A live intent is present; a dead one alone is absent.
        bad.unlink()
        intent, _ = _drive_to_state(root, "job-a", auth, "PREPARED")
        tx = intent["transaction_id"]
        assert store.durable_intent_state(
            root, kind="job", row_id="job-a") == "present"
        store.transition_intent(root, tx, "ABORTED")
        assert store.durable_intent_state(
            root, kind="job", row_id="job-a") == "absent"

    def test_revoke_does_not_delete_conflicting_committed_bytes(
            self, root, auth):
        # Revocation of presenter B must not delete presenter A's
        # committed bytes when B's unresolved intent conflicts with
        # A's row for the same identity.
        row_a = _publish_job_for(root, "job-a", auth, PRESENTER)
        tx_a = row_a["transaction_id"]
        auth2 = make_presenter(root, PRESENTER2)
        intent_b, _ = _drive_job_for(root, "job-a", auth2, PRESENTER2,
                                     "FILES_PUBLISHED")
        tx_b = intent_b["transaction_id"]
        report = store.revoke_presenter_intents(
            root, PRESENTER2, "2026-12-01T00:00:00Z", "withdrew")
        assert tx_b in report["uncertain"]
        assert store.load_intent(root, tx_b)["state"] == "UNCERTAIN"
        dest = root / "jobs" / "job-a" / "output.mp4"
        assert dest.is_file()
        assert sha256_file(dest) == row_a["content_sha256"]
        doc = store.read_registry(root)
        assert store.find_row(doc, "job", "job-a")["transaction_id"] == tx_a


class TestFR2FenceFailClosed:
    """P1.4 — a fence path that exists but is not a regular file is a
    malformed fence (HOLD), never 'not fenced'."""

    def test_directory_at_fence_path_holds(self, root, auth):
        fence_dir = root / "project-fences"
        fence_dir.mkdir(parents=True, exist_ok=True)
        (fence_dir / "proj-a.json").mkdir()
        fenced, malformed, _reason = store._fence_state(root, "proj-a")
        assert fenced is True
        assert malformed is True
        intent = _drive_pptx_to_state(
            root, "proj-a", "take-1", "step-1", auth, "FILES_PUBLISHED")
        report = store.recover_unresolved_intents(root)
        assert intent["transaction_id"] in report["uncertain"]
        assert store.load_intent(
            root, intent["transaction_id"])["state"] == "UNCERTAIN"

    def test_symlink_fence_alias_holds(self, root, auth, tmp_path):
        fence_dir = root / "project-fences"
        fence_dir.mkdir(parents=True, exist_ok=True)
        other = root / "other.json"
        write_json(other, {"version": 1, "project_id": "proj-a",
                           "fenced_at": "2026-12-01T00:00:00Z",
                           "reason": "aliased"})
        # Unlike the junction-based escape test above, this is-link
        # branch has no unprivileged Windows equivalent: creating a
        # real file symlink needs SeCreateSymbolicLinkPrivilege or
        # Developer Mode. Probe for real and HOLD loudly rather than
        # silently report a pass (real-Windows evidence, 2026-12-02
        # battery; mirrors the Rust
        # fr2_fence_state_symlink_is_malformed_hold privilege probe).
        probe_target = tmp_path / "symlink-privilege-probe-target.json"
        probe_link = tmp_path / "symlink-privilege-probe-link.json"
        write_json(probe_target, {"probe": True})
        try:
            os.symlink(probe_target, probe_link)
        except OSError as e:
            pytest.skip(
                "HOLD (environment): this session cannot create file "
                f"symlinks ({e}) — the is_link fence branch is not "
                "exercised here; re-verify under an elevated/Developer "
                "Mode Windows session before this coverage counts as "
                "closed")
        os.symlink(other, fence_dir / "proj-a.json")
        fenced, malformed, _reason = store._fence_state(root, "proj-a")
        assert fenced is True
        assert malformed is True

    def test_fence_project_refuses_nonregular_existing_path(self, root, auth):
        fence_dir = root / "project-fences"
        fence_dir.mkdir(parents=True, exist_ok=True)
        (fence_dir / "proj-a.json").mkdir()
        with pytest.raises(store.RegistryError, match="malformed"):
            store.fence_project(root, "proj-a", "deletion")

    def test_is_project_fenced_true_for_nonregular_path(self, root, auth):
        fence_dir = root / "project-fences"
        fence_dir.mkdir(parents=True, exist_ok=True)
        (fence_dir / "proj-a.json").mkdir()
        assert store.is_project_fenced(root, "proj-a") is True
        assert store.is_project_fenced(root, "proj-nope") is False

# in managed_output_test_support.py (stdlib only) so the Rust
# cross-language tests can drive them with a plain python3.


# --- #872 fix-forward: enrollment artifact identity -------------------------
# ChatGPT post-merge NEEDS CHANGES (Dec 25): the authorization receipt
# could hash a different (or absent) enrollment artifact than the
# `conditionals.pt` inference actually consumes. One shared contract,
# mirrored in core/src/managed_output_store.rs: a NEW authorization
# snapshot may only be captured for an active Chatterbox enrollment
# whose declared artifact is exactly the contained `conditionals.pt`
# in the presenter dir, present and non-empty, with a recorded
# `speaker_embedding_sha256` that matches the file's real bytes.
# Legacy (pre-Chatterbox) enrollments cannot authorize new synthesis
# or publication — re-enroll — but an already-registered legacy take
# stays playable while consent + the legacy identity still verify.

def _identity_presenter(root, *, model_id="chatterbox",
                        declared="conditionals.pt",
                        files=None, recorded_digest="__auto__",
                        presenter=PRESENTER):
    """Consent + enrollment fixture with explicit artifact identity.

    `files` maps presenter-dir-relative names to real bytes written.
    `recorded_digest`: "__auto__" records the digest of the declared
    file's bytes when present; None omits the field; a string records
    exactly that."""
    pdir = root / "presenters" / presenter
    pdir.mkdir(parents=True, exist_ok=True)
    artifact = pdir / "consent-artifact.txt"
    artifact.write_bytes(b"fake consent statement for " + presenter.encode())
    ahash = sha256_file(artifact)
    write_json(pdir / "consent.json", {
        "version": 1, "presenter_id": presenter, "display_name": presenter,
        "consent_artifact_path": "consent-artifact.txt",
        "artifact_sha256": ahash, "recorded_at": "2026-12-01T00:00:00Z",
        "reviewed_by": "self", "scope": ["voice"], "status": "active",
        "granted_at": "2026-12-01T00:00:00Z", "revoked_at": None,
        "revoke_reason": None,
        "audit_events": [{"event": "consent_granted",
                          "at": "2026-12-01T00:00:00Z",
                          "by": "self", "detail": "fixture"}],
    })
    for name, data in (files or {}).items():
        target = pdir / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    enrollment = {
        "version": 1, "presenter_id": presenter,
        "consent_receipt_version": 1, "consent_artifact_sha256": ahash,
        "model_id": model_id, "model_version": "0.1.7",
        "model_code_commit": "abc123", "weights_sha256": "a" * 64,
        "reference_audio_sha256": "b" * 64,
        "preprocessing_version": "chatterbox-prepare-conditionals-v1",
        "speaker_embedding_path": declared,
        "reference_clip_path": "reference.wav",
        "created_at": "2026-12-01T00:00:00Z", "last_used_at": None,
        "status": "active",
    }
    if recorded_digest == "__auto__":
        declared_bytes = (files or {}).get(declared)
        if declared_bytes is not None:
            enrollment["speaker_embedding_sha256"] = sha256_bytes(
                declared_bytes)
    elif recorded_digest is not None:
        enrollment["speaker_embedding_sha256"] = recorded_digest
    write_json(pdir / "enrollment.json", enrollment)
    return pdir


class TestEnrollmentArtifactIdentity:
    def test_consistent_chatterbox_enrollment_captures_real_digest(self, root):
        _identity_presenter(root, files={"conditionals.pt": b"conds-v1"})
        snap = store.capture_authorization(root, PRESENTER)
        assert snap["model_id"] == "chatterbox"
        assert snap["speaker_embedding_sha256"] == sha256_bytes(b"conds-v1")
        status, _why = store.check_authorization(root, PRESENTER, snap)
        assert status == "ok"

    def test_declared_artifact_other_than_conditionals_is_refused(self, root):
        # The #872 defect: enrollment names other.json (unchanged),
        # inference loads conditionals.pt (different bytes). The
        # receipt must not attest other.json.
        _identity_presenter(
            root, declared="other.json",
            files={"other.json": b"declared-bytes",
                   "conditionals.pt": b"consumed-bytes"})
        with pytest.raises(store.RegistryError,
                           match="enrollment_artifact_mismatch"):
            store.capture_authorization(root, PRESENTER)

    def test_absent_artifact_never_yields_null_digest_snapshot(self, root):
        _identity_presenter(root, files={},
                            recorded_digest=sha256_bytes(b"conds-v1"))
        with pytest.raises(store.RegistryError,
                           match="enrollment_artifact_missing"):
            store.capture_authorization(root, PRESENTER)

    def test_missing_recorded_digest_is_refused_with_reenroll(self, root):
        # Pre-fix Chatterbox enrollments carry no recorded digest:
        # legacy record, re-enroll disposition, never silently active.
        _identity_presenter(root, files={"conditionals.pt": b"conds-v1"},
                            recorded_digest=None)
        with pytest.raises(store.RegistryError,
                           match="enrollment_artifact_digest_missing.*re-enroll"):
            store.capture_authorization(root, PRESENTER)

    def test_swapped_artifact_bytes_are_refused_at_capture(self, root):
        _identity_presenter(
            root, files={"conditionals.pt": b"someone-elses-conds"},
            recorded_digest=sha256_bytes(b"conds-v1"))
        with pytest.raises(store.RegistryError,
                           match="enrollment_artifact_digest_mismatch"):
            store.capture_authorization(root, PRESENTER)

    def test_wrong_engine_enrollment_is_refused_with_reenroll(self, root):
        _identity_presenter(
            root, model_id="openvoice-v2",
            declared="speaker_embedding.json",
            files={"speaker_embedding.json": b'{"se": [0.1]}',
                   "conditionals.pt": b"conds-v1"})
        with pytest.raises(store.RegistryError,
                           match="enrollment_wrong_engine.*re-enroll"):
            store.capture_authorization(root, PRESENTER)

    @pytest.mark.parametrize("declared", [
        "../outside.pt", "/tmp/outside.pt", "sub/conditionals.pt",
        "", None,
    ])
    def test_non_contained_or_absent_declared_path_is_refused(
            self, root, declared):
        outside = root / "presenters" / "outside.pt"
        outside.parent.mkdir(parents=True, exist_ok=True)
        outside.write_bytes(b"outside-bytes")
        _identity_presenter(
            root, declared=declared,
            files={"conditionals.pt": b"conds-v1"},
            recorded_digest=sha256_bytes(b"conds-v1"))
        with pytest.raises(store.RegistryError,
                           match="enrollment_artifact_mismatch"):
            store.capture_authorization(root, PRESENTER)

    @pytest.mark.skipif(os.name == "nt",
                        reason="file symlink creation needs privilege on "
                               "Windows; junction/symlink escape is proven "
                               "by the Rust #[cfg(windows)] tests")
    def test_symlinked_conditionals_escaping_presenter_dir_is_refused(
            self, root):
        pdir = _identity_presenter(
            root, files={},
            recorded_digest=sha256_bytes(b"outside-bytes"))
        outside = root / "outside-conditionals.pt"
        outside.write_bytes(b"outside-bytes")
        (pdir / "conditionals.pt").symlink_to(outside)
        with pytest.raises(store.RegistryError,
                           match="enrollment_artifact_mismatch"):
            store.capture_authorization(root, PRESENTER)

    def test_empty_artifact_is_refused(self, root):
        _identity_presenter(root, files={"conditionals.pt": b""},
                            recorded_digest=sha256_bytes(b""))
        with pytest.raises(store.RegistryError,
                           match="enrollment_artifact_missing"):
            store.capture_authorization(root, PRESENTER)

    def test_artifact_changed_between_binding_and_publication_refuses(
            self, root):
        pdir = _identity_presenter(
            root, files={"conditionals.pt": b"conds-v1"})
        snap = store.capture_authorization(root, PRESENTER)
        (pdir / "conditionals.pt").write_bytes(b"conds-v2-swapped")
        status, why = store.check_authorization(root, PRESENTER, snap)
        assert status == "mismatch", why
        with pytest.raises(store.RegistryError):
            store.verify_authorization(root, PRESENTER, snap)

    def test_artifact_deleted_between_binding_and_publication_refuses(
            self, root):
        pdir = _identity_presenter(
            root, files={"conditionals.pt": b"conds-v1"})
        snap = store.capture_authorization(root, PRESENTER)
        (pdir / "conditionals.pt").unlink()
        status, why = store.check_authorization(root, PRESENTER, snap)
        # Refused either way; unavailable (quarantine, no deletion)
        # because a missing file is not proof of revocation.
        assert status == "unavailable", why
        with pytest.raises(store.RegistryError):
            store.verify_authorization(root, PRESENTER, snap)

    def _legacy_snapshot(self, root):
        """A pre-fix authorization snapshot for a legacy OpenVoice
        enrollment, as an already-registered take's intent carries."""
        pdir = _identity_presenter(
            root, model_id="openvoice-v2",
            declared="speaker_embedding.json",
            files={"speaker_embedding.json": b'{"se": [0.1]}'},
            recorded_digest=None)
        consent = json.loads((pdir / "consent.json").read_text())
        return {
            "consent_receipt_version": 1,
            "consent_artifact_sha256": consent["artifact_sha256"],
            "consent_scope": ["voice"],
            "enrollment_status": "active",
            "enrollment_consent_receipt_version": 1,
            "enrollment_consent_artifact_sha256": consent["artifact_sha256"],
            "model_id": "openvoice-v2", "model_version": "0.1.7",
            "model_code_commit": "abc123", "weights_sha256": "a" * 64,
            "reference_audio_sha256": "b" * 64,
            "preprocessing_version": "chatterbox-prepare-conditionals-v1",
            "speaker_embedding_sha256": sha256_bytes(b'{"se": [0.1]}'),
        }

    def test_legacy_registered_take_stays_playable(self, root):
        snap = self._legacy_snapshot(root)
        intent, _render = _drive_to_state(root, "job-a", snap, "AUDITED")
        # Recovery finishes the pre-fix publication (legacy identity
        # still verifies); playback then stays allowed while consent
        # + the legacy identity still verify live.
        report = store.recover_unresolved_intents(root)
        assert intent["transaction_id"] in report["committed"], report
        access = store.check_access(root, kind="job", row_id="job-a")
        assert access["allowed"] is True, access

    def test_legacy_snapshot_cannot_publish_new_work(self, root):
        snap = self._legacy_snapshot(root)
        with pytest.raises(store.RegistryError,
                           match="enrollment_wrong_engine"):
            store.publish_output(
                root, kind="pptx", row_id="take-legacy",
                presenter_id=PRESENTER, project_id="project-a",
                step_id="step-1",
                destination="PptxVideos/project-a/takes/step-1/take-legacy.wav",
                content_sha256=sha256_bytes(b"fake wav"),
                content_bytes=len(b"fake wav"), authorization=snap,
                write_finals=lambda: None, mark_committed=lambda: None,
                audit_event={"event": "pptx_output_published"})
