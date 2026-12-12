<#
.SYNOPSIS
  Native-Windows contention-test environment preflight (AGENT-PROPOSALS.md row 157,
  FORGE-P-20261207-CHATGPT-NATIVE-WINDOWS-CONTENTION-PREFLIGHT).

.DESCRIPTION
  Read-only, manually-invoked diagnostic. Characterizes the host before a native
  Windows contention/process-start evidence run (e.g. the owned_process_windows.rs
  W-suite, in particular real_process_simultaneous_reservation_has_exactly_one_winner)
  so that an uncharacterized host-security/startup condition is not mistaken for an
  application defect, and vice versa.

  HARD BOUNDARIES (binding): this script NEVER adds or removes a Defender/CFA
  exclusion, NEVER disables Defender/CFA, NEVER requests UAC elevation of itself,
  NEVER kills a process it did not itself start, NEVER modifies a tracked repo file,
  NEVER launches a caller-supplied or arbitrary executable, and NEVER claims the real
  contention/runtime gate passed. The only process this script ever starts is a
  trusted, absolute, resolved-and-verified system executable
  ($env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe) running a fixed,
  hardcoded no-op command -- never a caller-supplied path or argument. Every other
  check either reads existing state or exercises a synthetic artifact created and
  removed by this script. Missing privileges or unreadable security state is reported
  UNPROVED or BLOCKED -- it is never silently inferred as READY.

  IRREDUCIBLE LIMITATION (stated plainly, not implied away): every check here is a
  point-in-time or endpoint-only comparison. A transient condition that changes and
  then reverts between two checks (e.g. the repo worktree moving and moving back
  before the end-of-run re-check) is not detectable by this script and is NOT proven
  absent by a READY result. Likewise, helper-binary existence+hash evidence is NOT
  proof that the helper can be successfully launched on this host -- this script
  never launches a helper binary at all (see HelperBinaryPaths below).

.PARAMETER RepoRoot
  Path to the forge-capture-app checkout to bind identity against. Defaults to two
  directories up from this script (tools/windows-contention-preflight/.. /..). Must
  resolve to a real git working tree (verified via `git rev-parse --show-toplevel`)
  -- RepoRoot MAY legitimately be a subdirectory of that working tree (as
  forge-capture-app is, inside the marketplace409 monorepo); what is required is that
  it resolve to SOME canonical top-level, not that it equal RepoRoot. A path outside
  any git working tree is reported BLOCKED. The resolved top-level is reported in the
  identity receipt as evidence either way.

.PARAMETER ExpectedHead
  The exact, full 40-character commit SHA this run is expected to characterize.
  MANDATORY for the repo identity check to reach READY -- without it, or with
  anything other than a genuine 40-hex-character SHA (an abbreviated/short SHA is
  rejected, not guessed), that check reports UNPROVED. A worktree whose HEAD does not
  match this value, that is on a detached HEAD, whose current branch has no
  remote-tracking upstream, that does not resolve to a real git working tree, or
  whose `origin` remote is not the trusted marketplace409 remote this script hardcodes
  (see below -- NOT a caller-settable value) is reported BLOCKED, never READY.
  Matching the SHA alone is NEVER sufficient for a READY identity result. The full
  field set (head, branch, cleanliness, remote, top-level, upstream) is captured at
  BOTH the start and the end of the run and must be identical at both endpoints, and
  the worktree must be clean at BOTH endpoints, for the end-of-run stability check to
  reach READY -- see Get-RepoIdentityStabilityCheck.

.PARAMETER TrustedRemoteUrl (internal, not a CLI parameter)
  This script does not accept a caller-supplied expected remote URL -- that would be
  self-attestation, not a real identity check (a caller who controls both "what to
  expect" and "what we're running against" can always make the check pass). Instead
  the `origin` remote is compared against a hardcoded trusted marketplace409 remote
  constant ($script:TrustedMarketplace409RemoteUrl, defined below). Fixtures may
  override this per-function for isolated testing; the top-level CLI surface never
  exposes a flag to change it.

.PARAMETER TestedPaths
  Paths whose Defender-exclusion visibility, Controlled Folder Access exposure, and
  filesystem smoke probes should be evaluated. Defaults to $RepoRoot and a fresh
  synthetic subdirectory under $env:TEMP (deleted by this script when the run ends;
  a creation collision or cleanup failure is reported as its own check, never
  swallowed).

.PARAMETER HelperBinaryPaths
  Paths to the real W-suite helper binaries (e.g. the compiled test-support helper
  executables used by real_process_simultaneous_reservation_has_exactly_one_winner
  and its siblings). Optional -- when omitted or when a path does not exist, that
  helper's check is UNPROVED, never silently skipped as if it were READY. This script
  NEVER launches any helper binary (removed in fix round 4: a caller supplying both
  the allowlist and the arbitrary path being launched is self-approval, not a real
  safety contract) -- only existence and SHA-256 hash are collected, and the receipt
  explicitly states that this is not proof a real launch would succeed.

.OUTPUTS
  A PSCustomObject with .Checks (array of per-check result objects) and
  .OverallDisposition (one-line summary string). Always read-only; always exits 0
  unless the script itself hits an unexpected internal error (a bug in this script,
  not a statement about contention-test readiness). There is no file-output option --
  this script's job is to print/return a receipt, not to write to caller-chosen
  locations.
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path,
    [string]$ExpectedHead,
    [string[]]$TestedPaths,
    [string[]]$HelperBinaryPaths = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Under -Version Latest strict mode, reading $LASTEXITCODE before any native
# command has ever run in this process throws ("not been set") rather than
# returning $null. Define it defensively so every check below can read it
# safely regardless of whether a real native command has run yet.
if (-not (Test-Path variable:global:LASTEXITCODE)) { $global:LASTEXITCODE = $null }

# The marketplace409 remote this tool trusts for repo-identity verification.
# Deliberately NOT a caller-settable top-level parameter -- a real invocation
# of this script always checks against this constant, never a value the
# caller could self-attest. Fixtures override it via each function's own
# -TrustedRemoteUrl parameter for isolated testing.
$script:TrustedMarketplace409RemoteUrl = 'https://github.com/onyxgolden/marketplace409.git'

# True exclusive/atomic directory creation (fails if the directory already
# exists), via the Win32 CreateDirectory API directly. [System.IO.Directory]::
# CreateDirectory() is idempotent -- it succeeds silently on an existing
# directory -- so it can never prove exclusive ownership of a path; the
# Test-Path-then-CreateDirectory pattern used in earlier rounds also has a
# TOCTOU race between the check and the create. The raw Win32 call fails
# atomically (ERROR_ALREADY_EXISTS, 183) with no separate pre-check needed.
if (-not ('Row157.NativeDirectoryCreator' -as [type])) {
    Add-Type -Namespace Row157 -Name NativeDirectoryCreator -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern bool CreateDirectory(string lpPathName, System.IntPtr lpSecurityAttributes);
'@
}

function New-ExclusiveDirectory {
    <#
      Atomically creates $Path as a new directory, failing if it already
      exists -- never adopts a pre-existing directory. This is the primitive
      every "owned, exclusively-created artifact" check in this script relies
      on instead of the idempotent, race-prone Test-Path + CreateDirectory
      pattern.
    #>
    param([Parameter(Mandatory)][string]$Path)
    $ok = [Row157.NativeDirectoryCreator]::CreateDirectory($Path, [IntPtr]::Zero)
    if (-not $ok) {
        $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        if ($err -eq 183) {
            throw "Directory already exists -- exclusive creation refused, this script never adopts a pre-existing directory: '$Path'"
        }
        throw "Native CreateDirectory failed for '$Path' (Win32 error $err)"
    }
}

function New-CheckResult {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][ValidateSet('READY', 'UNPROVED', 'BLOCKED')][string]$Verdict,
        [string]$Detail = '',
        [string[]]$Commands = @(),
        [string[]]$Errors = @()
    )
    [PSCustomObject]@{
        Name     = $Name
        Verdict  = $Verdict
        Detail   = $Detail
        Commands = $Commands
        Errors   = $Errors
    }
}

