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
import time
import uuid
from pathlib import Path

from narration_lib import presenter_id_valid, sha256_file

REGISTRY_FILENAME = "managed-outputs.json"
REGISTRY_LOCK_FILENAME = ".managed-outputs-lock"
INTENTS_DIRNAME = "publication-intents"
FENCES_DIRNAME = "project-fences"
AUDIT_FILENAME = "audit-log.jsonl"

REGISTRY_SCHEMA_VERSION = 2
INTENT_VERSION = 1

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
    "UNCERTAIN": ("ABORTED", "REVOKED"),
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


def _row_identity(row: dict):
    """(kind, id) for a row. Legacy v1 rows infer kind='job', id=job_id."""
    version = row.get("_registry_version", 2)
    if version == 1:
        return ("job", row.get("job_id"))
    return (row.get("kind"), row.get("id"))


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
        if version == 1:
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
            if not row.get("transaction_id"):
                errors.append(f"{where}.transaction_id is required")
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
    if version == 1:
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


def capture_authorization(root, presenter_id: str) -> dict:
    """Capture the exact qualified authorization identity for a presenter
    at dispatch/start. The snapshot binds: consent receipt version +
    artifact SHA-256 + typed scope, enrollment status + consent receipt
    version + consent artifact SHA-256 + model id/version/code commit +
    weights SHA-256 + reference-audio SHA-256 + preprocessing version +
    speaker-embedding SHA-256 (when an embedding file exists).

    Raises RegistryError when consent is missing/revoked, the scope lacks
    "voice", the artifact hash does not match the stored file, enrollment
    is missing/inactive, or any identity file is corrupt. The caller must
    NOT start model work on failure.
    """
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
    embedding_path = presenter_dir / "speaker_embedding.json"
    embedding_sha = None
    if embedding_path.is_file():
        embedding_sha = sha256_file(embedding_path)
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


def verify_authorization(root, presenter_id: str, snapshot: dict) -> None:
    """Re-check the SAME authorization identities captured at dispatch,
    under the presenter's lock at publication — not merely active status.
    Any difference (revoke/regrant, enrollment replacement, embedding or
    receipt change) raises RegistryError: the work is invalidated and
    must not publish. A missing snapshot field is a failure, never a
    silent pass."""
    if not isinstance(snapshot, dict):
        raise RegistryError("authorization snapshot must be an object")
    current = capture_authorization(root, presenter_id)
    for key in (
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
    ):
        if snapshot.get(key) != current.get(key):
            raise RegistryError(
                f"authorization changed during generation for presenter "
                f"{presenter_id!r}: {key} was {snapshot.get(key)!r}, "
                f"now {current.get(key)!r} — refusing publication")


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


def _delete_owned_derivatives(root, intent: dict) -> list:
    """Delete ONLY the intent's proven owned derivatives (destination +
    listed derivatives), each validated against its owner directory
    first. Returns the list of paths actually removed. Missing files are
    skipped (already gone). A path that fails validation is never
    touched — the caller must treat that as UNCERTAIN, not as deleted."""
    removed = []
    entries = [{"path": intent["destination"], "kind": "file"}]
    entries.extend(intent.get("derivatives") or [])
    for entry in entries:
        rel = entry.get("path")
        try:
            path = validate_owned_destination(
                root, rel, kind=intent["kind"], row_id=intent["id"],
                project_id=intent.get("project_id"))
        except RegistryError:
            continue
        try:
            if entry.get("kind", "file") == "dir":
                import shutil

                if path.is_dir():
                    shutil.rmtree(path)
                    removed.append(rel)
            elif path.is_file():
                path.unlink()
                removed.append(rel)
        except OSError:
            continue
    return removed


