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
  HARD-RESTRICTED (ChatGPT round-1 P1): must be a non-wildcard path that does not
  already exist. A wildcard, an existing file/directory, or a path this script
  cannot validate is rejected outright -- this script will never silently
  overwrite a caller's existing file, tracked or not.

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

function Test-SafeOutputJsonPath {
    <#
      ChatGPT round-1 P1 #1: the caller-supplied -OutputJsonPath was passed
      straight into Set-Content with no validation -- a wildcard or an
      existing tracked file could be silently overwritten. This performs the
      hard restriction: reject wildcards outright, and reject any path that
      already exists (file or directory), so this script can never overwrite
      something that was already there.
    #>
    param([Parameter(Mandatory)][string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) {
        return @{ Ok = $false; Reason = 'empty path' }
    }
    if ($Path -match '[\*\?\[\]]') {
        return @{ Ok = $false; Reason = "wildcard characters are not allowed in -OutputJsonPath: '$Path'" }
    }
    if (Test-Path -LiteralPath $Path) {
        return @{ Ok = $false; Reason = "-OutputJsonPath already exists and will not be overwritten: '$Path'" }
    }
    $parent = Split-Path -Path $Path -Parent
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        return @{ Ok = $false; Reason = "-OutputJsonPath parent directory does not exist: '$parent'" }
    }
    return @{ Ok = $true; Reason = '' }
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

# ---------------------------------------------------------------------------
# Check 1: repo identity, exact HEAD, worktree cleanliness.
# ---------------------------------------------------------------------------
function Get-RepoIdentitySnapshot {
    <#
      Raw git identity snapshot (head/branch/clean), used both by the
      start-of-run check below and by the end-of-run stability check in the
      orchestrator -- a single run must bind identity at BOTH ends and
      compare, per ChatGPT round-1 P1 #2. Throws on any git failure; callers
      decide how that becomes a check result.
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
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 }
    )
    try {
        $snap = Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit

        # A stale expected head or a worktree that moved underneath this run
        # invalidates the receipt -- this is reported BLOCKED, never silently
        # ignored, per Muse's condition 3 ("a stale HEAD or worktree move
        # invalidates it").
        if ($ExpectedHead -and $snap.Head -ne $ExpectedHead) {
            return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' `
                -Detail "Stale HEAD: expected $ExpectedHead but repo is at $($snap.Head) (worktree moved since this run was requested) -- this receipt is invalid for the expected head" `
                -Commands $snap.Commands
        }

        $detail = "head=$($snap.Head) branch=$($snap.Branch) worktreeClean=$($snap.IsClean)"
        if (-not $snap.IsClean) {
            $detail += " dirtyEntries=$($snap.DirtyCount)"
        }
        return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'READY' -Detail $detail -Commands $snap.Commands
    }
    catch {
        return New-CheckResult -Name 'RepoIdentityAndWorktreeCleanliness' -Verdict 'BLOCKED' -Detail 'Could not bind repo identity' -Errors @($_.Exception.Message)
    }
}

function Get-RepoIdentityStabilityCheck {
    <#
      ChatGPT round-1 P1 #2: identity was only ever bound once, at the start.
      This re-binds it at the END of the run and compares against the start
      snapshot captured by the orchestrator -- a HEAD move OR a cleanliness
      change (dirty<->clean) between the two invalidates the WHOLE result,
      not just this one check, so it is reported BLOCKED with an explicit
      explanation rather than a partial pass.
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
            -Detail "head and worktree cleanliness unchanged from start to end of run (head=$($endSnap.Head) clean=$($endSnap.IsClean))" `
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

function Test-PathIsWithinOrEqual {
    <#
      ChatGPT round-1 P1 #4: the original match used -like "$_*"/"$p*", a
      bidirectional substring comparison -- "C:\foo" wrongly matched
      "C:\foobar" (sibling, not a subdirectory) in both directions, and a
      true child path wrongly inherited a parent's exclusion only by luck of
      prefix, not real path containment. This normalizes both paths with
      GetFullPath and requires either an exact (case-insensitive) match or a
      true subdirectory boundary (candidate starts with exclusion + '\').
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
        $isPlaceholderSingle = ($exclusionList.Count -eq 1) -and
                         ($null -ne $exclusionList[0]) -and
                         ($exclusionList[0] -is [string]) -and
                         ($exclusionList[0] -match '(?i)^n/a\b|must be an administrator|access is denied')
        # ChatGPT round-1 P1 #4 (second half): a null entry anywhere in the
        # list is an ambiguous/mixed shape, not a real (possibly empty)
        # exclusion list -- treat it as non-authoritative too, so an
        # ambiguous Defender response can never slip through to READY.
        $hasNullEntry = @($exclusionList | Where-Object { $null -eq $_ }).Count -gt 0
        if ($isPlaceholderSingle -or $hasNullEntry) {
            $reason = if ($isPlaceholderSingle) { "non-authoritative placeholder: '$($exclusionList[0])'" } else { "ambiguous/null entries in exclusion list: [$($exclusionList -join ';')]" }
            return New-CheckResult -Name 'DefenderExclusionVisibility' -Verdict 'UNPROVED' -Detail "Get-MpPreference returned a $reason" -Commands $cmds
        }
        $perPath = foreach ($p in $TestedPaths) {
            $excluded = $false
            foreach ($ex in $exclusionList) {
                if (Test-PathIsWithinOrEqual -CandidatePath $p -ExclusionPath $ex) { $excluded = $true; break }
            }
            "$p=excluded:$excluded"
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

function ConvertTo-WindowsArgumentString {
    <#
      ChatGPT round-1 P1 #3: Start-Process -ArgumentList, when given a
      string[], joins elements with spaces and wraps elements containing
      spaces in quotes, but does NOT escape embedded quote characters --
      an argument containing BOTH a space and a quote loses its boundary.
      This builds one pre-escaped command-line string using the standard
      CommandLineToArgvW-compatible algorithm (double any backslashes that
      immediately precede a quote or end the argument, escape the quote
      itself with a backslash), then passes that single string to
      -ArgumentList so PowerShell's own naive array-join is never used.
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
                    # A nonzero exit is evidence of failure, not evidence of
                    # readiness -- ChatGPT round-1 P1 #3: this branch
                    # previously only checked for timeout and let any
                    # nonzero-but-prompt exit contribute to READY.
                    $entry += " launch=exitCode:$($proc.ExitCode)"
                    $errors += "$path exited with nonzero code $($proc.ExitCode)"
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
    <#
      Every real dependency below is injectable with the same default as its
      check function, so a fixture can call this exact production aggregator
      end to end with fakes (ChatGPT round-1 P2: the positive-run fixture
      previously bypassed this function and manually re-assembled each check
      call, which meant the fixture never actually exercised this code path,
      including the identity-snapshot/stability wiring and synthetic-root
      cleanup added in round 2).
    #>
    param(
        [string]$RepoRoot,
        [string]$ExpectedHead,
        [string[]]$TestedPaths,
        [string[]]$HelperBinaryPaths = @(),
        [switch]$LaunchHelpers,
        [string[]]$HelperLaunchArgs = @(),
        [scriptblock]$InvokeGit = { param($RepoRoot, $GitArgs) & git -C $RepoRoot @GitArgs 2>&1 },
        [scriptblock]$GetOsInfo = { Get-CimInstance Win32_OperatingSystem -ErrorAction Stop },
        [scriptblock]$InvokeRustc = { (& rustc --version) 2>&1 },
        [scriptblock]$InvokeCargo = { (& cargo --version) 2>&1 },
        [scriptblock]$GetIdentity = { [Security.Principal.WindowsIdentity]::GetCurrent() },
        [scriptblock]$GetMpPreference = { Get-MpPreference -ErrorAction Stop },
        [scriptblock]$NewItem = { param($Path, $Type) New-Item -Path $Path -ItemType $Type -Force -ErrorAction Stop },
        [scriptblock]$RenameItem = { param($Path, $NewName) Rename-Item -Path $Path -NewName $NewName -ErrorAction Stop },
        [scriptblock]$RemoveItem = { param($Path) Remove-Item -Path $Path -Recurse -Force -ErrorAction Stop },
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

    # ChatGPT round-1 P2: the synthetic TestedPaths root created below is this
    # script's own throwaway fixture, not a caller path -- clean it up when
    # the run is done instead of leaving it behind in $env:TEMP.
    $createdSyntheticRoot = $null
    if (-not $TestedPaths -or $TestedPaths.Count -eq 0) {
        $syntheticRoot = Join-Path $env:TEMP ("row157-preflight-" + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $syntheticRoot -Force | Out-Null
        $createdSyntheticRoot = $syntheticRoot
        $TestedPaths = @($RepoRoot, $syntheticRoot)
    }

    try {
        # ChatGPT round-1 P1 #2: bind identity at the START of the run (this
        # snapshot, used by Get-RepoIdentityStabilityCheck below) in addition
        # to the existing start-of-run Get-RepoIdentityCheck, so a move
        # between start and end is caught rather than only checked once.
        $identityStartError = $null
        try {
            $identityStartSnapshot = Get-RepoIdentitySnapshot -RepoRoot $RepoRoot -InvokeGit $InvokeGit
        }
        catch {
            $identityStartSnapshot = $null
            $identityStartError = $_.Exception.Message
        }

        $checks = @(
            (Get-RepoIdentityCheck -RepoRoot $RepoRoot -ExpectedHead $ExpectedHead -InvokeGit $InvokeGit)
            (Get-HostToolchainCheck -GetOsInfo $GetOsInfo -InvokeRustc $InvokeRustc -InvokeCargo $InvokeCargo)
            (Get-ElevationCheck -GetIdentity $GetIdentity)
            (Get-DefenderExclusionCheck -TestedPaths $TestedPaths -GetMpPreference $GetMpPreference)
            (Get-ControlledFolderAccessCheck -GetMpPreference $GetMpPreference)
            (Invoke-FilesystemSmokeProbe -TestedPaths $TestedPaths -NewItem $NewItem -RenameItem $RenameItem -RemoveItem $RemoveItem)
            (Invoke-ExecutableLaunchSmokeProbe -StartProcess $StartSmokeProcess)
            (Get-HelperBinaryCheck -HelperBinaryPaths $HelperBinaryPaths -LaunchHelpers:$LaunchHelpers -HelperLaunchArgs $HelperLaunchArgs -GetHash $GetHash -StartProcess $StartHelperProcess)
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
        $safety = Test-SafeOutputJsonPath -Path $OutputJsonPath
        if (-not $safety.Ok) {
            Write-Output ''
            Write-Output "OutputJsonPath REJECTED: $($safety.Reason) -- JSON was NOT written."
        }
        else {
            $result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputJsonPath -Encoding utf8 -NoClobber
            Write-Output ''
            Write-Output "JSON written to $OutputJsonPath"
        }
    }

    exit 0
}
