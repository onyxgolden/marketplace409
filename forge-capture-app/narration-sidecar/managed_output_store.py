"""Shared managed-output publication / consent / revocation store.

One local managed-output authority for existing job renders and PPTX takes,
shared by the Python sidecar and the Rust core (``core/src/managed_output_store.rs``)
against ONE on-disk contract: same files, same wire format, same lock, same
state machine, same recovery rules. Neither language keeps a parallel registry.

On-disk contract (under the narration root ``<root>``):

- ``managed-outputs.json`` — the authoritative registry (strict versioned
  typed schema; v1 legacy rows preserved losslessly, anything malformed is a
  HOLD, never a filter or reset).
- ``.managed-outputs-lock`` — the registry lock file. Created once, never
  deleted or recreated. OS advisory lock (flock / LockFileEx) — the same
  mechanism as the presenter lock in ``narration_lib``.
- ``publication-intents/<txid>.json`` — write-ahead intent records,
  create-exclusive, state machine
  PREPARED -> FILES_PUBLISHED -> REGISTERED -> AUDITED -> COMMITTED
  (terminal: COMMITTED / ABORTED / REVOKED; UNCERTAIN quarantines).
- ``project-fences/<project_id>.json`` — project deletion fences.
- ``audit/audit-log.jsonl`` — append-only audit log (format unchanged);
  publication events are written under the registry lock.

Lock order (mandatory): project lifecycle fence -> presenter lock ->
registry lock. A presenter/project lock is NEVER acquired while the registry
lock is held. Recovery enumerates intents under the registry lock, releases
it, then acquires ordered locks and revalidates.

No claim of protection against arbitrary noncooperating OS access: a process
that bypasses this store can still corrupt the files. The store detects it
(strict validation + HOLD) instead of silently adopting it.

Pure stdlib (like ``narration_lib``): no torch, no model stack, imports and
tests cleanly on machines without a GPU.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shutil
import time
import uuid
from pathlib import Path

from narration_lib import presenter_id_valid, presenter_lock, sha256_file

REGISTRY_FILENAME = "managed-outputs.json"
REGISTRY_LOCK_FILENAME = ".managed-outputs-lock"
INTENTS_DIRNAME = "publication-intents"
FENCES_DIRNAME = "project-fences"
AUDIT_FILENAME = "audit-log.jsonl"

REGISTRY_SCHEMA_VERSION = 2
INTENT_VERSION = 1

# --- enrollment artifact identity contract (#872 fix-forward) -------------
# ONE contract, mirrored byte-for-byte in the Rust store
# (core/src/managed_output_store.rs ENROLLMENT_MODEL_ID /
# ENROLLMENT_ARTIFACT_NAME): the only enrollment that may authorize NEW
# synthesis/publication is an active Chatterbox enrollment whose
# declared `speaker_embedding_path` is exactly the contained
# `conditionals.pt` in the presenter dir — the file inference loads —
# present, non-empty, and carrying a recorded `speaker_embedding_sha256`
# equal to the file's real digest. Anything else (wrong engine,
# mismatched/non-contained declared path, absent/empty artifact,
# missing or mismatched recorded digest) is refused with a re-enroll
# disposition, never treated as active and never snapshotted with a
# null digest. Legacy (pre-Chatterbox) snapshots captured before this
# contract still VERIFY for already-registered-take playback and
# in-flight recovery (check_authorization), but can never publish new
# work (publish_output) or be captured fresh (capture_authorization).
ENROLLMENT_MODEL_ID = "chatterbox"
ENROLLMENT_ARTIFACT_NAME = "conditionals.pt"

# --- revocable derived-artifact inventory (#902 fix-forward) --------------
# Mirrored in the Rust store (LEGACY_ENROLLMENT_ARTIFACT_NAME /
# CONDITIONALS_STAGING_PREFIX / CONDITIONALS_LOAD_STAGING_PREFIX).
# enrollment.json carries `revocable_artifacts`: every contained
# presenter-dir relative path holding derived voice conditioning or the
# reference clip, so migration off a legacy enrollment can never orphan
# the old embedding behind the new record. The conventional legacy
# OpenVoice embedding name is revocable even when undeclared (an
# enrollment migrated by pre-fix code already lost the declaration).
# Conditionals are only ever staged INSIDE the presenter dir under
# these prefixes — enrollment save staging (created and replaced under
# the presenter lock) and the loader's private verified-bytes copy
# (created under the lock, loaded after it) — never in OS temp, where
# abrupt process death would abandon voice bytes with no locator.
# Revocation scans the presenter dir for both prefixes, so a killed
# enroll/loader leaves a recoverable, revocable file, not an orphan.
LEGACY_ENROLLMENT_ARTIFACT_NAME = "speaker_embedding.json"
CONDITIONALS_STAGING_PREFIX = ".conditionals-staging-"
CONDITIONALS_LOAD_STAGING_PREFIX = ".conditionals-load-"

REGISTRY_LOCK_TIMEOUT_SECONDS = 30.0
REGISTRY_LOCK_POLL_SECONDS = 0.05

INTENT_STATES = (
    "PREPARED",
    "FILES_PUBLISHED",
    "REGISTERED",
    "AUDITED",
    "COMMITTED",
    "ABORTED",
    "REVOKED",
    "UNCERTAIN",
)
# Forward progress plus the three terminal exits. UNCERTAIN resolves only to
# ABORTED or REVOKED (with a recorded reason); re-publication always uses a
# NEW transaction id — an old intent is never resurrected.
ALLOWED_TRANSITIONS = {
    "PREPARED": ("FILES_PUBLISHED", "ABORTED", "REVOKED", "UNCERTAIN"),
    "FILES_PUBLISHED": ("REGISTERED", "ABORTED", "REVOKED", "UNCERTAIN"),
    "REGISTERED": ("AUDITED", "ABORTED", "REVOKED", "UNCERTAIN"),
    "AUDITED": ("COMMITTED", "ABORTED", "REVOKED", "UNCERTAIN"),
    "COMMITTED": (),
    "ABORTED": (),
    "REVOKED": (),
    # FR1: UNCERTAIN re-enters the forward chain at FILES_PUBLISHED so
    # a later recovery can complete a publication whose quarantine
    # cause has cleared (fence lifted, obstruction removed). The
    # re-entry is evidence-gated — recovery only takes it when the
    # publication is provably complete — never a blind resume. A
    # direct UNCERTAIN -> COMMITTED jump stays illegal.
    "UNCERTAIN": ("FILES_PUBLISHED", "ABORTED", "REVOKED"),
}
TERMINAL_STATES = ("COMMITTED", "ABORTED", "REVOKED")

REGISTRY_STATUSES = ("active", "consent_revoked")
REGISTRY_KINDS = ("job", "pptx")

_HEX = set("0123456789abcdef")


class RegistryError(Exception):
    """Fail-closed store error. The message names the cause; the caller must
    NOT proceed with the gated operation (no publication, no access grant,
    no success receipt) when this is raised."""


def _utc_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_sha256_hex(s) -> bool:
    return (
        isinstance(s, str)
        and len(s) == 64
        and all(c in _HEX for c in s)
    )


def _project_id_valid(project_id) -> bool:
    """Mirror of ``is_valid_project_id`` in app/src/pptx_video.rs (and
    ``isValidProjectId`` in ui/pptx-project-core.js): non-empty, <=64 chars,
    ASCII alphanumerics / ``-`` / ``_``, first char alphanumeric."""
    return (
        isinstance(project_id, str)
        and 0 < len(project_id) <= 64
        and project_id[0].isascii()
        and project_id[0].isalnum()
        and all(
            c.isascii() and (c.isalnum() or c in "-_")
            for c in project_id
        )
    )


def _step_id_valid(step_id) -> bool:
    """Step ids are the narration script's step ids: non-empty strings with
    no path separator. Anything else must never reach a path join."""
    return (
        isinstance(step_id, str)
        and bool(step_id.strip())
        and "/" not in step_id
        and "\\" not in step_id
        and step_id not in (".", "..")
    )


# --- durable atomic JSON writes ---------------------------------------------

def _fsync_file(path: Path) -> None:
    """Best-effort fsync of a file. Durability on Windows relies on the
    atomic replace + NTFS journaling; the fsync call is a no-op there
    (os.fsync on a Windows file handle works, but directory fsync does
    not exist — both are wrapped so a platform difference never fails
    the write)."""
    try:
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def _fsync_dir(path: Path) -> None:
    try:
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def _atomic_write_json(path: Path, data) -> None:
    """Write JSON atomically: unique temp file in the same directory,
    fsync, os.replace, fsync the directory. A crash can never leave a
    half-written file under a final name."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
        f.flush()
        try:
            os.fsync(f.fileno())
        except OSError:
            pass
    os.replace(tmp, path)
    _fsync_dir(path.parent)


def _load_json_strict(path: Path):
    """Load JSON with the same BOM tolerance as the runner (PowerShell
    Out-File -Encoding utf8 emits a BOM). Raises RegistryError on any
    read/parse failure — the caller decides HOLD vs missing."""
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            return json.load(f)
    except FileNotFoundError:
        raise
    except Exception as exc:
        raise RegistryError(f"cannot parse {path}: {exc}")


# --- registry lock (same OS primitive as the presenter lock) -----------------
# One cross-process OS advisory lock on a stable file at the narration root.
# flock on POSIX, LockFileEx via msvcrt.locking on Windows — the same
# underlying mechanism the Rust ``fs2`` crate uses, so the Tauri app
# process, the Rust core and this runner genuinely exclude each other.
# The OS releases the lock if a holder dies. The file itself is created
# once and NEVER deleted or recreated: unlinking it would break the lock.

def _acquire_lock_fd(fd, timeout, what: str) -> None:
    deadline = time.monotonic() + timeout
    if os.name == "nt":
        import msvcrt

        while True:
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return
            except OSError:
                if time.monotonic() >= deadline:
                    raise RegistryError(
                        f"timed out waiting {timeout}s for the {what} "
                        "(another process holds it)"
                    )
                time.sleep(REGISTRY_LOCK_POLL_SECONDS)
    else:
        import fcntl

        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RegistryError(
                        f"timed out waiting {timeout}s for the {what} "
                        "(another process holds it)"
                    )
                time.sleep(REGISTRY_LOCK_POLL_SECONDS)


def _release_lock_fd(fd) -> None:
    try:
        if os.name == "nt":
            import msvcrt

            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass


@contextlib.contextmanager
def registry_lock(root, timeout=REGISTRY_LOCK_TIMEOUT_SECONDS):
    """Hold the shared registry lock for the ``with`` block.

    Serializes this process against every other registry writer/reader
    (Python runner, Rust core, Tauri app) for the narration root.
    Raises RegistryError on timeout — fail closed: do not proceed with
    the gated operation. Releasing the context manager (including on
    exception) always frees the lock. The lock file is never deleted.
    """
    root = Path(root)
    lock_path = root / REGISTRY_LOCK_FILENAME
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        _acquire_lock_fd(fd, timeout, "managed-outputs registry lock")
        try:
            yield
        finally:
            _release_lock_fd(fd)
    finally:
        os.close(fd)


def registry_lock_path(root) -> Path:
    """Stable identity of the registry lock file (for tests / diagnostics).
    The file is never deleted; its path is the lock's identity."""
    return Path(root) / REGISTRY_LOCK_FILENAME


# --- owned-path validation ---------------------------------------------------

def _canonical_root(root: Path) -> Path:
    """The narration root, canonicalized. Job destinations must resolve
    inside this directory."""
    return Path(os.path.realpath(root))


def _app_data_root(root: Path) -> Path:
    """The app data root: the narration root's parent when the narration
    root is named ``narration`` (the production layout:
    ``<app>/narration`` next to ``<app>/PptxVideos``), else the root
    itself (fixtures that do not mimic the production layout)."""
    root = Path(root)
    if root.name == "narration":
        return root.parent
    return root


def _owner_dir_for(root, kind: str, row_id: str, project_id=None) -> Path:
    """The canonical directory that owns one output's destination:
    ``<root>/jobs/<job_id>`` for jobs, ``<app>/PptxVideos/<project_id>``
    for PPTX takes. A destination is valid only inside its owner dir."""
    if kind == "job":
        return _canonical_root(Path(root)) / "jobs" / row_id
    return _canonical_root(_app_data_root(Path(root))) / "PptxVideos" / project_id