function Normalize-RemoteUrlForCompare {
    <#
      Light normalization only -- trims whitespace, a trailing slash, and a
      trailing ".git" suffix (case-insensitive), then compares case-
      insensitively. Does not attempt full URL canonicalization (https vs.
      ssh forms of the same remote are intentionally NOT treated as
      equivalent -- the caller must supply the exact form `git remote
      get-url origin` returns on the trusted host).
    #>
    param([string]$Url)
    if ([string]::IsNullOrWhiteSpace($Url)) { return $Url }
    $u = $Url.Trim().TrimEnd('/')
    $u = $u -replace '(?i)\.git$', ''
    return $u
}

# ---------------------------------------------------------------------------
# Check 1: repo identity -- exact HEAD, canonical top-level working tree,
# canonical remote-tracked branch, and expected remote URL. Worktree
# cleanliness is reported as evidence, not itself a pass/fail condition.
# ---------------------------------------------------------------------------
function Get-RepoIdentitySnapshot {
    <#
      Full-field-set git identity snapshot -- Head, Branch, IsClean/
      DirtyCount, TopLevel, Upstream, and Remote -- used identically for
      BOTH the start-of-run check below and the end-of-run stability check
      in the orchestrator. Capturing the complete field set at both
      endpoints (round-5 fix: rounds 2-4 only captured Head/Branch/
      IsClean here, which meant the stability comparison could never catch
      a remote-only or top-level-only move) is what lets the stability
      check bind every one of these fields across the run, not just a
      subset. TopLevel/Upstream/Remote are allowed to resolve to $null
      (captured as evidence, not thrown on) since a legitimately
      detached/no-remote/outside-any-repo state is itself a real, reportable
      answer; Head/Branch/status are fatal to the snapshot if they fail,
      since without them nothing else in this script can proceed.
    #>
    param(
        [Parameter(Mandatory)][string]$RepoRoot,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 },
        [string[]]$Commands = @()
    )
    $cmds = $Commands

    $cmds += "git -C `"$RepoRoot`" rev-parse HEAD"
    $head = (& $InvokeGit $RepoRoot @('rev-parse', 'HEAD'))
    if ($LASTEXITCODE -ne 0) { throw "git rev-parse HEAD failed: $head" }

    $cmds += "git -C `"$RepoRoot`" rev-parse --abbrev-ref HEAD"
    $branch = (& $InvokeGit $RepoRoot @('rev-parse', '--abbrev-ref', 'HEAD'))
    if ($LASTEXITCODE -ne 0) { throw "git rev-parse --abbrev-ref HEAD failed: $branch" }

    $cmds += "git -C `"$RepoRoot`" status --porcelain"
    $statusLines = @(& $InvokeGit $RepoRoot @('status', '--porcelain'))
    if ($LASTEXITCODE -ne 0) { throw "git status --porcelain failed: $statusLines" }
    $isClean = @($statusLines | Where-Object { $_ -ne '' }).Count -eq 0
    $dirtyCount = @($statusLines | Where-Object { $_ -ne '' }).Count

    $cmds += "git -C `"$RepoRoot`" rev-parse --show-toplevel"
    $topLevel = $null
    try {
        $tl = (& $InvokeGit $RepoRoot @('rev-parse', '--show-toplevel'))
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($tl)) { $topLevel = $tl }
    }
    catch { $topLevel = $null }

    $cmds += "git -C `"$RepoRoot`" rev-parse --abbrev-ref --symbolic-full-name @{u}"
    $upstream = $null
    try {
        $u = (& $InvokeGit $RepoRoot @('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'))
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($u)) { $upstream = $u }
    }
    catch { $upstream = $null }

    $cmds += "git -C `"$RepoRoot`" remote get-url origin"
    $remote = $null
    try {
        $r = (& $InvokeGit $RepoRoot @('remote', 'get-url', 'origin'))
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($r)) { $remote = $r }
    }
    catch { $remote = $null }

    [PSCustomObject]@{
        Head       = $head
        Branch     = $branch
        IsClean    = $isClean
        DirtyCount = $dirtyCount
        TopLevel   = $topLevel
        Upstream   = $upstream
        Remote     = $remote
        Commands   = $cmds
    }
}

