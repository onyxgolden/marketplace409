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
  and NEVER claims the real contention/runtime gate passed. Every check below either
  reads existing state or exercises a synthetic artifact created and removed by this
  script. Missing privileges or unreadable security state is reported UNPROVED or
  BLOCKED -- it is never silently inferred as READY.

  IRREDUCIBLE LIMITATION (stated plainly, not implied away): every check here is a
  point-in-time or endpoint-only comparison. A transient condition that changes and
  then reverts between two checks (e.g. the repo worktree moving and moving back
  before the end-of-run re-check) is not detectable by this script and is NOT proven
  absent by a READY result.

.PARAMETER RepoRoot
  Path to the forge-capture-app checkout to bind identity against. Defaults to two
  directories up from this script (tools/windows-contention-preflight/.. /..).

.PARAMETER ExpectedHead
  The exact commit SHA this run is expected to characterize. MANDATORY for the repo
  identity check to reach READY -- without it, that check reports UNPROVED (this
  script cannot authoritatively bind a receipt to "the commit the caller meant" on
  SHA alone being optional). A worktree whose HEAD does not match this value, that is
  on a detached HEAD, or whose current branch has no remote-tracking upstream is
  reported BLOCKED, never READY.

.PARAMETER TestedPaths
  Paths whose Defender-exclusion visibility, Controlled Folder Access exposure, and
  filesystem smoke probes should be evaluated. Defaults to $RepoRoot and a fresh
  synthetic subdirectory under $env:TEMP (deleted by this script when the run ends).

.PARAMETER HelperBinaryPaths
  Paths to the real W-suite helper binaries (e.g. the compiled test-support helper
  executables used by real_process_simultaneous_reservation_has_exactly_one_winner
  and its siblings). Optional -- when omitted or when a path does not exist, that
  helper's check is UNPROVED, never silently skipped as if it were READY.

.PARAMETER LaunchHelpers
  When set, additionally attempts a start+exit smoke launch of each helper binary in
  HelperBinaryPaths whose resolved full path is also present in
  -AllowedHelperLaunchPaths (see below), using HelperLaunchArgs. Without this switch,
  helper binaries are only checked for existence and hash, never started; each
  helper's detail explicitly says "launch=notRequested" so the absence of launch
  evidence is a stated fact, not an ambiguous silence.

.PARAMETER AllowedHelperLaunchPaths
  Literal, pre-approved full paths that may actually be launched when -LaunchHelpers
  is set. A HelperBinaryPaths entry whose resolved full path is NOT in this list is
  never passed to Start-Process -- its detail says "launch=notAllowlisted" and the
  overall check is UNPROVED, since the caller asked for launch evidence that this
  script refused to collect for safety reasons, not evidence that was successfully
  gathered. Safety for an arbitrary caller-supplied path is never delegated silently;
  the caller must explicitly re-assert each exact path it wants launched.

.PARAMETER HelperLaunchArgs
  Argument array passed to each allowlisted helper binary when -LaunchHelpers is set.
  Caller's responsibility to supply arguments that are safe to run standalone (a true
  no-op or self-terminating invocation) -- this script has no knowledge of the
  helper's CLI. Escaped internally via ConvertTo-WindowsArgumentString so an argument
  containing both a space and a quote character is not mis-split by Start-Process.

.OUTPUTS
  A PSCustomObject with .Checks (array of per-check result objects) and
  .OverallDisposition (one-line summary string). Always read-only; always exits 0
  unless the script itself hits an unexpected internal error (a bug in this script,
  not a statement about contention-test readiness). There is no file-output option --
  this script's job is to print/return a receipt, not to write to caller-chosen
  locations (removed entirely in fix round 3 rather than hardened further, since the
  tool has no genuine need for it).
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path,
    [string]$ExpectedHead,
    [string[]]$TestedPaths,
    [string[]]$HelperBinaryPaths = @(),
    [switch]$LaunchHelpers,
    [string[]]$AllowedHelperLaunchPaths = @(),
    [string[]]$HelperLaunchArgs = @()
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

