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
  The exact commit SHA this run is expected to characterize. MANDATORY (together with
  -ExpectedRemoteUrl) for the repo identity check to reach READY -- without it, that
  check reports UNPROVED. A worktree whose HEAD does not match this value, that is on
  a detached HEAD, whose current branch has no remote-tracking upstream, or that does
  not resolve to a real git working tree is reported BLOCKED, never READY. Matching
  the SHA alone is NOT sufficient for a READY identity result; see -ExpectedRemoteUrl.

.PARAMETER ExpectedRemoteUrl
  The exact `origin` remote URL this run expects to be operating against. MANDATORY
  (together with -ExpectedHead) for READY. A worktree whose HEAD happens to match
  -ExpectedHead but whose `origin` remote does not match this value is reported
  BLOCKED ("wrong repo despite matching SHA") -- SHA matching alone is never treated
  as proof of repo identity, since a coincidental or crafted matching commit hash in
  the wrong repository must not be mistaken for the right one. The receipt's detail
  text reports the actual resolved head, branch, upstream, remote, and top-level path
  -- not just a boolean.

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
    [string]$ExpectedRemoteUrl,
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
      Raw git identity snapshot (head/branch/clean), used both by the
      start-of-run check below and by the end-of-run stability check in the
      orchestrator. The orchestrator computes exactly ONE start-of-run
      snapshot and passes that SAME object into both Get-RepoIdentityCheck
      (via -Snapshot) and the later stability comparison, rather than each
      independently re-querying git -- two independent queries could
      silently diverge in timing/shape even when both are "correct" in
      isolation.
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

    [PSCustomObject]@{
        Head       = $head
        Branch     = $branch
        IsClean    = $isClean
        DirtyCount = $dirtyCount
        Commands   = $cmds
    }
}