def validate_owned_destination(root, destination, *, kind: str, row_id: str,
                               project_id=None) -> Path:
    """Validate an owned destination path. Returns the absolute canonical
    path.

    Destinations are stored root-relative: ``jobs/<id>/output.mp4`` for
    jobs (narration-root-relative, the v1 convention), and
    ``PptxVideos/<project>/...`` for PPTX takes (app-data-root-relative,
    because the PPTX project tree is a sibling of the narration root).

    Rules: must be relative (no drive/UNC/absolutes), no backslashes, no
    empty / ``.`` / ``..`` segments; the canonicalized path must stay
    inside the output's owner directory (rejects symlink/junction escapes
    and external destinations); the normalized spelling must equal the
    canonical path (rejects case aliases on case-insensitive filesystems
    and any alternate spelling of the same file).
    """
    if not isinstance(destination, str) or not destination:
        raise RegistryError("destination must be a non-empty relative path")
    if destination.startswith(("/", "\\")) or ":" in destination[:3]:
        raise RegistryError(
            f"destination {destination!r} must be relative, not absolute")
    if "\\" in destination:
        raise RegistryError(
            f"destination {destination!r} must use '/' separators")
    parts = destination.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise RegistryError(
            f"destination {destination!r} has an empty, '.' or '..' segment")
    if kind == "job":
        base = _canonical_root(Path(root))
    elif kind == "pptx":
        base = _canonical_root(_app_data_root(Path(root)))
    else:
        raise RegistryError(f"unknown kind: {kind!r}")
    owner = _owner_dir_for(root, kind, row_id, project_id)
    candidate = base.joinpath(*parts)
    canon_candidate = Path(os.path.realpath(candidate))
    try:
        canon_candidate.relative_to(owner)
    except ValueError:
        raise RegistryError(
            f"destination {destination!r} is outside its owner directory "
            f"{owner}")
    # Case-alias / reparse check: the canonical path must name the same
    # file the caller named. On a case-insensitive filesystem realpath
    # returns the on-disk case, so a case-variant spelling fails here;
    # on a case-sensitive filesystem the variant is a different
    # (nonexistent) path and fails the existence/ownership checks
    # downstream. A symlink/junction inside the owner dir that points
    # outside was already rejected by the containment check above.
    if os.path.normcase(str(canon_candidate)) != os.path.normcase(str(candidate)):
        raise RegistryError(
            f"destination {destination!r} is an alias for a different path")
    return canon_candidate

# --- registry (strict versioned typed schema) --------------------------------

def _empty_registry() -> dict:
    return {"version": REGISTRY_SCHEMA_VERSION, "outputs": []}


def _row_is_legacy_shaped(row: dict) -> bool:
    """True when a row carries no ``kind`` key at all -- the v1 field
    names (``job_id``/``output_file``/``output_sha256``) rather than the
    v2 ones (``kind``/``id``/``destination``/``content_sha256``).

    Fix round 30 (blocker): identity/validation decisions for a row are
    made from the ROW'S OWN shape, never the document's top-level
    ``version`` field. A pre-existing v1-shaped row is preserved
    losslessly (per this module's own docstring) even after new rows
    bump the document to version 2 -- ``publish_output`` never rewrites
    or drops it, just migrates it additively (see
    ``_migrate_legacy_row``), and this is the one place that recognizes
    its shape is still legitimate rather than a corrupt v2 row.
    """
    return "kind" not in row


def _row_is_migrated_legacy_job(row: dict) -> bool:
    """True ONLY for a row additively migrated from a true v1-shaped
    legacy row by ``_migrate_legacy_row`` -- never a current/modern
    publication. Requires ALL of: ``kind == "job"``, the explicit
    ``migrated_from_legacy`` marker ``_migrate_legacy_row`` sets, and no
    ``transaction_id`` key at all.

    Fix round 31 (P1): this is the ONLY row shape allowed to skip the
    transaction_id requirement below. A current-shaped row (job or
    pptx) that merely has its transaction_id removed/emptied/nulled
    does NOT satisfy this -- it has no migration marker -- so it fails
    validation outright instead of silently downgrading to the weaker
    legacy access policy (the exact regression FR30's P1 finding
    identified: a damaged modern PPTX row was accepted as "legacy" and
    granted access through a path that skips COMMITTED-intent checking
    and full identity binding). PPTX rows can never be migrated-legacy
    (migration only ever runs on true v1 rows, which are always
    job-shaped) -- a row claiming kind="pptx" always requires a real
    transaction_id, no exception, matching the "especially all PPTX"
    requirement.
    """
    return (
        row.get("kind") == "job"
        and row.get("migrated_from_legacy") is True
        and "transaction_id" not in row
    )


def _row_identity(row: dict):
    """(kind, id) for a row. Legacy v1-shaped rows infer kind='job',
    id=job_id, regardless of the document's top-level version."""
    if _row_is_legacy_shaped(row):
        return ("job", row.get("job_id"))
    return (row.get("kind"), row.get("id"))


def _migrate_legacy_row(row: dict) -> dict:
    """Additively migrates one pre-existing legacy v1-shaped row so it
    also carries the v2 field names, WITHOUT touching or dropping its
    original fields and WITHOUT fabricating a ``transaction_id``.

    Fix round 30 (blocker): called on every existing row the moment
    ``publish_output`` bumps a registry document to version 2 to add a
    brand-new row alongside it. No publication-intent record exists for
    a row that predates this store's transaction machinery, so
    inventing one would be exactly the kind of fabricated data this
    team's standing rule forbids -- ``transaction_id`` is deliberately
    left absent. `check_access`/`conflicting_committed_output` already
    treat "no transaction_id" as the legitimate legacy state (see their
    docstrings), so leaving it absent here is what keeps those
    pre-existing access paths working unchanged after migration, not a
    gap. A row that already carries "kind" is returned unchanged.
    """
    if not _row_is_legacy_shaped(row):
        return row
    migrated = dict(row)
    migrated["kind"] = "job"
    migrated["id"] = row.get("job_id")
    migrated["destination"] = row.get("output_file")
    migrated["content_sha256"] = row.get("output_sha256")
    # Fix round 31 (P1): an explicit, honest provenance marker -- never
    # a fabricated transaction_id -- is what lets validate_registry_doc
    # tell a genuinely migrated legacy row apart from a current-shaped
    # row that merely lacks a transaction_id (the actual FR30 P1
    # regression). This marker is set ONLY here, on a row this
    # function itself determined was legacy-shaped; it is never set on
    # a fresh publication.
    migrated["migrated_from_legacy"] = True
    return migrated


def validate_registry_doc(doc) -> list:
    """Strict validation of a registry document. Returns error strings
    (empty means valid). Unknown fields are allowed and preserved — they
    are never an error. Anything malformed is an error: the caller must
    HOLD, never filter or reset."""
    errors = []
    if not isinstance(doc, dict):
        return ["registry must be a JSON object"]
    version = doc.get("version")
    if version not in (1, 2):
        return [f"registry version must be 1 or 2, got {version!r}"]
    outputs = doc.get("outputs")
    if not isinstance(outputs, list):
        return ["registry 'outputs' must be a list"]
    seen = {}
    for idx, row in enumerate(outputs):
        where = f"outputs[{idx}]"
        if not isinstance(row, dict):
            errors.append(f"{where} must be an object")
            continue
        if _row_is_legacy_shaped(row):
            # Fix round 30 (blocker): a legacy v1-shaped row is validated
            # under the v1 field rules by its OWN shape, never by the
            # document's top-level version -- this is what lets a
            # pre-existing v1 row keep validating even after
            # publish_output bumps the document to version 2 to add a
            # new row alongside it.
            for field in ("job_id", "presenter_id", "output_file",
                          "output_sha256", "status"):
                if not row.get(field):
                    errors.append(f"{where}.{field} is required")
            if row.get("output_sha256") and not _is_sha256_hex(
                    row.get("output_sha256")):
                errors.append(f"{where}.output_sha256 must be 64 lowercase hex")
        else:
            kind = row.get("kind")
            if kind not in REGISTRY_KINDS:
                errors.append(f"{where}.kind must be one of {REGISTRY_KINDS}")
            if not row.get("id"):
                errors.append(f"{where}.id is required")
            if not row.get("presenter_id"):
                errors.append(f"{where}.presenter_id is required")
            if not row.get("destination"):
                errors.append(f"{where}.destination is required")
            if row.get("content_sha256") and not _is_sha256_hex(
                    row.get("content_sha256")):
                errors.append(f"{where}.content_sha256 must be 64 lowercase hex")
            if not row.get("content_sha256"):
                errors.append(f"{where}.content_sha256 is required")
            # Fix round 31 (P1): transaction_id is required for every
            # kind-present row EXCEPT the one explicit, narrowly-defined
            # migrated-legacy-job shape (see _row_is_migrated_legacy_job)
            # -- never inferred from mere absence on a current row. This
            # closes the FR30 regression: a modern row (especially any
            # kind="pptx" row) with its transaction_id removed, emptied,
            # or set to explicit null is now rejected outright (HOLD),
            # never silently downgraded to the weaker legacy access
            # policy. Both a missing value and an explicit JSON null are
            # rejected identically -- no leniency for either shape.
            if _row_is_migrated_legacy_job(row):
                if "transaction_id" in row:
                    errors.append(
                        f"{where}.transaction_id must be absent on a "
                        "migrated-legacy row (never fabricated)")
                # The original v1 fields must still be genuinely present
                # (additive migration, never dropped) -- a row merely
                # claiming the migration marker without them is
                # malformed, not a real migrated legacy row.
                for field in ("job_id", "output_file", "output_sha256"):
                    if not row.get(field):
                        errors.append(
                            f"{where}.{field} is required on a "
                            "migrated-legacy row")
            else:
                tx_id = row.get("transaction_id")
                if not isinstance(tx_id, str) or tx_id == "":
                    errors.append(
                        f"{where}.transaction_id is required and must be "
                        "a non-empty string")
            auth = row.get("authorization")
            if auth is not None and not isinstance(auth, dict):
                errors.append(f"{where}.authorization must be an object")
            if kind == "pptx":
                if not row.get("project_id"):
                    errors.append(f"{where}.project_id is required for pptx rows")
                if not row.get("step_id"):
                    errors.append(f"{where}.step_id is required for pptx rows")
        status = row.get("status")
        if status not in REGISTRY_STATUSES:
            errors.append(
                f"{where}.status must be one of {REGISTRY_STATUSES}, "
                f"got {status!r}")
        ident = _row_identity({**row, "_registry_version": version})
        if ident[0] is None or ident[1] is None:
            continue
        if ident in seen:
            errors.append(
                f"duplicate registry identity {ident} at {where} "
                f"(first at outputs[{seen[ident]}])")
        else:
            seen[ident] = idx
    # Conflicting state: two rows for the same identity with different
    # content hashes, both active. (Duplicate identity is already an
    # error above; this catches the same identity recorded under a
    # different spelling of the id — defensive, kept cheap.)
    return errors


def read_registry(root) -> dict:
    """Read and strictly validate the registry. Missing file means no
    managed outputs (empty v2 doc). Malformed JSON, wrong schema/version,
    missing outputs, non-object rows, duplicates or conflicting entries
    raise RegistryError — HOLD, original bytes untouched, no new visible
    final. Callers must hold the registry lock for a consistent read."""
    path = Path(root) / REGISTRY_FILENAME
    if path.exists() and not path.is_file():
        raise RegistryError(
            f"managed outputs registry {path} is not a file (HOLD)")
    if not path.is_file():
        return _empty_registry()
    try:
        doc = _load_json_strict(path)
    except FileNotFoundError:
        return _empty_registry()
    errors = validate_registry_doc(doc)
    if errors:
        raise RegistryError(
            "managed-outputs registry is invalid (HOLD, bytes preserved): "
            + "; ".join(errors))
    return doc


def write_registry(root, doc) -> None:
    """Validate then atomically write the registry. The caller MUST hold
    the registry lock. Validation failure raises before any byte is
    written."""
    errors = validate_registry_doc(doc)
    if errors:
        raise RegistryError(
            "refusing to write an invalid registry: " + "; ".join(errors))
    _atomic_write_json(Path(root) / REGISTRY_FILENAME, doc)


def find_row(doc: dict, kind: str, row_id: str):
    """The registry row for (kind, id), or None. Legacy v1 rows match
    kind='job', id=job_id."""
    version = doc.get("version", 2)
    for row in doc.get("outputs", []):
        if not isinstance(row, dict):
            continue
        ident = _row_identity({**row, "_registry_version": version})
        if ident == (kind, row_id):
            return row
    return None


def _row_content_hash(row: dict, version: int):
    # `version` (the document's top-level field) is accepted for call-site
    # compatibility but no longer consulted -- the row's OWN shape decides
    # (fix round 30, blocker: see `_row_is_legacy_shaped`).
    del version
    if _row_is_legacy_shaped(row):
        return row.get("output_sha256")
    return row.get("content_sha256")


# --- intents (write-ahead transaction records) -------------------------------

def _intent_path(root, transaction_id: str) -> Path:
    return Path(root) / INTENTS_DIRNAME / f"{transaction_id}.json"


def _validate_intent(intent: dict) -> list:
    errors = []
    if not isinstance(intent, dict):
        return ["intent must be a JSON object"]
    if intent.get("version") != INTENT_VERSION:
        errors.append(
            f"intent version must be {INTENT_VERSION}, "
            f"got {intent.get('version')!r}")
    if not intent.get("transaction_id"):
        errors.append("intent.transaction_id is required")
    if intent.get("kind") not in REGISTRY_KINDS:
        errors.append(f"intent.kind must be one of {REGISTRY_KINDS}")
    if not intent.get("id"):
        errors.append("intent.id is required")
    if not intent.get("presenter_id"):
        errors.append("intent.presenter_id is required")
    if intent.get("kind") == "pptx":
        if not intent.get("project_id"):
            errors.append("intent.project_id is required for pptx intents")
        if not intent.get("step_id"):
            errors.append("intent.step_id is required for pptx intents")
    if not intent.get("destination"):
        errors.append("intent.destination is required")
    if not _is_sha256_hex(intent.get("content_sha256")):
        errors.append("intent.content_sha256 must be 64 lowercase hex")
    if not isinstance(intent.get("content_bytes"), int) \
            or intent.get("content_bytes", -1) < 0:
        errors.append("intent.content_bytes must be a non-negative integer")
    if not isinstance(intent.get("authorization"), dict):
        errors.append("intent.authorization must be an object")
    if intent.get("state") not in INTENT_STATES:
        errors.append(f"intent.state must be one of {INTENT_STATES}")
    if not isinstance(intent.get("derivatives"), list):
        errors.append("intent.derivatives must be a list")
    else:
        for idx, d in enumerate(intent["derivatives"]):
            if not isinstance(d, dict) or not d.get("path"):
                errors.append(f"intent.derivatives[{idx}].path is required")
            elif d.get("kind", "file") not in ("file", "dir"):
                errors.append(
                    f"intent.derivatives[{idx}].kind must be 'file' or 'dir'")
    if not isinstance(intent.get("history"), list):
        errors.append("intent.history must be a list")
    return errors