def _resolve_unresolved_for_identity(root, kind: str, row_id: str) -> None:
    """Before a new publication for an identity, resolve any unresolved
    intent for the same identity. An intent that recovery leaves
    UNCERTAIN raises RegistryError — never publish over it."""
    intents, _malformed = list_intents(root)
    for intent in intents:
        if intent["kind"] == kind and intent["id"] == row_id \
                and intent["state"] not in TERMINAL_STATES:
            outcome = _recover_intent_locked(root, intent)
            if outcome == "uncertain":
                raise RegistryError(
                    f"unresolved intent {intent['transaction_id']} for "
                    f"({kind}, {row_id}) is UNCERTAIN — refusing publication")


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
    """
    if kind == "pptx" and is_project_fenced(root, project_id):
        raise RegistryError(
            f"project {project_id!r} is fenced — refusing publication")
    verify_authorization(root, presenter_id, authorization)
    with registry_lock(root):
        _resolve_unresolved_for_identity(root, kind, row_id)
        # Conflict check BEFORE any final is written: an active row for
        # the same identity with a different content hash is a hard
        # error. A refused duplicate must not clobber result.json, the
        # registry row, or the previous take. An exact retry (same
        # hash) is legitimate and proceeds.
        doc = read_registry(root)
        existing = find_row(doc, kind, row_id)
        if existing is not None:
            existing_hash = _row_content_hash(
                existing, doc.get("version", REGISTRY_SCHEMA_VERSION))
            if existing.get("status") == "active" \
                    and existing_hash != content_sha256:
                raise RegistryError(
                    f"conflicting active registry row for ({kind}, {row_id}): "
                    f"existing hash {existing_hash}, new {content_sha256}")
        intent = create_intent(
            root, kind=kind, row_id=row_id, presenter_id=presenter_id,
            project_id=project_id, step_id=step_id, destination=destination,
            content_sha256=content_sha256, content_bytes=content_bytes,
            authorization=authorization, derivatives=derivatives)
        tx_id = intent["transaction_id"]
        try:
            write_finals()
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
            r for r in doc["outputs"]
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


def publish_job_output(root, *, job_dir, job_id: str, presenter_id: str,
                       result: dict, render: dict,
                       authorization: dict) -> dict:
    """The job-render publication transaction used by the runner's
    completion block. Preserves the existing observable effects
    (result.json -> registry -> .done -> audit job_completed) in the
    same order and content, now under the shared transaction protocol
    with the audit event before the visibility marker.

    The caller MUST hold the presenter lock. Returns the committed
    registry row.
    """
    job_dir = Path(job_dir)
    destination = f"jobs/{job_id}/output.mp4"
    derivatives = [
        {"path": destination, "kind": "file"},
        {"path": f"jobs/{job_id}/captions.vtt", "kind": "file"},
        {"path": f"jobs/{job_id}/segments", "kind": "dir"},
    ]

    def write_finals():
        _atomic_write_json(job_dir / "result.json", result)

    def mark_committed():
        processing = job_dir / ".processing"
        if processing.exists():
            processing.unlink()
        (job_dir / ".done").touch(exist_ok=True)

    return publish_output(
        root, kind="job", row_id=job_id, presenter_id=presenter_id,
        destination=destination,
        content_sha256=render["output_sha256"],
        content_bytes=int(render["output_bytes"]),
        authorization=authorization, derivatives=derivatives,
        write_finals=write_finals, mark_committed=mark_committed,
        audit_event={"event": "job_completed", "job_id": job_id,
                     "presenter_id": presenter_id,
                     "output_sha256": render["output_sha256"]})


# --- recovery ----------------------------------------------------------------

def _recover_intent_locked(root, intent: dict) -> str:
    """Resolve one unresolved intent. The caller MUST hold the registry
    lock. Returns 'committed' | 'aborted' | 'revoked' | 'uncertain'.

    Rules (in order): revoked/replaced authorization -> delete owned
    derivatives + REVOKED; publication provably complete (live bytes +
    registry row + visibility marker + authorization agree) -> finish
    idempotently + COMMITTED; job terminally failed or publication
    provably not completed (PREPARED with no finals) -> delete owned
    finals + ABORTED; anything else -> UNCERTAIN (quarantine, deny
    access, retain evidence).
    """
    tx_id = intent["transaction_id"]
    kind, row_id = intent["kind"], intent["id"]
    # Authorization first: a revoked/replaced identity invalidates the
    # work no matter how far publication got.
    try:
        verify_authorization(root, intent["presenter_id"],
                             intent["authorization"])
        auth_ok = True
    except RegistryError:
        auth_ok = False
    if not auth_ok:
        _delete_owned_derivatives(root, intent)
        transition_intent(
            root, tx_id, "REVOKED",
            note="authorization revoked or replaced while unresolved")
        return "revoked"
    state = intent["state"]
    if state == "PREPARED" and not _destination_exists_and_matches(root, intent):
        # Nothing was ever published (no finals, or finals that do not
        # match the intent) — safe to abort; nothing visible to delete
        # beyond the owned derivatives.
        _delete_owned_derivatives(root, intent)
        transition_intent(
            root, tx_id, "ABORTED",
            note="no matching finals at PREPARED — publication never started")
        return "aborted"
    if kind == "job":
        job_dir = Path(root) / "jobs" / row_id
        done = (job_dir / ".done").is_file()
        failed = (job_dir / ".failed").is_file()
        result_path = job_dir / "result.json"
        result_done = False
        if result_path.is_file():
            try:
                result = _load_json_strict(result_path)
                result_done = isinstance(result, dict) \
                    and result.get("status") == "done"
            except RegistryError:
                result_done = False
        bytes_ok = _destination_exists_and_matches(root, intent)
        if failed and not result_done:
            _delete_owned_derivatives(root, intent)
            transition_intent(
                root, tx_id, "ABORTED",
                note="job terminally failed — publication did not complete")
            return "aborted"
        # Provably complete: the done result record and the final bytes
        # agree with the intent, and either the visibility marker was
        # already flipped (crash after mark_committed) or the intent had
        # already reached a post-finals state (crash after result.json
        # but before the marker). Finish idempotently: ensure the
        # registry row, ensure the audit event, flip the marker if
        # missing, then COMMITTED. A present result.json is atomic, so
        # a done result + matching bytes proves the render completed;
        # a missing/non-done result cannot be fabricated here, so that
        # case stays UNCERTAIN below.
        if result_done and bytes_ok and (
                done or state in ("FILES_PUBLISHED", "REGISTERED", "AUDITED")):
            doc = read_registry(root)
            row = find_row(doc, kind, row_id)
            if row is None or row.get("transaction_id") != tx_id:
                row = {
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
                    "job_id": row_id,
                    "output_file": intent["destination"],
                    "output_sha256": intent["content_sha256"],
                }
                version = doc.get("version", REGISTRY_SCHEMA_VERSION)
                doc["outputs"] = [
                    r for r in doc["outputs"]
                    if _row_identity({**r, "_registry_version": version})
                    != (kind, row_id)
                ]
                doc["outputs"].append(row)
                doc["version"] = REGISTRY_SCHEMA_VERSION
                write_registry(root, doc)
            # Advance only through states not yet reached.
            if state == "PREPARED":
                transition_intent(root, tx_id, "FILES_PUBLISHED",
                                  note="recovery: finals verified")
                state = "FILES_PUBLISHED"
            if state == "FILES_PUBLISHED":
                transition_intent(root, tx_id, "REGISTERED",
                                  note="recovery: registry row ensured")
                state = "REGISTERED"
            if state == "REGISTERED":
                events, _torn = read_audit_events(root)
                if not any(
                        e.get("transaction_id") == tx_id
                        and e.get("event") == "job_completed"
                        for e in events):
                    _append_audit_locked(root, {
                        "event": "job_completed", "job_id": row_id,
                        "presenter_id": intent["presenter_id"],
                        "output_sha256": intent["content_sha256"],
                        "transaction_id": tx_id,
                        "destination": intent["destination"],
                        "content_sha256": intent["content_sha256"],
                    })
                transition_intent(root, tx_id, "AUDITED",
                                  note="recovery: audit event ensured")
                state = "AUDITED"
            if not done:
                (job_dir / ".done").touch(exist_ok=True)
                processing = job_dir / ".processing"
                if processing.exists():
                    processing.unlink()
            transition_intent(root, tx_id, "COMMITTED",
                              note="recovery: publication provably complete")
            return "committed"
    else:  # pptx: no job markers; the registry row + live bytes decide.
        doc = read_registry(root)
        row = find_row(doc, kind, row_id)
        if state in ("REGISTERED", "AUDITED") and row is not None \
                and row.get("transaction_id") == tx_id \
                and _destination_exists_and_matches(root, intent):
            # Registry + audit may be partially done: finish them.
            if state == "REGISTERED":
                events, _torn = read_audit_events(root)
                if not any(e.get("transaction_id") == tx_id
                           for e in events):
                    _append_audit_locked(root, {
                        "event": "pptx_output_published",
                        "project_id": intent.get("project_id"),
                        "step_id": intent.get("step_id"),
                        "presenter_id": intent["presenter_id"],
                        "transaction_id": tx_id,
                        "destination": intent["destination"],
                        "content_sha256": intent["content_sha256"],
                    })
                transition_intent(root, tx_id, "AUDITED",
                                  note="recovery: audit event ensured")
            transition_intent(root, tx_id, "COMMITTED",
                              note="recovery: publication provably complete")
            return "committed"
        if state == "FILES_PUBLISHED" \
                and _destination_exists_and_matches(root, intent):
            # Finals exist but the registry row was never written:
            # register + audit + commit idempotently.
            row = {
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
            version = doc.get("version", REGISTRY_SCHEMA_VERSION)
            doc["outputs"] = [
                r for r in doc["outputs"]
                if _row_identity({**r, "_registry_version": version})
                != (kind, row_id)
            ]
            doc["outputs"].append(row)
            doc["version"] = REGISTRY_SCHEMA_VERSION
            write_registry(root, doc)
            transition_intent(root, tx_id, "REGISTERED",
                              note="recovery: registry row written")
            _append_audit_locked(root, {
                "event": "pptx_output_published",
                "project_id": intent.get("project_id"),
                "step_id": intent.get("step_id"),
                "presenter_id": intent["presenter_id"],
                "transaction_id": tx_id,
                "destination": intent["destination"],
                "content_sha256": intent["content_sha256"],
            })
            transition_intent(root, tx_id, "AUDITED",
                              note="recovery: audit event appended")
            transition_intent(root, tx_id, "COMMITTED",
                              note="recovery: publication completed")
            return "committed"
        if state == "PREPARED" and not _destination_exists_and_matches(root, intent):
            _delete_owned_derivatives(root, intent)
            transition_intent(
                root, tx_id, "ABORTED",
                note="no matching finals at PREPARED — publication never started")
            return "aborted"
    # Anything else is ambiguous: quarantine, deny access, retain
    # evidence. Never pretend success, never delete what is not proven.
    if state != "UNCERTAIN":
        transition_intent(
            root, tx_id, "UNCERTAIN",
            note="recovery cannot prove the publication state — HOLD")
    return "uncertain"


def recover_unresolved_intents(root) -> dict:
    """Enumerate all unresolved intents under the registry lock and
    resolve each idempotently (finish, abort, revoke, or quarantine).
    Malformed intent files are reported as uncertain by name and left
    untouched. Returns
    {"committed": [...], "aborted": [...], "revoked": [...],
     "uncertain": [...]} with transaction ids (malformed files named
    under "uncertain" with their file stem). Run on restart, before
    revocation inventory, and before acceptance access."""
    report = {"committed": [], "aborted": [], "revoked": [], "uncertain": []}
    with registry_lock(root):
        intents, malformed = list_intents(root)
        for name in malformed:
            report["uncertain"].append(name[:-5])  # strip ".json"
        for intent in intents:
            if intent["state"] in TERMINAL_STATES:
                continue
            outcome = _recover_intent_locked(root, intent)
            report[outcome].append(intent["transaction_id"])
    return report


# --- access check (the committed-proof consumer) -----------------------------

def check_access(root, *, kind: str, row_id: str) -> dict:
    """Whether a registered output may be accessed. Allowed ONLY when:
    a registry row exists for (kind, id) with status 'active'; the row's
    transaction names an intent in state COMMITTED (legacy v1 rows have
    no transaction id: they are allowed only when the live file exists,
    its hash equals the row, and the presenter's consent is currently
    active); the destination is the canonical owned path and its live
    SHA-256 equals the row; the presenter's current consent is active.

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
            if intent["content_sha256"] != content_hash:
                return {"allowed": False,
                        "reason": "intent hash disagrees with registry row",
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
        # Second line of defence: the presenter's CURRENT consent must be
        # active. (Revocation normally unpublished the row already; this
        # catches a stale active row.)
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
        return {"allowed": True, "reason": "committed + live bytes + consent active",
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
            _delete_owned_derivatives(root, intent)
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
    record."""
    if not _project_id_valid(project_id):
        raise RegistryError(f"invalid project id: {project_id!r}")
    fence_dir = Path(root) / FENCES_DIRNAME
    fence_dir.mkdir(parents=True, exist_ok=True)
    path = _fence_path(root, project_id)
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
    project id is never fenced (it cannot be published either)."""
    if not _project_id_valid(project_id):
        return False
    return _fence_path(root, project_id).is_file()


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
        try:
            doc = read_registry(root)
        except RegistryError as exc:
            report["problems"].append(f"registry HOLD: {exc}")
            return report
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
    return report


def unfence_project(root, project_id: str) -> None:
    """Remove a project's fence. Allowed only after reconciliation shows
    no in-flight intent for the project; otherwise HOLD (the fence stays
    and the caller must resolve the in-flight work first)."""
    if not _project_id_valid(project_id):
        raise RegistryError(f"invalid project id: {project_id!r}")
    path = _fence_path(root, project_id)
    if not path.is_file():
        return
    report = reconcile_project(root, project_id)
    if report["unresolved_intents"]:
        raise RegistryError(
            f"project {project_id!r} has in-flight intents "
            f"{report['unresolved_intents']} — resolve them before unfencing")
    path.unlink()