# ---------------------------------------------------------------------------
# Check 1: repo identity, exact HEAD, worktree cleanliness, canonical ref.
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
      isolation (ChatGPT round-2 P1 #2).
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
      ChatGPT round-2 P1 #2: ExpectedHead is now MANDATORY for a READY
      result (missing it is UNPROVED, never READY); the worktree must be on
      a canonical, remote-tracked branch (not detached, has an upstream) --
      a stale/mismatched head, a detached HEAD, or a branch with no upstream
      is BLOCKED, never READY. Accepts an optional precomputed -Snapshot so
      the orchestrator can reuse the exact same evidence object it also
      hands to the end-of-run stability check, instead of this function
      re-querying git independently.
    #>
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 },
        $Snapshot
    )
    try {
        $snap = if ($null -ne $Snapshot) { $Snapshot } else { Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit }

        if ([string]::IsNullOrWhiteSpace($ExpectedHead)) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'UNPROVED' `
                -Detail "No -ExpectedHead supplied (mandatory for a READY result): head=$($snap.Head) branch=$($snap.Branch) worktreeClean=$($snap.IsClean) -- this script will not infer that the current head is the one the caller meant" `
                -Commands $snap.Commands
        }

        # A stale expected head or a worktree that moved underneath this run
        # invalidates the receipt -- this is reported BLOCKED, never silently
        # ignored, per Muse's condition 3 ("a stale HEAD or worktree move
        # invalidates it"). Checked before the canonical-ref probe below so a
        # simple wrong-repo/wrong-commit case never needs an extra git call.
        if ($snap.Head -ne $ExpectedHead) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Stale HEAD: expected $ExpectedHead but repo is at $($snap.Head) (worktree moved since this run was requested, or this is the wrong repo) -- this receipt is invalid for the expected head" `
                -Commands $snap.Commands
        }

        $cmds = $snap.Commands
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

        $detail = "head=$($snap.Head) branch=$($snap.Branch) upstream=$upstream worktreeClean=$($snap.IsClean)"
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
      rather than implying full coverage (ChatGPT round-2 P1 #2).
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
# on whatever the real current session happens to be (ChatGPT round-2 P2).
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

        # ChatGPT round-2 P1 #4: validate EVERY entry, not just a single-
        # element list -- a mixed list (some real paths, some placeholders,
        # or a null) is just as non-authoritative as an all-placeholder one.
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
# artifacts only -- never touches a real repo or app file. Uses -LiteralPath
# throughout (never a wildcard-capable -Path) and only ever attempts cleanup
# of an artifact this probe itself confirmed creating; a cleanup failure is
# reported in Errors, never swallowed.
# ---------------------------------------------------------------------------
function Invoke-FilesystemSmokeProbe {
    param(
        [string[]]$TestedPaths,
        # New-Item has no -LiteralPath parameter in Windows PowerShell 5.1 or
        # PowerShell 7 -- its -Path always interprets wildcard characters.
        # Using the .NET IO APIs directly guarantees literal-path semantics
        # regardless of PowerShell version, so a caller-supplied TestedPaths
        # entry containing a wildcard character can never cause an
        # unintended glob expansion during creation.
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
            $cmds += "New-Item -LiteralPath '$probeDir' -ItemType Directory"
            & $NewItem $probeDir 'Directory' | Out-Null
            $dirCreated = $true
            $cmds += "New-Item -LiteralPath '$probeFile' -ItemType File"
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
            # Only ever clean up an artifact this probe itself confirmed
            # creating -- never a delete-if-exists on something it did not
            # verify creating. A cleanup failure is reported, not swallowed.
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
# Check 7: executable-launch smoke probe using a trivial synthetic process
# (a no-op PowerShell child), never one of the real app/helper binaries.
# A nonzero exit code is treated as a failure, same as a timeout -- this is
# testing the launch mechanism itself, so any non-zero/no-op anomaly means
# the probe did not prove a clean launch+exit.
# ---------------------------------------------------------------------------
function Invoke-ExecutableLaunchSmokeProbe {
    param(
        [scriptblock]$StartProcess = {
            param($FilePath, $ArgumentList)
            Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -WindowStyle Hidden -ErrorAction Stop
        },
        [int]$TimeoutSeconds = 15
    )
    $cmds = @("Start-Process powershell -NoProfile -Command exit 0 (timeout ${TimeoutSeconds}s)")
    try {
        $sw = [Diagnostics.Stopwatch]::StartNew()
        $proc = & $StartProcess 'powershell.exe' @('-NoProfile', '-NonInteractive', '-Command', 'exit 0')
        $exited = $proc.WaitForExit($TimeoutSeconds * 1000)
        $sw.Stop()
        if (-not $exited) {
            try { $proc.Kill() } catch {}
            throw "synthetic process did not exit within ${TimeoutSeconds}s"
        }
        if ($proc.ExitCode -ne 0) {
            throw "synthetic process exited with nonzero code $($proc.ExitCode) -- this probe expects a clean exit 0"
        }
        New-CheckResult -Name 'ExecutableLaunchSmokeProbe' -Verdict 'READY' -Detail "exitCode=$($proc.ExitCode) elapsedMs=$($sw.ElapsedMilliseconds)" -Commands $cmds
    }
    catch {
        New-CheckResult -Name 'ExecutableLaunchSmokeProbe' -Verdict 'BLOCKED' -Detail 'Synthetic process launch failed' -Commands $cmds -Errors @($_.Exception.Message)
    }
}

function ConvertTo-WindowsArgumentString {
    <#
      Start-Process -ArgumentList, when given a string[], joins elements
      with spaces and wraps elements containing spaces in quotes, but does
      NOT escape embedded quote characters -- an argument containing BOTH a
      space and a quote loses its boundary. This builds one pre-escaped
      command-line string using the standard CommandLineToArgvW-compatible
      algorithm (double any backslashes that immediately precede a quote or
      end the argument, escape the quote itself with a backslash), then
      passes that single string to -ArgumentList so PowerShell's own naive
      array-join is never used.
    #>
    param([string[]]$ArgumentList = @())
    $parts = foreach ($arg in $ArgumentList) {
        if ($null -eq $arg -or $arg -eq '') {
            '""'
        }
        elseif ($arg -notmatch '[\s"]') {
            $arg
        }
        else {
            $sb = [System.Text.StringBuilder]::new()
            [void]$sb.Append('"')
            $backslashes = 0
            foreach ($ch in $arg.ToCharArray()) {
                if ($ch -eq '\') {
                    $backslashes++
                }
                elseif ($ch -eq '"') {
                    [void]$sb.Append('\' * (($backslashes * 2) + 1))
                    [void]$sb.Append('"')
                    $backslashes = 0
                }
                else {
                    if ($backslashes -gt 0) { [void]$sb.Append('\' * $backslashes); $backslashes = 0 }
                    [void]$sb.Append($ch)
                }
            }
            if ($backslashes -gt 0) { [void]$sb.Append('\' * ($backslashes * 2)) }
            [void]$sb.Append('"')
            $sb.ToString()
        }
    }
    $parts -join ' '
}

# ---------------------------------------------------------------------------
# Check 8: helper-binary existence/hash/(optional) start+exit evidence for
# the real W-suite helper binaries. UNPROVED (never READY) when no paths
# were supplied or a supplied path does not exist. Launching is never
# delegated to the caller unconditionally: -LaunchHelpers only actually
# starts a process for a path that is ALSO present (by exact resolved full
# path) in -AllowedHelperLaunchPaths; anything else is refused with a
# distinct "notAllowlisted" status rather than silently launched or
# silently skipped.
# ---------------------------------------------------------------------------
function Get-HelperBinaryCheck {
    param(
        [string[]]$HelperBinaryPaths,
        [switch]$LaunchHelpers,
        [string[]]$AllowedHelperLaunchPaths = @(),
        [string[]]$HelperLaunchArgs,
        [scriptblock]$GetHash = { param($Path) (Get-FileHash -Path $Path -Algorithm SHA256 -ErrorAction Stop).Hash },
        [scriptblock]$StartProcess = {
            param($FilePath, $ArgumentList)
            Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -WindowStyle Hidden -ErrorAction Stop
        },
        [int]$TimeoutSeconds = 15
    )
    if (-not $HelperBinaryPaths -or $HelperBinaryPaths.Count -eq 0) {
        return New-CheckResult -Name 'HelperBinaryEvidence' -Verdict 'UNPROVED' -Detail 'No helper binary paths supplied (-HelperBinaryPaths) -- existence/hash/launch evidence not collected'
    }
    $allowedFull = @($AllowedHelperLaunchPaths | ForEach-Object {
        try { [System.IO.Path]::GetFullPath($_) } catch { $_ }
    })
    $cmds = @()
    $errors = @()
    $perHelper = @()
    $anyMissing = $false
    $anyNotAllowlisted = $false
    foreach ($path in $HelperBinaryPaths) {
        $cmds += "Test-Path '$path'"
        if (-not (Test-Path $path)) {
            $perHelper += "$path=missing"
            $anyMissing = $true
            continue
        }
        try {
            $cmds += "Get-FileHash '$path'"
            $hash = & $GetHash $path
            $entry = "$path=exists hash=$hash"
            if ($LaunchHelpers) {
                $pathFull = try { [System.IO.Path]::GetFullPath($path) } catch { $path }
                $isAllowed = @($allowedFull | Where-Object { $_ -ieq $pathFull }).Count -gt 0
                if (-not $isAllowed) {
                    # Caller asked for launch evidence but did not
                    # pre-approve this exact path -- refuse the launch
                    # rather than delegating the safety decision silently.
                    $entry += " launch=notAllowlisted"
                    $anyNotAllowlisted = $true
                }
                else {
                    $argString = ConvertTo-WindowsArgumentString -ArgumentList $HelperLaunchArgs
                    $cmds += "Start-Process '$path' $argString (timeout ${TimeoutSeconds}s)"
                    $proc = & $StartProcess $path $argString
                    $exited = $proc.WaitForExit($TimeoutSeconds * 1000)
                    if (-not $exited) {
                        try { $proc.Kill() } catch {}
                        $entry += " launch=timeout"
                        $errors += "$path did not exit within ${TimeoutSeconds}s"
                    }
                    elseif ($proc.ExitCode -ne 0) {
                        $entry += " launch=exitCode:$($proc.ExitCode)"
                        $errors += "$path exited with nonzero code $($proc.ExitCode)"
                    }
                    else {
                        $entry += " launch=exitCode:$($proc.ExitCode)"
                    }
                }
            }
            else {
                $entry += " launch=notRequested"
            }
            $perHelper += $entry
        }
        catch {
            $perHelper += "$path=error"
            $errors += "$path : $($_.Exception.Message)"
        }
    }
    $verdict = if ($anyMissing -or $errors.Count -gt 0 -or $anyNotAllowlisted) { 'UNPROVED' } else { 'READY' }
    New-CheckResult -Name 'HelperBinaryEvidence' -Verdict $verdict -Detail ($perHelper -join '; ') -Commands $cmds -Errors $errors
}

# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------
function Invoke-ContentionPreflight {
    <#
      Every real dependency below is injectable with the same default as its
      check function, so a fixture can call this exact production aggregator
      end to end with fakes, including negative/mixed-outcome scenarios, not
      only an all-success positive path.
    #>
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [string[]]$TestedPaths,
        [string[]]$HelperBinaryPaths = @(),
        [switch]$LaunchHelpers,
        [string[]]$AllowedHelperLaunchPaths = @(),
        [string[]]$HelperLaunchArgs = @(),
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
        [scriptblock]$StartSmokeProcess = {
            param($FilePath, $ArgumentList)
            Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -WindowStyle Hidden -ErrorAction Stop
        },
        [scriptblock]$GetHash = { param($Path) (Get-FileHash -Path $Path -Algorithm SHA256 -ErrorAction Stop).Hash },
        [scriptblock]$StartHelperProcess = {
            param($FilePath, $ArgumentList)
            Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -WindowStyle Hidden -ErrorAction Stop
        }
    )

    # The synthetic TestedPaths root created below is this script's own
    # throwaway fixture, not a caller path -- clean it up when the run is
    # done instead of leaving it behind in $env:TEMP.
    $createdSyntheticRoot = $null
    if (-not $TestedPaths -or $TestedPaths.Count -eq 0) {
        $syntheticRoot = Join-Path $env:TEMP ("row157-preflight-" + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $syntheticRoot -Force | Out-Null
        $createdSyntheticRoot = $syntheticRoot
        $TestedPaths = @($RepoRoot, $syntheticRoot)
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
            Get-RepoIdentityCheck -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -InvokeGit $InvokeGit -Snapshot $identityStartSnapshot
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
            (Invoke-ExecutableLaunchSmokeProbe -StartProcess $StartSmokeProcess)
            (Get-HelperBinaryCheck -HelperBinaryPaths $HelperBinaryPaths -LaunchHelpers:$LaunchHelpers -AllowedHelperLaunchPaths $AllowedHelperLaunchPaths -HelperLaunchArgs $HelperLaunchArgs -GetHash $GetHash -StartProcess $StartHelperProcess)
        )

        if ($null -ne $identityStartSnapshot) {
            $checks += (Get-RepoIdentityStabilityCheck -RepoRoot $RepoRoot -StartSnapshot $identityStartSnapshot -InvokeGit $InvokeGit)
        }
        else {
            $checks += (New-CheckResult -Name 'RepoIdentityStableAcrossRun' -Verdict 'BLOCKED' -Detail 'Could not bind repo identity at start of run -- stability across the run cannot be proved' -Errors @($identityStartError))
        }
    }
    finally {
        if ($createdSyntheticRoot -and (Test-Path -LiteralPath $createdSyntheticRoot)) {
            try { Remove-Item -LiteralPath $createdSyntheticRoot -Recurse -Force -ErrorAction Stop } catch {}
        }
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
    $result = Invoke-ContentionPreflight -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -TestedPaths $TestedPaths `
        -HelperBinaryPaths $HelperBinaryPaths -LaunchHelpers:$LaunchHelpers -AllowedHelperLaunchPaths $AllowedHelperLaunchPaths -HelperLaunchArgs $HelperLaunchArgs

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