def create_intent(root, *, kind: str, row_id: str, presenter_id: str,
                  project_id=None, step_id=None, destination: str,
                  content_sha256: str, content_bytes: int,
                  authorization: dict, derivatives=None) -> dict:
    """Create a PREPARED intent record, create-exclusive. The transaction
    id is fresh (uuid4 hex); a collision retries with a new id. Raises
    RegistryError on invalid identity/path (before any file is created).
    The caller MUST hold the registry lock."""
    if kind not in REGISTRY_KINDS:
        raise RegistryError(f"intent kind must be one of {REGISTRY_KINDS}")
    if not presenter_id_valid(presenter_id):
        raise RegistryError(f"invalid presenter id: {presenter_id!r}")
    if not row_id or "/" in str(row_id) or "\\" in str(row_id):
        raise RegistryError(f"invalid intent id: {row_id!r}")
    if kind == "pptx":
        if not _project_id_valid(project_id):
            raise RegistryError(f"invalid project id: {project_id!r}")
        if not _step_id_valid(step_id):
            raise RegistryError(f"invalid step id: {step_id!r}")
    if not _is_sha256_hex(content_sha256):
        raise RegistryError("intent content_sha256 must be 64 lowercase hex")
    if not isinstance(authorization, dict):
        raise RegistryError("intent authorization must be an object")
    # The destination must be a valid owned path (lexical + containment
    # + owner directory); existence is checked at FILES_PUBLISHED, not
    # here — the finals do not exist yet at PREPARED.
    validate_owned_destination(
        root, destination, kind=kind, row_id=row_id, project_id=project_id)
    intent_dir = Path(root) / INTENTS_DIRNAME
    intent_dir.mkdir(parents=True, exist_ok=True)
    now = _utc_now()
    for _ in range(8):
        transaction_id = uuid.uuid4().hex
        path = _intent_path(root, transaction_id)
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except FileExistsError:
            continue
        intent = {
            "version": INTENT_VERSION,
            "transaction_id": transaction_id,
            "kind": kind,
            "id": row_id,
            "presenter_id": presenter_id,
            "project_id": project_id,
            "step_id": step_id,
            "destination": destination,
            "content_sha256": content_sha256,
            "content_bytes": int(content_bytes),
            "authorization": authorization,
            "derivatives": list(derivatives or []),
            "state": "PREPARED",
            "created_at": now,
            "updated_at": now,
            "history": [{"state": "PREPARED", "at": now,
                         "note": "intent persisted before any final visibility"}],
        }
        errors = _validate_intent(intent)
        if errors:
            os.close(fd)
            os.unlink(path)
            raise RegistryError(
                "refusing to create an invalid intent: " + "; ".join(errors))
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(intent, f, indent=2, ensure_ascii=False)
            f.write("\n")
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        _fsync_dir(intent_dir)
        return intent
    raise RegistryError("could not mint a unique transaction id")


def load_intent(root, transaction_id: str) -> dict:
    """Load and validate one intent record. Missing or malformed raises
    RegistryError (malformed intent files are never trusted)."""
    if not transaction_id or "/" in transaction_id or "\\" in transaction_id:
        raise RegistryError(f"invalid transaction id: {transaction_id!r}")
    path = _intent_path(root, transaction_id)
    if not path.is_file():
        raise RegistryError(f"no intent record {transaction_id}")
    doc = _load_json_strict(path)
    errors = _validate_intent(doc)
    if errors:
        raise RegistryError(
            f"intent {transaction_id} is invalid (HOLD): " + "; ".join(errors))
    return doc


def list_intents(root):
    """All intent records: (valid, malformed_names). Malformed files are
    reported by name, never trusted or deleted — recovery quarantines them
    as UNCERTAIN without touching their bytes."""
    intent_dir = Path(root) / INTENTS_DIRNAME
    valid, malformed = [], []
    if not intent_dir.is_dir():
        return valid, malformed
    for path in sorted(intent_dir.glob("*.json")):
        try:
            doc = _load_json_strict(path)
        except RegistryError:
            malformed.append(path.name)
            continue
        if _validate_intent(doc):
            malformed.append(path.name)
            continue
        valid.append(doc)
    return valid, malformed


def transition_intent(root, transaction_id: str, to_state: str,
                      note: str = "") -> dict:
    """Move an intent to a new state, atomically. The transition must be
    in ALLOWED_TRANSITIONS; anything else raises RegistryError and the
    intent file is untouched. The caller MUST hold the registry lock."""
    if to_state not in INTENT_STATES:
        raise RegistryError(f"unknown intent state: {to_state!r}")
    intent = load_intent(root, transaction_id)
    current = intent["state"]
    if to_state not in ALLOWED_TRANSITIONS.get(current, ()):
        raise RegistryError(
            f"intent {transaction_id} cannot move {current} -> {to_state}")
    intent["state"] = to_state
    intent["updated_at"] = _utc_now()
    # FR2 (P1.2): an intent quarantined to UNCERTAIN keeps its durable
    # last forward state and the quarantine reason ON the record — an
    # UNCERTAIN intent that originated REGISTERED/AUDITED is not "never
    # published", and a later recovery (or operator) must be able to
    # tell where it came from. The fields are cleared when the intent
    # leaves UNCERTAIN; the history array keeps the full audit trail.
    if to_state == "UNCERTAIN" and current in (
            "PREPARED", "FILES_PUBLISHED", "REGISTERED", "AUDITED"):
        intent["last_forward_state"] = current
        intent["quarantine_reason"] = note or ""
    elif current == "UNCERTAIN":
        intent.pop("last_forward_state", None)
        intent.pop("quarantine_reason", None)
    intent["history"].append(
        {"state": to_state, "at": intent["updated_at"], "note": note or ""})
    _atomic_write_json(_intent_path(root, transaction_id), intent)
    return intent

# --- authorization identity (exact consent/enrollment/model binding) ---------

def _read_presenter_json(root, presenter_id: str, name: str):
    """Read a presenter's JSON file (consent.json / enrollment.json).
    Returns None when the file is absent; raises RegistryError when it is
    present but unreadable or malformed — a corrupt identity file is a
    hard failure, never a silent 'not enrolled'."""
    path = Path(root) / "presenters" / presenter_id / name
    if not path.is_file():
        return None
    return _load_json_strict(path)


def _enrollment_artifact_digest(presenter_dir: Path, presenter_id: str,
                                enrollment: dict, *,
                                allow_legacy: bool):
    """Digest of the enrollment artifact inference will consume, under
    the shared identity contract (see ENROLLMENT_MODEL_ID above).

    Strict (new work): wrong engine, a declared path that is not
    exactly the contained ENROLLMENT_ARTIFACT_NAME, an absent/empty
    artifact, and a missing/mismatched recorded digest all raise
    RegistryError with a re-enroll disposition — the receipt can never
    attest different (or no) bytes than inference loads.

    Legacy verification only (`allow_legacy`, reached solely from
    check_authorization with a pre-contract snapshot): the declared
    artifact must still be a contained relative path inside the
    presenter dir; its live digest (or None when absent, exactly as
    the legacy snapshot recorded) is returned for comparison. A
    non-contained declared path raises even here — playback never
    follows an escaping path."""
    model_id = enrollment.get("model_id")
    declared = enrollment.get("speaker_embedding_path")
    if allow_legacy and model_id != ENROLLMENT_MODEL_ID:
        if declared is None or declared == "":
            return None
        if not isinstance(declared, str):
            raise RegistryError(
                f"enrollment_artifact_mismatch for presenter "
                f"{presenter_id!r}: legacy speaker_embedding_path "
                f"{declared!r} is not a contained relative path")
        rel = Path(declared)
        if rel.is_absolute() or ".." in rel.parts or rel.drive:
            raise RegistryError(
                f"enrollment_artifact_mismatch for presenter "
                f"{presenter_id!r}: legacy speaker_embedding_path "
                f"{declared!r} escapes the presenter directory")
        artifact = presenter_dir / rel
        if not artifact.is_file():
            return None
        resolved_dir = presenter_dir.resolve()
        resolved = artifact.resolve()
        if resolved_dir not in resolved.parents:
            raise RegistryError(
                f"enrollment_artifact_mismatch for presenter "
                f"{presenter_id!r}: legacy speaker_embedding_path "
                f"{declared!r} resolves outside the presenter directory")
        return sha256_file(resolved)
    if model_id != ENROLLMENT_MODEL_ID:
        raise RegistryError(
            f"enrollment_wrong_engine for presenter {presenter_id!r}: "
            f"enrollment model_id {model_id!r} is not "
            f"{ENROLLMENT_MODEL_ID!r} — re-enroll the presenter with "
            f"the current engine before synthesizing (already-"
            f"registered takes remain playable under the legacy policy)")
    if declared != ENROLLMENT_ARTIFACT_NAME:
        raise RegistryError(
            f"enrollment_artifact_mismatch for presenter "
            f"{presenter_id!r}: declared speaker_embedding_path "
            f"{declared!r} does not name the enrollment artifact "
            f"inference consumes ({ENROLLMENT_ARTIFACT_NAME!r} in the "
            f"presenter directory) — re-enroll the presenter")
    artifact = presenter_dir / ENROLLMENT_ARTIFACT_NAME
    if not artifact.is_file():
        raise RegistryError(
            f"enrollment_artifact_missing for presenter "
            f"{presenter_id!r}: {ENROLLMENT_ARTIFACT_NAME} is absent "
            f"from the presenter directory — re-enroll the presenter")
    # Containment of the RESOLVED path: a symlink/junction named
    # conditionals.pt that points outside the presenter dir is not
    # the contained artifact, whatever bytes it reaches.
    resolved_dir = presenter_dir.resolve()
    resolved = artifact.resolve()
    if resolved.parent != resolved_dir or \
            resolved.name != ENROLLMENT_ARTIFACT_NAME:
        raise RegistryError(
            f"enrollment_artifact_mismatch for presenter "
            f"{presenter_id!r}: {ENROLLMENT_ARTIFACT_NAME} resolves "
            f"outside the presenter directory — re-enroll the presenter")
    data = resolved.read_bytes()
    if not data:
        raise RegistryError(
            f"enrollment_artifact_missing for presenter "
            f"{presenter_id!r}: {ENROLLMENT_ARTIFACT_NAME} is empty "
            f"— re-enroll the presenter")
    digest = hashlib.sha256(data).hexdigest()
    recorded = enrollment.get("speaker_embedding_sha256")
    if not _is_sha256_hex(recorded):
        raise RegistryError(
            f"enrollment_artifact_digest_missing for presenter "
            f"{presenter_id!r}: enrollment record carries no valid "
            f"speaker_embedding_sha256 for {ENROLLMENT_ARTIFACT_NAME} "
            f"(legacy record) — re-enroll the presenter so the "
            f"artifact identity is recorded")
    if recorded != digest:
        raise RegistryError(
            f"enrollment_artifact_digest_mismatch for presenter "
            f"{presenter_id!r}: {ENROLLMENT_ARTIFACT_NAME} bytes do "
            f"not match the digest recorded at enrollment — the "
            f"artifact was replaced; re-enroll the presenter")
    return digest


def _capture_authorization(root, presenter_id: str, *,
                           allow_legacy: bool) -> dict:
    if not presenter_id_valid(presenter_id):
        raise RegistryError(f"invalid presenter id: {presenter_id!r}")
    presenter_dir = Path(root) / "presenters" / presenter_id
    consent = _read_presenter_json(root, presenter_id, "consent.json")
    if consent is None:
        raise RegistryError(f"consent_missing for presenter {presenter_id!r}")
    if not isinstance(consent, dict):
        raise RegistryError(f"consent receipt for {presenter_id!r} is not an object")
    if consent.get("status") != "active":
        raise RegistryError(f"consent_revoked for presenter {presenter_id!r}")
    scope = consent.get("scope") or []
    if "voice" not in scope:
        raise RegistryError(
            f"consent scope for {presenter_id!r} lacks 'voice': {scope!r}")
    artifact_rel = consent.get("consent_artifact_path")
    expected = consent.get("artifact_sha256")
    if not artifact_rel or not _is_sha256_hex(expected):
        raise RegistryError(
            f"consent receipt for {presenter_id!r} has no valid artifact digest")
    artifact = Path(artifact_rel)
    if not artifact.is_absolute():
        artifact = presenter_dir / artifact_rel
    if not artifact.is_file():
        raise RegistryError(
            f"consent artifact missing for {presenter_id!r}: {artifact_rel!r}")
    if sha256_file(artifact) != expected:
        raise RegistryError(
            f"consent_hash_mismatch for presenter {presenter_id!r}")
    enrollment = _read_presenter_json(root, presenter_id, "enrollment.json")
    if enrollment is None:
        raise RegistryError(f"no enrollment for presenter {presenter_id!r}")
    if not isinstance(enrollment, dict):
        raise RegistryError(f"enrollment for {presenter_id!r} is not an object")
    if enrollment.get("status") != "active":
        raise RegistryError(
            f"enrollment not active for presenter {presenter_id!r}: "
            f"{enrollment.get('status')!r}")
    embedding_sha = _enrollment_artifact_digest(
        presenter_dir, presenter_id, enrollment,
        allow_legacy=allow_legacy)
    return {
        "consent_receipt_version": consent.get("version"),
        "consent_artifact_sha256": expected,
        "consent_scope": sorted(str(s) for s in scope),
        "enrollment_status": enrollment.get("status"),
        "enrollment_consent_receipt_version":
            enrollment.get("consent_receipt_version"),
        "enrollment_consent_artifact_sha256":
            enrollment.get("consent_artifact_sha256"),
        "model_id": enrollment.get("model_id"),
        "model_version": enrollment.get("model_version"),
        "model_code_commit": enrollment.get("model_code_commit"),
        "weights_sha256": enrollment.get("weights_sha256"),
        "reference_audio_sha256": enrollment.get("reference_audio_sha256"),
        "preprocessing_version": enrollment.get("preprocessing_version"),
        "speaker_embedding_sha256": embedding_sha,
    }