function Get-RepoIdentityCheck {
    <#
      -ExpectedHead is MANDATORY (missing, or not a genuine full 40-hex-
      character SHA, is UNPROVED -- an abbreviated SHA is rejected, never
      guessed/expanded). "Upstream presence" alone is not canonical
      repository identity -- a matching commit SHA in the wrong repository
      (or the wrong clone of the right repository) must not be mistaken for
      the right one. READY additionally requires: (1) $RepoRoot resolves to
      a real git working tree at all (RepoRoot MAY legitimately be a
      subdirectory of that tree, equality is not required), (2) the current
      branch is not detached and has a real upstream, and (3) the `origin`
      remote URL matches the hardcoded trusted marketplace409 remote (never
      a caller-supplied value -- see -TrustedRemoteUrl). Any mismatch is
      BLOCKED, never READY, EVEN IF the HEAD SHA matches -ExpectedHead --
      SHA matching alone is never treated as proof of repo identity. All
      fields are read from a single Get-RepoIdentitySnapshot call (or an
      optional precomputed -Snapshot, so the orchestrator can reuse the
      exact same evidence object it also hands to the end-of-run stability
      check) rather than this function re-querying git independently.
    #>
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [string]$TrustedRemoteUrl = $script:TrustedMarketplace409RemoteUrl,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 },
        $Snapshot
    )
    try {
        $snap = if ($null -ne $Snapshot) { $Snapshot } else { Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit }

        if ([string]::IsNullOrWhiteSpace($ExpectedHead)) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'UNPROVED' `
                -Detail "Missing mandatory input -ExpectedHead for a READY result -- head=$($snap.Head) branch=$($snap.Branch) worktreeClean=$($snap.IsClean) -- this script will not infer repo identity from SHA matching alone" `
                -Commands $snap.Commands
        }
        if ($ExpectedHead -notmatch '^[0-9a-fA-F]{40}$') {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'UNPROVED' `
                -Detail "ExpectedHead must be the exact full 40-character commit SHA (got '$ExpectedHead', length=$($ExpectedHead.Length)) -- an abbreviated/short SHA is rejected, never expanded or guessed" `
                -Commands $snap.Commands
        }

        # A stale expected head invalidates the receipt before any further
        # (more expensive) identity probing -- reported BLOCKED, never
        # silently ignored, per Muse's condition 3 ("a stale HEAD or
        # worktree move invalidates it").
        if ($snap.Head -ne $ExpectedHead) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Stale HEAD: expected $ExpectedHead but repo is at $($snap.Head) (worktree moved since this run was requested, or this is the wrong repo) -- this receipt is invalid for the expected head" `
                -Commands $snap.Commands
        }

        $cmds = $snap.Commands

        # Canonical top-level: $RepoRoot must resolve to a real git working
        # tree (RepoRoot may legitimately be a SUBDIRECTORY of that tree --
        # e.g. forge-capture-app is a subdirectory of the actual
        # marketplace409 monorepo working tree, not its own repo root --
        # equality is NOT required). What is required is that the snapshot's
        # TopLevel resolved at all, proving RepoRoot is genuinely part of
        # some real git repo rather than a decoy directory or a path outside
        # any working tree. The resolved top-level is reported as evidence
        # in the receipt regardless.
        if ([string]::IsNullOrWhiteSpace($snap.TopLevel)) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "RepoRoot does not resolve to a canonical git working-tree top-level (RepoRoot='$RepoRoot') -- cannot authoritatively bind repo identity to a real git working tree" `
                -Commands $cmds
        }

        # Canonical remote-tracked branch: not detached, has a real upstream.
        $isDetached = ($snap.Branch -eq 'HEAD')
        $hasUpstream = -not [string]::IsNullOrWhiteSpace($snap.Upstream)
        if ($isDetached -or -not $hasUpstream) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Worktree is not on a canonical remote-tracked branch (branch=$($snap.Branch) detached=$isDetached hasUpstream=$hasUpstream) -- identity cannot be authoritatively bound to a trackable ref" `
                -Commands $cmds
        }

        # Trusted remote URL: the decisive check against "matching SHA in
        # the wrong repo" -- reached only after head/top-level/ref all pass.
        # Compared against the hardcoded trusted constant, NEVER a
        # caller-supplied value -- a caller cannot self-attest its way past
        # this check.
        if ([string]::IsNullOrWhiteSpace($snap.Remote)) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "No 'origin' remote configured or readable (remote='$($snap.Remote)') -- cannot verify repo identity by remote even though HEAD matched the expected SHA" `
                -Commands $cmds
        }
        $remoteMatches = (Normalize-RemoteUrlForCompare $snap.Remote) -ieq (Normalize-RemoteUrlForCompare $TrustedRemoteUrl)
        if (-not $remoteMatches) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Remote mismatch: expected the trusted origin '$TrustedRemoteUrl' but repo's origin is '$($snap.Remote)' -- WRONG REPO despite a matching HEAD SHA; SHA matching alone is never treated as proof of repo identity" `
                -Commands $cmds
        }

        $detail = "head=$($snap.Head) branch=$($snap.Branch) upstream=$($snap.Upstream) remote=$($snap.Remote) repoTopLevel=$($snap.TopLevel) worktreeClean=$($snap.IsClean)"
        if (-not $snap.IsClean) {
            $detail += " dirtyEntries=$($snap.DirtyCount)"
        }
        return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'READY' -Detail $detail -Commands $cmds
    }
    catch {
        return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' -Detail 'Could not bind repo identity' -Errors @($_.Exception.Message)
    }
}