function Get-RepoIdentityCheck {
    <#
      -ExpectedHead AND -ExpectedRemoteUrl are both MANDATORY for a READY
      result (missing either is UNPROVED, never READY). "Upstream presence"
      alone is not canonical repository identity -- a matching commit SHA in
      the wrong repository (or the wrong clone of the right repository)
      must not be mistaken for the right one. READY therefore additionally
      requires: (1) $RepoRoot resolves to a real git working tree at all
      (`git rev-parse --show-toplevel` succeeds -- RepoRoot MAY legitimately
      be a subdirectory of that tree, equality is not required), (2) the
      current branch is not detached and has a real upstream, and (3) the
      `origin` remote URL matches -ExpectedRemoteUrl
      exactly (after light normalization). Any mismatch is BLOCKED, never
      READY, EVEN IF the HEAD SHA matches -ExpectedHead -- SHA matching
      alone is never treated as proof of repo identity. The returned
      Detail always reports the actual resolved head/branch/upstream/
      remote/top-level, not just a boolean. Accepts an optional precomputed
      -Snapshot so the orchestrator can reuse the exact same evidence
      object it also hands to the end-of-run stability check.
    #>
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [string]$ExpectedRemoteUrl,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 },
        $Snapshot
    )
    try {
        $snap = if ($null -ne $Snapshot) { $Snapshot } else { Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit }

        $missingInputs = @()
        if ([string]::IsNullOrWhiteSpace($ExpectedHead)) { $missingInputs += '-ExpectedHead' }
        if ([string]::IsNullOrWhiteSpace($ExpectedRemoteUrl)) { $missingInputs += '-ExpectedRemoteUrl' }
        if ($missingInputs.Count -gt 0) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'UNPROVED' `
                -Detail "Missing mandatory input(s) for a READY result: $($missingInputs -join ', ') -- head=$($snap.Head) branch=$($snap.Branch) worktreeClean=$($snap.IsClean) -- this script will not infer repo identity from SHA matching alone" `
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
        # equality is NOT required). What is required is that
        # `git rev-parse --show-toplevel` resolves at all, proving RepoRoot
        # is genuinely part of some real git repo rather than a decoy
        # directory or a path outside any working tree. The resolved
        # top-level is reported as evidence in the receipt regardless.
        $cmds += "git -C `"$RepoRoot`" rev-parse --show-toplevel"
        $topLevelRaw = $null
        $topLevelResolved = $false
        try {
            $topLevelRaw = (& $InvokeGit $RepoRoot @('rev-parse', '--show-toplevel'))
            $topLevelResolved = ($LASTEXITCODE -eq 0) -and -not [string]::IsNullOrWhiteSpace($topLevelRaw)
        }
        catch {
            $topLevelResolved = $false
        }
        if (-not $topLevelResolved) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "RepoRoot does not resolve to a canonical git working-tree top-level (RepoRoot='$RepoRoot') -- cannot authoritatively bind repo identity to a real git working tree" `
                -Commands $cmds
        }

        # Canonical remote-tracked branch: not detached, has a real upstream.
        $isDetached = ($snap.Branch -eq 'HEAD')
        $hasUpstream = $false
        $upstream = $null
        if (-not $isDetached) {
            try {
                $cmds += "git -C `"$RepoRoot`" rev-parse --abbrev-ref --symbolic-full-name @{u}"
                $upstream = (& $InvokeGit $RepoRoot @('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'))
                $hasUpstream = ($LASTEXITCODE -eq 0)
            }
            catch {
                $hasUpstream = $false
            }
        }
        if ($isDetached -or -not $hasUpstream) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Worktree is not on a canonical remote-tracked branch (branch=$($snap.Branch) detached=$isDetached hasUpstream=$hasUpstream) -- identity cannot be authoritatively bound to a trackable ref" `
                -Commands $cmds
        }

        # Expected remote URL: the decisive check against "matching SHA in
        # the wrong repo" -- reached only after head/top-level/ref all pass.
        $cmds += "git -C `"$RepoRoot`" remote get-url origin"
        $remoteUrl = $null
        $remoteExitOk = $false
        try {
            $remoteUrl = (& $InvokeGit $RepoRoot @('remote', 'get-url', 'origin'))
            $remoteExitOk = ($LASTEXITCODE -eq 0)
        }
        catch {
            $remoteExitOk = $false
        }
        if (-not $remoteExitOk) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "No 'origin' remote configured or readable (remote='$remoteUrl') -- cannot verify repo identity by remote even though HEAD matched the expected SHA" `
                -Commands $cmds
        }
        $remoteMatches = (Normalize-RemoteUrlForCompare $remoteUrl) -ieq (Normalize-RemoteUrlForCompare $ExpectedRemoteUrl)
        if (-not $remoteMatches) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Remote mismatch: expected origin '$ExpectedRemoteUrl' but repo's origin is '$remoteUrl' -- WRONG REPO despite a matching HEAD SHA; SHA matching alone is never treated as proof of repo identity" `
                -Commands $cmds
        }

        $detail = "head=$($snap.Head) branch=$($snap.Branch) upstream=$upstream remote=$remoteUrl repoTopLevel=$topLevelRaw worktreeClean=$($snap.IsClean)"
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
      Re-binds identity at the END of the run and compares against the SAME
      start snapshot object the orchestrator also gave to Get-RepoIdentityCheck
      -- a HEAD move OR a cleanliness change (dirty<->clean) between the two
      invalidates the WHOLE result, not just this one check, so it is
      reported BLOCKED with an explicit explanation rather than a partial
      pass. Endpoint-only: a transient move that reverted before this final
      check is not detectable, and the READY detail says so explicitly
      rather than implying full coverage.
    #>
    param(
        [Parameter(Mandatory)][string]$RepoRoot,
        [Parameter(Mandatory)]$StartSnapshot,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 }
    )
    try {
        $endSnap = Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit -Commands @('(end-of-run re-check)')
        if ($endSnap.Head -ne $StartSnapshot.Head -or $endSnap.IsClean -ne $StartSnapshot.IsClean) {
            return New-CheckResult -Name 'RepoIdentityStableAcrossRun' -Verdict 'BLOCKED' `
                -Detail ("Repo identity moved during this run and the whole result is invalid: " + `
                    "startHead=$($StartSnapshot.Head) startClean=$($StartSnapshot.IsClean) " + `
                    "endHead=$($endSnap.Head) endClean=$($endSnap.IsClean)") `
                -Commands $endSnap.Commands
        }
        return New-CheckResult -Name 'RepoIdentityStableAcrossRun' -Verdict 'READY' `
            -Detail ("head and worktree cleanliness unchanged from start to end of run (head=$($endSnap.Head) clean=$($endSnap.IsClean)). " + `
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
# ---------------------------------------------------------------------------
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
        $isRecognized = $false
        $cfaInt = $null
        try {
            $cfaInt = [int]$cfa
            $isRecognized = $validCfaValues -contains $cfaInt
        }
        catch {
            $isRecognized = $false
        }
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
# artifacts only -- never touches a real repo or app file. Creation uses
# .NET IO APIs directly (New-Item has NO -LiteralPath parameter in either
# Windows PowerShell 5.1 or PowerShell 7 -- confirmed via
# (Get-Command New-Item).Parameters.Keys -- so its -Path always interprets
# wildcards; the .NET calls are always literal). Rename/remove use
# -LiteralPath (confirmed real on both Rename-Item and Remove-Item). A
# directory is only ever considered "owned by this probe" if this probe
# proved it did NOT already exist immediately beforehand -- CreateDirectory
# itself is idempotent and would silently "succeed" on something already
# there, which is not proof of exclusive ownership. Cleanup is only
# attempted for an artifact proven owned this way, and a cleanup failure is
# reported in Errors, never swallowed.
# ---------------------------------------------------------------------------
function Invoke-FilesystemSmokeProbe {
    param(
        [string[]]$TestedPaths,
        [scriptblock]$TestExists = { param($Path) Test-Path -LiteralPath $Path },
        [scriptblock]$NewItem = {
            param($Path, $Type)
            if ($Type -eq 'Directory') {
                [System.IO.Directory]::CreateDirectory($Path) | Out-Null
            }
            else {
                $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew)
                $stream.Close()
            }
        },
        [scriptblock]$RenameItem = { param($Path, $NewName) Rename-Item -LiteralPath $Path -NewName $NewName -ErrorAction Stop },
        [scriptblock]$RemoveItem = { param($Path) Remove-Item -LiteralPath $Path -Recurse -ErrorAction Stop }
    )
    $cmds = @()
    $errors = @()
    $perPath = @()
    foreach ($base in $TestedPaths) {
        $probeDir = Join-Path $base ("preflight-probe-" + [Guid]::NewGuid().ToString('N'))
        $probeFile = Join-Path $probeDir 'probe.txt'
        $renamedFile = Join-Path $probeDir 'probe-renamed.txt'
        $dirCreated = $false
        try {
            $cmds += "Test-Path -LiteralPath '$probeDir'"
            if (& $TestExists $probeDir) {
                throw "probe directory already exists before creation attempt (cannot prove exclusive ownership): '$probeDir'"
            }
            $cmds += "[System.IO.Directory]::CreateDirectory('$probeDir')"
            & $NewItem $probeDir 'Directory' | Out-Null
            $dirCreated = $true
            $cmds += "[System.IO.File]::Open('$probeFile', FileMode.CreateNew)"
            & $NewItem $probeFile 'File' | Out-Null
            $cmds += "Rename-Item -LiteralPath '$probeFile' -> 'probe-renamed.txt'"
            & $RenameItem $probeFile 'probe-renamed.txt' | Out-Null
            if (-not (Test-Path -LiteralPath $renamedFile)) { throw "renamed file not found at $renamedFile" }
            $cmds += "Remove-Item -LiteralPath '$probeDir' -Recurse"
            & $RemoveItem $probeDir | Out-Null
            $dirCreated = $false
            $perPath += "$base=ok"
        }
        catch {
            $errors += "$base : $($_.Exception.Message)"
            $perPath += "$base=failed"
            # Only ever clean up an artifact this probe proved it created
            # (pre-existence check above) -- never a delete-if-exists on
            # something it did not verify creating. A cleanup failure is
            # reported, not swallowed.
            if ($dirCreated) {
                try {
                    & $RemoveItem $probeDir | Out-Null
                }
                catch {
                    $errors += "$base : cleanup of '$probeDir' failed: $($_.Exception.Message)"
                }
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
        [string]$ExpectedRemoteUrl,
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
        [scriptblock]$NewItem = {
            param($Path, $Type)
            if ($Type -eq 'Directory') {
                [System.IO.Directory]::CreateDirectory($Path) | Out-Null
            }
            else {
                $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew)
                $stream.Close()
            }
        },
        [scriptblock]$RenameItem = { param($Path, $NewName) Rename-Item -LiteralPath $Path -NewName $NewName -ErrorAction Stop },
        [scriptblock]$RemoveItem = { param($Path) Remove-Item -LiteralPath $Path -Recurse -ErrorAction Stop },
        [string]$SmokeExecutablePath = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'),
        [scriptblock]$StartSmokeProcess = {
            param($FilePath, $ArgumentList)
            Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -WindowStyle Hidden -ErrorAction Stop
        },
        [scriptblock]$GetHash = { param($Path) (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash },
        [scriptblock]$TestSyntheticRootExists = { param($Path) Test-Path -LiteralPath $Path },
        [scriptblock]$CreateSyntheticRoot = { param($Path) [System.IO.Directory]::CreateDirectory($Path) | Out-Null },
        [scriptblock]$RemoveSyntheticRoot = { param($Path) Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop }
    )

    # The synthetic TestedPaths root created below is this script's own
    # throwaway fixture, not a caller path. A collision (the path already
    # exists) is a fail-rather-than-reuse condition, never silently adopted
    # -- and a creation or cleanup failure is reported as its own check
    # below, never swallowed in an empty catch.
    $createdSyntheticRoot = $null
    $syntheticRootLifecycleErrors = @()
    if (-not $TestedPaths -or $TestedPaths.Count -eq 0) {
        $syntheticRoot = Join-Path $env:TEMP ("row157-preflight-" + [Guid]::NewGuid().ToString('N'))
        $alreadyExists = $true
        try { $alreadyExists = [bool](& $TestSyntheticRootExists $syntheticRoot) } catch { $alreadyExists = $true }
        if ($alreadyExists) {
            $syntheticRootLifecycleErrors += "Synthetic root already exists (collision) -- refusing to reuse an unverified path: '$syntheticRoot'"
            $TestedPaths = @($RepoRoot)
        }
        else {
            try {
                & $CreateSyntheticRoot $syntheticRoot
                $createdSyntheticRoot = $syntheticRoot
                $TestedPaths = @($RepoRoot, $syntheticRoot)
            }
            catch {
                $syntheticRootLifecycleErrors += "Could not create synthetic TestedPaths root '$syntheticRoot': $($_.Exception.Message)"
                $TestedPaths = @($RepoRoot)
            }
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
            Get-RepoIdentityCheck -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -ExpectedRemoteUrl $ExpectedRemoteUrl -InvokeGit $InvokeGit -Snapshot $identityStartSnapshot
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
            (Invoke-FilesystemSmokeProbe -TestedPaths $TestedPaths -NewItem $NewItem -RenameItem $RenameItem -RemoveItem $RemoveItem)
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
    $result = Invoke-ContentionPreflight -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -ExpectedRemoteUrl $ExpectedRemoteUrl -TestedPaths $TestedPaths -HelperBinaryPaths $HelperBinaryPaths

    Write-Output "Row-157 native-Windows contention-test preflight -- $($result.TimestampUtc)"
    Write-Output "RepoRoot: $($result.RepoRoot)"
    Write-Output ''
    foreach ($c in $result.Checks) {
        Write-Output "[$($c.Verdict)] $($c.Name)"
        Write-Output "    $($c.Detail)"
        foreach ($e in $c.Errors) { Write-Output "    ERROR: $e" }
    }
    Write-Output ''
    Write-Output "OVERALL: $($result.OverallDisposition)"

    exit 0
}