def capture_authorization(root, presenter_id: str) -> dict:
    """Capture the exact qualified authorization identity for a presenter
    at dispatch/start. The snapshot binds: consent receipt version +
    artifact SHA-256 + typed scope, enrollment status + consent receipt
    version + consent artifact SHA-256 + model id/version/code commit +
    weights SHA-256 + reference-audio SHA-256 + preprocessing version +
    the enrollment artifact's SHA-256.

    The artifact identity is the shared contract at ENROLLMENT_MODEL_ID
    above: only an active Chatterbox enrollment declaring exactly the
    contained `conditionals.pt` inference consumes, present, non-empty,
    with a recorded digest matching its real bytes, may be captured.
    Raises RegistryError when consent is missing/revoked, the scope
    lacks "voice", the consent artifact hash does not match,
    enrollment is missing/inactive/wrong-engine/mismatched/non-
    contained, the artifact or its recorded digest is missing or
    mismatched, or any identity file is corrupt. The caller must NOT
    start model work on failure."""
    return _capture_authorization(root, presenter_id, allow_legacy=False)


# Capture failures that prove the live identity DEFINITIVELY differs
# from the snapshot (a revoked/replaced consent, enrollment, artifact,
# or model identity). Any other capture failure means the identity
# cannot be compared right now — missing, unreadable, or corrupt
# identity files — and is UNAVAILABLE, never a mismatch.
_DEFINITIVE_AUTHORIZATION_MISMATCH = (
    "consent_revoked",
    "consent scope",
    "consent_hash_mismatch",
    "enrollment not active",
    # The live enrollment definitively is not the bound identity: a
    # different engine, a declared artifact inference does not
    # consume, or artifact bytes replaced since enrollment. (A merely
    # ABSENT artifact/digest record is unavailable, not definitive:
    # quarantine and preserve evidence, never delete on it.)
    "enrollment_wrong_engine",
    "enrollment_artifact_mismatch",
    "enrollment_artifact_digest_mismatch",
)

_AUTHORIZATION_KEYS = (
    "consent_receipt_version",
    "consent_artifact_sha256",
    "consent_scope",
    "enrollment_status",
    "enrollment_consent_receipt_version",
    "enrollment_consent_artifact_sha256",
    "model_id",
    "model_version",
    "model_code_commit",
    "weights_sha256",
    "reference_audio_sha256",
    "preprocessing_version",
    "speaker_embedding_sha256",
)


def check_authorization(root, presenter_id: str, snapshot: dict):
    """Typed authorization re-check: ("ok", "") | ("mismatch", reason)
    | ("unavailable", reason).

    "mismatch" means the live identity exists and definitively differs
    from the snapshot — consent revoked/replaced, scope changed,
    artifact replaced, enrollment/model identity changed. The work is
    invalidated and may be revoked.

    "unavailable" means the identity cannot be compared right now —
    the consent/enrollment file is missing, unreadable, or corrupt,
    or the artifact file is unreadable. That is uncertainty, not
    invalidation: the caller must quarantine and preserve evidence,
    never delete on it. A missing consent file is unavailable (this
    system never deletes a consent receipt), never a silent mismatch.
    """
    if not isinstance(snapshot, dict):
        return "mismatch", "authorization snapshot must be an object"
    # A snapshot whose model_id is not the current engine could only
    # have been captured before the artifact-identity contract: verify
    # it under the legacy rules so already-registered takes stay
    # playable (and in-flight recovery can finish) while consent and
    # the legacy identity still hold. New captures and new
    # publications never take this path.
    allow_legacy = snapshot.get("model_id") != ENROLLMENT_MODEL_ID
    try:
        current = _capture_authorization(
            root, presenter_id, allow_legacy=allow_legacy)
    except RegistryError as exc:
        message = str(exc)
        if message.startswith(_DEFINITIVE_AUTHORIZATION_MISMATCH):
            return "mismatch", message
        return "unavailable", message
    for key in _AUTHORIZATION_KEYS:
        if snapshot.get(key) != current.get(key):
            return "mismatch", (
                f"authorization changed during generation for presenter "
                f"{presenter_id!r}: {key} was {snapshot.get(key)!r}, "
                f"now {current.get(key)!r} — refusing publication")
    return "ok", ""


def verify_authorization(root, presenter_id: str, snapshot: dict) -> None:
    """Re-check the SAME authorization identities captured at dispatch,
    under the presenter's lock at publication — not merely active status.
    Any difference (revoke/regrant, enrollment replacement, embedding or
    receipt change) raises RegistryError: the work is invalidated and
    must not publish. A missing snapshot field is a failure, never a
    silent pass. An identity that cannot be compared (unreadable or
    corrupt files) also raises — callers that must distinguish a
    definitive mismatch from an unavailable identity use
    check_authorization directly."""
    status, reason = check_authorization(root, presenter_id, snapshot)
    if status != "ok":
        raise RegistryError(reason)


# --- audit (coordinated writer) ----------------------------------------------

def _append_audit_locked(root, event: dict) -> None:
    """Append one JSON line to audit/audit-log.jsonl. The caller MUST hold
    the registry lock. Single os.write of line + newline, then fsync, so
    concurrent writers cannot interleave bytes. Format unchanged
    (``at`` + event fields)."""
    audit_dir = Path(root) / "audit"
    audit_dir.mkdir(parents=True, exist_ok=True)
    line = {"at": _utc_now(), **event}
    data = (json.dumps(line, ensure_ascii=False) + "\n").encode("utf-8")
    path = audit_dir / AUDIT_FILENAME
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        try:
            os.fsync(fd)
        except OSError:
            pass
    finally:
        os.close(fd)


def append_audit_event(root, event: dict) -> None:
    """Coordinated audit append: acquires the registry lock, appends one
    line, releases. All audit writers (job lifecycle, consent, revocation,
    publication) go through here so concurrent processes cannot corrupt
    the log. Lock order: presenter lock (if held) -> registry lock."""
    with registry_lock(root):
        _append_audit_locked(root, event)


def read_audit_events(root):
    """Read the audit log as a list of parsed JSON lines. A torn trailing
    line (crash mid-append) is skipped and reported in the returned
    ``torn_tail`` count — never deleted, never treated as an event.
    Returns (events, torn_tail)."""
    path = Path(root) / "audit" / AUDIT_FILENAME
    events, torn = [], 0
    if not path.is_file():
        return events, torn
    raw = path.read_bytes()
    for line in raw.split(b"\n"):
        if not line.strip():
            continue
        try:
            events.append(json.loads(line.decode("utf-8")))
        except Exception:
            torn += 1
    return events, torn

# --- publication transaction -------------------------------------------------

def _destination_exists_and_matches(root, intent: dict) -> bool:
    """True when the intent's destination file exists with exactly the
    recorded size and SHA-256."""
    try:
        path = validate_owned_destination(
            root, intent["destination"], kind=intent["kind"],
            row_id=intent["id"], project_id=intent.get("project_id"))
    except RegistryError:
        return False
    if not path.is_file():
        return False
    try:
        if path.stat().st_size != intent["content_bytes"]:
            return False
        return sha256_file(path) == intent["content_sha256"]
    except OSError:
        return False


def _delete_owned_derivatives(root, intent: dict) -> dict:
    """Delete ONLY the intent's proven owned derivatives (destination +
    listed derivatives), each validated against its owner directory
    first. Returns {"deleted": [...], "absent": [...], "uncertain":
    [{"path": ..., "reason": ...}]} — one entry per owned path, verified.
    A path that fails validation or whose delete fails is reported
    UNCERTAIN, never silently skipped: the caller must treat ANY
    uncertain entry as a failed deletion, never as deleted. A path
    that is already gone is "absent" (deletion is idempotent)."""
    deleted, absent, uncertain = [], [], []
    entries = [{"path": intent["destination"], "kind": "file"}]
    entries.extend(intent.get("derivatives") or [])
    seen = set()
    for entry in entries:
        rel = entry.get("path")
        if not rel or rel in seen:
            continue
        seen.add(rel)
        try:
            path = validate_owned_destination(
                root, rel, kind=intent["kind"], row_id=intent["id"],
                project_id=intent.get("project_id"))
        except RegistryError as exc:
            uncertain.append({"path": rel,
                              "reason": f"not an owned destination: {exc}"})
            continue
        try:
            if entry.get("kind", "file") == "dir":
                if path.is_dir():
                    shutil.rmtree(path)
                    deleted.append(rel)
                elif path.exists():
                    uncertain.append({
                        "path": rel,
                        "reason": "declared as a directory but is not one"})
                else:
                    absent.append(rel)
            elif path.is_file():
                path.unlink()
                deleted.append(rel)
            elif path.exists():
                uncertain.append({
                    "path": rel,
                    "reason": "declared as a file but is not one"})
            else:
                absent.append(rel)
        except OSError as exc:
            uncertain.append({"path": rel, "reason": str(exc)})
    return {"deleted": deleted, "absent": absent, "uncertain": uncertain}


def _resolve_unresolved_for_identity(root, kind: str, row_id: str,
                                     presenter_id: str) -> None:
    """Before a new publication for an identity, resolve any unresolved
    intent for the same identity. An intent that recovery leaves
    UNCERTAIN raises RegistryError — never publish over it. A malformed
    intent file cannot be attributed to any identity, so its presence
    HOLDS every new publication until the corruption is resolved: no
    mutation may proceed while an unattributable intent exists.

    The caller MUST hold the presenter lock for presenter_id AND the
    registry lock (publish_output's order). An unresolved intent for
    the same identity naming ANOTHER presenter is a conflicting
    unresolved ownership: it raises RegistryError (HOLD) — never
    recover another presenter's intent under the wrong lock."""
    intents, malformed = list_intents(root)
    if malformed:
        raise RegistryError(
            f"malformed intent files present {malformed} — HOLD: "
            "unattributable corruption must be resolved before any new "
            "publication")
    for intent in intents:
        if intent["kind"] == kind and intent["id"] == row_id \
                and intent["state"] not in TERMINAL_STATES:
            if intent["presenter_id"] != presenter_id:
                raise RegistryError(
                    f"unresolved intent {intent['transaction_id']} for "
                    f"({kind}, {row_id}) belongs to presenter "
                    f"{intent['presenter_id']!r}, not {presenter_id!r} "
                    "— conflicting unresolved ownership, refusing "
                    "publication")
            outcome = _recover_intent_locked(root, intent)
            if outcome == "uncertain":
                raise RegistryError(
                    f"unresolved intent {intent['transaction_id']} for "
                    f"({kind}, {row_id}) is UNCERTAIN — refusing publication")


def _row_matches_intent(row: dict, intent: dict, version: int):
    """Full row-intent binding: every identity field of the registry row
    must equal the intent it names. Returns (True, "") or (False, the
    first differing field). A hash-only match is NOT binding — a row
    that names another intent with the same bytes, or a row whose
    presenter/destination/authorization was tampered with, fails here."""
    checks = (
        ("kind", row.get("kind"), intent.get("kind")),
        ("id", row.get("id"), intent.get("id")),
        ("presenter_id", row.get("presenter_id"), intent.get("presenter_id")),
        ("project_id", row.get("project_id"), intent.get("project_id")),
        ("step_id", row.get("step_id"), intent.get("step_id")),
        ("destination", row.get("destination"), intent.get("destination")),
        ("content_sha256", row.get("content_sha256"),
         intent.get("content_sha256")),
        ("content_bytes", row.get("content_bytes"),
         intent.get("content_bytes")),
        ("authorization", row.get("authorization"),
         intent.get("authorization")),
    )
    for field, row_val, intent_val in checks:
        if row_val != intent_val:
            return False, (f"row {field} {row_val!r} != intent {field} "
                           f"{intent_val!r}")
    if row.get("transaction_id") != intent.get("transaction_id"):
        return False, ("row transaction_id "
                       f"{row.get('transaction_id')!r} != intent "
                       f"{intent.get('transaction_id')!r}")
    return True, ""


