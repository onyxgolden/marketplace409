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

.PARAMETER RepoRoot
  Path to the forge-capture-app checkout to bind identity against. Defaults to two
  directories up from this script (tools/windows-contention-preflight/.. /..).

.PARAMETER TestedPaths
  Paths whose Defender-exclusion visibility, Controlled Folder Access exposure, and
  filesystem smoke probes should be evaluated. Defaults to $RepoRoot and a fresh
  synthetic subdirectory under $env:TEMP.

.PARAMETER HelperBinaryPaths
  Paths to the real W-suite helper binaries (e.g. the compiled test-support helper
  executables used by real_process_simultaneous_reservation_has_exactly_one_winner
  and its siblings). Optional -- when omitted or when a path does not exist, that
  helper's check is UNPROVED, never silently skipped as if it were READY.

.PARAMETER LaunchHelpers
  When set, additionally attempts a start+exit smoke launch of each helper binary in
  HelperBinaryPaths using HelperLaunchArgs (default: none -- an empty/no-op launch).
  Without this switch, helper binaries are only checked for existence and hash, never
  started, since this script does not know a given helper's safe no-op invocation
  unless the caller supplies one via -HelperLaunchArgs.

.PARAMETER HelperLaunchArgs
  Argument array passed to each helper binary when -LaunchHelpers is set. Caller's
  responsibility to supply arguments that are safe to run standalone (a true no-op or
  self-terminating invocation) -- this script has no knowledge of the helper's CLI.

.PARAMETER OutputJsonPath
  Optional path to also write the full structured result as JSON. Never required.