function Get-RepoIdentityStabilityCheck {
    <#
      Re-binds the FULL field set (head, branch, cleanliness, remote,
      top-level, upstream) at the END of the run and compares EVERY one of
      those fields against the SAME start snapshot object the orchestrator
      also gave to Get-RepoIdentityCheck -- round-5 fix: rounds 2-4 only
      compared Head and IsClean here, so a remote-only or top-level-only
      move mid-run (SHA unchanged) went completely undetected. ANY field
      difference invalidates the WHOLE result, not just this one check, and
      is reported BLOCKED with the specific field(s) that moved. Separately,
      a dirty worktree at EITHER the start OR the end snapshot blocks READY
      -- not just a clean<->dirty transition -- since a worktree that was
      dirty throughout the run (never transitioning) is just as much a
      reproducibility problem as one that moved mid-run, and comparing
      IsClean-equality alone would miss that case entirely (dirty at both
      ends compares as "unchanged"). Endpoint-only: a transient move that
      reverted before this final check is not detectable, and the READY
      detail says so explicitly rather than implying full coverage.
    #>
    param(
        [Parameter(Mandatory)][string]$RepoRoot,
        [Parameter(Mandatory)]$StartSnapshot,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 }
    )
    try {
        $endSnap = Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit -Commands @('(end-of-run re-check)')

        $fieldDiffs = @()
        if ($endSnap.Head -ne $StartSnapshot.Head) { $fieldDiffs += "head (start=$($StartSnapshot.Head) end=$($endSnap.Head))" }
        if ($endSnap.Branch -ne $StartSnapshot.Branch) { $fieldDiffs += "branch (start=$($StartSnapshot.Branch) end=$($endSnap.Branch))" }
        if ($endSnap.Remote -ne $StartSnapshot.Remote) { $fieldDiffs += "remote (start=$($StartSnapshot.Remote) end=$($endSnap.Remote))" }
        if ($endSnap.TopLevel -ne $StartSnapshot.TopLevel) { $fieldDiffs += "topLevel (start=$($StartSnapshot.TopLevel) end=$($endSnap.TopLevel))" }
        if ($endSnap.Upstream -ne $StartSnapshot.Upstream) { $fieldDiffs += "upstream (start=$($StartSnapshot.Upstream) end=$($endSnap.Upstream))" }

        $eitherDirty = (-not $StartSnapshot.IsClean) -or (-not $endSnap.IsClean)

        if ($fieldDiffs.Count -gt 0 -or $eitherDirty) {
            $reasons = @()
            if ($fieldDiffs.Count -gt 0) { $reasons += "field(s) changed during the run: $($fieldDiffs -join '; ')" }
            if ($eitherDirty) { $reasons += "worktree was dirty at the start (clean=$($StartSnapshot.IsClean)) or end (clean=$($endSnap.IsClean)) of the run -- dirtiness at EITHER endpoint blocks this check, not only a clean<->dirty transition" }
            return New-CheckResult -Name 'RepoIdentityStableAcrossRun' -Verdict 'BLOCKED' `
                -Detail ("Repo identity was not fully stable across this run and the whole result is invalid: " + ($reasons -join ' | ')) `
                -Commands $endSnap.Commands
        }
        return New-CheckResult -Name 'RepoIdentityStableAcrossRun' -Verdict 'READY' `
            -Detail ("head, branch, remote, top-level, upstream, and worktree cleanliness (clean at both endpoints) all unchanged from start to end of run (head=$($endSnap.Head)). " + `
                "NOTE: this is an endpoint-only comparison -- a transient move or dirty-state change that reverted before this final check is not detectable and is NOT proven absent by this result.") `
            -Commands $endSnap.Commands
    }
    catch {
        return New-CheckResult -Name 'RepoIdentityStableAcrossRun' -Verdict 'BLOCKED' -Detail 'Could not re-bind repo identity at end of run -- result invalid' -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 2: host build/arch + Rust/Cargo toolchain versions.
# ---------------------------------------------------------------------------
function Get-HostToolchainCheck {
    param(
        [scriptblock]$GetOsInfo = { Get-CimInstance Win32_OperatingSystem -ErrorAction Stop },
        [scriptblock]$InvokeRustc = { (& rustc --version) 2>&1 },
        [scriptblock]$InvokeCargo = { (& cargo --version) 2>&1 }
    )
    $cmds = @('Get-CimInstance Win32_OperatingSystem', 'rustc --version', 'cargo --version')
    $errors = @()
    $osDetail = 'UNPROVED'
    try {
        $os = & $GetOsInfo
        $osDetail = "$($os.Caption) build=$($os.BuildNumber) arch=$($os.OSArchitecture)"
    }
    catch {
        $errors += "OS info: $($_.Exception.Message)"
    }

    $rustcDetail = 'UNPROVED'
    try {
        $rustcOut = & $InvokeRustc
        if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) { throw "rustc exited ${LASTEXITCODE}: $rustcOut" }
        $rustcDetail = "$rustcOut"
    }
    catch {
        $errors += "rustc: $($_.Exception.Message)"
    }

    $cargoDetail = 'UNPROVED'
    try {
        $cargoOut = & $InvokeCargo
        if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) { throw "cargo exited ${LASTEXITCODE}: $cargoOut" }
        $cargoDetail = "$cargoOut"
    }
    catch {
        $errors += "cargo: $($_.Exception.Message)"
    }

    $verdict = if ($errors.Count -eq 0) { 'READY' } elseif ($osDetail -ne 'UNPROVED' -or $rustcDetail -ne 'UNPROVED' -or $cargoDetail -ne 'UNPROVED') { 'UNPROVED' } else { 'BLOCKED' }
    $detail = "os=[$osDetail] rustc=[$rustcDetail] cargo=[$cargoDetail]"
    New-CheckResult -Name 'HostAndToolchain' -Verdict $verdict -Detail $detail -Commands $cmds -Errors $errors
}

# ---------------------------------------------------------------------------
# Check 3: elevation state. This never fails -- WindowsIdentity is always
# readable in-process -- so it is always READY, reporting true/false.
# Both the identity lookup AND the role check are injectable so a fixture
# can genuinely assert either outcome deterministically rather than relying
# on whatever the real current session happens to be.
# ---------------------------------------------------------------------------
function Get-ElevationCheck {
    param(
        [scriptblock]$GetIdentity = { [Security.Principal.WindowsIdentity]::GetCurrent() },
        [scriptblock]$IsElevated = {
            param($Identity)
            $principal = New-Object Security.Principal.WindowsPrincipal($Identity)
            $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        }
    )
    try {
        $identity = & $GetIdentity
        $elevated = & $IsElevated $identity
        New-CheckResult -Name 'ElevationState' -Verdict 'READY' -Detail "elevated=$elevated" -Commands @('[Security.Principal.WindowsIdentity]::GetCurrent()')
    }
    catch {
        New-CheckResult -Name 'ElevationState' -Verdict 'BLOCKED' -Detail 'Could not determine elevation state' -Errors @($_.Exception.Message)
    }
}

function Test-PathIsWithinOrEqual {
    <#
      True path-containment: normalizes both paths with GetFullPath and
      requires either an exact (case-insensitive) match or a true
      subdirectory boundary (candidate starts with exclusion + '\') --
      never a bidirectional substring match, so "C:\foo" never matches the
      sibling "C:\foobar" in either direction.
    #>
    param([Parameter(Mandatory)][string]$CandidatePath, [Parameter(Mandatory)][string]$ExclusionPath)
    try {
        $candidateFull = [System.IO.Path]::GetFullPath($CandidatePath).TrimEnd('\')
        $exclusionFull = [System.IO.Path]::GetFullPath($ExclusionPath).TrimEnd('\')
    }
    catch {
        return $false
    }
    if ($candidateFull -ieq $exclusionFull) { return $true }
    return $candidateFull.StartsWith($exclusionFull + '\', [StringComparison]::OrdinalIgnoreCase)
}

# ---------------------------------------------------------------------------
# Check 4: Defender exclusion visibility for the exact tested paths.
# A non-elevated Get-MpPreference frequently returns a placeholder
# ("N/A: Must be an administrator...") rather than throwing -- that placeholder
# must be treated as UNPROVED, never as "no exclusions configured". This
# check only ever reports CONFIGURED exclusions as read by Get-MpPreference;
# it never claims to know the EFFECTIVE state, which Group Policy or Tamper
# Protection can override independently of local configuration.
# ---------------------------------------------------------------------------
function Get-DefenderExclusionCheck {
    param(
        [string[]]$TestedPaths,
        [scriptblock]$GetMpPreference = { Get-MpPreference -ErrorAction Stop }
    )
    $cmds = @('Get-MpPreference')
    $placeholderRegex = '(?i)^n/a\b|must be an administrator|access is denied'
    try {
        $pref = & $GetMpPreference
        $exclusionPaths = $pref.ExclusionPath
        # Normalize to a list first so a bare string, a single-element array,
        # or any other collection shape are all handled uniformly -- checking
        # the raw type before normalizing missed the real on-host shape
        # (System.String[]) and would have silently reported READY with the
        # placeholder text misread as an actual excluded path.
        $exclusionList = @($exclusionPaths)

        # Validate EVERY entry, not just a single-element list -- a mixed
        # list (some real paths, some placeholders, or a null) is just as
        # non-authoritative as an all-placeholder one.
        $placeholderEntries = @($exclusionList | Where-Object { $_ -is [string] -and $_ -match $placeholderRegex })
        $nullEntries = @($exclusionList | Where-Object { $null -eq $_ })
        if ($placeholderEntries.Count -gt 0 -or $nullEntries.Count -gt 0) {
            $reason = "ambiguous/non-authoritative entries in exclusion list: placeholders=[$($placeholderEntries -join ';')] nullCount=$($nullEntries.Count) fullList=[$($exclusionList -join ';')]"
            return New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'UNPROVED' -Detail "Get-MpPreference returned $reason" -Commands $cmds
        }

        # Unsupported syntax (wildcards, environment-variable tokens, or a
        # relative path) cannot be reliably normalized/compared -- guessing
        # a match for these would be worse than saying UNPROVED.
        $unsupportedEntries = @($exclusionList | Where-Object {
            $_ -is [string] -and (
                $_ -match '[\*\?]' -or
                $_ -match '%\w+%' -or
                -not [System.IO.Path]::IsPathRooted($_)
            )
        })
        if ($unsupportedEntries.Count -gt 0) {
            return New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'UNPROVED' `
                -Detail "Exclusion list contains syntax this script will not guess-match (wildcards, %env% tokens, or relative paths): [$($unsupportedEntries -join ';')]" `
                -Commands $cmds
        }

        $perPath = foreach ($p in $TestedPaths) {
            $excluded = $false
            foreach ($ex in $exclusionList) {
                if (Test-PathIsWithinOrEqual -CandidatePath $p -ExclusionPath $ex) { $excluded = $true; break }
            }
            "$p=excluded:$excluded"
        }
        $detail = ("exclusions=[{0}] tested=[{1}] (NOTE: reflects CONFIGURED exclusions only; Group Policy or Tamper Protection can produce a different EFFECTIVE state this script cannot verify without elevated/administrative tooling)" -f ($exclusionList -join ';'), ($perPath -join '; '))
        New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'READY' -Detail $detail -Commands $cmds
    }
    catch {
        New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'UNPROVED' -Detail 'Get-MpPreference unavailable or access denied' -Commands $cmds -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 5: Controlled Folder Access status, when readable. Requires a
# recognized enum value (0=Disabled, 1=Enabled, 2=AuditMode,
# 3=BlockDiskModificationOnly) for READY -- any other non-null value is
# UNPROVED, since an unrecognized value cannot be confidently characterized.
# The raw value's TYPE is validated as a genuine scalar integral (or an
# already-recognized enum member) BEFORE any [int] conversion is attempted
# (round-5 fix: casting first meant a bool, a fractional, or a numeric
# string could all coerce to a "valid-looking" integer and slip through --
# [int]$true is 1, [int]1.9 truncates to 1 -- neither is a genuine integral
# answer from Defender and both must be UNPROVED, not guessed-matched).
# ---------------------------------------------------------------------------
function Test-IsRecognizedCfaScalar {
    <#
      True only for a genuine integral scalar .NET type, or a value whose
      type is specifically in -RecognizedEnumTypeNames -- explicitly false
      for bool, any floating-point/decimal type, strings, arrays, $null,
      and (round-6 fix) any OTHER enum type. Round 5's version accepted ANY
      .NET enum via a blanket $t.IsEnum check -- a DayOfWeek or ConsoleColor
      value would have passed that check exactly as readily as a genuine
      CFA answer, which is not actually narrower than accepting an arbitrary
      object. No observed Get-MpPreference response for
      EnableControlledFolderAccess has ever been a dedicated named enum type
      (it is always a genuine integral scalar in every case on record), so
      -RecognizedEnumTypeNames defaults to empty -- an enum is accepted only
      if the caller explicitly names it as recognized, never just because
      it happens to be *an* enum. Deliberately does not attempt any
      conversion itself; it only inspects the value's real type.
    #>
    param(
        $Value,
        [string[]]$RecognizedEnumTypeNames = @()
    )
    if ($null -eq $Value) { return $false }
    $t = $Value.GetType()
    if ($t.IsEnum) { return $RecognizedEnumTypeNames -contains $t.FullName }
    switch ($t.FullName) {
        'System.Byte' { return $true }
        'System.SByte' { return $true }
        'System.Int16' { return $true }
        'System.UInt16' { return $true }
        'System.Int32' { return $true }
        'System.UInt32' { return $true }
        'System.Int64' { return $true }
        'System.UInt64' { return $true }
        default { return $false }
    }
}

function Get-ControlledFolderAccessCheck {
    param(
        [scriptblock]$GetMpPreference = { Get-MpPreference -ErrorAction Stop }
    )
    $cmds = @('Get-MpPreference (EnableControlledFolderAccess)')
    $validCfaValues = @(0, 1, 2, 3)
    try {
        $pref = & $GetMpPreference
        $cfa = $pref.EnableControlledFolderAccess
        if ($null -eq $cfa -or ($cfa -is [string] -and $cfa -match '(?i)n/a|administrator|denied')) {
            return New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'UNPROVED' -Detail "EnableControlledFolderAccess not authoritatively readable: '$cfa'" -Commands $cmds
        }
        if (-not (Test-IsRecognizedCfaScalar $cfa)) {
            return New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'UNPROVED' `
                -Detail "EnableControlledFolderAccess is not a genuine scalar integral type (actual type: $($cfa.GetType().FullName), value: '$cfa') -- refusing to coerce a bool/fractional/string/array/other shape into an integer for enum matching" `
                -Commands $cmds
        }
        $cfaInt = [int]$cfa
        $isRecognized = $validCfaValues -contains $cfaInt
        if (-not $isRecognized) {
            return New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'UNPROVED' `
                -Detail "EnableControlledFolderAccess returned an unrecognized value '$cfa' (not in the known set 0=Disabled,1=Enabled,2=AuditMode,3=BlockDiskModificationOnly) -- cannot confidently characterize CFA state" `
                -Commands $cmds
        }
        New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'READY' -Detail "EnableControlledFolderAccess=$cfaInt" -Commands $cmds
    }
    catch {
        New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'UNPROVED' -Detail 'Get-MpPreference unavailable or access denied' -Commands $cmds -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 6: filesystem create/rename/delete smoke probe using synthetic
# artifacts only -- never touches a real repo or app file. Directory
# creation uses New-ExclusiveDirectory (true atomic exclusive creation via
# the native Win32 CreateDirectory call, fails if the path already exists --
# round-5 fix: the prior Test-Path-then-[System.IO.Directory]::
# CreateDirectory() pattern was both TOCTOU-prone and relied on an
# idempotent create call that can never prove exclusive ownership). File
# creation uses [System.IO.File]::Open(..., FileMode.CreateNew), which is
# already genuinely exclusive/atomic. Rename/enumerate/remove use
# -LiteralPath (confirmed real on Rename-Item, Get-ChildItem, and
# Remove-Item). Cleanup NEVER blindly recurses: it lists the probe
# directory's actual contents, refuses and reports if anything unexpected
# is present (never deletes contents it did not verify creating), and
# otherwise removes only the specific files it created followed by the
# now-empty directory -- never a bare `Remove-Item -Recurse`. A cleanup
# failure is reported in Errors, never swallowed.
# ---------------------------------------------------------------------------
function Remove-OwnedProbeArtifacts {
    <#
      Cleanup for exactly one probe directory. -OwnedNames is the set of
      artifact names THIS run's own create/rename calls actually reported
      success for -- round-6 fix: round 5 used a static allowlist of
      "plausible" names (probe.txt/probe-renamed.txt) regardless of whether
      this run actually created them, so a foreign file that happened to
      share one of those names (e.g. a concurrent writer winning the race
      between this probe's own directory creation and its own file
      creation, causing its CreateNew call to fail) would still have been
      deleted purely because its name matched -- wrong, this run never
      created it. Lists what is actually there; if anything other than
      those OWNED names is present, refuses to delete ANYTHING and reports
      it instead (never a recursive delete of unverified contents). Each
      owned entry's actual type is also checked before deletion -- this
      probe only ever creates a plain file, so a reparse point or a
      directory found at an owned name is refused and reported, not
      deleted, even though the name matches. The directory itself is only
      ever removed via an exclusive, non-interactive, empty-only .NET
      delete (never -Recurse, never capable of an interactive confirm
      prompt).
    #>
    param(
        [Parameter(Mandatory)][string]$ProbeDir,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$OwnedNames,
        [Parameter(Mandatory)][scriptblock]$GetChildEntries,
        [Parameter(Mandatory)][scriptblock]$TestExists,
        [Parameter(Mandatory)][scriptblock]$RemoveFile,
        [Parameter(Mandatory)][scriptblock]$RemoveEmptyDirectory
    )
    $errors = @()
    if (-not (& $TestExists $ProbeDir)) { return $errors }
    try {
        $entries = @(& $GetChildEntries $ProbeDir)
    }
    catch {
        $errors += "could not list contents of '$ProbeDir' for cleanup: $($_.Exception.Message)"
        return $errors
    }
    $unexpected = @($entries | Where-Object { $OwnedNames -notcontains $_.Name })
    if ($unexpected.Count -gt 0) {
        $errors += "probe directory '$ProbeDir' contains entries this run did not itself verify creating, refusing to delete anything in it: [$(($unexpected | ForEach-Object { $_.Name }) -join '; ')]"
        return $errors
    }
    foreach ($name in $OwnedNames) {
        $entry = $entries | Where-Object { $_.Name -eq $name } | Select-Object -First 1
        if ($null -eq $entry) { continue }
        $attrs = [int]$entry.Attributes
        $isReparsePoint = ($attrs -band [int][System.IO.FileAttributes]::ReparsePoint) -ne 0
        $isDirectory = ($attrs -band [int][System.IO.FileAttributes]::Directory) -ne 0
        if ($isReparsePoint -or $isDirectory) {
            $errors += "entry '$name' in '$ProbeDir' is not the plain file this run created (reparsePoint=$isReparsePoint isDirectory=$isDirectory) -- refusing to delete it even though the name matches"
            continue
        }
        try { & $RemoveFile (Join-Path $ProbeDir $name) }
        catch { $errors += "cleanup of '$(Join-Path $ProbeDir $name)' failed: $($_.Exception.Message)" }
    }
    if ($errors.Count -eq 0) {
        try { & $RemoveEmptyDirectory $ProbeDir }
        catch { $errors += "cleanup of now-empty '$ProbeDir' failed (expected empty, refusing to fall back to a recursive delete): $($_.Exception.Message)" }
    }
    return $errors
}

function Invoke-FilesystemSmokeProbe {
    param(
        [string[]]$TestedPaths,
        [scriptblock]$NewExclusiveDirectory = { param($Path) New-ExclusiveDirectory -Path $Path },
        [scriptblock]$NewFile = {
            param($Path)
            $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew)
            $stream.Close()
        },
        [scriptblock]$RenameItem = { param($Path, $NewName) Rename-Item -LiteralPath $Path -NewName $NewName -ErrorAction Stop },
        [scriptblock]$TestExists = { param($Path) Test-Path -LiteralPath $Path },
        [scriptblock]$GetChildEntries = { param($Path) @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop) },
        [scriptblock]$RemoveFile = { param($Path) Remove-Item -LiteralPath $Path -ErrorAction Stop },
        [scriptblock]$RemoveEmptyDirectory = { param($Path) [System.IO.Directory]::Delete($Path, $false) }
    )
    $cmds = @()
    $errors = @()
    $perPath = @()
    foreach ($base in $TestedPaths) {
        $probeDir = Join-Path $base ("preflight-probe-" + [Guid]::NewGuid().ToString('N'))
        $probeFile = Join-Path $probeDir 'probe.txt'
        $renamedFile = Join-Path $probeDir 'probe-renamed.txt'
        $dirCreated = $false
        $fileCreated = $false
        $renamed = $false
        try {
            $cmds += "New-ExclusiveDirectory('$probeDir') (native CreateDirectory, fails if already exists)"
            & $NewExclusiveDirectory $probeDir
            $dirCreated = $true
            $cmds += "[System.IO.File]::Open('$probeFile', FileMode.CreateNew)"
            & $NewFile $probeFile
            $fileCreated = $true
            $cmds += "Rename-Item -LiteralPath '$probeFile' -> 'probe-renamed.txt'"
            & $RenameItem $probeFile 'probe-renamed.txt' | Out-Null
            $renamed = $true
            if (-not (& $TestExists $renamedFile)) { throw "renamed file not found at $renamedFile" }
            $perPath += "$base=ok"
        }
        catch {
            $errors += "$base : $($_.Exception.Message)"
            $perPath += "$base=failed"
        }
        finally {
            # Only ever clean up a directory this probe proved it exclusively
            # created -- never a delete-if-exists on something it did not
            # create. Within that directory, the set of names eligible for
            # deletion is derived from what THIS run's own create/rename
            # calls actually reported success for, not a static "plausible
            # name" allowlist -- a foreign file sharing one of these names
            # (e.g. from a losing race on CreateNew, or a rename-target
            # collision) is never deleted just because the name matches.
            if ($dirCreated) {
                # Wrapped in @(...) deliberately: an `if` expression whose
                # taken branch is a bare `@()` outputs ZERO objects, not one
                # empty-array object, which collapses a plain assignment to
                # $null rather than an empty array (the same class of
                # PowerShell array-unrolling gotcha as Where-Object
                # returning $null on zero matches) -- confirmed by testing
                # this exact pattern in isolation before relying on it.
                $ownedNames = @(if ($renamed) { @('probe-renamed.txt') } elseif ($fileCreated) { @('probe.txt') } else { @() })
                $cmds += "Get-ChildItem -LiteralPath '$probeDir' (verify contents against this run's own creation/rename results before any delete)"
                $cleanupErrors = Remove-OwnedProbeArtifacts -ProbeDir $probeDir -OwnedNames $ownedNames -GetChildEntries $GetChildEntries -TestExists $TestExists -RemoveFile $RemoveFile -RemoveEmptyDirectory $RemoveEmptyDirectory
                foreach ($ce in $cleanupErrors) { $errors += "$base : $ce" }
            }
        }
    }
    $verdict = if ($errors.Count -eq 0) { 'READY' } else { 'BLOCKED' }
    New-CheckResult -Name 'FilesystemCreateRenameDeleteSmokeProbe' -Verdict $verdict -Detail ($perPath -join '; ') -Commands $cmds -Errors $errors
}

# ---------------------------------------------------------------------------
# Check 7: executable-launch smoke probe. The ONLY process this script ever
# starts: a trusted, absolute, resolved-and-verified system executable
# (default: $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe),
# never a bare command name relying on PATH search and never a caller-
# supplied path. A nonzero exit code is treated as a failure, same as a
# timeout. The timeout-cleanup (Kill()) outcome is reported explicitly,
# never silently assumed to have succeeded.
# ---------------------------------------------------------------------------
function Invoke-ExecutableLaunchSmokeProbe {
    param(
        [string]$ExecutablePath = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'),
        [scriptblock]$TestExists = { param($Path) Test-Path -LiteralPath $Path },
        [scriptblock]$StartProcess = {
            param($FilePath, $ArgumentList)
            Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -WindowStyle Hidden -ErrorAction Stop
        },
        [int]$TimeoutSeconds = 15
    )
    $cmds = @("Test-Path -LiteralPath '$ExecutablePath'", "Start-Process -FilePath '$ExecutablePath' -NoProfile -Command exit 0 (timeout ${TimeoutSeconds}s)")
    if (-not (& $TestExists $ExecutablePath)) {
        return New-CheckResult -Name 'ExecutableLaunchSmokeProbe' -Verdict 'BLOCKED' -Detail "Trusted synthetic-launch executable not found at '$ExecutablePath' -- cannot even attempt the synthetic smoke launch" -Commands $cmds
    }
    try {
        $sw = [Diagnostics.Stopwatch]::StartNew()
        $proc = & $StartProcess $ExecutablePath @('-NoProfile', '-NonInteractive', '-Command', 'exit 0')
        $exited = $proc.WaitForExit($TimeoutSeconds * 1000)
        $sw.Stop()
        if (-not $exited) {
            $killSucceeded = $false
            try { $proc.Kill(); $killSucceeded = $true } catch { $killSucceeded = $false }
            throw "synthetic process did not exit within ${TimeoutSeconds}s (killAttempted=true killSucceeded=$killSucceeded)"
        }
        if ($proc.ExitCode -ne 0) {
            throw "synthetic process exited with nonzero code $($proc.ExitCode) -- this probe expects a clean exit 0"
        }
        New-CheckResult -Name 'ExecutableLaunchSmokeProbe' -Verdict 'READY' -Detail "executable=$ExecutablePath exitCode=$($proc.ExitCode) elapsedMs=$($sw.ElapsedMilliseconds)" -Commands $cmds
    }
    catch {
        New-CheckResult -Name 'ExecutableLaunchSmokeProbe' -Verdict 'BLOCKED' -Detail 'Synthetic process launch failed' -Commands $cmds -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 8: helper-binary existence + SHA-256 hash evidence ONLY for the real
# W-suite helper binaries. UNPROVED (never READY) when no paths were
# supplied or a supplied path does not exist. This script NEVER launches a
# helper binary (removed in fix round 4): a caller supplying both the
# allowlist and the arbitrary executable/args being launched is
# self-approval, not a real safety contract. The receipt explicitly states
# that existence+hash evidence does NOT prove a real launch would succeed.
# ---------------------------------------------------------------------------
function Get-HelperBinaryCheck {
    param(
        [string[]]$HelperBinaryPaths,
        [scriptblock]$TestExists = { param($Path) Test-Path -LiteralPath $Path },
        [scriptblock]$GetHash = { param($Path) (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash }
    )
    if (-not $HelperBinaryPaths -or $HelperBinaryPaths.Count -eq 0) {
        return New-CheckResult -Name 'HelperBinaryEvidence' -Verdict 'UNPROVED' -Detail 'No helper binary paths supplied (-HelperBinaryPaths) -- existence/hash evidence not collected'
    }
    $cmds = @()
    $errors = @()
    $perHelper = @()
    $anyMissing = $false
    foreach ($path in $HelperBinaryPaths) {
        $cmds += "Test-Path -LiteralPath '$path'"
        if (-not (& $TestExists $path)) {
            $perHelper += "$path=missing"
            $anyMissing = $true
            continue
        }
        try {
            $cmds += "Get-FileHash -LiteralPath '$path'"
            $hash = & $GetHash $path
            $perHelper += "$path=exists hash=$hash"
        }
        catch {
            $perHelper += "$path=error"
            $errors += "$path : $($_.Exception.Message)"
        }
    }
    $verdict = if ($anyMissing -or $errors.Count -gt 0) { 'UNPROVED' } else { 'READY' }
    $detail = ($perHelper -join '; ') + ' (NOTE: existence+hash evidence only -- this script never launches a helper binary, so this is NOT proof that a real helper launch would succeed. See ExecutableLaunchSmokeProbe for synthetic-launch evidence, which itself only proves a trusted system executable can launch on this host, not that any specific helper launches.)'
    New-CheckResult -Name 'HelperBinaryEvidence' -Verdict $verdict -Detail $detail -Commands $cmds -Errors $errors
}

# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------
function Invoke-ContentionPreflight {
    <#
      Every real dependency below is injectable with the same default as its
      check function, so a fixture can call this exact production aggregator
      end to end with fakes, including negative/mixed-outcome scenarios, not
      only an all-success positive path. The default synthetic TestedPaths
      root is created via a literal, collision-checked path (never
      New-Item -Path -Force) and its own creation/cleanup failures are
      reported as a dedicated check in the receipt, never swallowed.
    #>
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [string]$TrustedRemoteUrl = $script:TrustedMarketplace409RemoteUrl,
        [string[]]$TestedPaths,
        [string[]]$HelperBinaryPaths = @(),
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 },
        [scriptblock]$GetOsInfo = { Get-CimInstance Win32_OperatingSystem -ErrorAction Stop },
        [scriptblock]$InvokeRustc = { (& rustc --version) 2>&1 },
        [scriptblock]$InvokeCargo = { (& cargo --version) 2>&1 },
        [scriptblock]$GetIdentity = { [Security.Principal.WindowsIdentity]::GetCurrent() },
        [scriptblock]$IsElevated = {
            param($Identity)
            $principal = New-Object Security.Principal.WindowsPrincipal($Identity)
            $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        },
        [scriptblock]$GetMpPreference = { Get-MpPreference -ErrorAction Stop },
        [scriptblock]$NewExclusiveDirectory = { param($Path) New-ExclusiveDirectory -Path $Path },
        [scriptblock]$NewFile = {
            param($Path)
            $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew)
            $stream.Close()
        },
        [scriptblock]$RenameItem = { param($Path, $NewName) Rename-Item -LiteralPath $Path -NewName $NewName -ErrorAction Stop },
        [scriptblock]$TestExists = { param($Path) Test-Path -LiteralPath $Path },
        [scriptblock]$GetChildEntries = { param($Path) @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop) },
        [scriptblock]$RemoveFile = { param($Path) Remove-Item -LiteralPath $Path -ErrorAction Stop },
        [scriptblock]$RemoveEmptyDirectory = { param($Path) [System.IO.Directory]::Delete($Path, $false) },
        [string]$SmokeExecutablePath = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'),
        [scriptblock]$StartSmokeProcess = {
            param($FilePath, $ArgumentList)
            Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -WindowStyle Hidden -ErrorAction Stop
        },
        [scriptblock]$GetHash = { param($Path) (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash },
        [scriptblock]$CreateSyntheticRoot = { param($Path) New-ExclusiveDirectory -Path $Path },
        [scriptblock]$RemoveSyntheticRoot = {
            param($Path)
            # Non-recursive, empty-only, via the raw .NET API -- never
            # Remove-Item -Recurse (round-6 fix: that default previously
            # undid the inner filesystem probe's own content-verified
            # cleanup by force-deleting everything regardless). This call
            # throws if the directory is not genuinely empty, and -- being a
            # direct .NET call rather than a PowerShell cmdlet -- it can
            # never raise an interactive confirmation prompt either.
            try {
                [System.IO.Directory]::Delete($Path, $false)
            }
            catch {
                throw "synthetic root is not empty (or otherwise could not be removed) -- refusing to recursively delete contents this script did not verify owning: $($_.Exception.Message)"
            }
        }
    )

    # The synthetic TestedPaths root created below is this script's own
    # throwaway fixture, not a caller path. Creation is exclusive/atomic
    # (round-5 fix: no separate existence pre-check -- the native create
    # call itself fails if the path already exists, closing the TOCTOU
    # window a check-then-create pattern would have left open), so a
    # collision surfaces as a creation failure rather than a silent reuse.
    # A creation or cleanup failure is reported as its own check below,
    # never swallowed in an empty catch.
    $createdSyntheticRoot = $null
    $syntheticRootLifecycleErrors = @()
    if (-not $TestedPaths -or $TestedPaths.Count -eq 0) {
        $syntheticRoot = Join-Path $env:TEMP ("row157-preflight-" + [Guid]::NewGuid().ToString('N'))
        try {
            & $CreateSyntheticRoot $syntheticRoot
            $createdSyntheticRoot = $syntheticRoot
            $TestedPaths = @($RepoRoot, $syntheticRoot)
        }
        catch {
            $syntheticRootLifecycleErrors += "Could not exclusively create synthetic TestedPaths root '$syntheticRoot': $($_.Exception.Message)"
            $TestedPaths = @($RepoRoot)
        }
    }

    try {
        # Bind identity ONCE at the START of the run. This exact snapshot
        # object is reused by Get-RepoIdentityCheck below (via -Snapshot)
        # AND by Get-RepoIdentityStabilityCheck at the end -- never two
        # independently-constructed start snapshots that could diverge.
        $identityStartError = $null
        try {
            $identityStartSnapshot = Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit
        }
        catch {
            $identityStartSnapshot = $null
            $identityStartError = $_.Exception.Message
        }

        $identityCheck = if ($null -ne $identityStartSnapshot) {
            Get-RepoIdentityCheck -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -TrustedRemoteUrl $TrustedRemoteUrl -InvokeGit $InvokeGit -Snapshot $identityStartSnapshot
        }
        else {
            New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' -Detail 'Could not bind repo identity at start of run' -Errors @($identityStartError)
        }

        $checks = @(
            $identityCheck
            (Get-HostToolchainCheck -GetOsInfo $GetOsInfo -InvokeRustc $InvokeRustc -InvokeCargo $InvokeCargo)
            (Get-ElevationCheck -GetIdentity $GetIdentity -IsElevated $IsElevated)
            (Get-DefenderExclusionCheck -TestedPaths $TestedPaths -GetMpPreference $GetMpPreference)
            (Get-ControlledFolderAccessCheck -GetMpPreference $GetMpPreference)
            (Invoke-FilesystemSmokeProbe -TestedPaths $TestedPaths -NewExclusiveDirectory $NewExclusiveDirectory -NewFile $NewFile -RenameItem $RenameItem -TestExists $TestExists -GetChildEntries $GetChildEntries -RemoveFile $RemoveFile -RemoveEmptyDirectory $RemoveEmptyDirectory)
            (Invoke-ExecutableLaunchSmokeProbe -ExecutablePath $SmokeExecutablePath -StartProcess $StartSmokeProcess)
            (Get-HelperBinaryCheck -HelperBinaryPaths $HelperBinaryPaths -GetHash $GetHash)
        )

        if ($null -ne $identityStartSnapshot) {
            $checks += (Get-RepoIdentityStabilityCheck -RepoRoot $RepoRoot -StartSnapshot $identityStartSnapshot -InvokeGit $InvokeGit)
        }
        else {
            $checks += (New-CheckResult -Name 'RepoIdentityStableAcrossRun' -Verdict 'BLOCKED' -Detail 'Could not bind repo identity at start of run -- stability across the run cannot be proved' -Errors @($identityStartError))
        }
    }
    finally {
        if ($createdSyntheticRoot) {
            try {
                & $RemoveSyntheticRoot $createdSyntheticRoot
            }
            catch {
                $syntheticRootLifecycleErrors += "Could not clean up synthetic TestedPaths root '$createdSyntheticRoot': $($_.Exception.Message)"
            }
        }
    }

    if ($syntheticRootLifecycleErrors.Count -gt 0) {
        $checks += (New-CheckResult -Name 'SyntheticTestedPathsRootLifecycle' -Verdict 'BLOCKED' -Detail 'Synthetic default-root creation or cleanup failed -- see Errors' -Errors $syntheticRootLifecycleErrors)
    }

    $blocked = @($checks | Where-Object { $_.Verdict -eq 'BLOCKED' })
    $unproved = @($checks | Where-Object { $_.Verdict -eq 'UNPROVED' })
    $overall = if ($blocked.Count -gt 0) {
        "BLOCKED -- $($blocked.Count) check(s) could not run: $(($blocked | ForEach-Object { $_.Name }) -join ', '). This is a preflight-script or host problem, not proof the contention test is broken."
    }
    elseif ($unproved.Count -gt 0) {
        "UNPROVED -- $($unproved.Count) check(s) could not reach a definitive answer: $(($unproved | ForEach-Object { $_.Name }) -join ', '). The host-security hypothesis for the contention-test timeout remains uncharacterized; this is NOT a pass and does NOT substitute for the real contention-test proof."
    }
    else {
        "READY -- all preflight checks reached a definitive, non-inferred answer. This characterizes the host only; it does NOT claim the contention/runtime gate on real_process_simultaneous_reservation_has_exactly_one_winner passed."
    }

    [PSCustomObject]@{
        TimestampUtc       = [DateTime]::UtcNow.ToString('o')
        RepoRoot           = $RepoRoot
        TestedPaths        = $TestedPaths
        Checks             = $checks
        OverallDisposition = $overall
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $result = Invoke-ContentionPreflight -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -TestedPaths $TestedPaths -HelperBinaryPaths $HelperBinaryPaths

    Write-Output "Row-157 native-Windows contention-test preflight -- $($result.TimestampUtc)"
    Write-Output "RepoRoot: $($result.RepoRoot)"
    Write-Output "TestedPaths: $($result.TestedPaths -join '; ')"
    Write-Output ''
    foreach ($c in $result.Checks) {
        Write-Output "[$($c.Verdict)] $($c.Name)"
        Write-Output "    $($c.Detail)"
        foreach ($cmd in $c.Commands) { Write-Output "    CMD: $cmd" }
        foreach ($e in $c.Errors) { Write-Output "    ERROR: $e" }
    }
    Write-Output ''
    Write-Output "OVERALL: $($result.OverallDisposition)"

    exit 0
}