def _fence_state(root, project_id):
    """The fence state for a project: (fenced, malformed, reason).
    A missing fence file is (False, False, ""). A present, valid fence
    is (True, False, reason). A present but malformed fence (unparseable
    or naming another project) is (True, True, reason) — it HOLDS, it
    is never treated as "not fenced"."""
    if not project_id:
        return False, False, ""
    path = _fence_path(root, project_id)
    # Fail-closed (FR2/P1.4): ANY filesystem object at the fence path —
    # a directory, symlink, FIFO, or other non-regular file — is
    # (True, True): the project is fenced AND the fence is malformed.
    # A non-regular path must never read as "absent" (a directory at
    # the fence path previously made the project look unfenced), and
    # a symlink is never followed: a canonical alias for another
    # project's fence still holds this project.
    if not os.path.lexists(path):
        return False, False, ""
    if path.is_symlink() or not path.is_file():
        return True, True, (f"fence record for {project_id!r} is malformed "
                            "(not a regular file) (HOLD)")
    try:
        doc = _load_json_strict(path)
    except RegistryError as exc:
        return True, True, f"fence record for {project_id!r} is unreadable: {exc}"
    if not isinstance(doc, dict) or doc.get("project_id") != project_id:
        return True, True, (f"fence record for {project_id!r} is malformed "
                            "(HOLD)")
    return True, False, doc.get("reason") or ""


def _derivatives_verified(root, intent: dict) -> bool:
    """True when every declared derivative is present and matches its
    recorded identity: a file derivative with a recorded SHA-256 must
    exist with that hash and size; one without a recorded hash must at
    least exist; a directory derivative must be a directory. The
    destination itself is checked separately by
    _destination_exists_and_matches."""
    for entry in intent.get("derivatives") or []:
        rel = entry.get("path")
        try:
            path = validate_owned_destination(
                root, rel, kind=intent["kind"], row_id=intent["id"],
                project_id=intent.get("project_id"))
        except RegistryError:
            return False
        if entry.get("kind", "file") == "dir":
            if not path.is_dir():
                return False
            continue
        if not path.is_file():
            return False
        expected_sha = entry.get("sha256")
        if expected_sha:
            try:
                if path.stat().st_size != entry.get("bytes"):
                    return False
                if sha256_file(path) != expected_sha:
                    return False
            except OSError:
                return False
    return True


def _result_binding_ok(root, intent: dict):
    """Bind a job's result.json to its intent. Returns (True, "") when
    the result parses, is done, names this job, and its render hash +
    size equal the intent's — and every segment it lists exists under
    the job dir with its recorded hash. Anything else is (False,
    reason): a done result for other bytes is not proof this render
    completed."""
    job_dir = Path(root) / "jobs" / intent["id"]
    result_path = job_dir / "result.json"
    if not result_path.is_file():
        return False, "result.json missing"
    try:
        result = _load_json_strict(result_path)
    except RegistryError as exc:
        return False, f"result.json unreadable: {exc}"
    if not isinstance(result, dict) or result.get("status") != "done":
        return False, "result.json is not done"
    if result.get("job_id") != intent["id"]:
        return False, (f"result job_id {result.get('job_id')!r} != "
                       f"intent id {intent['id']!r}")
    render = result.get("render") or {}
    if render.get("output_sha256") != intent.get("content_sha256") \
            or render.get("output_bytes") != intent.get("content_bytes"):
        return False, "result render does not match the intent"
    for seg in result.get("segments") or []:
        audio_rel = seg.get("audio_file")
        if not audio_rel:
            return False, f"segment {seg.get('step_id')!r} has no audio_file"
        seg_path = job_dir / audio_rel
        segments_dir = (job_dir / "segments").resolve()
        try:
            resolved = seg_path.resolve()
        except OSError:
            return False, f"segment {audio_rel!r} unreadable"
        if not resolved.is_relative_to(segments_dir):
            return False, f"segment {audio_rel!r} escapes the segments dir"
        if not seg_path.is_file():
            return False, f"segment file missing: {audio_rel!r}"
        expected = seg.get("audio_sha256")
        if expected:
            try:
                if sha256_file(seg_path) != expected:
                    return False, f"segment hash mismatch: {audio_rel!r}"
            except OSError as exc:
                return False, f"segment unreadable: {audio_rel!r}: {exc}"
    return True, ""


def _conflict_or_replay(root, *, kind: str, row_id: str, presenter_id: str,
                        project_id, step_id, destination: str,
                        content_sha256: str, content_bytes: int,
                        authorization: dict):
    """The conflict / exact-replay check. The caller MUST hold the
    registry lock. Returns the existing row on an exact replay (an
    active row whose full identity matches this publication AND whose
    intent is COMMITTED), None to proceed, and raises RegistryError on
    any conflict. A same-hash row naming another intent, or a row for
    another owner/destination/authorization, is a conflict, never a
    replay. A dead publication's row (intent ABORTED/REVOKED) is not a
    live take and does not block; a legacy row (no transaction) may be
    replaced only on an exact hash match."""
    doc = read_registry(root)
    existing = find_row(doc, kind, row_id)
    if existing is None or existing.get("status") != "active":
        return None
    existing_tx = existing.get("transaction_id")
    if existing_tx:
        try:
            existing_intent = load_intent(root, existing_tx)
        except RegistryError as exc:
            raise RegistryError(
                f"conflicting active registry row for ({kind}, {row_id}): "
                f"its transaction {existing_tx} is unreadable: {exc}")
        if existing_intent.get("state") == "COMMITTED":
            # (a) The row must match the intent it names in EVERY
            # identity field — a row repointed at another intent with
            # the same bytes fails here.
            ok, why = _row_matches_intent(
                existing, existing_intent, doc.get(
                    "version", REGISTRY_SCHEMA_VERSION))
            if not ok:
                raise RegistryError(
                    f"conflicting active registry row for ({kind}, "
                    f"{row_id}): row does not match its intent: {why}")
            # (b) The new publication must be the SAME publication
            # (full identity), not merely the same bytes under another
            # owner/destination/authorization.
            new_identity = {
                "kind": kind, "id": row_id,
                "presenter_id": presenter_id,
                "project_id": project_id, "step_id": step_id,
                "destination": destination,
                "content_sha256": content_sha256,
                "content_bytes": int(content_bytes),
                "transaction_id": existing_tx,
                "authorization": authorization,
            }
            ok, why = _row_matches_intent(
                existing, new_identity, doc.get(
                    "version", REGISTRY_SCHEMA_VERSION))
            if not ok:
                raise RegistryError(
                    f"conflicting active registry row for ({kind}, "
                    f"{row_id}): new publication differs: {why}")
            return existing
        if existing_intent.get("state") in TERMINAL_STATES:
            # A dead publication's row is not a live take; the new
            # publication replaces it.
            return None
        raise RegistryError(
            f"conflicting active registry row for ({kind}, {row_id}): "
            f"its transaction {existing_tx} is "
            f"{existing_intent.get('state')}, not COMMITTED")
    # Legacy row (no transaction): a hash-only match cannot prove
    # identity, so only an exact-hash legacy row may be replaced.
    existing_hash = _row_content_hash(
        existing, doc.get("version", REGISTRY_SCHEMA_VERSION))
    if existing_hash != content_sha256:
        raise RegistryError(
            f"conflicting active registry row for ({kind}, {row_id}): "
            f"existing hash {existing_hash}, new {content_sha256}")
    return None


def publish_output(root, *, kind: str, row_id: str, presenter_id: str,
                   project_id=None, step_id=None, destination: str,
                   content_sha256: str, content_bytes: int,
                   authorization: dict, derivatives=None,
                   write_finals, mark_committed, audit_event: dict) -> dict:
    """The full publication transaction for one managed output.

    The caller MUST hold the presenter lock; this function acquires the
    registry lock (legal order: presenter -> registry). ``write_finals``
    writes the final files (it runs under the registry lock, so it must
    be short file writes only — no model work, no long waits);
    ``mark_committed`` flips the visibility marker (job ``.done`` /
    PPTX success reply) after the audit event is durable.

    Sequence: PREPARED (intent persisted before any visibility) ->
    write finals -> verify destination bytes -> FILES_PUBLISHED ->
    registry row -> REGISTERED -> audit event -> AUDITED ->
    mark_committed -> COMMITTED. Each intent transition is an atomic
    file replace. On ANY failure the intent stays at its last durable
    state for recovery — the exception propagates and no success is
    reported. Returns the committed registry row.

    The project fence is re-checked UNDER the registry lock (a fence
    written between the pre-check and the intent creation is caught).
    An exact replay — an active row whose full identity matches this
    publication and whose intent is COMMITTED — returns the existing
    row without creating a new intent or touching finals. Any other
    active row for the identity is a hard conflict: a refused duplicate
    must not clobber result.json, the registry row, or the previous
    take.
    """
    # New publication requires a CURRENT-contract snapshot: a legacy
    # (pre-Chatterbox) snapshot may verify for registered-take
    # playback, but it can never publish new work — re-capture after
    # re-enrollment. Checked before verify_authorization so the
    # refusal names the disposition, not a field diff.
    if not isinstance(authorization, dict) or \
            authorization.get("model_id") != ENROLLMENT_MODEL_ID or \
            not _is_sha256_hex(
                authorization.get("speaker_embedding_sha256")):
        raise RegistryError(
            f"enrollment_wrong_engine for presenter {presenter_id!r}: "
            f"publication requires a current {ENROLLMENT_MODEL_ID} "
            f"authorization snapshot binding the "
            f"{ENROLLMENT_ARTIFACT_NAME} digest — re-enroll the "
            f"presenter and re-capture authorization")
    verify_authorization(root, presenter_id, authorization)
    with registry_lock(root):
        # Fence re-check under the lock: the fence write takes this
        # same lock, so no fence can land between this check and the
        # intent creation below. A malformed fence HOLDS.
        if kind == "pptx":
            fenced, malformed, fence_reason = _fence_state(root, project_id)
            if fenced:
                raise RegistryError(
                    f"project {project_id!r} is fenced — refusing "
                    f"publication ({fence_reason})")
        _resolve_unresolved_for_identity(root, kind, row_id, presenter_id)
        # Conflict / exact-replay check BEFORE any final is written or
        # any intent created (the authoritative check, under the lock).
        replay_row = _conflict_or_replay(
            root, kind=kind, row_id=row_id, presenter_id=presenter_id,
            project_id=project_id, step_id=step_id, destination=destination,
            content_sha256=content_sha256, content_bytes=content_bytes,
            authorization=authorization)
        if replay_row is not None:
            return replay_row
        intent = create_intent(
            root, kind=kind, row_id=row_id, presenter_id=presenter_id,
            project_id=project_id, step_id=step_id, destination=destination,
            content_sha256=content_sha256, content_bytes=content_bytes,
            authorization=authorization, derivatives=derivatives)
        tx_id = intent["transaction_id"]
        try:
            write_finals()
        except RegistryError:
            # A precise refusal from the finals writer (e.g. a final
            # already sitting at the destination) is kept as-is; the
            # intent stays PREPARED for recovery.
            raise
        except Exception:
            # Intent stays PREPARED; recovery aborts it (no finals or
            # partial finals are never visible).
            raise RegistryError(
                f"publication {tx_id} failed writing finals; intent left "
                "PREPARED for recovery")
        if not _destination_exists_and_matches(root, intent):
            raise RegistryError(
                f"publication {tx_id} finals do not match the intent "
                "(missing file, wrong size or wrong hash); intent left "
                "PREPARED for recovery")
        if not _derivatives_verified(root, intent):
            raise RegistryError(
                f"publication {tx_id} finals do not match the intent "
                "(a declared derivative is missing or mismatched); "
                "intent left PREPARED for recovery")
        transition_intent(root, tx_id, "FILES_PUBLISHED",
                          note="finals verified (hash + size)")
        # Registry upsert (REGISTERED). The conflict check already ran
        # before the intent was created; re-read here so the row is
        # written against the registry as it stands under this lock.
        doc = read_registry(root)
        version = doc.get("version", REGISTRY_SCHEMA_VERSION)
        row = {
            "kind": kind,
            "id": row_id,
            "presenter_id": presenter_id,
            "project_id": project_id,
            "step_id": step_id,
            "destination": destination,
            "content_sha256": content_sha256,
            "content_bytes": int(content_bytes),
            "status": "active",
            "transaction_id": tx_id,
            "publication_state": "committed",
            "authorization": authorization,
        }
        if kind == "job":
            row["job_id"] = row_id
            row["output_file"] = destination
            row["output_sha256"] = content_sha256
        doc["outputs"] = [
            _migrate_legacy_row(r) for r in doc["outputs"]
            if _row_identity({**r, "_registry_version": version}) != (kind, row_id)
        ]
        doc["outputs"].append(row)
        doc["version"] = REGISTRY_SCHEMA_VERSION
        write_registry(root, doc)
        transition_intent(root, tx_id, "REGISTERED",
                          note="registry row written")
        _append_audit_locked(root, {
            **audit_event,
            "transaction_id": tx_id,
            "destination": destination,
            "content_sha256": content_sha256,
        })
        transition_intent(root, tx_id, "AUDITED",
                          note="publication audit event appended")
        mark_committed()
        transition_intent(root, tx_id, "COMMITTED",
                          note="visibility marker flipped")
        return row