.OUTPUTS
  A PSCustomObject with .Checks (array of per-check result objects) and
  .OverallDisposition (one-line summary string). Always read-only; always exits 0
  unless the script itself hits an unexpected internal error (a bug in this script,
  not a statement about contention-test readiness).
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path,
    [string]$ExpectedHead,
    [string[]]$TestedPaths,
    [string[]]$HelperBinaryPaths = @(),
    [switch]$LaunchHelpers,
    [string[]]$HelperLaunchArgs = @(),
    [string]$OutputJsonPath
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
# Check 1: repo identity, exact HEAD, worktree cleanliness.
# ---------------------------------------------------------------------------
function Get-RepoIdentityCheck {
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 }
    )
    $cmds = @()
    try {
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

        # A stale expected head or a worktree that moved underneath this run
        # invalidates the receipt -- this is reported BLOCKED, never silently
        # ignored, per Muse's condition 3 ("a stale HEAD or worktree move
        # invalidates it").
        if ($ExpectedHead -and $head -ne $ExpectedHead) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Stale HEAD: expected $ExpectedHead but repo is at $head (worktree moved since this run was requested) -- this receipt is invalid for the expected head" `
                -Commands $cmds
        }

        $detail = "head=$head branch=$branch worktreeClean=$isClean"
        if (-not $isClean) {
            $dirtyCount = @($statusLines | Where-Object { $_ -ne '' }).Count
            $detail += " dirtyEntries=$dirtyCount"
        }
        return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'READY' -Detail $detail -Commands $cmds
    }
    catch {
        return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' -Detail 'Could not bind repo identity' -Commands $cmds -Errors @($_.Exception.Message)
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
# ---------------------------------------------------------------------------
function Get-ElevationCheck {
    param(
        [scriptblock]$GetIdentity = { [Security.Principal.WindowsIdentity]::GetCurrent() }
    )
    try {
        $identity = & $GetIdentity
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        $elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        New-CheckResult -Name 'ElevationState' -Verdict 'READY' -Detail "elevated=$elevated" -Commands @('[Security.Principal.WindowsIdentity]::GetCurrent()')
    }
    catch {
        New-CheckResult -Name 'ElevationState' -Verdict 'BLOCKED' -Detail 'Could not determine elevation state' -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 4: Defender exclusion visibility for the exact tested paths.
# A non-elevated Get-MpPreference frequently returns a placeholder
# ("N/A: Must be an administrator...") rather than throwing -- that placeholder
# must be treated as UNPROVED, never as "no exclusions configured".
# ---------------------------------------------------------------------------
function Get-DefenderExclusionCheck {
    param(
        [string[]]$TestedPaths,
        [scriptblock]$GetMpPreference = { Get-MpPreference -ErrorAction Stop }
    )
    $cmds = @('Get-MpPreference')
    try {
        $pref = & $GetMpPreference
        $exclusionPaths = $pref.ExclusionPath
        # A placeholder/denied response from a non-elevated session is a
        # single-element collection (observed on this host as a
        # System.String[] of length 1, not a bare string) whose sole content
        # reads like "N/A: Must be an administrator to view exclusions" --
        # never a real (possibly empty) exclusion list. Normalize to a list
        # first so this is detected regardless of whether PowerShell wraps it
        # as a bare string, a single-element array, or any other collection
        # shape -- checking the raw type before normalizing missed this on
        # the real host and would have silently reported READY with the
        # placeholder text misread as an actual excluded path.
        $exclusionList = @($exclusionPaths)
        $isPlaceholder = ($exclusionList.Count -eq 1) -and
                         ($null -ne $exclusionList[0]) -and
                         ($exclusionList[0] -is [string]) -and
                         ($exclusionList[0] -match '(?i)^n/a\b|must be an administrator|access is denied')
        if ($isPlaceholder) {
            return New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'UNPROVED' -Detail "Get-MpPreference returned a non-authoritative placeholder: '$($exclusionList[0])'" -Commands $cmds
        }
        $perPath = foreach ($p in $TestedPaths) {
            $excluded = $exclusionList | Where-Object { $p -like "$_*" -or $_ -like "$p*" }
            "$p=excluded:$([bool]$excluded)"
        }
        New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'READY' -Detail ("exclusions=[{0}] tested=[{1}]" -f ($exclusionList -join ';'), ($perPath -join '; ')) -Commands $cmds
    }
    catch {
        New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'UNPROVED' -Detail 'Get-MpPreference unavailable or access denied' -Commands $cmds -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 5: Controlled Folder Access status, when readable.
# ---------------------------------------------------------------------------
function Get-ControlledFolderAccessCheck {
    param(
        [scriptblock]$GetMpPreference = { Get-MpPreference -ErrorAction Stop }
    )
    $cmds = @('Get-MpPreference (EnableControlledFolderAccess)')
    try {
        $pref = & $GetMpPreference
        $cfa = $pref.EnableControlledFolderAccess
        if ($null -eq $cfa -or ($cfa -is [string] -and $cfa -match '(?i)n/a|administrator|denied')) {
            return New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'UNPROVED' -Detail "EnableControlledFolderAccess not authoritatively readable: '$cfa'" -Commands $cmds
        }
        New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'READY' -Detail "EnableControlledFolderAccess=$cfa" -Commands $cmds
    }
    catch {
        New-CheckResult -Name 'ControlledFolderAccessStatus' -Verdict 'UNPROVED' -Detail 'Get-MpPreference unavailable or access denied' -Commands $cmds -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 6: filesystem create/rename/delete smoke probe using synthetic
# artifacts only -- never touches a real repo or app file.
# ---------------------------------------------------------------------------
function Invoke-FilesystemSmokeProbe {
    param(
        [string[]]$TestedPaths,
        [scriptblock]$NewItem = { param($Path, $Type) New-Item -Path $Path -ItemType $Type -Force -ErrorAction Stop },
        [scriptblock]$RenameItem = { param($Path, $NewName) Rename-Item -Path $Path -NewName $NewName -ErrorAction Stop },
        [scriptblock]$RemoveItem = { param($Path) Remove-Item -Path $Path -Recurse -Force -ErrorAction Stop }
    )
    $cmds = @()
    $errors = @()
    $perPath = @()
    foreach ($base in $TestedPaths) {
        $probeDir = Join-Path $base ("preflight-probe-" + [Guid]::NewGuid().ToString('N'))
        $probeFile = Join-Path $probeDir 'probe.txt'
        $renamedFile = Join-Path $probeDir 'probe-renamed.txt'
        try {
            $cmds += "New-Item -ItemType Directory '$probeDir'"
            & $NewItem $probeDir 'Directory' | Out-Null
            $cmds += "New-Item -ItemType File '$probeFile'"
            & $NewItem $probeFile 'File' | Out-Null
            $cmds += "Rename-Item '$probeFile' -> 'probe-renamed.txt'"
            & $RenameItem $probeFile 'probe-renamed.txt' | Out-Null
            if (-not (Test-Path $renamedFile)) { throw "renamed file not found at $renamedFile" }
            $cmds += "Remove-Item '$probeDir' -Recurse"
            & $RemoveItem $probeDir | Out-Null
            $perPath += "$base=ok"
        }
        catch {
            $errors += "$base : $($_.Exception.Message)"
            $perPath += "$base=failed"
            # Best-effort cleanup; never throw from cleanup itself.
            try { & $RemoveItem $probeDir } catch {}
        }
    }
    $verdict = if ($errors.Count -eq 0) { 'READY' } else { 'BLOCKED' }
    New-CheckResult -Name 'FilesystemCreateRenameDeleteSmokeProbe' -Verdict $verdict -Detail ($perPath -join '; ') -Commands $cmds -Errors $errors
}

# ---------------------------------------------------------------------------
# Check 7: executable-launch smoke probe using a trivial synthetic process
# (a no-op PowerShell child), never one of the real app/helper binaries.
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
        New-CheckResult -Name 'ExecutableLaunchSmokeProbe' -Verdict 'READY' -Detail "exitCode=$($proc.ExitCode) elapsedMs=$($sw.ElapsedMilliseconds)" -Commands $cmds
    }
    catch {
        New-CheckResult -Name 'ExecutableLaunchSmokeProbe' -Verdict 'BLOCKED' -Detail 'Synthetic process launch failed' -Commands $cmds -Errors @($_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Check 8: helper-binary existence/hash/(optional) start+exit evidence for
# the real W-suite helper binaries. UNPROVED (never READY) when no paths were
# supplied or a supplied path does not exist.
# ---------------------------------------------------------------------------
function Get-HelperBinaryCheck {
    param(
        [string[]]$HelperBinaryPaths,
        [switch]$LaunchHelpers,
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
    $cmds = @()
    $errors = @()
    $perHelper = @()
    $anyMissing = $false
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
                $cmds += "Start-Process '$path' $($HelperLaunchArgs -join ' ') (timeout ${TimeoutSeconds}s)"
                $proc = & $StartProcess $path $HelperLaunchArgs
                $exited = $proc.WaitForExit($TimeoutSeconds * 1000)
                if (-not $exited) {
                    try { $proc.Kill() } catch {}
                    $entry += " launch=timeout"
                    $errors += "$path did not exit within ${TimeoutSeconds}s"
                }
                else {
                    $entry += " launch=exitCode:$($proc.ExitCode)"
                }
            }
            $perHelper += $entry
        }
        catch {
            $perHelper += "$path=error"
            $errors += "$path : $($_.Exception.Message)"
        }
    }
    $verdict = if ($anyMissing -or $errors.Count -gt 0) { 'UNPROVED' } else { 'READY' }
    New-CheckResult -Name 'HelperBinaryEvidence' -Verdict $verdict -Detail ($perHelper -join '; ') -Commands $cmds -Errors $errors
}

# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------
function Invoke-ContentionPreflight {
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [string[]]$TestedPaths,
        [string[]]$HelperBinaryPaths = @(),
        [switch]$LaunchHelpers,
        [string[]]$HelperLaunchArgs = @()
    )

    if (-not $TestedPaths -or $TestedPaths.Count -eq 0) {
        $syntheticRoot = Join-Path $env:TEMP ("row157-preflight-" + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $syntheticRoot -Force | Out-Null
        $TestedPaths = @($RepoRoot, $syntheticRoot)
    }

    $checks = @(
        (Get-RepoIdentityCheck -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead)
        (Get-HostToolchainCheck)
        (Get-ElevationCheck)
        (Get-DefenderExclusionCheck -TestedPaths $TestedPaths)
        (Get-ControlledFolderAccessCheck)
        (Invoke-FilesystemSmokeProbe -TestedPaths $TestedPaths)
        (Invoke-ExecutableLaunchSmokeProbe)
        (Get-HelperBinaryCheck -HelperBinaryPaths $HelperBinaryPaths -LaunchHelpers:$LaunchHelpers -HelperLaunchArgs $HelperLaunchArgs)
    )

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
    $result = Invoke-ContentionPreflight -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -TestedPaths $TestedPaths -HelperBinaryPaths $HelperBinaryPaths -LaunchHelpers:$LaunchHelpers -HelperLaunchArgs $HelperLaunchArgs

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

    if ($OutputJsonPath) {
        $result | ConvertTo-Json -Depth 6 | Set-Content -Path $OutputJsonPath -Encoding utf8
        Write-Output ''
        Write-Output "JSON written to $OutputJsonPath"
    }

    exit 0
}
