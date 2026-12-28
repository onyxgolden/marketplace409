"""FORGE Capture Phase 3 Slice A — narration sidecar runner (Chatterbox).

Runs on the iBUYPOWER (RTX 5080) only. Watches the narration spool at
``%LOCALAPPDATA%\\FORGE Capture\\narration`` for queued jobs, generates
per-step narration with Chatterbox (Resemble AI, MIT; zero-shot voice
cloning from a reference clip, no training, no generated face),
assembles captions + the narrated MP4 with FFmpeg, and writes the
result + render manifest.

Adopted Dec 21, 2026 in place of OpenVoice V2 + MeloTTS, after Jason's
listen verdict on the Dec 20 bake-off (round 1 PASS; see
``results/claude/pr872-engine-bakeoff-dec20.md`` and
``results/claude/pr872-chatterbox-adoption-dec21.md`` in the
forge-ai-drop repo). Chatterbox outputs carry Resemble's Perth
imperceptible watermark (``resemble-perth``) — disclosed, never
stripped.

Local-first: the runner makes NO network calls during a job.
``result.json`` ``outbound_requests`` is always ``[]``. Downloads happen
only at setup time (staging the pinned Chatterbox weight files), never
at job time — ``HF_HUB_OFFLINE=1`` is set before any model import, and
the model loads from validated local files via ``ChatterboxTTS.from_local``
(never ``from_pretrained``, which would call ``hf_hub_download``).

Stdlib only at import time. torch / torchaudio / chatterbox are imported
lazily inside the functions that need them, so ``python -m py_compile``
and the pure-helper tests pass on machines without the model stack.

Exit codes: 0 ok / 1 no job (``--once`` found nothing queued) /
2 job failed.

Usage (inside the venv on the iBUYPOWER):
  python narration_runner.py --narration-root "%LOCALAPPDATA%\\FORGE Capture\\narration" --once
  python narration_runner.py --narration-root "%LOCALAPPDATA%\\FORGE Capture\\narration" --loop
  python narration_runner.py --narration-root "..." --enroll-only tyler-welch
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import threading
import uuid
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from narration_lib import (  # noqa: E402
    attempt_id_valid,
    build_ffmpeg_command,
    build_vtt,
    canonical_script_sha256,
    marker_path,
    presenter_id_valid,
    presenter_lock,
    resolve_contained_path,
    resolve_marker,
    sha256_bytes,
    sha256_file,
    validate_result_dict,
    validate_script_dict,
    verify_job_binding,
    verify_project_owns_step,
)

import managed_output_store as store  # noqa: E402

# --- Pinned model identity (scope brief: pin exact code + weights) -------
# Chatterbox (Resemble AI, MIT) adopted Dec 21, 2026 in place of
# OpenVoice V2 + MeloTTS -- see the module docstring above. Single-stage
# (T3 + S3Gen): there is no separate base TTS the way MeloTTS was
# OpenVoice's base TTS, so there is nothing analogous to
# BASE_TTS/BASE_TTS_COMMIT to pin here.
MODEL_ID = "chatterbox"
# Pinned chatterbox-tts PyPI package version.
MODEL_VERSION = "0.1.7"
# chatterbox-tts ships from PyPI, not a pinned git checkout (the
# upstream resemble-ai/chatterbox repo was archived Aug 2026: the MIT
# code + weights remain usable, but there is no maintenance path). The
# "code commit" field is repurposed to carry the pinned wheel's
# SHA-256 instead of a git commit -- verified 2026-12-21 from the
# PyPI JSON API (https://pypi.org/pypi/chatterbox-tts/0.1.7/json),
# filename chatterbox_tts-0.1.7-py3-none-any.whl.
MODEL_CODE_COMMIT = "83782500e3ad4e7c919132e9d7eb8755f29f57c5bde5ec48c655ca23a4eb113c"
MODEL_CODE_PACKAGE = "chatterbox-tts"
MODEL_CODE_SOURCE_URL = "https://github.com/resemble-ai/chatterbox"
# Every Chatterbox output is watermarked by the resemble-perth library
# (Resemble's "Perth" imperceptible watermark) -- disclosed here, never
# stripped. MIT license, verified from the installed package's
# dist-info Classifier (resemble-perth 1.0.1, 2026-12-21).
WATERMARK_LIBRARY = "resemble-perth"
WATERMARK_LIBRARY_VERSION = "1.0.1"
WATERMARK_LIBRARY_LICENSE = "MIT"

# Pinned Hugging Face revision of the Chatterbox weights
# (ResembleAI/chatterbox), verified 2026-12-21 -- the exact revision
# the Dec 20 bake-off downloaded and Jason's Dec 21 listen approved
# (results/claude/pr872-engine-bakeoff-dec20.md,
# results/claude/pr872-chatterbox-adoption-dec21.md in forge-ai-drop).
CHATTERBOX_WEIGHTS_SOURCE_URL = "https://huggingface.co/ResembleAI/chatterbox"
CHATTERBOX_HF_REVISION = "5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18"
# Per-file manifest of the five staged weight files, each with its
# full SHA-256 (verified 2026-12-21 by hashing the files downloaded at
# the pinned HF revision above; the HF blob identifiers for these
# files are themselves the SHA-256, confirmed to match byte-for-byte).
# validate_weights_receipt hashes the installed files against this
# manifest before any enrollment or generation: a changed, replaced,
# or incomplete tree fails closed instead of running while result.json
# asserts the pinned hash. ``conds.pt`` is Chatterbox's own built-in
# (non-Tyler) voice conditioning -- staged and hash-verified for
# completeness of the installed tree, even though production
# generation always overrides it with Tyler's own enrolled
# conditionals (see ``enroll_presenter``).
CHATTERBOX_WEIGHTS_FILES = {
    "ve.safetensors":
        "f0921cab452fa278bc25cd23ffd59d36f816d7dc5181dd1bef9751a7fb61f63c",
    "t3_cfg.safetensors":
        "914cb1696f47527fe8852ca8f1fe1fa63cb34f76f9c715e84e067b744dd0da81",
    "s3gen.safetensors":
        "2b78103c654207393955e4900aac14a12de8ef25f4b09424f1ef91941f161d4e",
    "tokenizer.json":
        "d71e3a44eabb1784df9a68e9f95b251ecbf1a7af6a9f50835856b2ca9d8c14a5",
    "conds.pt":
        "6552d70568833628ba019c6b03459e77fe71ca197d5c560cef9411bee9d87f4e",
}
# Aggregate weights hash: SHA-256 of the compact JSON of
# ``sorted(CHATTERBOX_WEIGHTS_FILES.items())`` -- the deterministic
# combination of the five per-file hashes above. Used ONLY as the
# expected value the setup receipt must carry (see
# validate_weights_receipt): a job must never claim this hash for
# bytes that were not verified. Until a validated receipt exists, no
# enrollment or generation runs at all.
WEIGHTS_SHA256_PINNED = "55b54a9891f43ba1dec9de304df0dd2446494836c4e658635b1208fd79f3de90"

DEFAULT_CHATTERBOX_WEIGHTS_DIR = r"C:\forge-bridge\narration\chatterbox-weights"
DEFAULT_RECEIPT_PATH = r"C:\forge-bridge\narration\receipt.json"
DEFAULT_FFMPEG_DIR = r"C:\forge-bridge\tools\ffmpeg\bin"

# Chatterbox generation parameters, matching the Dec 20 bake-off's
# approved Chatterbox take exactly (tools/pr872-bakeoff/run_chatterbox.py
# in forge-ai-drop) -- the values Jason's Dec 21 listen verdict passed.
CHATTERBOX_EXAGGERATION = 0.5
CHATTERBOX_CFG_WEIGHT = 0.5

POLL_SECONDS = 5
RESOURCE_POLL_SECONDS = 0.5


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[narration] {ts} {msg}", flush=True)


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def default_narration_root() -> Path:
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "FORGE Capture" / "narration"
    return Path.home() / ".local" / "share" / "forge-capture" / "narration"


def load_json(path: Path):
    # utf-8-sig: the setup receipt is written by PowerShell Out-File
    # -Encoding utf8, which emits a UTF-8 BOM; plain utf-8 rejects it
    # ("Unexpected UTF-8 BOM") and the first real enrollment failed
    # on exactly that (fix round 6 live-proof find). utf-8-sig strips
    # a BOM when present and reads a BOM-free file identically.
    with open(path, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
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


def _fsync_dir(path: Path) -> None:
    """Best-effort directory fsync (no-op where unsupported, e.g.
    Windows — atomic replace + NTFS journaling carry durability)."""
    try:
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def append_audit(root: Path, event: dict) -> None:
    """Append one JSON line to audit/audit-log.jsonl (append-only).

    Delegates to the shared managed-output store's coordinated writer:
    every audit append goes through the registry lock, so concurrent
    processes cannot interleave bytes. Same signature and same line
    format as before (``at`` + event fields).
    """
    store.append_audit_event(root, event)


def weights_receipt_path(receipt_path: str | None = None) -> Path | None:
    """Receipt file carrying a Chatterbox weights hash, else None.

    Candidate order: the explicit path first, then the default setup
    receipt. A file only counts when it parses and carries a non-empty
    ``chatterbox_weights_sha256`` value.
    """
    candidates = []
    if receipt_path:
        candidates.append(Path(receipt_path))
    candidates.append(Path(DEFAULT_RECEIPT_PATH))
    for path in candidates:
        try:
            if path.is_file():
                value = load_json(path).get("chatterbox_weights_sha256")
                if isinstance(value, str) and value and value != "null":
                    return path
        except Exception:
            pass  # unreadable receipt: weights_sha256() logs it once
    return None


def weights_sha256(receipt_path: str | None = None) -> str:
    """Weights hash from the setup receipt, else the pinned value.

    This is only an IDENTIFIER for the job binding (the canonical job
    id derives from it) — it is NOT evidence the installed bytes are
    the pinned weights. The trusted value is the one
    validate_weights_receipt returns after checking the receipt and
    the installed files; callers must validate before any enrollment
    or generation. Until then the pinned value is returned so the
    binding check can still name a tampered script precisely.
    """
    path = weights_receipt_path(receipt_path)
    if path is None:
        return WEIGHTS_SHA256_PINNED
    try:
        value = load_json(path).get("chatterbox_weights_sha256")
        if isinstance(value, str) and value and value != "null":
            return value.lower()
    except Exception as exc:  # receipt unreadable: pinned value, flagged
        log(f"WARNING: could not read receipt {path}: {exc}")
    return WEIGHTS_SHA256_PINNED


def _same_dir(a, b) -> bool:
    """True when two directory paths name the same directory.

    Normalized (case-insensitive on Windows, where setup writes the
    receipt) so a receipt bound to ``C:\\...\\chatterbox-weights``
    matches the same directory resolved with different casing or
    separators.
    """
    return os.path.normcase(os.path.normpath(str(a))) == os.path.normcase(
        os.path.normpath(str(b)))


def _chatterbox_receipt_key(rel: str) -> str:
    """Receipt field holding the recorded hash of one Chatterbox weight
    file (``ve.safetensors`` -> ``chatterbox_ve_safetensors_sha256``)."""
    return "chatterbox_" + rel.replace(".", "_") + "_sha256"


def validate_weights_receipt(receipt_path: str | None,
                             weights_dir) -> str:
    """Validate the setup receipt and the installed Chatterbox weight
    tree.

    Before any enrollment or generation, require ALL of:
    (a) a setup receipt exists — the explicit ``--receipt-path`` when
        given, else the default setup receipt (``receipt.json``). A
        missing receipt fails: the pinned hash is expected metadata,
        not evidence of the bytes actually installed.
    (b) the receipt parses as JSON and carries
        ``chatterbox_weights_sha256`` as a 64-character lowercase hex
        digest exactly equal to ``WEIGHTS_SHA256_PINNED``.
    (c) the receipt is bound to the resolved weights directory: it
        must carry ``chatterbox_weights_dir`` naming the directory the
        weight files were installed to, equal to ``weights_dir``
        (normalized). A receipt for another directory fails.
    (d) the receipt carries ``chatterbox_hf_revision`` exactly equal
        to ``CHATTERBOX_HF_REVISION``.
    (e) every file in the pinned per-file manifest
        (``CHATTERBOX_WEIGHTS_FILES``) has a recorded per-file hash in
        the receipt matching the pin, exists under ``weights_dir``,
        and hashes to its pinned value — an incomplete, replaced, or
        changed tree fails.

    Returns the validated hash (== ``WEIGHTS_SHA256_PINNED``).
    Raises RuntimeError with a specific reason on any failure — the
    caller fails the job closed with that reason.
    """
    # (a) Resolve the receipt file. An explicit path is authoritative:
    # it does not fall back to the default.
    if receipt_path:
        path = Path(receipt_path)
        if not path.is_file():
            raise RuntimeError(
                f"no setup receipt at {receipt_path}: run "
                "tools/narration/setup-chatterbox-venv.ps1 and pass its receipt.json")
    else:
        path = Path(DEFAULT_RECEIPT_PATH)
        if not path.is_file():
            raise RuntimeError(
                "no setup receipt found (looked for "
                f"{DEFAULT_RECEIPT_PATH}): run "
                "tools/narration/setup-chatterbox-venv.ps1 first — the "
                "pinned weights hash alone is not proof the weight files "
                "are installed")
    try:
        receipt = load_json(path)
    except Exception as exc:
        raise RuntimeError(f"malformed setup receipt {path}: {exc}")
    if not isinstance(receipt, dict):
        raise RuntimeError(f"malformed setup receipt {path}: not a JSON object")
    # (b) The receipt hash must be exactly the pinned digest.
    value = receipt.get("chatterbox_weights_sha256")
    if not isinstance(value, str) or len(value) != 64 or \
            any(c not in "0123456789abcdef" for c in value):
        raise RuntimeError(
            f"setup receipt {path} has no valid chatterbox_weights_sha256 "
            "(must be a 64-character lowercase hex digest)")
    if value != WEIGHTS_SHA256_PINNED:
        raise RuntimeError(
            f"setup receipt {path} chatterbox_weights_sha256 does not "
            "match the pinned weights hash "
            f"({value[:16]}... != {WEIGHTS_SHA256_PINNED[:16]}...)")
    # (c) The receipt must be bound to the resolved directory.
    bound = receipt.get("chatterbox_weights_dir")
    if not isinstance(bound, str) or not bound:
        raise RuntimeError(
            f"setup receipt {path} does not record chatterbox_weights_dir: "
            "re-run tools/narration/setup-chatterbox-venv.ps1 to write a bound receipt")
    if not _same_dir(bound, weights_dir):
        raise RuntimeError(
            f"setup receipt {path} is bound to chatterbox_weights_dir {bound!r} "
            f"but weights resolved to {weights_dir!r}: refusing "
            "to use an unrelated weights tree")
    # (d) The receipt must carry the pinned HF revision.
    rev = receipt.get("chatterbox_hf_revision")
    if not isinstance(rev, str) or rev != CHATTERBOX_HF_REVISION:
        raise RuntimeError(
            f"setup receipt {path} does not carry the pinned Chatterbox "
            f"HF revision {CHATTERBOX_HF_REVISION} (has {rev!r}): re-run setup")
    # (e) Every pinned file must have a matching recorded hash in the
    # receipt AND exist under the resolved directory AND hash to its
    # pinned value.
    for rel, expected in sorted(CHATTERBOX_WEIGHTS_FILES.items()):
        recorded = receipt.get(_chatterbox_receipt_key(rel))
        if recorded != expected:
            raise RuntimeError(
                f"setup receipt {path} does not record the pinned hash for "
                f"Chatterbox {rel} (has {recorded!r}): re-run setup")
        installed = Path(weights_dir) / rel
        if not installed.is_file():
            raise RuntimeError(
                f"weight file missing under {weights_dir}: {rel} "
                "(incomplete Chatterbox weights tree — re-run setup)")
        actual = sha256_file(installed)
        if actual != expected:
            raise RuntimeError(
                f"weight file changed under {weights_dir}: {rel} "
                f"(sha256 {actual[:16]}... != pinned {expected[:16]}...)")
    return value


def resolve_chatterbox_weights_dir(cli_dir: str | None) -> Path:
    """Resolve the Chatterbox weights dir.

    Env NARRATION_CHATTERBOX_WEIGHTS_DIR wins, then --chatterbox-weights-dir,
    then the default the setup script stages to.
    """
    env_dir = os.environ.get("NARRATION_CHATTERBOX_WEIGHTS_DIR")
    if env_dir:
        return Path(env_dir)
    if cli_dir:
        return Path(cli_dir)
    return Path(DEFAULT_CHATTERBOX_WEIGHTS_DIR)


def resolve_tool(name: str, ffmpeg_dir: str | None) -> str | None:
    """Locate ffmpeg/ffprobe: --ffmpeg-dir, then PATH, then the known
    iBUYPOWER install dir."""
    if ffmpeg_dir:
        cand = Path(ffmpeg_dir) / (name + ".exe" if os.name == "nt" else name)
        if cand.is_file():
            return str(cand)
    found = shutil.which(name)
    if found:
        return found
    cand = Path(DEFAULT_FFMPEG_DIR) / (name + ".exe" if os.name == "nt" else name)
    if cand.is_file():
        return str(cand)
    return None


def prepend_ffmpeg_to_path(ffmpeg_bin: str) -> None:
    """Put the resolved ffmpeg/ffprobe directory on PATH.

    The runner resolves ffmpeg by absolute path for its own calls
    (probing durations, the final render). Historical note (fix round
    6, under the retired OpenVoice V2 engine): OpenVoice's
    ``se_extractor`` and pydub's ``AudioSegment`` used to shell out to
    a bare ``ffmpeg`` on PATH during enrollment; Chatterbox's
    ``librosa.load`` reference-audio path does not. Kept defensively —
    harmless, and some lazily-imported dependency could still shell
    out to a bare ``ffmpeg``. Idempotent: the dir is prepended only
    when it is not already on PATH.
    """
    ffmpeg_dir = str(Path(ffmpeg_bin).parent)
    path = os.environ.get("PATH", "")
    parts = path.split(os.pathsep) if path else []
    if not any(os.path.normcase(p) == os.path.normcase(ffmpeg_dir)
               for p in parts):
        os.environ["PATH"] = ffmpeg_dir + os.pathsep + path
        log(f"ffmpeg dir added to PATH: {ffmpeg_dir}")


def ffmpeg_version(ffmpeg_bin: str) -> str:
    try:
        out = subprocess.run([ffmpeg_bin, "-version"], capture_output=True,
                             text=True, timeout=30)
        first = (out.stdout or "").splitlines()
        return first[0].strip() if first else "unknown"
    except Exception:
        return "unknown"


def probe_audio_duration_sec(ffprobe_bin: str, path: Path) -> float:
    """Audio duration in seconds via ffprobe (raises on failure)."""
    out = subprocess.run(
        [ffprobe_bin, "-v", "error", "-show_entries", "format=duration",
         "-of", "json", str(path)],
        capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        raise RuntimeError(f"ffprobe failed on {path}: {out.stderr.strip()[:300]}")
    duration = json.loads(out.stdout)["format"]["duration"]
    return float(duration)


def probe_has_audio_stream(ffprobe_bin: str, path: Path) -> bool:
    """True when the file has at least one audio stream."""
    out = subprocess.run(
        [ffprobe_bin, "-v", "error", "-select_streams", "a",
         "-show_entries", "stream=index", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, timeout=60)
    return out.returncode == 0 and bool((out.stdout or "").strip())


# --- Consent preflight ------------------------------------------------------

def check_consent(root: Path, presenter_id: str):
    """Preflight: read the presenter's consent receipt.

    Returns ``(ok, failure_reason_or_None, consent_dict_or_None)``.
    Failure reasons: ``consent_missing``, ``consent_revoked``,
    ``consent_hash_mismatch``. A queued job revoked before start MUST
    NOT run — the caller fails the job on any non-ok result.
    """
    presenter_dir = root / "presenters" / presenter_id
    consent_path = presenter_dir / "consent.json"
    if not consent_path.is_file():
        return False, "consent_missing", None
    try:
        consent = load_json(consent_path)
    except Exception:
        return False, "consent_missing", None
    if consent.get("status") != "active":
        return False, "consent_revoked", consent
    if "voice" not in (consent.get("scope") or []):
        return False, "consent_revoked", consent
    artifact_rel = consent.get("consent_artifact_path")
    expected = consent.get("artifact_sha256")
    if not artifact_rel or not expected:
        return False, "consent_hash_mismatch", consent
    artifact = Path(artifact_rel)
    if not artifact.is_absolute():
        artifact = presenter_dir / artifact_rel
    if not artifact.is_file():
        return False, "consent_hash_mismatch", consent
    if sha256_file(artifact) != expected:
        return False, "consent_hash_mismatch", consent
    return True, None, consent


# --- Resource monitoring ----------------------------------------------------

class ResourceMonitor:
    """Polls nvidia-smi for peak VRAM and tracks peak RSS of this process.

    Runs in a background thread during generation + render. nvidia-smi
    absent (or no GPU) -> peak VRAM stays None and gpu is "unknown";
    psutil absent -> RSS falls back to the ``resource`` module (POSIX)
    or stays None on Windows without psutil.
    """

    def __init__(self):
        self.peak_vram_mib = None
        self.peak_ram_mib = None
        self.gpu = "unknown"
        self._stop = threading.Event()
        self._thread = None
        self._psutil = None
        try:
            import psutil  # lazy: optional dependency
            self._psutil = psutil
        except Exception:
            self._psutil = None
        try:
            out = subprocess.run(
                ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                capture_output=True, text=True, timeout=15)
            name = (out.stdout or "").strip().splitlines()
            if name:
                self.gpu = name[0].strip()
        except Exception:
            self.gpu = "unknown"

    def _poll_once(self):
        try:
            out = subprocess.run(
                ["nvidia-smi", "--query-gpu=memory.used",
                 "--format=csv,noheader,nounits"],
                capture_output=True, text=True, timeout=15)
            for line in (out.stdout or "").splitlines():
                try:
                    used = int(line.strip())
                except ValueError:
                    continue
                if self.peak_vram_mib is None or used > self.peak_vram_mib:
                    self.peak_vram_mib = used
        except Exception:
            pass
        try:
            if self._psutil is not None:
                rss = self._psutil.Process(os.getpid()).memory_info().rss // (1024 * 1024)
            else:
                import resource  # POSIX only; ImportError on Windows
                rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024
            if self.peak_ram_mib is None or rss > self.peak_ram_mib:
                self.peak_ram_mib = rss
        except Exception:
            pass

    def _loop(self):
        while not self._stop.wait(RESOURCE_POLL_SECONDS):
            self._poll_once()

    def __enter__(self):
        self._poll_once()
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._poll_once()


# --- Enrollment (lazy heavy imports) ----------------------------------------

# Presenter-dir records that are never derived voice assets, however a
# (possibly crafted or legacy) enrollment declares them: the consent
# receipt/artifact and the revocation transaction's own state survive
# migration and revocation. Mirrored by the Rust revocation plan check.
_PROTECTED_PRESENTER_FILES = frozenset({
    "consent.json",
    "enrollment.json",
    "enrollment.json.tmp",
    "revocation-pending.json",
    ".narration-lock",
})


def _contained_artifact_rel(value, what: str) -> str:
    """Normalize a declared derived-asset path to a contained
    presenter-dir relative path, or raise. Absolute paths, drive
    prefixes, ``..``/empty components, and protected record names are
    refused — migration must never delete (or lose track of) a file
    outside the presenter dir, and must never treat the consent or
    revocation records as derived assets."""
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError(f"{what} is not a contained relative path: {value!r}")
    normalized = value.replace("\\", "/")
    parts = normalized.split("/")
    if normalized.startswith("/") or (
            len(parts[0]) == 2 and parts[0][1] == ":"):
        raise RuntimeError(f"{what} escapes the presenter directory: {value!r}")
    # ":" anywhere is a drive/ADS alias on Windows; a trailing dot or
    # space is stripped by Windows, so "consent.json." names
    # consent.json there. Refuse both shapes on every platform.
    if any(part in ("", ".", "..") or ":" in part
           or part != part.rstrip(". ") for part in parts):
        raise RuntimeError(f"{what} escapes the presenter directory: {value!r}")
    rel = "/".join(parts)
    # Case-insensitive: on the Windows target CONSENT.JSON is the
    # same file as consent.json, so an exact case-sensitive check
    # would bless deleting the protected record under its alias.
    folded = rel.casefold()
    if folded in {name.casefold() for name in _PROTECTED_PRESENTER_FILES} or (
            len(parts) == 1 and folded.startswith("revocation-")
            and folded.endswith(".json")):
        raise RuntimeError(
            f"{what} names a protected presenter record, not a derived "
            f"asset: {value!r}")
    return rel


def _protected_artifacts(consent) -> frozenset:
    """The consent artifact's contained relative path, when it has
    one — protected from derived-asset deletion like consent.json.
    Callers compare casefolded, so a case alias of it is refused
    too; the original spelling is kept for identity checks."""
    protected = set()
    if isinstance(consent, dict):
        try:
            protected.add(_contained_artifact_rel(
                consent.get("consent_artifact_path"),
                "consent_artifact_path"))
        except RuntimeError:
            pass  # absolute/outside artifact: not in the presenter dir
    return frozenset(protected)


def _is_link_alias(path: Path) -> bool:
    """Symlink or Windows junction/reparse alias at this component."""
    if path.is_symlink():
        return True
    is_junction = getattr(os.path, "isjunction", None)
    return bool(is_junction and is_junction(path))


def _validate_artifact_target(presenter_dir: Path, rel: str,
                              protected: frozenset = frozenset()) -> Path:
    """Prove a contained relative asset is a plain regular file (or
    absent) whose deletion deletes the actual derived bytes.

    Alias shapes fail closed (#946 fix-forward): any symlink/junction
    component — leaf or parent — is refused, because unlinking a
    leaf link leaves the target bytes behind while claiming
    deletion, and a parent alias can resolve onto a protected record
    (alias/consent.json) while passing a containment check. A
    hardlinked file (nlink > 1) is refused for the same reason: the
    bytes survive under the other name. The resolved identity is
    also checked against every protected record (samefile +
    casefolded canonical path), catching case/parent aliases the
    lexical checks cannot see. Refusal retains the durable
    inventory/pending evidence instead of declaring absence."""
    target = presenter_dir.joinpath(*rel.split("/"))
    cursor = presenter_dir
    for part in rel.split("/"):
        cursor = cursor / part
        if os.path.lexists(cursor) and _is_link_alias(cursor):
            raise RuntimeError(
                f"derived asset {rel} is a symlink/junction alias, not "
                f"a deletable derived file; refusing to claim deletion "
                f"of bytes an alias unlink would leave behind")
    if not os.path.lexists(target):
        return target
    if target.is_dir():
        raise RuntimeError(
            f"derived asset {rel} is a directory, not a deletable file")
    resolved = target.resolve()
    presenter_resolved = presenter_dir.resolve()
    if resolved != presenter_resolved and \
            presenter_resolved not in resolved.parents:
        raise RuntimeError(
            f"derived asset {rel} resolves outside the presenter directory")
    if target.stat().st_nlink > 1:
        raise RuntimeError(
            f"derived asset {rel} is a hardlink alias (multiple names "
            f"for the same bytes); refusing to claim deletion while "
            f"another name keeps the bytes alive")
    if target.stat().st_nlink == 0:
        raise RuntimeError(
            f"derived asset {rel} has an unprovable link count; "
            f"refusing to claim deletion of bytes that may survive "
            f"under another name")
    protected_rels = set(_PROTECTED_PRESENTER_FILES) | set(protected)
    for protected_rel in protected_rels:
        protected_path = presenter_dir.joinpath(
            *protected_rel.split("/"))
        if not os.path.lexists(protected_path):
            continue
        try:
            same = os.path.samefile(target, protected_path)
        except OSError as exc:
            # Identity uncertainty against a protected record fails
            # closed (#959 fix-forward): assuming distinct could
            # delete the protected bytes under an alias.
            raise RuntimeError(
                f"cannot prove derived asset {rel} is distinct from "
                f"protected presenter record {protected_rel}: {exc}"
            ) from exc
        if same or str(resolved).casefold() == \
                str(protected_path.resolve()).casefold():
            raise RuntimeError(
                f"derived asset {rel} resolves to protected presenter "
                f"record {protected_rel}, not a deletable derived asset")
    return target


def _artifact_identity(path: Path):
    """Verified filesystem identity of an inventoried asset.

    Returns ``None`` for proven absence, a ``(st_dev, st_ino)``
    tuple for a present file with a proven identity, or ``False``
    for a present file whose identity cannot be proven (no inode /
    file index). Two names with the same proven identity are the
    same bytes (a case alias on a case-insensitive volume); two
    names that merely casefold alike are NOT thereby the same file
    — on a case-sensitive filesystem ``legacy/extra.bin`` and
    ``legacy/EXTRA.bin`` are distinct objects (#959 fix-forward).
    A stat failure other than absence raises: identity/absence
    uncertainty must fail closed, never collapse evidence."""
    try:
        st = os.stat(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise RuntimeError(
            f"cannot prove file identity for {path}: {exc}") from exc
    if not st.st_ino:
        return False
    return (st.st_dev, st.st_ino)


def _inventory_already_covers(entries, rel: str, identity) -> bool:
    """Is ``rel`` already covered by inventory ``entries`` (a list
    of ``(name, identity)`` pairs)? Only an exact same name or a
    VERIFIED same filesystem identity collapses (#959 fix-forward).
    A case-variant name with a proven distinct identity — or a
    proven-absent name beside a present case variant — is a
    distinct entry whose evidence is retained. A case-variant pair
    where both files are present but either identity is unprovable
    raises: collapsing could drop the only durable record of
    distinct derived bytes, and treating it as superseded could
    delete the current asset under its alias."""
    for name, existing_identity in entries:
        if name == rel:
            return True
        if identity is not None and identity is not False and \
                existing_identity == identity:
            return True
        if rel.casefold() == name.casefold() and \
                identity is not None and existing_identity is not None and \
                (identity is False or existing_identity is False):
            raise RuntimeError(
                f"cannot prove whether derived asset {rel} is the same "
                f"file as inventoried {name} (filesystem identity "
                f"unprovable); refusing to collapse or supersede "
                f"either entry and lose track of derived bytes")
    return False


def _delete_revocable_artifact(presenter_dir: Path, rel: str,
                               protected: frozenset = frozenset()) -> None:
    """Delete one inventoried derived asset and verify absence. A
    missing file counts as confirmed-absent (a crash between deletion
    and inventory trim must not wedge recovery)."""
    target = _validate_artifact_target(presenter_dir, rel, protected)
    try:
        target.unlink(missing_ok=True)
    except OSError as exc:
        raise RuntimeError(
            f"cannot delete derived asset {rel}: {exc}") from exc
    if os.path.lexists(target):
        raise RuntimeError(f"derived asset {rel} still exists after deletion")


def _collect_revocable_inventory(presenter_dir: Path, existing,
                                 current_reference: str,
                                 protected: frozenset):
    """Build the revocable-artifact inventory for an enrollment commit.

    Returns ``(inventory, superseded)``: ``inventory`` is the durable
    ``revocable_artifacts`` list to write into enrollment.json BEFORE
    anything is deleted (current reference clip + conditionals.pt,
    then every legacy/superseded asset), and ``superseded`` is the
    subset to delete once that commit is durable. Sources: the prior
    record's own inventory, its declared speaker-embedding and
    reference-clip paths, the conventional legacy embedding name when
    present (pre-fix migration orphan), and stale enrollment staging
    files (any staging seen under the presenter lock is from a dead
    holder — live staging is created and replaced under the lock).
    Every candidate is containment/protected validated here, before
    any mutation, so an escaping declaration fails the migration with
    the old record intact instead of orphaning the asset. Dedupe is
    by exact name or verified filesystem identity only, never by
    casefold alone (#959 fix-forward)."""
    current = [_contained_artifact_rel(current_reference, "reference_clip_path"),
               store.ENROLLMENT_ARTIFACT_NAME]
    protected_folded = {name.casefold() for name in protected}
    for rel in current:
        if rel.casefold() in protected_folded:
            raise RuntimeError(
                f"derived asset {rel} is the consent artifact; refusing "
                f"to enroll over it")
        # Current assets are inventoried too: an alias here (symlink
        # conditionals.pt) would orphan its target bytes at replace
        # time and at revocation, so refuse before any mutation.
        _validate_artifact_target(presenter_dir, rel, protected)
    candidates = []
    if isinstance(existing, dict):
        prior = existing.get("revocable_artifacts")
        if prior is not None:
            if not isinstance(prior, list):
                raise RuntimeError(
                    "enrollment revocable_artifacts is not a list; "
                    "refusing to migrate and lose track of derived assets")
            candidates.extend(
                (entry, "revocable_artifacts entry") for entry in prior)
        for field in ("speaker_embedding_path", "reference_clip_path"):
            if existing.get(field) is not None:
                candidates.append((existing[field], field))
    if os.path.lexists(presenter_dir / store.LEGACY_ENROLLMENT_ARTIFACT_NAME):
        candidates.append((store.LEGACY_ENROLLMENT_ARTIFACT_NAME,
                           "legacy enrollment artifact"))
    # Identity dedupe (#959 fix-forward): only an exact name or a
    # verified same filesystem identity collapses. REFERENCE.WAV
    # collapses into the current reference.wav only when both names
    # are proven to be the same file (case-insensitive volume), so
    # it is never superseded/deleted under its alias; a distinct
    # REFERENCE.WAV file, and distinct case-variant legacy files
    # (legacy/extra.bin vs legacy/EXTRA.bin), keep distinct
    # inventory entries so re-enrollment cannot lose the only
    # durable record of their bytes. Uncertain identity for a
    # present case-variant pair raises before any mutation, with
    # the prior record (and its inventory evidence) intact.
    entries = []
    for rel in current:
        identity = _artifact_identity(
            presenter_dir.joinpath(*rel.split("/")))
        if not _inventory_already_covers(entries, rel, identity):
            entries.append((rel, identity))
    current_entries = list(entries)
    for value, what in candidates:
        rel = _contained_artifact_rel(value, what)
        if rel.casefold() in protected_folded:
            raise RuntimeError(
                f"{what} names the consent artifact, not a derived "
                f"asset: {value!r}")
        _validate_artifact_target(presenter_dir, rel, protected)
        identity = _artifact_identity(
            presenter_dir.joinpath(*rel.split("/")))
        if not _inventory_already_covers(entries, rel, identity):
            entries.append((rel, identity))
    inventory = [rel for rel, _identity in entries]
    # Superseded is everything inventoried that is not a current
    # asset by exact name or verified identity. (A same-identity
    # alias of a current asset was already collapsed above, so it
    # can never land here and be deleted after commit.)
    superseded = [
        rel for rel, identity in entries
        if not _inventory_already_covers(current_entries, rel, identity)]
    if presenter_dir.is_dir():
        for entry in sorted(presenter_dir.iterdir()):
            if entry.name.startswith(store.CONDITIONALS_STAGING_PREFIX):
                _validate_artifact_target(presenter_dir, entry.name,
                                          protected)
                if entry.name not in superseded:
                    superseded.append(entry.name)
    return inventory, superseded


def _cleanup_superseded_artifacts(presenter_dir: Path, superseded,
                                  protected: frozenset = frozenset()) -> None:
    """Delete superseded derived assets after the inventory commit.
    Any failure raises with the inventory still durable in
    enrollment.json, so a retry (reuse path) or revocation finishes
    the deletion — the asset is never silently orphaned."""
    failures = []
    for rel in superseded:
        try:
            _delete_revocable_artifact(presenter_dir, rel, protected)
        except RuntimeError as exc:
            failures.append(str(exc))
    if failures:
        raise RuntimeError(
            "legacy derived-asset cleanup incomplete (inventory retained "
            "in enrollment.json for retry/revocation): "
            + "; ".join(failures))


def enroll_presenter(root: Path, presenter_id: str, weights_dir: Path,
                     receipt_path: str | None = None) -> dict:
    """Zero-shot enrollment for a presenter. Returns the VoiceEnrollment dict.

    Loads Chatterbox from the validated local weight files, derives the
    presenter's voice conditioning (T3 speaker embedding + prompt
    tokens, S3Gen reference dict) from the presenter's reference.wav
    via ``prepare_conditionals``, and saves it to
    ``conditionals.pt``. Writes ``enrollment.json`` (status "active").
    Never trains anything -- the reference clip is re-embedded, not
    fine-tuned on. Raises on any failure; the caller fails the job.
    """
    # Weights provenance (fix round 2, moved-head P1): enrollment must
    # not use an unverified weights tree. Validates the setup receipt
    # (hash + directory binding) and the installed files against the
    # pinned per-file manifest — before the reuse path too, since a
    # reused enrollment still leads to generation with these weights.
    # Raises before any model work.
    validate_weights_receipt(receipt_path, weights_dir)

    import torch  # lazy: model stack only on the iBUYPOWER
    from chatterbox.tts import ChatterboxTTS

    presenter_dir = root / "presenters" / presenter_id
    enrollment_path = presenter_dir / "enrollment.json"
    if enrollment_path.is_file():
        existing = load_json(enrollment_path)
        # Reuse ONLY under the shared enrollment-artifact identity
        # contract (#872 fix-forward): active Chatterbox enrollment
        # declaring exactly the contained conditionals.pt, present
        # with a recorded digest matching its bytes — proven by the
        # same capture_authorization dispatch will use. A legacy /
        # wrong-engine / mismatched / digest-less record is NOT
        # treated as active: it falls through to a fresh enrollment
        # below (the re-enroll disposition), which re-derives the
        # conditionals from reference.wav under the consent gate.
        reusable = False
        if existing.get("status") == "active":
            try:
                store.capture_authorization(root, presenter_id)
                reusable = True
            except store.RegistryError as exc:
                log(f"enrollment for {presenter_id} does not satisfy "
                    f"the artifact identity contract ({exc}); "
                    f"re-enrolling")
        if reusable:
            log(f"enrollment already active for {presenter_id}; reusing stored conditionals")
            # Refresh last_used_at under the lock with a consent
            # re-check: a revocation that landed since this job's
            # start preflight must not have its revoked enrollment
            # overwritten with an active one.
            with presenter_lock(root, presenter_id):
                consent_ok, reason, _c = check_consent(root, presenter_id)
                if not consent_ok:
                    raise RuntimeError(
                        f"consent preflight failed for enrollment: {reason}")
                # Re-read under the lock: the inventory must reflect
                # the record as committed, not the pre-lock snapshot.
                existing = load_json(enrollment_path)
                if existing.get("status") != "active":
                    raise RuntimeError(
                        "enrollment is no longer active; re-enroll under "
                        "a current consent receipt")
                # Heal any superseded derived assets the inventory
                # still names — including a legacy embedding orphaned
                # by a pre-fix migration (#902) — before reuse. The
                # current reference clip is whatever this record
                # declares; only extras are superseded.
                reference_rel = existing.get("reference_clip_path") \
                    or "reference.wav"
                inventory, superseded = _collect_revocable_inventory(
                    presenter_dir, existing, reference_rel,
                    _protected_artifacts(_c))
                _cleanup_superseded_artifacts(presenter_dir, superseded,
                                              _protected_artifacts(_c))
                existing["revocable_artifacts"] = [
                    rel for rel in inventory if rel not in superseded]
                existing["last_used_at"] = utc_now()
                write_json(enrollment_path, existing)
            return existing

    reference_wav = presenter_dir / "reference.wav"
    if not reference_wav.is_file():
        raise RuntimeError(f"reference.wav missing for presenter {presenter_id}")
    ref_sha = sha256_file(reference_wav)
    consent_ok, reason, consent = check_consent(root, presenter_id)
    if not consent_ok:
        raise RuntimeError(f"consent preflight failed for enrollment: {reason}")

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    log(f"enrolling {presenter_id} on device {device} (zero-shot, no training)")
    model = ChatterboxTTS.from_local(str(weights_dir), device=device)
    model.prepare_conditionals(str(reference_wav), exaggeration=CHATTERBOX_EXAGGERATION)
    enrollment = {
        "version": 1,
        "presenter_id": presenter_id,
        "consent_receipt_version": consent.get("version", 1),
        "consent_artifact_sha256": consent.get("artifact_sha256"),
        "model_id": MODEL_ID,
        "model_version": MODEL_VERSION,
        "model_code_commit": MODEL_CODE_COMMIT,
        "weights_sha256": weights_sha256(receipt_path),
        "reference_audio_sha256": ref_sha,
        "preprocessing_version": "chatterbox-prepare-conditionals-v1",
        "speaker_embedding_path": "conditionals.pt",
        "reference_clip_path": "reference.wav",
        "created_at": utc_now(),
        "last_used_at": utc_now(),
        "status": "active",
    }
    # Write the derived assets under the lock with a consent re-check:
    # the conditioning extraction above runs unlocked (seconds of model
    # work); a revocation that landed meanwhile must not be followed
    # by a fresh active enrollment pointing at assets it deleted.
    # Re-enrollment after revocation requires a NEW consent receipt;
    # restoring old conditionals is prohibited by the scope brief.
    with presenter_lock(root, presenter_id):
        consent_ok, reason, _c = check_consent(root, presenter_id)
        if not consent_ok:
            raise RuntimeError(
                f"consent preflight failed for enrollment: {reason}")
        # Legacy migration inventory (#902 fix-forward), built from
        # the record as committed NOW (re-read under the lock — it
        # may have changed during model work) and validated before
        # any mutation: an escaping/protected legacy declaration
        # fails here with the old enrollment intact, so revocation
        # still names the asset instead of the migration orphaning it.
        prior = load_json(enrollment_path) \
            if enrollment_path.is_file() else None
        inventory, superseded = _collect_revocable_inventory(
            presenter_dir, prior, "reference.wav",
            _protected_artifacts(_c))
        # Save the new conditionals to scoped staging inside the
        # presenter dir, then atomically replace conditionals.pt: a
        # crash mid-save leaves either the old artifact or a staging
        # file revocation scans for — never a torn conditionals.pt
        # under the final name, and never OS-temp voice bytes.
        staging = presenter_dir / (
            f"{store.CONDITIONALS_STAGING_PREFIX}{os.getpid()}-"
            f"{uuid.uuid4().hex}.pt")
        try:
            model.conds.save(staging)
            with open(staging, "r+b") as f:
                try:
                    os.fsync(f.fileno())
                except OSError:
                    pass
            # Record the artifact identity in the enrollment itself:
            # the digest of the exact bytes just saved, under the
            # same lock. capture_authorization refuses any enrollment
            # whose recorded digest is missing or no longer matches
            # the file, so a swapped conditionals.pt can never be
            # attested as enrolled.
            enrollment["speaker_embedding_sha256"] = sha256_file(staging)
            os.replace(staging, presenter_dir / "conditionals.pt")
            _fsync_dir(presenter_dir)
        except BaseException:
            staging.unlink(missing_ok=True)
            raise
        # Commit point: the new enrollment, carrying the FULL
        # revocable inventory (current + legacy/superseded), is
        # durable BEFORE any legacy asset is deleted. A crash after
        # this write leaves revocation able to name every derived
        # asset; a crash before it leaves the old record naming them.
        enrollment["revocable_artifacts"] = inventory
        write_json(enrollment_path, enrollment)
        # Migration cleanup: delete the superseded legacy embedding
        # (and any other inventoried extras / stale staging). Failure
        # raises with the inventory retained — the reuse path retries
        # cleanup, and revocation deletes from the inventory either
        # way. Only then trim the inventory to the current assets.
        _cleanup_superseded_artifacts(presenter_dir, superseded,
                                      _protected_artifacts(_c))
        enrollment["revocable_artifacts"] = [
            rel for rel in inventory if rel not in superseded]
        write_json(enrollment_path, enrollment)
    append_audit(root, {"event": "enrolled", "presenter_id": presenter_id,
                        "job_id": None})
    log(f"enrollment active for {presenter_id}")
    return enrollment


def load_target_conditionals(root: Path, presenter_id: str, device: str,
                             authorization: dict):
    """Load exactly the digest-verified enrollment artifact bytes.

    `authorization` is the dispatch snapshot capture_authorization
    bound before model work. Under the presenter lock (the existing
    authorization fence — revocation/re-enrollment serialize against
    it) the live identity is re-verified against that snapshot, the
    contained conditionals.pt bytes are read ONCE and their digest
    checked against the snapshot, and inference loads a private copy
    of those verified bytes. A declared/consumed mismatch, a swapped
    or deleted artifact between binding and load, or a missing
    snapshot refuses here — the model never consumes bytes the
    receipt did not attest, whatever happens to the presenter dir
    after the copy is made.

    The private copy is scoped staging INSIDE the presenter dir
    (#902 fix-forward), created under the lock — never OS temp. A
    loader killed mid-load abandons a file revocation's staging scan
    names and deletes; ordinary completion/exception unlinks it."""
    from chatterbox.tts import Conditionals

    if not isinstance(authorization, dict) or \
            not authorization.get("speaker_embedding_sha256"):
        raise RuntimeError(
            "enrollment_artifact_digest_missing: synthesis requires "
            "an authorization snapshot binding the conditionals.pt "
            "digest — re-enroll the presenter and re-capture")
    presenter_dir = root / "presenters" / presenter_id
    with presenter_lock(root, presenter_id):
        store.verify_authorization(root, presenter_id, authorization)
        data = (presenter_dir / store.ENROLLMENT_ARTIFACT_NAME).read_bytes()
        if sha256_bytes(data) != authorization["speaker_embedding_sha256"]:
            raise RuntimeError(
                "enrollment_artifact_digest_mismatch: conditionals.pt "
                "changed between authorization binding and load — "
                "refusing to synthesize")
        # Create the scoped staging copy while still under the lock:
        # revocation (which needs the lock) therefore either runs
        # before this file exists — and verify_authorization above
        # would have refused — or after, when its staging scan finds
        # and deletes the file even if this process dies in load.
        staging = presenter_dir / (
            f"{store.CONDITIONALS_LOAD_STAGING_PREFIX}{os.getpid()}-"
            f"{uuid.uuid4().hex}.pt")
        with open(staging, "xb") as f:
            f.write(data)
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
    try:
        return Conditionals.load(staging, map_location=device)
    finally:
        staging.unlink(missing_ok=True)


# --- Result helpers ---------------------------------------------------------

def make_result(job_id, status, failure_reason=None, segments=None,
                render=None, resources=None, consent_receipt_version=1,
                weights=None):
    result = {
        "version": 1,
        "job_id": job_id,
        "status": status,
        "failure_reason": failure_reason,
        "segments": segments if segments is not None else [],
        "render": render,
        "resources": resources or {"peak_vram_mib": None, "peak_ram_mib": None,
                                   "gpu": "unknown"},
        "outbound_requests": [],
        "model": {
            "model_id": MODEL_ID,
            "model_version": MODEL_VERSION,
            # Chatterbox ships from PyPI, not a pinned git checkout --
            # this carries the pinned wheel's SHA-256 instead of a git
            # commit (see MODEL_CODE_COMMIT's definition above).
            "code_commit": MODEL_CODE_COMMIT,
            "weights_sha256": weights or WEIGHTS_SHA256_PINNED,
            # Chatterbox is single-stage (T3 + S3Gen): there is no
            # separate base TTS the way MeloTTS was OpenVoice's.
            # Fields kept for schema stability (Rust/UI depend on the
            # field names), carrying no base-TTS identity.
            "base_tts": "none",
            "base_tts_commit": "",
            "watermark_library": WATERMARK_LIBRARY,
            "watermark_library_version": WATERMARK_LIBRARY_VERSION,
        },
        "consent_receipt_version": consent_receipt_version,
        "completed_at": utc_now(),
    }
    return result


def fail_job(root: Path, job_dir: Path, job_id: str, reason: str,
             consent_receipt_version=1, weights=None) -> dict:
    """Write result.json {status: failed}, .failed marker, audit event."""
    log(f"job {job_id} FAILED: {reason}")
    result = make_result(job_id, "failed", failure_reason=str(reason)[:500],
                         consent_receipt_version=consent_receipt_version,
                         weights=weights)
    errors = validate_result_dict(result)
    if errors:
        log(f"WARNING: failed result failed validation: {errors}")
    write_json(job_dir / "result.json", result)
    proc = marker_path(job_dir, "processing")
    if proc.exists():
        proc.unlink()
    marker_path(job_dir, "failed").touch(exist_ok=True)
    append_audit(root, {"event": "job_failed", "job_id": job_id,
                        "failure_reason": str(reason)[:500]})
    return result


# --- Job processing ---------------------------------------------------------

def find_queued_job(root: Path):
    """First jobs/<job_id> dir with a .queued marker, skipping .done dirs.

    Idempotency (gate 9): a dir that already has .done is never re-run;
    it is logged and skipped.
    """
    jobs_dir = root / "jobs"
    if not jobs_dir.is_dir():
        return None
    for job_dir in sorted(jobs_dir.iterdir()):
        if not job_dir.is_dir():
            continue
        status = resolve_marker(job_dir)
        if status == "done":
            log(f"skipping already-completed job {job_dir.name} (.done present)")
            continue
        if status == "queued" and (job_dir / "job.json").is_file():
            return job_dir
    return None


def process_job(root: Path, job_dir: Path, weights_dir: Path,
                ffmpeg_bin: str, ffprobe_bin: str,
                receipt_path: str | None = None) -> int:
    """Process one claimed job. Returns 0 on success, 2 on failure."""
    job_id = job_dir.name
    manifest = load_json(job_dir / "job.json")
    if manifest.get("job_id") and manifest["job_id"] != job_id:
        return _fail(root, job_dir, job_id,
                     f"job.json job_id {manifest['job_id']!r} does not match directory {job_id!r}")
    presenter_id = manifest["presenter_id"]
    consent_version = manifest.get("consent_receipt_version", 1)
    weights = weights_sha256(receipt_path)
    weights_from_receipt = weights_receipt_path(receipt_path) is not None
    if not weights_from_receipt:
        # The pinned value is only the binding identifier here; the
        # receipt validation below fails the job closed before any
        # enrollment or generation when no receipt exists.
        log("no setup receipt found yet (weights validation follows)")

    log(f"job {job_id} started (presenter {presenter_id})")
    append_audit(root, {"event": "job_started", "job_id": job_id,
                        "presenter_id": presenter_id})

    # --- Preflight (before ANY model work; re-checked at job start) ------
    consent_ok, reason, _consent = check_consent(root, presenter_id)
    if not consent_ok:
        return _fail(root, job_dir, job_id, reason,
                     consent_receipt_version=consent_version, weights=weights)

    # --- Weights provenance (fix round 2, moved-head P1) ------------------
    # Before any script work, enrollment, or generation: the setup
    # receipt must exist, carry the pinned hash, be bound to the
    # resolved checkpoint directory, and the installed files must hash
    # to the pinned per-file manifest. The pinned hash alone is not
    # evidence of the bytes installed. A failure here fails the job
    # closed with the weights reason (never silently renders with an
    # unverified tree while result.json asserts the pinned hash).
    try:
        weights = validate_weights_receipt(receipt_path, weights_dir)
    except RuntimeError as exc:
        return _fail(root, job_dir, job_id, str(exc),
                     consent_receipt_version=consent_version, weights=weights)

    try:
        script = load_json(job_dir / "script.json")
        script_errors = validate_script_dict(script)
        if script_errors:
            return _fail(root, job_dir, job_id,
                         "invalid script: " + "; ".join(script_errors),
                         consent_receipt_version=consent_version, weights=weights)
        if script.get("job_id") != job_id:
            return _fail(root, job_dir, job_id,
                         "script.json job_id does not match job directory",
                         consent_receipt_version=consent_version, weights=weights)

        # Job binding (P1-1): recompute the canonical empty-job_id
        # script hash and the canonical job id BEFORE capture checks,
        # enrollment, or any model work — a script edited after job
        # creation must fail closed here, never render.
        # Boundary note: the job-id recomputation uses the runner's
        # resolved weights hash (setup receipt when present, else the
        # pinned code value). Both are the same hash by construction
        # -- the receipt carries the deterministic zip hash the code
        # pins -- so no mismatch can arise from the receipt appearing
        # later. The failure reason names the weights source, so the
        # cause is visible instead of looking like a tampered script.
        # Do not work around it by falling back to another weights value.
        binding_errors = verify_job_binding(manifest, script, job_id, weights)
        if binding_errors:
            weights_source = (
                "setup receipt (receipt.json)"
                if weights_from_receipt
                else "pinned in code (no receipt.json yet)")
            return _fail(root, job_dir, job_id,
                         "job binding verification failed "
                         f"(weights_sha256 from {weights_source}): "
                         + "; ".join(binding_errors),
                         consent_receipt_version=consent_version, weights=weights)
        verified_script_sha256 = canonical_script_sha256(script)

        capture_path = Path(manifest["capture_path"])
        if not capture_path.is_file():
            return _fail(root, job_dir, job_id,
                         f"capture file not found: {capture_path}",
                         consent_receipt_version=consent_version, weights=weights)
        if sha256_file(capture_path) != manifest.get("capture_sha256"):
            return _fail(root, job_dir, job_id,
                         "capture_sha256 mismatch: capture file changed since manifest",
                         consent_receipt_version=consent_version, weights=weights)
        # Defense in depth: the script was validated against the
        # duration CLAIMED at creation; check it against the capture's
        # REAL duration before generating anything. (Container rounding
        # gets a 0.5 s tolerance; anything further out fails loudly.)
        try:
            real_duration = probe_audio_duration_sec(ffprobe_bin, capture_path)
        except Exception as exc:
            return _fail(root, job_dir, job_id,
                         f"could not probe capture duration: {exc}",
                         consent_receipt_version=consent_version, weights=weights)
        overrun = [s for s in script["segments"]
                   if float(s["capture_end_sec"]) > real_duration + 0.5]
        if overrun:
            return _fail(root, job_dir, job_id,
                         "script extends past the capture: step "
                         f"{overrun[0]['step_id']} ends at "
                         f"{overrun[0]['capture_end_sec']}s but the capture "
                         f"is {real_duration:.2f}s",
                         consent_receipt_version=consent_version, weights=weights)

        # --- Enrollment (lazy heavy imports inside) ---------------------
        # Weights are only required from here on: preflight and script
        # validation above run (and can fail the job) without them, so a
        # revoked job fails as consent_revoked even on a box mid-setup.
        if not (weights_dir / "t3_cfg.safetensors").is_file():
            return _fail(root, job_dir, job_id,
                         f"Chatterbox weights not installed under "
                         f"{weights_dir} (env setup unfinished)",
                         consent_receipt_version=consent_version, weights=weights)
        enrollment = enroll_presenter(root, presenter_id, weights_dir,
                                      receipt_path)
        # enroll_presenter sets last_used_at when it writes
        # enrollment.json (under the presenter lock, with a consent
        # re-check) — no second write here: a revocation that landed
        # after enrollment must not have its revoked enrollment
        # overwritten with an active one.
        # Dispatch authorization snapshot (shared managed-output store):
        # the exact consent/enrollment/embedding/model identity in
        # force BEFORE any model work. Publication re-checks these SAME
        # identities — a revoke/regrant or enrollment replacement
        # during generation invalidates the work instead of publishing
        # it under a changed identity.
        try:
            dispatch_authorization = store.capture_authorization(
                root, presenter_id)
        except store.RegistryError as exc:
            return _fail(root, job_dir, job_id,
                         f"authorization capture failed: {exc}",
                         consent_receipt_version=consent_version, weights=weights)

        # Write-ahead boundary (FR1): every derivative the job
        # produces is rendered into a PRIVATE staging area
        # (job_dir/.staging) and the managed-output intent is persisted
        # BEFORE any final becomes visible at the job's public paths.
        # A crash after render leaves the staged render as evidence
        # and no visible final; publication moves the staged files to
        # their destinations inside the store transaction.
        staging_dir = job_dir / ".staging"
        staging_dir.mkdir(parents=True, exist_ok=True)
        with ResourceMonitor() as monitor:
            segment_results, segment_wavs = _generate_segments(
                root, staging_dir, script, presenter_id, weights_dir,
                ffprobe_bin, authorization=dispatch_authorization)
            captions_path = staging_dir / "captions.vtt"
            captions_path.write_text(build_vtt(script["segments"]),
                                     encoding="utf-8")
            render, render_manifest = _render(
                root, staging_dir, manifest, script, capture_path, segment_wavs,
                captions_path, ffmpeg_bin, ffprobe_bin, weights,
                verified_script_sha256, job_id=job_id)

        resources = {"peak_vram_mib": monitor.peak_vram_mib,
                     "peak_ram_mib": monitor.peak_ram_mib,
                     "gpu": monitor.gpu}
        # Completion publication (fix round 2): the consent re-check
        # AND the publication (result.json + managed-output record +
        # .done) are ONE critical section under the per-presenter
        # lock, serialized against job creation and revocation. A
        # revocation that closed the gate first makes this check fail;
        # a completion that publishes first is in the revocation's
        # post-gate inventory. The .done marker is never written on
        # the failure path below.
        with presenter_lock(root, presenter_id):
            consent_ok, consent_reason, _ = check_consent(root, presenter_id)
            if not consent_ok:
                # The render lives only in private staging (never a
                # visible final); drop the staging area and fail the
                # job closed. Nothing was published.
                shutil.rmtree(staging_dir, ignore_errors=True)
                return _fail(root, job_dir, job_id,
                             f"consent_revoked at completion ({consent_reason})",
                             consent_receipt_version=consent_version, weights=weights)
            # Exact-identity re-check: the SAME consent/enrollment/
            # embedding/model identities captured at dispatch must still
            # hold. A revoke/regrant or enrollment replacement during
            # generation fails the job closed, like the consent check.
            try:
                store.verify_authorization(
                    root, presenter_id, dispatch_authorization)
            except store.RegistryError as exc:
                shutil.rmtree(staging_dir, ignore_errors=True)
                return _fail(root, job_dir, job_id,
                             f"authorization changed during generation: {exc}",
                             consent_receipt_version=consent_version, weights=weights)
            result = make_result(job_id, "done", segments=segment_results,
                                 render=render, resources=resources,
                                 consent_receipt_version=consent_version,
                                 weights=weights)
            errors = validate_result_dict(result)
            if errors:
                shutil.rmtree(staging_dir, ignore_errors=True)
                return _fail(root, job_dir, job_id,
                             "result validation failed: " + "; ".join(errors),
                             consent_receipt_version=consent_version, weights=weights)
            # Shared managed-output publication transaction
            # (PREPARED -> FILES_PUBLISHED -> REGISTERED -> AUDITED ->
            # COMMITTED, under presenter lock then registry lock).
            # A failure here leaves the intent at its last durable state
            # for recovery; the stale finals are deleted and the job
            # fails closed, like the consent path.
            try:
                store.publish_job_output(
                    root, job_dir=job_dir, job_id=job_id,
                    presenter_id=presenter_id, result=result, render=render,
                    authorization=dispatch_authorization,
                    staged_dir=staging_dir)
            except store.RegistryError as exc:
                # The publication may have failed AFTER the intent (or
                # the row, or the commit) became durable. Destroying
                # the finals or overwriting the done result then would
                # destroy recovery's evidence and could leave an active
                # row with a failed job. When a durable intent exists,
                # preserve everything and return 2 — startup recovery
                # reconciles the intent. Only when no durable intent
                # exists is ordinary failure cleanup safe. The state is
                # typed: "present" OR "unknown" (lock unavailable or a
                # malformed intent file) both preserve — an unproven
                # absence never authorizes cleanup.
                intent_state = store.durable_intent_state(
                    root, kind="job", row_id=job_id)
                if intent_state != "absent":
                    log(f"job {job_id} publication failed with durable "
                        f"intent state {intent_state} ({exc}) — preserving "
                        "state for recovery")
                    return 2
                shutil.rmtree(staging_dir, ignore_errors=True)
                return _fail(root, job_dir, job_id,
                             f"managed-output publication failed: {exc}",
                             consent_receipt_version=consent_version, weights=weights)
            log(f"job {job_id} done: {render['output_file']} "
                f"({render['output_bytes']} bytes)")
            return 0
    except Exception as exc:
        return _fail(root, job_dir, job_id, str(exc),
                     consent_receipt_version=consent_version, weights=weights)


def _fail(root, job_dir, job_id, reason, consent_receipt_version=1,
          weights=None) -> int:
    fail_job(root, job_dir, job_id, reason,
             consent_receipt_version=consent_receipt_version, weights=weights)
    return 2


def _generate_segments(root, job_dir, script, presenter_id, weights_dir,
                       ffprobe_bin, authorization=None):
    """Chatterbox generation per segment. Returns
    (segment result dicts, [(wav_path, start_sec), ...])."""
    # Force offline model loading: Chatterbox loads from the validated
    # local weight files via from_local (never from_pretrained, which
    # would call hf_hub_download). HF_HUB_OFFLINE=1 is defense in
    # depth -- any lazily-imported dependency that still consults the
    # Hugging Face cache must never download at job time.
    os.environ["HF_HUB_OFFLINE"] = "1"
    import torch  # lazy
    import torchaudio  # lazy
    from chatterbox.tts import ChatterboxTTS

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    segments_dir = job_dir / "segments"
    segments_dir.mkdir(parents=True, exist_ok=True)

    model = ChatterboxTTS.from_local(str(weights_dir), device=device)
    model.conds = load_target_conditionals(
        root, presenter_id, device, authorization)

    segment_results = []
    segment_wavs = []
    for seg in script["segments"]:
        step_id = seg["step_id"]
        out_wav = segments_dir / f"{step_id}.wav"
        gen_start = time.monotonic()
        wav = model.generate(seg["text"], exaggeration=CHATTERBOX_EXAGGERATION,
                             cfg_weight=CHATTERBOX_CFG_WEIGHT)
        torchaudio.save(str(out_wav), wav, model.sr)
        gen_sec = time.monotonic() - gen_start
        audio_sec = probe_audio_duration_sec(ffprobe_bin, out_wav) \
            if ffprobe_bin else None
        if audio_sec is None or audio_sec <= 0:
            raise RuntimeError(f"could not measure duration of {out_wav}")
        rtf = gen_sec / audio_sec
        segment_results.append({
            "step_id": step_id,
            "audio_file": f"segments/{step_id}.wav",
            "audio_sha256": sha256_file(out_wav),
            "duration_sec": round(audio_sec, 3),
            "real_time_factor": round(rtf, 3),
        })
        segment_wavs.append((out_wav, float(seg["capture_start_sec"])))
        log(f"segment {step_id}: {audio_sec:.2f}s audio in {gen_sec:.2f}s "
            f"(RTF {rtf:.2f})")
    return segment_results, segment_wavs


def _publish_synthesis_output(root: Path, presenter_id: str, attempt_id: str,
                              partial_wav: Path, final_wav: Path,
                              ffprobe_bin: str, *, project_id: str,
                              step_id: str, authorization: dict
                              ) -> tuple[bool, str | None, str | None, float | None]:
    """Fix round 7 (integrated review, P1 publication authority): the PPTX
    take is now published through the SHARED durable publication store
    (``managed_output_store.publish_output(kind="pptx", ...)``, merged
    #873). The local ``upsert_pptx_managed_output`` that rewrote
    ``managed-outputs.json`` directly, the local conflict check, and the
    bare ``os.replace`` that exposed the final WAV before any registry
    write are all gone -- this function no longer touches the registry
    file itself at all.

    Contract, in the store's own terms:
    - The caller holds the presenter lock; ``publish_output`` takes the
      shared registry lock (legal order presenter -> registry), so this
      publication serializes against every other managed-output writer,
      not just other PPTX attempts.
    - ``authorization`` is the EXACT snapshot ``capture_authorization``
      took at dispatch (before any model work, in ``synthesize_text``);
      the store re-verifies it -- consent receipt version/artifact/scope,
      enrollment, model id/version/code commit, weights, reference
      audio, preprocessing, speaker embedding -- under the registry
      guard, so a revocation, re-grant, or model-identity change that
      lands mid-synthesis invalidates the work at publish time. The
      project fence is re-checked under the same guard.
    - The final WAV's destination is the store-owned
      ``PptxVideos/<project_id>/takes/<step_id>/<attempt_id>.wav`` -- the
      take now lives in the project tree the store owns, not in the
      ``pptx-narration-audio`` cache the store cannot own. The rename
      into that destination happens inside ``write_finals`` -- after the
      durable PREPARED intent is persisted and under the registry lock --
      so a crash after the rename leaves an unresolved intent recovery
      owns (commit when the bytes + row agree, abort + delete when the
      publication provably never completed), never a visible
      unregistered output.
    - The committed marker is the store's COMMITTED intent state: no
      consumer may treat the WAV as published on file existence alone.
      The Rust side (``registry_confirms_publication``) requires the
      registry row AND the intent in state COMMITTED AND live bytes
      matching the row -- the same gate the store's own ``check_access``
      enforces. There is deliberately no separate marker file to
      disagree with the intent: a crash between the audit step and the
      COMMITTED flip is finished idempotently by recovery, which a
      sidecar-owned marker file could not be.
    - Every store failure maps to the documented never-raises failure
      tuple ``(False, "publish_failed: ...", None, None)``. On refusal
      the registry has no row for this attempt and the final path is
      untouched: only this attempt's own private partial is deleted,
      and ``final_wav`` is never deleted -- after an intent exists it
      belongs to recovery, before one exists it belongs to whoever
      published it. The exact-replay case (same attempt, same bytes,
      same authorization, already COMMITTED) returns success without
      touching the finals.

    Returns ``(published, failure_reason, audio_sha256, duration_sec)``.
    Never raises.
    """
    if not presenter_id_valid(presenter_id):
        partial_wav.unlink(missing_ok=True)
        return False, "invalid_presenter_id", None, None
    with presenter_lock(root, presenter_id):
        consent_ok, reason, _c = check_consent(root, presenter_id)
        if not consent_ok:
            partial_wav.unlink(missing_ok=True)
            return False, f"consent_revoked_at_publish:{reason}", None, None
        enrollment_path = root / "presenters" / presenter_id / "enrollment.json"
        enrollment_at_publish = None
        if enrollment_path.is_file():
            try:
                enrollment_at_publish = load_json(enrollment_path)
            except Exception:
                enrollment_at_publish = None
        if not enrollment_at_publish or enrollment_at_publish.get("status") != "active":
            partial_wav.unlink(missing_ok=True)
            return False, "enrollment_not_active_at_publish", None, None
        if not partial_wav.is_file():
            return False, "synthesis_output_missing", None, None
        duration_sec = probe_audio_duration_sec(ffprobe_bin, partial_wav) \
            if ffprobe_bin else None
        if duration_sec is None or duration_sec <= 0:
            partial_wav.unlink(missing_ok=True)
            return False, f"could not measure duration of {partial_wav}", None, None
        # The store destination is derived from the attempt identity, not
        # from whatever path string the caller handed in: the final WAV
        # must be exactly the store-owned path for this (project, step,
        # attempt), or the store's destination verification would fail
        # AFTER the rename -- leaving a stray file at a path recovery
        # does not own. Refuse up front instead.
        destination = (f"PptxVideos/{project_id}/takes/{step_id}/"
                       f"{attempt_id}.wav")
        if (final_wav.name != f"{attempt_id}.wav"
                or final_wav.parent.name != step_id
                or final_wav.parent.parent.name != "takes"
                or final_wav.parent.parent.parent.name != project_id):
            partial_wav.unlink(missing_ok=True)
            return False, "final_wav_does_not_match_store_destination", None, None
        try:
            audio_sha256 = sha256_file(partial_wav)
            content_bytes = partial_wav.stat().st_size
        except OSError:
            partial_wav.unlink(missing_ok=True)
            return False, "synthesis_output_missing", None, None

        def write_finals():
            # Runs under the registry lock, after the durable PREPARED
            # intent exists. A final already sitting at the destination
            # is a conflict, not something to overwrite: raise, and the
            # intent stays PREPARED for recovery (which quarantines it
            # against the committed take that owns those bytes rather
            # than deleting either).
            if final_wav.is_file():
                raise store.RegistryError(
                    "final_already_published: a final take already sits "
                    f"at {final_wav}")
            try:
                os.replace(partial_wav, final_wav)
            except OSError as exc:
                raise store.RegistryError(
                    f"could not move staged take to {final_wav}: {exc}")

        def mark_committed():
            # No separate marker file: the store's COMMITTED intent state
            # IS the committed marker (see the docstring). Nothing to
            # flip here -- the store transitions the intent to COMMITTED
            # immediately after this callback returns.
            return None

        try:
            store.publish_output(
                root, kind="pptx", row_id=attempt_id,
                presenter_id=presenter_id,
                project_id=project_id, step_id=step_id,
                destination=destination,
                content_sha256=audio_sha256,
                content_bytes=content_bytes,
                authorization=authorization,
                write_finals=write_finals,
                mark_committed=mark_committed,
                audit_event={"event": "pptx_step_synthesized",
                             "presenter_id": presenter_id,
                             "attempt_id": attempt_id,
                             "audio_sha256": audio_sha256,
                             "duration_sec": round(duration_sec, 3)})
        except store.RegistryError as exc:
            # Never raises: every store refusal -- fence, authorization
            # mismatch/unavailable, conflict, finals failure, registry
            # HOLD -- maps to the failure tuple. The registry has no row
            # for this attempt and the final path is untouched (see the
            # docstring); only this attempt's own private partial is
            # cleaned up. The partial may already be gone (moved by a
            # write_finals that ran before a later store step failed) --
            # missing_ok covers that, and any file at the destination
            # belongs to the unresolved intent recovery owns.
            partial_wav.unlink(missing_ok=True)
            return False, f"publish_failed: {exc}", None, None
        # Success -- including an exact replay, where publish_output
        # returned the existing row without moving anything. A replay
        # leaves this attempt's redundant partial behind (its bytes are
        # already the published take); remove it.
        partial_wav.unlink(missing_ok=True)
        return True, None, audio_sha256, round(duration_sec, 3)


def synthesize_text(root: Path, presenter_id: str, text: str, out_wav: Path,
                    weights_dir: Path, ffprobe_bin: str,
                    receipt_path: str | None = None,
                    attempt_id: str | None = None) -> dict:
    """Phase 3 Slice 3 (PPTX-to-video per-step narration): synthesize one
    ad-hoc text string in the presenter's cloned voice. There is no
    capture video for a PPTX step, so this writes to a private ``.partial``
    sibling of ``out_wav`` with no job-spool directory and no FFmpeg
    render -- the per-segment Chatterbox generation path is otherwise
    identical to ``_generate_segments``, and every preflight/model-
    provenance gate ``process_job`` enforces (consent, weights) runs
    here too, before any model work. Fix round 3 (P1.2 residual,
    closing an explicit prior blocker): requires
    an ALREADY-active enrollment and refuses (``not_enrolled``) rather
    than lazily enrolling on demand -- enrollment is a separate,
    deliberate, human-initiated action (``--enroll-only``), never a side
    effect of asking for synthesized text. The synthesized audio is
    published to ``out_wav`` only via ``_publish_synthesis_output``, which
    re-checks consent live under the presenter lock immediately before
    publication (fix round 2, P1 consent lifecycle) -- a mid-synthesis
    revocation discards the private take instead of publishing it. Never
    raises -- always returns a dict with ``status: "ok"`` or
    ``status: "failed"`` + ``failure_reason``, so the CLI entry point can
    print it as JSON unconditionally."""
    if not presenter_id_valid(presenter_id):
        return {"status": "failed", "failure_reason": "invalid_presenter_id"}
    consent_ok, reason, _consent = check_consent(root, presenter_id)
    if not consent_ok:
        return {"status": "failed", "failure_reason": reason}
    # Fix round 3, P1.2 residual (explicit prior blocker, now actually
    # closed): standalone text synthesis must NEVER have the side effect
    # of enrolling a new voice. Enrollment is a separate, deliberate,
    # human-initiated action (``--enroll-only``) with its own consent/
    # weights/model gates; a direct-text-synthesis caller that happens to
    # name a not-yet-enrolled presenter gets a clear refusal here, never
    # a surprise first-time enrollment as a side effect of asking for
    # audio. Checked AFTER consent (consent is the more fundamental gate
    # -- a missing consent record should surface as consent_missing, not
    # a confusing not_enrolled, when both are absent).
    enrollment_path = root / "presenters" / presenter_id / "enrollment.json"
    enrollment = None
    if enrollment_path.is_file():
        try:
            enrollment = load_json(enrollment_path)
        except Exception:
            enrollment = None
    if not enrollment or enrollment.get("status") != "active":
        return {"status": "failed", "failure_reason": "not_enrolled"}
    # Fix round 3, P1.1 residual: the standalone CLI path never validated
    # ``--attempt-id``/``--out-wav`` at all before this round -- a direct
    # (non-Rust-mediated) invocation could point ``out_wav`` anywhere and
    # overwrite an existing final take. Enforced here, inside
    # ``synthesize_text`` itself, so the defense applies regardless of
    # caller (CLI or any future in-process caller), not only when the
    # Rust layer happens to be the one invoking this.
    #
    # Fix round 4 (P1.1 residual): both of these were previously
    # CONDITIONAL on the value being present at all -- a missing
    # environment variable or a missing attempt_id bypassed the
    # boundary entirely rather than failing it. Every PPTX invocation
    # (Rust-mediated or standalone CLI) now requires both; there is no
    # longer a "manual debugging, no validation" mode for this entry
    # point.
    if not attempt_id or not attempt_id_valid(attempt_id):
        return {"status": "failed", "failure_reason": "invalid_attempt_id"}
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        return {"status": "failed", "failure_reason": "synthesis_takes_root_unavailable"}
    # Fix round 7 (integrated review, P1 publication authority): the
    # final WAV now lives in the project tree the shared store owns --
    # <LOCALAPPDATA>/FORGE Capture/PptxVideos/<project>/takes/<step>/
    # <attempt>.wav -- not in the pptx-narration-audio cache the store
    # cannot own (see `_publish_synthesis_output`). The containment +
    # shape checks below enforce exactly that tree.
    takes_root = Path(local_app_data) / "FORGE Capture" / "PptxVideos"
    contained_parent = resolve_contained_path(out_wav, takes_root)
    if contained_parent is None:
        return {"status": "failed",
                "failure_reason": "out_wav_escapes_pptx_takes_root"}
    if out_wav.name != f"{attempt_id}.wav":
        return {"status": "failed",
                "failure_reason": "out_wav_name_does_not_match_attempt_id"}
    # Fix round 4 (P1.1 residual): containment alone only proves out_wav is
    # SOMEWHERE under the takes root -- it says nothing about the SHAPE of
    # that location. Without this, a direct (non-Rust-mediated) CLI caller
    # could point --out-wav at an arbitrary in-root hierarchy (too shallow,
    # too deep, or with a non-identity-shaped segment), which the
    # containment check alone would happily accept. The Rust layer only
    # ever constructs `<takes_root>/<project_id>/takes/<step_id>/
    # <attempt_id>.wav` (see `resolve_attempt_wav_path`); require that
    # exact, fixed shape here too, so the standalone CLI path enforces
    # the same structural ownership boundary rather than trusting whatever
    # path string it is handed.
    try:
        # `contained_parent` is the resolved FULL FILE path (parent dir +
        # filename, see `resolve_contained_path`'s return value) -- drop
        # the filename itself before measuring the directory depth, or
        # every real, correctly-shaped call would be off by one component.
        rel_parts = contained_parent.parent.relative_to(takes_root.resolve()).parts
    except (OSError, ValueError):
        return {"status": "failed",
                "failure_reason": "out_wav_escapes_pptx_takes_root"}
    if len(rel_parts) != 3 or rel_parts[1] != "takes":
        return {"status": "failed",
                "failure_reason": "out_wav_hierarchy_shape_invalid"}
    project_id, _takes, step_id = rel_parts
    if not attempt_id_valid(project_id) or not attempt_id_valid(step_id):
        return {"status": "failed",
                "failure_reason": "out_wav_hierarchy_shape_invalid"}
    # Fix round 5, P1.1 residual #1: the two checks above only prove
    # project_id/step_id are syntactically VALID identity strings -- they
    # never proved either one is REAL. A direct (non-Rust-mediated) CLI
    # call pointing --out-wav at
    # "<cache>/made-up-project/made-up-step/<attempt>.wav" passed every
    # prior check in this function even though neither the project nor
    # the step exists. Mirror the Rust side's actual ownership proof here
    # (same on-disk project.json, same structural/membership rules -- see
    # narration_lib.verify_project_owns_step) rather than trusting path
    # shape as a stand-in for real membership.
    if not verify_project_owns_step(local_app_data, project_id, step_id):
        return {"status": "failed",
                "failure_reason": "out_wav_hierarchy_not_owned"}
    # No-clobber: an existing FINAL take at this exact path is never
    # silently overwritten, even by a caller that (incorrectly) reused an
    # attempt id -- the Rust layer already guarantees uniqueness via its
    # own generated ids, but the standalone CLI enforces this itself
    # rather than trusting that guarantee blindly.
    if out_wav.is_file():
        return {"status": "failed", "failure_reason": "out_wav_already_exists"}
    # Fix round 7 (integrated review, P1 publication authority):
    # capture/bind the exact authorization + model provenance at
    # dispatch, BEFORE any model work (and before the tmp/partial
    # reservation below) -- this snapshot is what
    # ``_publish_synthesis_output`` hands to the shared store, which
    # re-verifies it under the registry guard at publish time. A
    # snapshot that cannot be captured (consent artifact replaced,
    # enrollment/model identity changed or unreadable) refuses the
    # synthesis outright, never starts model work on an authorization
    # it cannot prove.
    try:
        authorization = store.capture_authorization(root, presenter_id)
    except store.RegistryError as exc:
        return {"status": "failed",
                "failure_reason": f"authorization_capture_failed: {exc}"}
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    # Private working area, keyed by attempt_id (fix round 4: attempt_id
    # is now always present, validated above -- no more "manual CLI run
    # with no attempt_id, fall back to the output stem" case, which gave
    # two callers that both omitted --attempt-id for the SAME out_wav a
    # shared, colliding tmp dir): a concurrent attempt for the SAME
    # step/out_wav never shares a tmp dir or partial file, so a
    # failed/cancelled attempt's cleanup can never touch a sibling
    # attempt's bytes (fix round 2, P1 ownership carried over from the
    # Rust side's unique attempt paths).
    #
    # Fix round 4 (P1.1 residual): this reservation is made as early as
    # possible -- right after the cheap no-clobber check and BEFORE the
    # weights-receipt preflight and the heavy torch/torchaudio/chatterbox
    # imports below -- so a concurrent duplicate attempt fails fast
    # rather than paying for preflight/imports first. Nothing between
    # here and the old location depended on this ordering.
    attempt_key = attempt_id
    tmp_dir = out_wav.parent / f".tmp-{attempt_key}"
    # Fix round 3, P1.2 residual: ``.partial.wav``, not a bare ``.partial``
    # extension, so any real converter that infers format from the file
    # extension (rather than content) still sees WAV, not an unrecognized
    # extension.
    partial_wav = out_wav.parent / f"{out_wav.name}.{attempt_key}.partial.wav"
    try:
        # Fix round 4 (P1.1 residual): `exist_ok=True` here could not
        # tell "this directory is ours from last time" apart from "a
        # SECOND concurrent caller just created this exact attempt_key's
        # tmp dir a moment ago" -- both looked like a no-op success. The
        # Rust layer already guarantees a fresh attempt_id per call, so
        # a genuine collision here always means two processes are
        # racing on the same attempt, never legitimate reentry. Fail
        # closed and distinguishably rather than silently sharing (and
        # later cross-cleaning) another attempt's private tmp dir.
        tmp_dir.mkdir(parents=False, exist_ok=False)
    except FileExistsError:
        return {"status": "failed", "failure_reason": "attempt_tmp_dir_already_exists"}
    # Consent was already re-checked above, before the enrollment gate.
    try:
        weights = validate_weights_receipt(receipt_path, weights_dir)
    except RuntimeError as exc:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return {"status": "failed", "failure_reason": str(exc)}
    # Enrollment itself was already validated as active, above, before any
    # of this preflight ran (fix round 3, P1.2: no lazy auto-enroll here).

    os.environ["HF_HUB_OFFLINE"] = "1"
    import torch  # lazy
    import torchaudio  # lazy
    from chatterbox.tts import ChatterboxTTS

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    try:
        model = ChatterboxTTS.from_local(str(weights_dir), device=device)
        model.conds = load_target_conditionals(
            root, presenter_id, device, authorization)

        gen_start = time.monotonic()
        wav = model.generate(text, exaggeration=CHATTERBOX_EXAGGERATION,
                             cfg_weight=CHATTERBOX_CFG_WEIGHT)
        # Written to the PRIVATE partial path -- never out_wav directly.
        # out_wav only exists once _publish_synthesis_output has
        # re-checked consent under the presenter lock and atomically
        # renamed this file into place.
        torchaudio.save(str(partial_wav), wav, model.sr)
        gen_sec = time.monotonic() - gen_start
    except Exception as exc:
        partial_wav.unlink(missing_ok=True)
        return {"status": "failed", "failure_reason": f"synthesis_failed: {exc}"}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    published, pub_reason, audio_sha256, duration_sec = _publish_synthesis_output(
        root, presenter_id, attempt_key, partial_wav, out_wav, ffprobe_bin,
        project_id=project_id, step_id=step_id, authorization=authorization)
    if not published:
        return {"status": "failed", "failure_reason": pub_reason}
    rtf = gen_sec / duration_sec
    result = {
        "status": "ok",
        "presenter_id": presenter_id,
        "attempt_id": attempt_id,
        "audio_file": str(out_wav),
        "audio_sha256": audio_sha256,
        "duration_sec": duration_sec,
        "real_time_factor": round(rtf, 3),
        "outbound_requests": [],
        "model": {
            "model_id": MODEL_ID,
            "weights_sha256": weights,
            "base_tts": "none",
            "watermark_library": WATERMARK_LIBRARY,
        },
    }
    return result




def _render(root, job_dir, manifest, script, capture_path, segment_wavs,
            captions_path, ffmpeg_bin, ffprobe_bin, weights,
            verified_script_sha256, job_id=None):
    """FFmpeg assembly + render manifest. Returns (render dict, manifest dict).

    ``verified_script_sha256`` is the recomputed canonical script hash
    that passed ``verify_job_binding`` in ``process_job`` — the render
    manifest records that verified value, never a copy of
    ``manifest.script_sha256``. ``job_id`` defaults to
    ``job_dir.name``; pass it explicitly when the render runs in a
    staging directory whose name is not the job id.
    """
    job_id = job_id or job_dir.name
    output_path = job_dir / "output.mp4"
    capture_has_audio = probe_has_audio_stream(ffprobe_bin, capture_path)
    log(f"capture has audio stream: {capture_has_audio}")
    cmd = build_ffmpeg_command(capture_path, segment_wavs, output_path,
                               capture_has_audio)
    render_start = time.monotonic()
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    render_sec = time.monotonic() - render_start
    if proc.returncode != 0:
        raise RuntimeError(
            f"ffmpeg render failed (exit {proc.returncode}): "
            f"{(proc.stderr or '').strip()[-500:]}")
    if not output_path.is_file():
        raise RuntimeError("ffmpeg exited 0 but output.mp4 was not created")
    output_sha = sha256_file(output_path)
    render = {
        "output_file": "output.mp4",
        "output_sha256": output_sha,
        "output_bytes": output_path.stat().st_size,
        "ffmpeg_version": ffmpeg_version(ffmpeg_bin),
        "ffmpeg_command": cmd,
        "captions_file": "captions.vtt",
        "render_sec": round(render_sec, 3),
    }
    render_manifest = {
        "version": 1,
        "job_id": job_id,
        "input_hashes": {
            "capture_sha256": manifest.get("capture_sha256"),
            "script_sha256": verified_script_sha256,
            "reference_audio_sha256": sha256_file(
                root / "presenters" / manifest["presenter_id"] / "reference.wav"),
        },
        "model_hashes": {
            "model_id": MODEL_ID,
            "code_commit": MODEL_CODE_COMMIT,
            "weights_sha256": weights,
        },
        "ffmpeg_version": render["ffmpeg_version"],
        "ffmpeg_command": cmd,
        "consent_receipt_version": manifest.get("consent_receipt_version", 1),
        "output_hash": output_sha,
        "caption_path": "captions.vtt",
        "acceptance_receipt": None,
    }
    write_json(job_dir / "render-manifest.json", render_manifest)
    log(f"render done in {render_sec:.1f}s: {output_sha[:16]}…")
    return render, render_manifest


# --- CLI --------------------------------------------------------------------

def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="FORGE Capture Phase 3 Slice A narration runner (Chatterbox, local-only)")
    parser.add_argument("--narration-root", default=None,
                        help="narration spool root (default: %%LOCALAPPDATA%%\\FORGE Capture\\narration)")
    parser.add_argument("--once", action="store_true",
                        help="process a single queued job then exit")
    parser.add_argument("--loop", action="store_true",
                        help="poll every 5 s for queued jobs, forever")
    parser.add_argument("--enroll-only", metavar="PRESENTER_ID", default=None,
                        help="standalone enrollment run for one presenter, then exit")
    parser.add_argument("--chatterbox-weights-dir", default=None,
                        help="Chatterbox weights dir (default: C:\\forge-bridge\\narration\\chatterbox-weights)")
    parser.add_argument("--ffmpeg-dir", default=None,
                        help="dir containing ffmpeg.exe/ffprobe.exe (default: PATH, then C:\\forge-bridge\\tools\\ffmpeg\\bin)")
    parser.add_argument("--receipt-path", default=None,
                        help="setup receipt JSON holding the weights SHA-256 (default: C:\\forge-bridge\\narration\\receipt.json)")
    parser.add_argument("--synthesize-text", action="store_true",
                        help="Phase 3 Slice 3: synthesize one ad-hoc text string for a PPTX "
                             "narration step (no job spool, no video render); requires "
                             "--presenter-id, --text, and --out-wav; prints a JSON result "
                             "line to stdout")
    parser.add_argument("--presenter-id", default=None,
                        help="presenter id for --synthesize-text")
    parser.add_argument("--text", default=None,
                        help="text to synthesize for --synthesize-text")
    parser.add_argument("--out-wav", default=None,
                        help="output WAV path for --synthesize-text")
    parser.add_argument("--attempt-id", default=None,
                        help="caller-assigned attempt id for --synthesize-text; "
                             "echoed back in the result and used as the "
                             "RESULT:: sentinel binding so the caller can "
                             "trust exactly one result frame per attempt")
    args = parser.parse_args(argv)

    root = Path(args.narration_root) if args.narration_root else default_narration_root()
    (root / "jobs").mkdir(parents=True, exist_ok=True)
    (root / "presenters").mkdir(parents=True, exist_ok=True)
    (root / "audit").mkdir(parents=True, exist_ok=True)
    weights_dir = resolve_chatterbox_weights_dir(args.chatterbox_weights_dir)
    log(f"narration root: {root}")
    log(f"chatterbox weights: {weights_dir}")
    checkpoints_ok = (weights_dir / "t3_cfg.safetensors").is_file()
    if not checkpoints_ok:
        log(f"WARNING: t3_cfg.safetensors not found under {weights_dir} "
            "(is the env setup finished? jobs will fail until it lands)")

    ffmpeg_bin = resolve_tool("ffmpeg", args.ffmpeg_dir)
    ffprobe_bin = resolve_tool("ffprobe", args.ffmpeg_dir)
    if not ffmpeg_bin or not ffprobe_bin:
        log("ERROR: ffmpeg/ffprobe not found (PATH or --ffmpeg-dir). "
            "Expected at C:\\forge-bridge\\tools\\ffmpeg\\bin")
        return 2
    log(f"ffmpeg: {ffmpeg_bin} ({ffmpeg_version(ffmpeg_bin)})")
    # Libraries driven by enrollment/generation (whisper, pydub) spawn
    # bare `ffmpeg` from PATH; the runner's own absolute path is not
    # enough (fix round 6 live-proof find: WinError 2 in enrollment).
    prepend_ffmpeg_to_path(ffmpeg_bin)

    if args.enroll_only:
        presenter_id = args.enroll_only
        if not checkpoints_ok:
            log(f"ERROR: cannot enroll {presenter_id}: t3_cfg.safetensors "
                f"missing under {weights_dir}")
            return 2
        consent_ok, reason, _c = check_consent(root, presenter_id)
        if not consent_ok:
            log(f"enrollment refused for {presenter_id}: {reason}")
            return 2
        try:
            enroll_presenter(root, presenter_id, weights_dir, args.receipt_path)
        except Exception as exc:
            log(f"enrollment failed for {presenter_id}: {exc}")
            return 2
        return 0

    if args.synthesize_text:
        if not args.presenter_id or args.text is None or not args.out_wav:
            parser.error("--synthesize-text requires --presenter-id, --text, and --out-wav")
        if not checkpoints_ok:
            print(json.dumps({"status": "failed", "failure_reason": "checkpoints_missing"}))
            return 2
        out_wav = Path(args.out_wav)
        # Fix round 3, P1.1 residual: no longer blindly creates the
        # parent directory for a raw, unvalidated path here -- the
        # containment/no-clobber checks and the actual directory
        # creation both now live inside `synthesize_text` itself, after
        # `out_wav`/`attempt_id` have been validated, so the CLI cannot
        # be tricked into creating directories anywhere a caller points.
        result = synthesize_text(root, args.presenter_id, args.text, out_wav,
                                 weights_dir, ffprobe_bin, args.receipt_path,
                                 args.attempt_id)
        # Result-protocol binding (fix round 2, P1 result protocol): when
        # the caller supplied --attempt-id, the trustworthy result line is
        # prefixed with it so the Rust side can require an EXACT
        # attempt-bound sentinel instead of trusting "the last parseable
        # JSON line" -- stray stdout noise from lazily-imported libraries
        # can never collide with this prefix by accident, and a second,
        # mismatched, or missing sentinel is a hard failure on the Rust
        # side, not silently accepted. No --attempt-id (manual/local CLI
        # debugging only) keeps the old plain-JSON-line behavior.
        if args.attempt_id:
            print(f"RESULT::{args.attempt_id}::{json.dumps(result)}")
        else:
            print(json.dumps(result))
        return 0 if result.get("status") == "ok" else 2

    if args.loop and args.once:
        log("ERROR: --loop and --once are mutually exclusive")
        return 2
    if not args.loop and not args.once:
        parser.error("one of --once, --loop, --enroll-only, or --synthesize-text is required")

    # Startup recovery (shared managed-output store): resolve any
    # publication intents left unresolved by a crash (finish, abort,
    # revoke, or quarantine) BEFORE claiming a job. An unresolved
    # intent left UNCERTAIN is reported and does not block the run —
    # the affected identity refuses publication until it is resolved.
    # A recovery that itself FAILS is fail-closed: the run stops with
    # exit code 2 before any job is claimed, never processes a job
    # against a broken inventory.
    try:
        recovery = store.recover_unresolved_intents(root)
        if any(recovery.values()):
            log(f"startup recovery: {recovery}")
    except Exception as exc:
        log(f"ERROR: startup recovery failed: {exc} "
            "(refusing to claim jobs against a broken inventory)")
        return 2

    if args.once:
        job_dir = find_queued_job(root)
        if job_dir is None:
            log("no queued job")
            return 1
        # Claim: atomic rename .queued -> .processing (same filesystem).
        try:
            os.replace(marker_path(job_dir, "queued"),
                       marker_path(job_dir, "processing"))
        except FileNotFoundError:
            log(f"job {job_dir.name} was claimed by another runner; skipping")
            return 1
        log(f"claimed job {job_dir.name}")
        return process_job(root, job_dir, weights_dir,
                           ffmpeg_bin, ffprobe_bin, args.receipt_path)

    # --loop
    log(f"looping: polling every {POLL_SECONDS}s (Ctrl+C to stop)")
    while True:
        try:
            job_dir = find_queued_job(root)
            if job_dir is not None:
                try:
                    os.replace(marker_path(job_dir, "queued"),
                               marker_path(job_dir, "processing"))
                except FileNotFoundError:
                    time.sleep(POLL_SECONDS)
                    continue
                log(f"claimed job {job_dir.name}")
                process_job(root, job_dir, weights_dir,
                            ffmpeg_bin, ffprobe_bin, args.receipt_path)
            time.sleep(POLL_SECONDS)
        except KeyboardInterrupt:
            log("loop stopped by user")
            return 0


if __name__ == "__main__":
    raise SystemExit(main())