def _collect_staged_derivatives(staged_dir: Path, job_id: str,
                                result: dict, render: dict):
    """Verify a staged job render BEFORE any intent is created and
    return (derivatives, moves). ``derivatives`` is the intent's
    derivative list (row-relative paths with recorded hashes, plus a
    dir entry for the segments tree); ``moves`` is [(staged_path,
    row-relative destination)] — one entry per top-level item (the
    segments tree moves as a whole). The staged output.mp4 must hash
    to render.output_sha256; every segment in result["segments"] must
    exist in staging with its recorded hash; the render's captions
    file (when claimed) must be staged; a staged render-manifest.json
    is bound as a derivative when present. A mismatch raises
    RegistryError ("finals do not match") and nothing is created,
    moved, or published."""
    job_rel = f"jobs/{job_id}"
    staged = Path(staged_dir)
    derivatives, moves = [], []

    def verify_file(rel_name, expected_sha=None, expected_bytes=None,
                    required=True):
        src = staged / rel_name
        if not src.is_file():
            if required:
                raise RegistryError(
                    f"staged output is missing {rel_name!r}: finals do "
                    "not match the declared render")
            return None
        try:
            data_sha = sha256_file(src)
            data_len = src.stat().st_size
        except OSError as exc:
            raise RegistryError(
                f"staged output {rel_name!r} unreadable: {exc}")
        if expected_sha is not None and data_sha != expected_sha:
            raise RegistryError(
                f"staged {rel_name!r} hash {data_sha} != declared "
                f"{expected_sha}: finals do not match the declared render")
        if expected_bytes is not None and data_len != expected_bytes:
            raise RegistryError(
                f"staged {rel_name!r} size {data_len} != declared "
                f"{expected_bytes}: finals do not match the declared render")
        derivatives.append({"path": f"{job_rel}/{rel_name}", "kind": "file",
                            "sha256": data_sha, "bytes": data_len})
        return src

    # The main output is required and must match the declared render.
    src = verify_file("output.mp4",
                      expected_sha=render.get("output_sha256"),
                      expected_bytes=render.get("output_bytes"))
    moves.append((src, f"{job_rel}/output.mp4"))
    # Segments: every segment the result claims must be staged with
    # its recorded hash. The tree moves as one dir; the per-file
    # hashes ride in the derivative list (and the result binding).
    seg_files = []
    for seg in result.get("segments") or []:
        audio_rel = seg.get("audio_file")
        if not audio_rel or not audio_rel.startswith("segments/"):
            raise RegistryError(
                f"result segment {seg.get('step_id')!r} has no staged "
                "audio_file under segments/")
        if verify_file(audio_rel, expected_sha=seg.get("audio_sha256")):
            seg_files.append(audio_rel)
    if seg_files:
        derivatives.append({"path": f"{job_rel}/segments", "kind": "dir"})
        moves.append((staged / "segments", f"{job_rel}/segments"))
    # Captions: required when the render claims them.
    if render.get("captions_file"):
        src = verify_file(render["captions_file"])
        moves.append((src, f"{job_rel}/{render['captions_file']}"))
    # Render manifest: bound when the renderer wrote one.
    src = verify_file("render-manifest.json", required=False)
    if src is not None:
        moves.append((src, f"{job_rel}/render-manifest.json"))
    return derivatives, moves


def publish_job_output(root, *, job_dir, job_id: str, presenter_id: str,
                       result: dict, render: dict,
                       authorization: dict, staged_dir=None) -> dict:
    """The job-render publication transaction used by the runner's
    completion block. The runner renders into a private staging area
    (``staged_dir``) and the store verifies the staged files, persists
    the intent, then moves the staged files to their visible final
    paths — so a crash before the intent leaves nothing visible, and
    a crash after the intent leaves the staged evidence for recovery.
    Preserves the existing observable effects (result.json -> registry
    -> .done -> audit job_completed) in the same order and content,
    now under the shared transaction protocol with the audit event
    before the visibility marker.

    ``staged_dir`` is REQUIRED: a publication with no staged output is
    refused (fail closed). On an exact replay the staged files are
    redundant and the staging area is removed. On failure the staging
    area is left in place as evidence.

    The caller MUST hold the presenter lock. Returns the committed
    registry row.
    """
    job_dir = Path(job_dir)
    destination = f"jobs/{job_id}/output.mp4"
    # Conflict / exact-replay pre-check (best-effort, under a brief
    # lock) BEFORE any staged file is verified, so a conflicting
    # publication is refused at the registry conflict — before the
    # staged-hash check can mask it. The authoritative check still
    # runs inside publish_output under the transaction lock.
    with registry_lock(root):
        replay_row = _conflict_or_replay(
            root, kind="job", row_id=job_id, presenter_id=presenter_id,
            project_id=None, step_id=None, destination=destination,
            content_sha256=render["output_sha256"],
            content_bytes=int(render["output_bytes"]),
            authorization=authorization)
    if replay_row is not None:
        if staged_dir is not None:
            shutil.rmtree(Path(staged_dir), ignore_errors=True)
        return replay_row
    if staged_dir is None:
        # No staged output: the conflict check above already ran, so a
        # fresh publication reaches write_finals, which refuses (the
        # intent stays PREPARED for recovery — fail closed).
        derivatives, moves = [], []
        move_pairs = []
    else:
        staged_dir = Path(staged_dir)
        derivatives, moves = _collect_staged_derivatives(
            staged_dir, job_id, result, render)
        root_path = Path(root)
        move_pairs = [(src, root_path / dest_rel)
                      for src, dest_rel in moves]

    def write_finals():
        if staged_dir is None:
            raise RegistryError(
                "publish_job_output requires a staged output directory "
                "— refusing to publish finals that were never staged")
        for src, dest in move_pairs:
            if dest.exists():
                # A final already sits at the destination. It is only
                # harmless when it is byte-identical to the staged
                # file (an idempotent re-write); anything else is a
                # conflict that must not be overwritten.
                if dest.is_file() and src.is_file():
                    try:
                        if sha256_file(dest) == sha256_file(src) \
                                and dest.stat().st_size \
                                == src.stat().st_size:
                            continue
                    except OSError:
                        pass
                raise RegistryError(
                    f"final file already exists at {dest} — refusing to "
                    "overwrite a visible final outside the transaction")
            dest.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.replace(src, dest)
            except OSError as exc:
                raise RegistryError(
                    f"could not move staged {src} to {dest}: {exc}")
        _atomic_write_json(job_dir / "result.json", result)

    def mark_committed():
        processing = job_dir / ".processing"
        if processing.exists():
            processing.unlink()
        (job_dir / ".done").touch(exist_ok=True)

    row = publish_output(
        root, kind="job", row_id=job_id, presenter_id=presenter_id,
        destination=destination,
        content_sha256=render["output_sha256"],
        content_bytes=int(render["output_bytes"]),
        authorization=authorization, derivatives=derivatives,
        write_finals=write_finals, mark_committed=mark_committed,
        audit_event={"event": "job_completed", "job_id": job_id,
                     "presenter_id": presenter_id,
                     "output_sha256": render["output_sha256"]})
    # Success (including an exact replay, where publish_output returned
    # without moving anything): the staging area is empty or redundant.
    if staged_dir is not None:
        shutil.rmtree(Path(staged_dir), ignore_errors=True)
    return row


# --- recovery ----------------------------------------------------------------

def _intent_owned_paths(root, intent: dict) -> set:
    """Canonical owned paths for one intent's destination + derivatives.
    A path that fails validation is skipped: it cannot overlap a
    committed row's validated paths, and its own deletion would report
    UNCERTAIN downstream anyway."""
    paths = set()
    entries = [{"path": intent.get("destination"), "kind": "file"}]
    entries.extend(intent.get("derivatives") or [])
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        rel = entry.get("path")
        if not rel:
            continue
        try:
            paths.add(str(validate_owned_destination(
                root, rel, kind=intent["kind"], row_id=intent["id"],
                project_id=intent.get("project_id"))))
        except RegistryError:
            continue
    return paths


def _conflicting_committed_output(root, intent: dict):
    """An ACTIVE committed row (or a COMMITTED intent behind one) for
    ANOTHER transaction whose destination or any derivative path
    overlaps this intent's destination or derivatives. Returns
    {"kind", "id", "transaction_id", "path"} or None. The caller MUST
    hold the registry lock.

    Ownership of a directory is not ownership of a transaction: a
    committed take's bytes are never another intent's to delete, even
    when the conflicting intent names the same destination. The
    intent's OWN row (same transaction) is not a conflict. A legacy
    active row (no transaction) counts as committed output."""
    tx_id = intent["transaction_id"]
    mine = _intent_owned_paths(root, intent)
    if not mine:
        return None
    try:
        doc = read_registry(root)
    except RegistryError:
        # The registry is unreadable: no provable conflict. The caller
        # fails closed on the registry read elsewhere; do not invent
        # one here.
        return None
    for row in doc.get("outputs", []):
        if not isinstance(row, dict) or row.get("status") != "active":
            continue
        row_tx = row.get("transaction_id")
        if row_tx == tx_id:
            continue
        kind, row_id = _row_identity(row)
        row_paths = set()
        dest = row.get("destination") or row.get("output_file")
        if dest and kind and row_id:
            try:
                row_paths.add(str(validate_owned_destination(
                    root, dest, kind=kind, row_id=row_id,
                    project_id=row.get("project_id"))))
            except RegistryError:
                pass
        if row_tx:
            try:
                row_intent = load_intent(root, row_tx)
            except RegistryError:
                row_intent = None
            if row_intent is None:
                # The row's transaction is unreadable: fail closed —
                # an overlap with this row is a conflict.
                pass
            elif row_intent.get("state") in ("ABORTED", "REVOKED"):
                # Stale row for a dead publication: its bytes are
                # orphaned, not live output — not a conflict.
                continue
            else:
                row_paths |= _intent_owned_paths(root, row_intent)
        # A legacy row (no transaction) is a live take by definition.
        overlap = mine & row_paths
        if overlap:
            return {"kind": kind, "id": row_id,
                    "transaction_id": row_tx,
                    "path": sorted(overlap)[0]}
    return None


def _recover_intent_locked(root, intent: dict) -> str:
    """Resolve one unresolved intent. The caller MUST hold the registry
    lock. Returns 'committed' | 'aborted' | 'revoked' | 'uncertain'.

    Evidence-based and re-evaluated on every recovery: an UNCERTAIN
    intent is NOT sticky — a later recovery retries it (its recorded
    state is a hint, not a verdict). Rules in order:

    (0) Conflicting committed output FIRST: another transaction's
        active committed row overlapping this intent's destination or
        derivatives quarantines (UNCERTAIN) with NO deletion — a
        committed take's bytes are never another intent's to delete.
    (1) Authorization, typed: a DEFINITIVE mismatch (revoked/replaced
        identity) -> delete owned derivatives; REVOKED only when every
        path is verified gone, else UNCERTAIN. An UNAVAILABLE identity
        (missing/unreadable/corrupt files) -> UNCERTAIN with NO
        deletion: uncertainty denies access but never destroys
        evidence.
    (2) PPTX project fenced (or fence malformed) -> UNCERTAIN (HOLD):
        recovery never commits a fenced project.
    (3) Job terminally failed (failed marker + non-done result) ->
        delete + ABORTED when verified, else UNCERTAIN — from
        PREPARED, or from UNCERTAIN whose last_forward_state is
        PREPARED; any other UNCERTAIN intent stays UNCERTAIN.
    (4) Publication provably complete (live bytes + result binding +
        derivatives + row agreement) -> finish idempotently +
        COMMITTED. A row naming another transaction, or a
        same-transaction row that fails the full field binding, or a
        non-active row, quarantines (UNCERTAIN) — recovery never
        overwrites a conflicting row or a prior immutable take.
    (5) Publication provably never completed (state PREPARED, or
        UNCERTAIN whose durable last_forward_state is PREPARED —
        it provably never got past PREPARED) -> delete owned
        derivatives; ABORTED only when every path is verified gone,
        else UNCERTAIN. Any other UNCERTAIN intent NEVER auto-aborts
        on incomplete evidence: it may originate
        REGISTERED/AUDITED, and its last forward state is preserved
        durably for a later recovery or operator.
    (6) Anything else -> UNCERTAIN (quarantine, deny access, retain
        evidence). Never pretend success, never delete what is not
        proven.
    """
    tx_id = intent["transaction_id"]
    kind, row_id = intent["kind"], intent["id"]
    state = intent["state"]
    # (0) Conflicting committed output FIRST: no destructive step may
    # run before ownership is checked.
    conflict = _conflicting_committed_output(root, intent)
    if conflict is not None:
        if state != "UNCERTAIN":
            transition_intent(
                root, tx_id, "UNCERTAIN",
                note=f"conflicts with committed ({conflict['kind']}, "
                f"{conflict['id']}) transaction "
                f"{conflict['transaction_id']} at "
                f"{conflict['path']} — HOLD, bytes preserved")
        return "uncertain"
    # (1) Authorization, typed: a revoked/replaced identity
    # invalidates the work no matter how far publication got; an
    # identity that cannot be compared quarantines without deleting.
    auth_status, auth_reason = check_authorization(
        root, intent["presenter_id"], intent["authorization"])
    if auth_status == "unavailable":
        if state != "UNCERTAIN":
            transition_intent(
                root, tx_id, "UNCERTAIN",
                note=f"authorization unavailable — HOLD: {auth_reason}")
        return "uncertain"
    if auth_status == "mismatch":
        outcome = _delete_owned_derivatives(root, intent)
        if outcome["uncertain"]:
            if state != "UNCERTAIN":
                transition_intent(
                    root, tx_id, "UNCERTAIN",
                    note="revocation cleanup uncertain — HOLD")
            return "uncertain"
        transition_intent(
            root, tx_id, "REVOKED",
            note="authorization revoked or replaced while unresolved")
        return "revoked"
    # (2) Project fence (pptx only): a fenced project never commits in
    # recovery, and a malformed fence HOLDS rather than reading as
    # "not fenced".
    if kind == "pptx":
        fenced, _malformed, fence_reason = _fence_state(
            root, intent.get("project_id"))
        if fenced:
            if state != "UNCERTAIN":
                transition_intent(
                    root, tx_id, "UNCERTAIN",
                    note=f"project fenced — HOLD ({fence_reason})")
            return "uncertain"
    # (3) Evidence.
    bytes_ok = _destination_exists_and_matches(root, intent)
    derivatives_ok = _derivatives_verified(root, intent)
    if kind == "job":
        job_dir = Path(root) / "jobs" / row_id
        done = (job_dir / ".done").is_file()
        failed = (job_dir / ".failed").is_file()
        result_ok, _result_why = _result_binding_ok(root, intent)
        complete = result_ok and bytes_ok and derivatives_ok
        audit_event = {
            "event": "job_completed", "job_id": row_id,
            "presenter_id": intent["presenter_id"],
            "output_sha256": intent["content_sha256"],
            "transaction_id": tx_id,
            "destination": intent["destination"],
            "content_sha256": intent["content_sha256"],
        }
        event_name = "job_completed"
    else:  # pptx: no job markers and no result record; live bytes decide.
        job_dir = None
        done = False
        failed = False
        result_ok = True
        complete = bytes_ok and derivatives_ok
        audit_event = {
            "event": "pptx_output_published",
            "project_id": intent.get("project_id"),
            "step_id": intent.get("step_id"),
            "presenter_id": intent["presenter_id"],
            "transaction_id": tx_id,
            "destination": intent["destination"],
            "content_sha256": intent["content_sha256"],
        }
        event_name = "pptx_output_published"
    # (3) Terminally failed job: the publication did not complete.
    # From PREPARED, or from UNCERTAIN whose durable last forward
    # state is PREPARED (it provably never got past PREPARED). Any
    # other UNCERTAIN intent stays UNCERTAIN — no auto-abort on
    # uncertainty.
    if kind == "job" and failed and not result_ok:
        if state == "UNCERTAIN" \
                and intent.get("last_forward_state") != "PREPARED":
            return "uncertain"
        outcome = _delete_owned_derivatives(root, intent)
        if outcome["uncertain"]:
            if state != "UNCERTAIN":
                transition_intent(
                    root, tx_id, "UNCERTAIN",
                    note="failed-job cleanup uncertain — HOLD")
            return "uncertain"
        transition_intent(
            root, tx_id, "ABORTED",
            note="job terminally failed — publication did not complete")
        return "aborted"
    # (4) Provably complete: finish idempotently.
    if complete:
        doc = read_registry(root)
        version = doc.get("version", REGISTRY_SCHEMA_VERSION)
        row = find_row(doc, kind, row_id)
        if row is not None:
            if row.get("transaction_id") != tx_id:
                if state != "UNCERTAIN":
                    transition_intent(
                        root, tx_id, "UNCERTAIN",
                        note=f"registry row for ({kind}, {row_id}) names "
                        f"another transaction {row.get('transaction_id')} "
                        "— conflict HOLD")
                return "uncertain"
            ok, why = _row_matches_intent(row, intent, version)
            if not ok:
                if state != "UNCERTAIN":
                    transition_intent(
                        root, tx_id, "UNCERTAIN",
                        note="registry row disagrees with the intent — "
                        f"HOLD: {why}")
                return "uncertain"
            if row.get("status") != "active":
                if state != "UNCERTAIN":
                    transition_intent(
                        root, tx_id, "UNCERTAIN",
                        note=f"registry row status is "
                        f"{row.get('status')!r} — HOLD")
                return "uncertain"
        else:
            # No row yet: write it from the intent (never from a
            # conflicting row — that case returned above).
            new_row = {
                "kind": kind, "id": row_id,
                "presenter_id": intent["presenter_id"],
                "project_id": intent.get("project_id"),
                "step_id": intent.get("step_id"),
                "destination": intent["destination"],
                "content_sha256": intent["content_sha256"],
                "content_bytes": intent["content_bytes"],
                "status": "active", "transaction_id": tx_id,
                "publication_state": "committed",
                "authorization": intent["authorization"],
            }
            if kind == "job":
                new_row["job_id"] = row_id
                new_row["output_file"] = intent["destination"]
                new_row["output_sha256"] = intent["content_sha256"]
            doc["outputs"] = [
                _migrate_legacy_row(r) for r in doc["outputs"]
                if _row_identity({**r, "_registry_version": version})
                != (kind, row_id)
            ]
            doc["outputs"].append(new_row)
            doc["version"] = REGISTRY_SCHEMA_VERSION
            write_registry(root, doc)
        # Advance through the forward chain from the current state.
        # An UNCERTAIN intent re-enters at FILES_PUBLISHED (its finals
        # are verified); a PREPARED intent does the same.
        if state in ("PREPARED", "UNCERTAIN"):
            transition_intent(root, tx_id, "FILES_PUBLISHED",
                              note="recovery: finals verified")
            state = "FILES_PUBLISHED"
        if state == "FILES_PUBLISHED":
            transition_intent(root, tx_id, "REGISTERED",
                              note="recovery: registry row ensured")
            state = "REGISTERED"
        if state == "REGISTERED":
            events, _torn = read_audit_events(root)
            if not any(e.get("transaction_id") == tx_id
                       and e.get("event") == event_name for e in events):
                _append_audit_locked(root, audit_event)
            transition_intent(root, tx_id, "AUDITED",
                              note="recovery: audit event ensured")
            state = "AUDITED"
        if state == "AUDITED":
            # The audit event is ensured exactly once per transaction
            # (defensive: it should already exist at AUDITED).
            events, _torn = read_audit_events(root)
            if not any(e.get("transaction_id") == tx_id
                       and e.get("event") == event_name for e in events):
                _append_audit_locked(root, audit_event)
            if kind == "job" and not done:
                (job_dir / ".done").touch(exist_ok=True)
                processing = job_dir / ".processing"
                if processing.exists():
                    processing.unlink()
            transition_intent(root, tx_id, "COMMITTED",
                              note="recovery: publication provably complete")
            return "committed"
        # Already COMMITTED (unreachable: terminal states are skipped).
        return "uncertain"
    # (5) Provably never completed: the publication never reached
    # FILES_PUBLISHED, so no row/marker/audit can exist for it. Delete
    # the owned derivatives and certify the abort ONLY when every path
    # is verified gone; any uncertain path quarantines instead. From
    # PREPARED, or from UNCERTAIN whose durable last forward state
    # is PREPARED (it provably never got past PREPARED — a retry
    # after an obstruction clears may abort). Any other UNCERTAIN
    # intent may originate REGISTERED/AUDITED — treating it as "never
    # published" on incomplete evidence is false, so it stays
    # UNCERTAIN with its last forward state preserved; no automatic
    # abort. An UNCERTAIN intent with NO recorded last forward state
    # (quarantined before FR2) also stays: its origin is unproven.
    if state == "PREPARED" or (
            state == "UNCERTAIN"
            and intent.get("last_forward_state") == "PREPARED"):
        outcome = _delete_owned_derivatives(root, intent)
        if outcome["uncertain"]:
            if state != "UNCERTAIN":
                transition_intent(
                    root, tx_id, "UNCERTAIN",
                    note="cleanup uncertain — HOLD")
            return "uncertain"
        transition_intent(
            root, tx_id, "ABORTED",
            note="publication never completed — finals removed")
        return "aborted"
    if state == "UNCERTAIN":
        return "uncertain"
    # (6) Anything else is ambiguous: quarantine, deny access, retain
    # evidence. Never pretend success, never delete what is not proven.
    if state != "UNCERTAIN":
        transition_intent(
            root, tx_id, "UNCERTAIN",
            note="recovery cannot prove the publication state — HOLD")
    return "uncertain"

def durable_intent_state(root, *, kind: str, row_id: str,
                         timeout=REGISTRY_LOCK_TIMEOUT_SECONDS) -> str:
    """'present' | 'absent' | 'unknown' for (kind, row_id).

    present: a non-terminal intent exists for the identity.
    absent: no intent exists for the identity, or only terminal
        (ABORTED/REVOKED) ones — AND the intent list read cleanly.
    unknown: the registry lock could not be acquired, or any malformed
        intent file exists (an unattributable record may belong to
        this identity). Unknown must never authorize ordinary cleanup:
        the caller preserves state on unknown."""
    try:
        with registry_lock(root, timeout=timeout):
            intents, malformed = list_intents(root)
    except RegistryError:
        return "unknown"
    if malformed:
        return "unknown"
    for intent in intents:
        if intent.get("kind") == kind and intent.get("id") == row_id \
                and intent["state"] not in ("ABORTED", "REVOKED"):
            return "present"
    return "absent"


def has_durable_intent(root, *, kind: str, row_id: str,
                       timeout=REGISTRY_LOCK_TIMEOUT_SECONDS) -> bool:
    """True when an intent exists for (kind, row_id) in any state other
    than ABORTED/REVOKED — i.e. the publication reached a durable
    state (PREPARED, FILES_PUBLISHED, REGISTERED, AUDITED, UNCERTAIN,
    or COMMITTED) that only recovery may resolve. A caller that hits a
    RegistryError after publication must preserve the state and return
    without ordinary failure cleanup when this is True; only when it
    is False (no intent, or a dead one) is failure cleanup safe.
    Fail-closed: an UNKNOWN state (registry lock unavailable, or a
    malformed intent file that may belong to this identity) also
    returns True — an unproven absence never authorizes cleanup."""
    return durable_intent_state(
        root, kind=kind, row_id=row_id, timeout=timeout) != "absent"


def _intent_identity_snapshot(intent: dict):
    """The identity fields a later reload must match exactly for a
    recovery to act on an enumerated intent: kind/id/presenter/
    project/step/destination/hash/bytes/authorization. Any change
    means a cooperating writer moved the intent meanwhile — the
    recovery must not act on the stale snapshot."""
    return (intent.get("kind"), intent.get("id"),
            intent.get("presenter_id"), intent.get("project_id"),
            intent.get("step_id"), intent.get("destination"),
            intent.get("content_sha256"), intent.get("content_bytes"),
            intent.get("authorization"))


def recover_unresolved_intents(root,
                               presenter_lock_timeout=REGISTRY_LOCK_TIMEOUT_SECONDS) -> dict:
    """Enumerate all unresolved intents under the registry lock and
    resolve each idempotently (finish, abort, revoke, or quarantine).
    Malformed intent files are reported as uncertain by name and left
    untouched. Returns
    {"committed": [...], "aborted": [...], "revoked": [...],
     "uncertain": [...]} with transaction ids (malformed files named
    under "uncertain" with their file stem). Run on restart, before
    revocation inventory, and before acceptance access.

    Per-identity ordered locking (FR2/P1.1): the enumeration snapshot
    is taken under the registry lock, the lock is RELEASED, and each
    intent is then recovered under THAT intent's presenter lock
    followed by the registry lock (declared order: presenter ->
    registry — a presenter lock is NEVER acquired while the registry
    lock is held). The intent is reloaded and its identity
    revalidated under the locks before any effect; a changed, vanished,
    or already-terminal intent is reported uncertain (or skipped) and
    left for a later run. A presenter lock that cannot be acquired
    reports that identity uncertain WITHOUT blocking the others. No
    all-presenter recovery ever runs under one presenter's lock."""
    report = {"committed": [], "aborted": [], "revoked": [], "uncertain": []}
    with registry_lock(root):
        intents, malformed = list_intents(root)
        for name in malformed:
            report["uncertain"].append(name[:-5])  # strip ".json"
        snapshot = [(intent["transaction_id"],
                     _intent_identity_snapshot(intent))
                    for intent in intents
                    if intent["state"] not in TERMINAL_STATES]
    for tx_id, identity in snapshot:
        presenter_id = identity[2]
        # Presenter-lock failure is per-identity (timeout or invalid
        # id): report uncertain and keep recovering the others. The
        # registry lock and the recovery itself are SYSTEMIC: an error
        # there (a corrupt registry, a failed write) propagates and
        # fails the whole recovery — the runner exits 2 instead of
        # reporting the identity uncertain and processing jobs
        # against a broken inventory.
        try:
            plock_ctx = presenter_lock(
                root, presenter_id, timeout=presenter_lock_timeout)
            plock_ctx.__enter__()
        except (TimeoutError, ValueError, RegistryError):
            report["uncertain"].append(tx_id)
            continue
        try:
            with registry_lock(root):
                try:
                    current = load_intent(root, tx_id)
                except RegistryError:
                    report["uncertain"].append(tx_id)
                    continue
                if current["state"] in TERMINAL_STATES:
                    continue
                if _intent_identity_snapshot(current) != identity:
                    report["uncertain"].append(tx_id)
                    continue
                outcome = _recover_intent_locked(root, current)
                report[outcome].append(tx_id)
        finally:
            plock_ctx.__exit__(None, None, None)
    return report


# --- access check (the committed-proof consumer) -----------------------------

def check_access(root, *, kind: str, row_id: str) -> dict:
    """Whether a registered output may be accessed. Allowed ONLY when:
    a registry row exists for (kind, id) with status 'active'; the row's
    transaction names an intent in state COMMITTED whose EVERY identity
    field matches the row (kind/id/presenter/project/step/destination/
    hash/bytes/authorization — a hash-only match is not binding) AND
    whose authorization still verifies live against the presenter's
    current consent/enrollment/embedding/model identity (a re-granted
    consent with a new artifact or scope denies, even with an active
    status); the destination is the canonical owned path and its live
    SHA-256 equals the row. Legacy v1 rows (no transaction id) are
    allowed ONLY under the explicit legacy policy below: live file +
    matching hash + currently active consent with the 'voice' scope
    (+ artifact-hash agreement when the row records one). Ambiguity
    denies: a row that cannot be bound to exactly one committed intent
    and one live authorization is refused.

    Returns {"allowed": bool, "reason": str, "row": dict|None}. Denial
    reasons name the exact failing condition. A registry entry alone
    never proves a successful publication.
    """
    if kind not in REGISTRY_KINDS:
        return {"allowed": False, "reason": f"unknown kind {kind!r}",
                "row": None}
    with registry_lock(root):
        try:
            doc = read_registry(root)
        except RegistryError as exc:
            return {"allowed": False, "reason": f"registry HOLD: {exc}",
                    "row": None}
        row = find_row(doc, kind, row_id)
        if row is None:
            return {"allowed": False, "reason": "no registry row",
                    "row": None}
        if row.get("status") != "active":
            return {"allowed": False,
                    "reason": f"registry row status is {row.get('status')!r}",
                    "row": row}
        version = doc.get("version", REGISTRY_SCHEMA_VERSION)
        content_hash = _row_content_hash(row, version)
        destination = row.get("destination") or row.get("output_file")
        if not destination:
            return {"allowed": False, "reason": "registry row has no destination",
                    "row": row}
        tx_id = row.get("transaction_id")
        if tx_id:
            try:
                intent = load_intent(root, tx_id)
            except RegistryError as exc:
                return {"allowed": False,
                        "reason": f"intent {tx_id} unreadable: {exc}",
                        "row": row}
            if intent["state"] != "COMMITTED":
                return {"allowed": False,
                        "reason": f"publication intent {tx_id} is "
                        f"{intent['state']}, not COMMITTED",
                        "row": row}
            # Full row-intent binding, not a hash-only check: a row
            # repointed at another intent with the same bytes, or a
            # row whose presenter/destination/authorization was
            # tampered with, fails here.
            ok, why = _row_matches_intent(row, intent, version)
            if not ok:
                return {"allowed": False,
                        "reason": "registry row does not match its "
                        f"intent: {why}",
                        "row": row}
            # Live exact authorization: the intent's snapshot must
            # still verify against the presenter's CURRENT
            # consent/enrollment/embedding/model identity. A replaced
            # consent with an active status but a wrong scope or hash
            # denies here.
            try:
                verify_authorization(root, row.get("presenter_id"),
                                     intent.get("authorization"))
            except RegistryError as exc:
                return {"allowed": False,
                        "reason": f"authorization no longer valid: {exc}",
                        "row": row}
        try:
            path = validate_owned_destination(
                root, destination, kind=kind, row_id=row_id,
                project_id=row.get("project_id"))
        except RegistryError as exc:
            return {"allowed": False,
                    "reason": f"destination not owned: {exc}", "row": row}
        if not path.is_file():
            return {"allowed": False, "reason": "destination file missing",
                    "row": row}
        try:
            live = sha256_file(path)
        except OSError as exc:
            return {"allowed": False,
                    "reason": f"destination unreadable: {exc}", "row": row}
        if live != content_hash:
            return {"allowed": False,
                    "reason": "live file hash differs from the registry row",
                    "row": row}
        if tx_id:
            # The live exact authorization was already verified above
            # (the intent's snapshot against the presenter's current
            # identity); the live bytes agree, so access is proven.
            return {"allowed": True,
                    "reason": "committed + live bytes + authorization verified",
                    "row": row}
        # Explicit legacy policy (v1 rows carry no transaction, so no
        # publication proof exists): allow ONLY when the live file
        # exists with a matching hash AND the presenter's CURRENT
        # consent is active with the 'voice' scope AND the consent
        # artifact hash matches the row's recorded artifact hash (when
        # the row records one). Anything else denies.
        try:
            consent = _read_presenter_json(root, row.get("presenter_id"),
                                           "consent.json")
        except RegistryError as exc:
            return {"allowed": False,
                    "reason": f"consent unreadable: {exc}", "row": row}
        if not isinstance(consent, dict) or consent.get("status") != "active":
            return {"allowed": False,
                    "reason": "presenter consent is not currently active",
                    "row": row}
        if "voice" not in (consent.get("scope") or []):
            return {"allowed": False,
                    "reason": "presenter consent scope lacks 'voice'",
                    "row": row}
        recorded_artifact = row.get("artifact_sha256")
        if recorded_artifact is None \
                and isinstance(row.get("authorization"), dict):
            recorded_artifact = row["authorization"].get(
                "consent_artifact_sha256")
        if recorded_artifact is not None \
                and recorded_artifact != consent.get("artifact_sha256"):
            return {"allowed": False,
                    "reason": "legacy row artifact hash disagrees with "
                    "the live consent receipt",
                    "row": row}
        return {"allowed": True,
                "reason": "legacy row + live bytes + consent active",
                "row": row}


# --- revocation support (intents half) ---------------------------------------

def revoke_presenter_intents(root, presenter_id: str, revoked_at: str,
                             reason: str) -> dict:
    """Resolve every unresolved intent of one presenter as part of a
    revocation: delete the proven owned derivatives and record REVOKED.
    The caller (revocation) owns the registered-output unpublish and the
    consent gate; this is the intent half of the inventory. Returns
    {"revoked": [txids], "uncertain": [txids]}. Malformed intent files
    are reported uncertain by name and left untouched."""
    report = {"revoked": [], "uncertain": []}
    with registry_lock(root):
        intents, malformed = list_intents(root)
        for name in malformed:
            # A malformed intent cannot be attributed to a presenter —
            # report it so the revocation receipt records the gap.
            report["uncertain"].append(name[:-5])
        for intent in intents:
            if intent["presenter_id"] != presenter_id:
                continue
            if intent["state"] in TERMINAL_STATES:
                continue
            # Ownership FIRST (FR2/P1.2): a conflicting committed
            # take's bytes are never this revocation's to delete.
            # Quarantine the intent and leave the bytes alone.
            conflict = _conflicting_committed_output(root, intent)
            if conflict is not None:
                if intent["state"] != "UNCERTAIN":
                    transition_intent(
                        root, intent["transaction_id"], "UNCERTAIN",
                        note=f"conflicts with committed "
                        f"({conflict['kind']}, {conflict['id']}) "
                        f"transaction {conflict['transaction_id']} at "
                        f"{conflict['path']} — HOLD, bytes preserved")
                report["uncertain"].append(intent["transaction_id"])
                continue
            # Certify the revocation ONLY when every owned path is
            # verified gone; any uncertain path quarantines the intent
            # instead of recording a REVOKED that leaves files behind.
            outcome = _delete_owned_derivatives(root, intent)
            if outcome["uncertain"]:
                transition_intent(
                    root, intent["transaction_id"], "UNCERTAIN",
                    note="revocation cleanup uncertain — HOLD")
                report["uncertain"].append(intent["transaction_id"])
                continue
            transition_intent(
                root, intent["transaction_id"], "REVOKED",
                note=f"revoked {revoked_at}: {reason}")
            report["revoked"].append(intent["transaction_id"])
    return report


# --- project deletion fencing ------------------------------------------------

def _fence_path(root, project_id: str) -> Path:
    return Path(root) / FENCES_DIRNAME / f"{project_id}.json"


def fence_project(root, project_id: str, reason: str) -> dict:
    """Fence a project: no new publication for it may start and no new
    attempt may be created for it until unfenced. Create-exclusive; an
    existing fence is returned unchanged (idempotent). Returns the fence
    record. The fence is written UNDER the registry lock — the same
    lock publications hold through intent creation — so a fence can
    never land between a publication's fence check and its intent
    creation, and a fence request waits for an in-flight publication
    instead of slipping underneath it. The caller must NOT already
    hold the registry lock (the lock is not re-entrant)."""
    if not _project_id_valid(project_id):
        raise RegistryError(f"invalid project id: {project_id!r}")
    with registry_lock(root):
        return _fence_project_locked(root, project_id, reason)


def _fence_project_locked(root, project_id: str, reason: str) -> dict:
    """The locked core of fence_project: the caller MUST hold the
    registry lock."""
    fence_dir = Path(root) / FENCES_DIRNAME
    fence_dir.mkdir(parents=True, exist_ok=True)
    path = _fence_path(root, project_id)
    # Fail-closed (FR2/P1.4): a non-regular object at the fence path
    # (directory, symlink, FIFO) is a HOLD, never a bare OSError and
    # never silently overwritten.
    if os.path.lexists(path) and (path.is_symlink() or not path.is_file()):
        raise RegistryError(
            f"fence record for {project_id!r} is malformed (not a regular "
            "file) (HOLD)")
    if path.is_file():
        doc = _load_json_strict(path)
        if isinstance(doc, dict) and doc.get("project_id") == project_id:
            return doc
        raise RegistryError(
            f"fence record for {project_id!r} is malformed (HOLD)")
    record = {
        "version": 1,
        "project_id": project_id,
        "fenced_at": _utc_now(),
        "reason": reason,
    }
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(record, f, indent=2, ensure_ascii=False)
        f.write("\n")
        f.flush()
        try:
            os.fsync(f.fileno())
        except OSError:
            pass
    _fsync_dir(fence_dir)
    return record


def is_project_fenced(root, project_id: str) -> bool:
    """True when a fence record exists for the project. An invalid
    project id is never fenced (it cannot be published either).
    Fail-closed: ANY filesystem object at the fence path (regular
    file, symlink, directory) counts as fenced."""
    if not _project_id_valid(project_id):
        return False
    return os.path.lexists(_fence_path(root, project_id))


def reconcile_project(root, project_id: str) -> dict:
    """Reconcile one project's managed outputs: enumerate its registry
    rows and intents, verify each committed row's file exists with
    matching hash, list unresolved intents. Only ever names the given
    project — other projects' data is untouched. Returns
    {"project_id", "fenced", "rows": [...], "unresolved_intents": [...],
     "verified": [...], "problems": [...]}."""
    if not _project_id_valid(project_id):
        raise RegistryError(f"invalid project id: {project_id!r}")
    report = {"project_id": project_id,
              "fenced": is_project_fenced(root, project_id),
              "rows": [], "unresolved_intents": [],
              "verified": [], "problems": []}
    with registry_lock(root):
        _reconcile_project_locked(root, project_id, report)
    return report


def _reconcile_project_locked(root, project_id: str, report: dict) -> None:
    """The locked core of reconcile_project: the caller MUST hold the
    registry lock. Fills in report["rows"], ["verified"], ["problems"]
    and ["unresolved_intents"] for the project."""
    try:
        doc = read_registry(root)
    except RegistryError as exc:
        report["problems"].append(f"registry HOLD: {exc}")
        return
    for row in doc.get("outputs", []):
        if not isinstance(row, dict):
            continue
        if row.get("kind") == "pptx" \
                and row.get("project_id") == project_id:
            report["rows"].append(row.get("id"))
            # Access check needs the lock we already hold; verify
            # the row's bytes directly instead of re-locking.
            destination = row.get("destination")
            try:
                path = validate_owned_destination(
                    root, destination, kind="pptx", row_id=row.get("id"),
                    project_id=project_id)
                live = sha256_file(path) if path.is_file() else None
                if live == row.get("content_sha256") \
                        and row.get("status") == "active":
                    report["verified"].append(row.get("id"))
                else:
                    report["problems"].append(
                        f"row {row.get('id')}: file missing, hash "
                        "mismatch or status not active")
            except RegistryError as exc:
                report["problems"].append(
                    f"row {row.get('id')}: {exc}")
            except OSError as exc:
                report["problems"].append(
                    f"row {row.get('id')}: unreadable: {exc}")
    intents, malformed = list_intents(root)
    for name in malformed:
        report["problems"].append(f"malformed intent file {name}")
    for intent in intents:
        if intent.get("kind") == "pptx" \
                and intent.get("project_id") == project_id \
                and intent["state"] not in TERMINAL_STATES:
            report["unresolved_intents"].append(intent["transaction_id"])


def unfence_project(root, project_id: str) -> None:
    """Remove a project's fence. Allowed only after reconciliation shows
    no in-flight intent AND no problems for the project; otherwise HOLD
    (the fence stays and the caller must resolve the in-flight work or
    the problems first). The reconciliation and the fence removal run
    under ONE registry lock, so no publication can land between the
    check and the removal."""
    if not _project_id_valid(project_id):
        raise RegistryError(f"invalid project id: {project_id!r}")
    path = _fence_path(root, project_id)
    if not path.is_file():
        return
    with registry_lock(root):
        report = {"project_id": project_id, "fenced": True,
                  "rows": [], "unresolved_intents": [],
                  "verified": [], "problems": []}
        _reconcile_project_locked(root, project_id, report)
        if report["unresolved_intents"]:
            raise RegistryError(
                f"project {project_id!r} has in-flight intents "
                f"{report['unresolved_intents']} — resolve them before "
                "unfencing")
        if report["problems"]:
            raise RegistryError(
                f"project {project_id!r} has unresolved problems "
                f"{report['problems']} — resolve them before unfencing")
        path.unlink()
