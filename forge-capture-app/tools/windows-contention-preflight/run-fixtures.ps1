<#
.SYNOPSIS
  Fixture tests for preflight.ps1 (row 157). Self-contained -- no Pester
  dependency, since only Pester 3.4 (legacy syntax) is guaranteed present on
  this host and version drift is not worth the risk for a small diagnostic
  tool. Exits 0 only if every fixture's assertions pass.

.DESCRIPTION
  Each fixture dot-sources preflight.ps1 to get its functions, then calls the
  relevant check function (or the real Invoke-ContentionPreflight aggregator)
  with fake scriptblocks standing in for the real cmdlets/processes, so the
  fixtures never touch a real Defender setting, a real file outside a
  throwaway temp dir, or a real process -- except where a fixture explicitly
  says it performs a real, non-fixture smoke test.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptPath = Join-Path $PSScriptRoot 'preflight.ps1'
. $scriptPath -RepoRoot $PSScriptRoot *> $null  # dot-source only; orchestration guard prevents it running

$failures = 0
$passed = 0

function Assert-Equal {
    param($Actual, $Expected, [string]$Message)
    if ($Actual -ne $Expected) {
        Write-Output "FAIL: $Message -- expected [$Expected] got [$Actual]"
        $script:failures++
    }
    else {
        $script:passed++
    }
}

function Assert-Match {
    param([string]$Actual, [string]$Pattern, [string]$Message)
    if ($Actual -notmatch $Pattern) {
        Write-Output "FAIL: $Message -- '$Actual' does not match /$Pattern/"
        $script:failures++
    }
    else {
        $script:passed++
    }
}

function Assert-True {
    param([bool]$Actual, [string]$Message)
    if (-not $Actual) {
        Write-Output "FAIL: $Message"
        $script:failures++
    }
    else {
        $script:passed++
    }
}

# ===========================================================================
# Defender exclusion visibility
# ===========================================================================

Write-Output 'Fixture: unavailable Defender cmdlets (Get-MpPreference throws "not recognized")'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\x') -GetMpPreference { throw 'The term ''Get-MpPreference'' is not recognized' }
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict when cmdlet unavailable'

Write-Output 'Fixture: Defender access denied (bare-string placeholder, not a real exclusion list)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\x') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = 'N/A: Must be an administrator and running with elevated permissions to view this setting.' }
}
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict on access-denied placeholder (bare string)'
Assert-Match $r.Detail 'placeholders' 'Defender detail should name the placeholder, not report a real exclusion list'

Write-Output 'Fixture: Defender access denied -- REAL shape observed on this host (single-element System.String[], not a bare string)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\x') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = [string[]]@('N/A: Must be an administrator to view exclusions') }
}
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict on access-denied placeholder (array-wrapped, the real on-host shape)'
Assert-Match $r.Detail 'placeholders' 'Defender detail should name the placeholder even when array-wrapped'

Write-Output 'Fixture: Defender genuinely readable, path IS excluded'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\real\path', 'C:\other') }
}
Assert-Equal $r.Verdict 'READY' 'Defender check verdict when genuinely readable'
Assert-Match $r.Detail 'excluded:True' 'Defender detail should show the tested path as excluded'
Assert-Match $r.Detail 'CONFIGURED exclusions only' 'Defender READY detail must disclose the configured-vs-effective limitation'

Write-Output 'Fixture: Defender path match -- sibling C:\foobar must NOT inherit C:\foo exclusion'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\foobar') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\foo') }
}
Assert-Equal $r.Verdict 'READY' 'Defender check verdict with a sibling path (readable, just not excluded)'
Assert-Match $r.Detail 'excluded:False' 'A sibling path (C:\foobar) must NOT be reported as excluded by a C:\foo exclusion'

Write-Output 'Fixture: Defender path match -- true child C:\foo\bar DOES inherit C:\foo exclusion'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\foo\bar') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\foo') }
}
Assert-Equal $r.Verdict 'READY' 'Defender check verdict with a true child path'
Assert-Match $r.Detail 'excluded:True' 'A true subdirectory (C:\foo\bar) of an excluded C:\foo must be reported as excluded'

Write-Output 'Fixture: Defender exclusion list with a null entry is ambiguous -- UNPROVED, not READY'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\real\path', $null) }
}
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict when the exclusion list contains a null/ambiguous entry'
Assert-Match $r.Detail 'ambiguous' 'Defender detail should name the ambiguous shape, not report a confident exclusion list'

Write-Output 'Fixture: Defender mixed real-path + placeholder entries in the SAME list -- UNPROVED (round-3 P1 #4)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\real\path', 'N/A: Must be an administrator to view exclusions') }
}
Assert-Equal $r.Verdict 'UNPROVED' 'A mixed list of one real path and one placeholder must not be treated as authoritative'
Assert-Match $r.Detail 'placeholders' 'Detail should name the placeholder entry even when mixed with a real path'

Write-Output 'Fixture: Defender exclusion entry with unsupported syntax (wildcard) -- UNPROVED, never guess-matched (round-3 P1 #4)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\temp\foo') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\temp\*') }
}
Assert-Equal $r.Verdict 'UNPROVED' 'A wildcard exclusion entry must not be guess-matched against a tested path'
Assert-Match $r.Detail 'guess-match' 'Detail should explain the unsupported-syntax refusal'

Write-Output 'Fixture: Defender exclusion entry with an environment-variable token -- UNPROVED (round-3 P1 #4)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\temp\foo') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('%TEMP%\foo') }
}
Assert-Equal $r.Verdict 'UNPROVED' 'An %env% exclusion entry must not be guess-matched'

Write-Output 'Fixture: Defender exclusion entry that is a relative path -- UNPROVED (round-3 P1 #4)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\temp\foo') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('relative\path') }
}
Assert-Equal $r.Verdict 'UNPROVED' 'A relative-path exclusion entry must not be guess-matched'

# ===========================================================================
# Controlled Folder Access
# ===========================================================================

Write-Output 'Fixture: Controlled Folder Access unreadable (access denied)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { throw 'Access is denied' }
Assert-Equal $r.Verdict 'UNPROVED' 'CFA check verdict on access denied'

Write-Output 'Fixture: Controlled Folder Access readable, recognized value'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = 0 } }
Assert-Equal $r.Verdict 'READY' 'CFA check verdict when readable and recognized'

Write-Output 'Fixture: Controlled Folder Access -- unrecognized/unknown numeric value -- UNPROVED, not READY (round-3 P1 #4)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = 99 } }
Assert-Equal $r.Verdict 'UNPROVED' 'An unrecognized CFA value must never be reported READY'
Assert-Match $r.Detail 'unrecognized' 'Detail should name the value as unrecognized'

# ===========================================================================
# Elevation state -- genuinely asserted, not assumed from the real session
# ===========================================================================

Write-Output 'Fixture: elevation check genuinely asserts elevated=False deterministically (round-3 P2)'
$r = Get-ElevationCheck -GetIdentity { 'fake-identity' } -IsElevated { param($Identity) $false }
Assert-Equal $r.Verdict 'READY' 'Elevation check always READY (it never fails to answer true/false)'
Assert-Match $r.Detail 'elevated=False' 'Elevation detail must deterministically report elevated=False, not assume it from the real session'

Write-Output 'Fixture: elevation check genuinely asserts elevated=True deterministically (round-3 P2)'
$r = Get-ElevationCheck -GetIdentity { 'fake-identity' } -IsElevated { param($Identity) $true }
Assert-Equal $r.Verdict 'READY' 'Elevation check always READY'
Assert-Match $r.Detail 'elevated=True' 'Elevation detail must deterministically report elevated=True'

# ===========================================================================
# Host toolchain
# ===========================================================================

Write-Output 'Fixture: host toolchain -- rustc/cargo not found on PATH'
$r = Get-HostToolchainCheck -GetOsInfo { throw 'blocked' } -InvokeRustc { throw 'not recognized' } -InvokeCargo { throw 'not recognized' }
Assert-Equal $r.Verdict 'BLOCKED' 'Host toolchain check verdict when nothing resolves'

Write-Output 'Fixture: host toolchain -- rustc resolves, cargo does not (partial = UNPROVED)'
$r = Get-HostToolchainCheck -GetOsInfo { throw 'blocked' } -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { throw 'not recognized' }
Assert-Equal $r.Verdict 'UNPROVED' 'Host toolchain check verdict when partially resolved'

# ===========================================================================
# Filesystem smoke probe
# ===========================================================================

Write-Output 'Fixture: filesystem smoke probe -- path with spaces and non-ASCII separator succeeds'
$tmpBase = Join-Path $env:TEMP ("row157-fixture " + [char]0x00E9 + "-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpBase -Force | Out-Null
try {
    $r = Invoke-FilesystemSmokeProbe -TestedPaths @($tmpBase)
    Assert-Equal $r.Verdict 'READY' 'Filesystem smoke probe on a path containing spaces/non-ASCII should succeed'
}
finally {
    Remove-Item -Path $tmpBase -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: filesystem smoke probe -- forced failure on rename is reported BLOCKED, not swallowed'
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewItem { param($Path, $Type) } `
    -RenameItem { param($Path, $NewName) throw 'simulated rename failure' } `
    -RemoveItem { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict on forced failure'
if ($r.Errors.Count -eq 0) { Write-Output 'FAIL: expected a captured error on forced filesystem failure'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- never attempts cleanup for an artifact it did not create (round-3 P2)'
$script:removeCalledFsProbe = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewItem { param($Path, $Type) throw 'simulated create failure' } `
    -RenameItem { param($Path, $NewName) } `
    -RemoveItem { param($Path) $script:removeCalledFsProbe = $true }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when creation itself fails'
if ($script:removeCalledFsProbe) { Write-Output 'FAIL: RemoveItem must not be called when nothing was created'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- a cleanup failure is reported in Errors, not swallowed (round-3 P2)'
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewItem { param($Path, $Type) } `
    -RenameItem { param($Path, $NewName) throw 'simulated rename failure' } `
    -RemoveItem { param($Path) throw 'simulated cleanup failure' }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when both the probe and its cleanup fail'
Assert-Match ($r.Errors -join ' ; ') 'cleanup' 'A cleanup failure must be reported in Errors, not swallowed'

# ===========================================================================
# ConvertTo-WindowsArgumentString / helper-binary launch safety
# ===========================================================================

Write-Output 'Fixture: ConvertTo-WindowsArgumentString escapes a space AND a quote in the same argument'
$escaped = ConvertTo-WindowsArgumentString -ArgumentList @('arg with "quote" and space')
Assert-Equal $escaped '"arg with \"quote\" and space"' 'Argument with both a space and a quote must be escaped per CommandLineToArgvW rules, not naively joined'

Write-Output 'Fixture: helper launch exits nonzero (not a timeout) -- UNPROVED, not a false READY'
$fakeHelperPath0 = Join-Path $env:TEMP ("row157-fixture-helper-nonzero-" + [Guid]::NewGuid().ToString('N') + '.exe')
Set-Content -Path $fakeHelperPath0 -Value 'not a real binary' -Encoding ascii
try {
    $fakeProcNonzero = [PSCustomObject]@{ ExitCode = 1 }
    $fakeProcNonzero | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) return $true }
    $r = Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPath0) -LaunchHelpers -AllowedHelperLaunchPaths @($fakeHelperPath0) `
        -GetHash { param($Path) 'FAKEHASH' } `
        -StartProcess { param($FilePath, $ArgumentList) $fakeProcNonzero }
    Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict when the launched helper exits nonzero (previously silently READY)'
    Assert-Match $r.Detail 'exitCode:1' 'Helper-binary detail should surface the nonzero exit code'
    if ($r.Errors.Count -eq 0) { Write-Output 'FAIL: expected a captured error on nonzero helper exit code'; $script:failures++ } else { $script:passed++ }
}
finally {
    Remove-Item -Path $fakeHelperPath0 -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: helper launch timeout triggers Kill() cleanup (round-3 P1 #3)'
$script:killCalledHelper = $false
$fakeProcTimeout = [PSCustomObject]@{ ExitCode = $null }
$fakeProcTimeout | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) return $false }
$fakeProcTimeout | Add-Member -MemberType ScriptMethod -Name Kill -Value { $script:killCalledHelper = $true }
$fakeHelperPathTimeout = Join-Path $env:TEMP ("row157-fixture-helper-timeout-" + [Guid]::NewGuid().ToString('N') + '.exe')
Set-Content -Path $fakeHelperPathTimeout -Value 'not a real binary' -Encoding ascii
try {
    $r = Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPathTimeout) -LaunchHelpers -AllowedHelperLaunchPaths @($fakeHelperPathTimeout) `
        -GetHash { param($Path) 'FAKEHASH' } `
        -StartProcess { param($FilePath, $ArgumentList) $fakeProcTimeout }
    Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict on a launch timeout'
    Assert-Match $r.Detail 'timeout' 'Helper-binary detail should name the timeout'
    if (-not $script:killCalledHelper) { Write-Output 'FAIL: expected Kill() to be called on a launch timeout'; $script:failures++ } else { $script:passed++ }
}
finally {
    Remove-Item -Path $fakeHelperPathTimeout -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: helper launch requested but path is NOT allowlisted -- refused, StartProcess never invoked (round-3 P1 #3)'
$fakeHelperPathUnsafe = Join-Path $env:TEMP ("row157-fixture-helper-unsafe-" + [Guid]::NewGuid().ToString('N') + '.exe')
Set-Content -Path $fakeHelperPathUnsafe -Value 'not a real binary' -Encoding ascii
try {
    $r = Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPathUnsafe) -LaunchHelpers -AllowedHelperLaunchPaths @() `
        -GetHash { param($Path) 'FAKEHASH' } `
        -StartProcess { param($FilePath, $ArgumentList) throw 'StartProcess must never be called for a non-allowlisted path' }
    Assert-Equal $r.Verdict 'UNPROVED' 'A non-allowlisted launch request must be refused, not attempted'
    Assert-Match $r.Detail 'notAllowlisted' 'Detail should say the launch was refused as not allowlisted'
}
finally {
    Remove-Item -Path $fakeHelperPathUnsafe -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: helper binary existence/hash WITHOUT -LaunchHelpers -- explicit "launch=notRequested", still READY (round-3 P1 #3)'
$fakeHelperPathNoLaunch = Join-Path $env:TEMP ("row157-fixture-helper-nolaunch-" + [Guid]::NewGuid().ToString('N') + '.exe')
Set-Content -Path $fakeHelperPathNoLaunch -Value 'not a real binary' -Encoding ascii
try {
    $r = Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPathNoLaunch) -GetHash { param($Path) 'FAKEHASH' }
    Assert-Equal $r.Verdict 'READY' 'Existence/hash evidence without a launch request should still be READY'
    Assert-Match $r.Detail 'notRequested' 'Detail must explicitly distinguish "not requested" from "failed" or "refused"'
}
finally {
    Remove-Item -Path $fakeHelperPathNoLaunch -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: failed helper launch -- Start-Process throws, reported UNPROVED with captured error'
$fakeHelperPath = Join-Path $env:TEMP ("row157-fixture-helper-" + [Guid]::NewGuid().ToString('N') + '.exe')
Set-Content -Path $fakeHelperPath -Value 'not a real binary' -Encoding ascii
try {
    $r = Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPath) -LaunchHelpers -AllowedHelperLaunchPaths @($fakeHelperPath) `
        -GetHash { param($Path) 'FAKEHASH' } `
        -StartProcess { param($FilePath, $ArgumentList) throw 'simulated launch failure' }
    Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict on failed launch'
    if ($r.Errors.Count -eq 0) { Write-Output 'FAIL: expected a captured error on failed helper launch'; $script:failures++ } else { $script:passed++ }
}
finally {
    Remove-Item -Path $fakeHelperPath -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: helper binary path missing -- UNPROVED, never silently skipped'
$r = Get-HelperBinaryCheck -HelperBinaryPaths @('C:\does\not\exist\helper.exe')
Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict when the path does not exist'
Assert-Match $r.Detail 'missing' 'Helper-binary detail should say the path is missing'

Write-Output 'Fixture: no helper binary paths supplied at all -- UNPROVED, not READY-by-default'
$r = Get-HelperBinaryCheck -HelperBinaryPaths @()
Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict when no paths supplied'

# ===========================================================================
# Executable launch smoke probe
# ===========================================================================

Write-Output 'Fixture: executable launch smoke probe -- nonzero exit is BLOCKED, not READY (round-3 P1 #3)'
$fakeProcBadExit = [PSCustomObject]@{ ExitCode = 7 }
$fakeProcBadExit | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) return $true }
$r = Invoke-ExecutableLaunchSmokeProbe -StartProcess { param($FilePath, $ArgumentList) $fakeProcBadExit }
Assert-Equal $r.Verdict 'BLOCKED' 'A nonzero exit from the synthetic launch probe must not be reported READY'

# ===========================================================================
# Repo identity: ExpectedHead mandatory, canonical-ref requirement
# ===========================================================================

Write-Output 'Fixture: stale HEAD / worktree moved since the run was requested -- BLOCKED, receipt invalid'
$fakeGit = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
    }
}
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead '0000000000000000000000000000000000000000' -InvokeGit $fakeGit
Assert-Equal $r.Verdict 'BLOCKED' 'Repo identity check verdict on stale/mismatched expected HEAD'
Assert-Match $r.Detail 'Stale HEAD' 'Repo identity detail should name the staleness explicitly'

Write-Output 'Fixture: no -ExpectedHead supplied at all -- UNPROVED, never READY (mandatory input missing) (round-3 P1 #2)'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -InvokeGit $fakeGit
Assert-Equal $r.Verdict 'UNPROVED' 'Missing -ExpectedHead must never produce a READY identity result'
Assert-Match $r.Detail 'mandatory' 'Detail should explain ExpectedHead is mandatory for READY'

Write-Output 'Fixture: worktree dirty (uncommitted changes) -- still READY given a matching ExpectedHead + canonical ref'
$fakeGitDirty = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'cafebabecafebabecafebabecafebabecafebabe' }
        'symbolic-full-name'         { $global:LASTEXITCODE = 0; 'origin/main' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; ' M some/file.rs' }
    }
}
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'cafebabecafebabecafebabecafebabecafebabe' -InvokeGit $fakeGitDirty
Assert-Equal $r.Verdict 'READY' 'Repo identity check verdict with a dirty worktree (evidence-only, not pass/fail)'
Assert-Match $r.Detail 'worktreeClean=False' 'Repo identity detail should report worktreeClean=False'

Write-Output 'Fixture: detached HEAD -- BLOCKED, not a canonical trackable ref (round-3 P1 #2)'
$fakeGitDetached = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'cccc333333333333333333333333333333cccc' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'HEAD' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
    }
}
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'cccc333333333333333333333333333333cccc' -InvokeGit $fakeGitDetached
Assert-Equal $r.Verdict 'BLOCKED' 'Detached HEAD must not be reported READY -- not a canonical trackable ref'
Assert-Match $r.Detail 'canonical' 'Detail should explain the canonical-ref requirement'

Write-Output 'Fixture: branch with no upstream configured -- BLOCKED (round-3 P1 #2)'
$fakeGitNoUpstream = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'dddd444444444444444444444444444444dddd' }
        'symbolic-full-name'         { $global:LASTEXITCODE = 1; 'fatal: no upstream configured for branch' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'feature/local-only' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
    }
}
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'dddd444444444444444444444444444444dddd' -InvokeGit $fakeGitNoUpstream
Assert-Equal $r.Verdict 'BLOCKED' 'Branch with no upstream must not be reported READY'

# ===========================================================================
# Repo identity stability across the run (start vs. end)
# ===========================================================================

Write-Output 'Fixture: repo identity stability -- end-of-run HEAD matches start -- READY'
$startSnapStable = [PSCustomObject]@{ Head = 'aaaa111111111111111111111111111111aaaa'; Branch = 'main'; IsClean = $true; DirtyCount = 0 }
$fakeGitSameHead = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'aaaa111111111111111111111111111111aaaa' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
    }
}
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapStable -InvokeGit $fakeGitSameHead
Assert-Equal $r.Verdict 'READY' 'Identity stability check verdict when HEAD/cleanliness is unchanged end to end'
Assert-Match $r.Detail 'endpoint-only' 'READY detail must state the endpoint-only limitation explicitly, not imply full coverage'

Write-Output 'Fixture: repo identity stability -- mid-run worktree move (HEAD changes) is caught, BLOCKED invalid'
$startSnapMoved = [PSCustomObject]@{ Head = 'aaaa111111111111111111111111111111aaaa'; Branch = 'main'; IsClean = $true; DirtyCount = 0 }
$fakeGitMovedHead = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'bbbb222222222222222222222222222222bbbb' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
    }
}
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapMoved -InvokeGit $fakeGitMovedHead
Assert-Equal $r.Verdict 'BLOCKED' 'Identity stability check must catch a mid-run worktree/HEAD move and invalidate the result'
Assert-Match $r.Detail 'moved during this run' 'Identity stability detail should name the move explicitly'

Write-Output 'Fixture: repo identity stability -- mid-run cleanliness change (clean -> dirty) is also caught'
$startSnapClean = [PSCustomObject]@{ Head = 'aaaa111111111111111111111111111111aaaa'; Branch = 'main'; IsClean = $true; DirtyCount = 0 }
$fakeGitBecameDirty = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'aaaa111111111111111111111111111111aaaa' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; ' M some/file.rs' }
    }
}
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapClean -InvokeGit $fakeGitBecameDirty
Assert-Equal $r.Verdict 'BLOCKED' 'Identity stability check must catch a mid-run clean->dirty transition and invalidate the result'

# ===========================================================================
# Full-orchestration fixtures: drive Invoke-ContentionPreflight itself
# ===========================================================================

Write-Output 'Fixture: orchestration -- mid-run worktree movement caught through the REAL aggregator, not just the comparison function in isolation (round-3 P1 #2)'
$script:orchHeadCallCount = 0
$fakeGitOrchMove = {
    param($RepoRoot, $GitArgs)
    $argStr = $GitArgs -join ' '
    switch -Regex ($argStr) {
        'rev-parse HEAD$' {
            $script:orchHeadCallCount++
            $global:LASTEXITCODE = 0
            if ($script:orchHeadCallCount -eq 1) { 'aaaa111111111111111111111111111111aaaa' } else { 'bbbb222222222222222222222222222222bbbb' }
        }
        'symbolic-full-name'          { $global:LASTEXITCODE = 0; 'origin/main' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'          { $global:LASTEXITCODE = 0; '' }
    }
}
$tmpBaseOrchMove = Join-Path $env:TEMP ("row157-fixture-orchmove-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpBaseOrchMove -Force | Out-Null
try {
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseOrchMove -TestedPaths @($tmpBaseOrchMove) -ExpectedHead 'aaaa111111111111111111111111111111aaaa' `
        -InvokeGit $fakeGitOrchMove `
        -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
        -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
        -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @($tmpBaseOrchMove); EnableControlledFolderAccess = 0 } }
    $identityCheckResult = $result.Checks | Where-Object { $_.Name -eq 'RepoIdentityAndWorktreeCleanliness' }
    $stabilityCheckResult = $result.Checks | Where-Object { $_.Name -eq 'RepoIdentityStableAcrossRun' }
    Assert-Equal $identityCheckResult.Verdict 'READY' 'The start-of-run identity check should be READY (head matched ExpectedHead at that point)'
    Assert-Equal $stabilityCheckResult.Verdict 'BLOCKED' 'The end-of-run stability check, driven through the real aggregator, must catch the mid-run move'
    Assert-Match $result.OverallDisposition '^BLOCKED' 'A mid-run identity move must flip the WHOLE result to BLOCKED even though the start-of-run check alone was READY'
}
finally {
    Remove-Item -Path $tmpBaseOrchMove -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: orchestration -- negative/mixed-outcome run (Defender UNPROVED, HostToolchain BLOCKED) surfaces correctly, not just the positive path (round-3 P2)'
$tmpBaseNeg = Join-Path $env:TEMP ("row157-fixture-negative-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpBaseNeg -Force | Out-Null
try {
    $fakeGitCleanNeg = {
        param($RepoRoot, $GitArgs)
        switch -Regex ($GitArgs -join ' ') {
            'rev-parse HEAD$'             { $global:LASTEXITCODE = 0; 'eeee555555555555555555555555555555eeee' }
            'symbolic-full-name'          { $global:LASTEXITCODE = 0; 'origin/main' }
            'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
            'status --porcelain'          { $global:LASTEXITCODE = 0; '' }
        }
    }
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseNeg -TestedPaths @($tmpBaseNeg) -ExpectedHead 'eeee555555555555555555555555555555eeee' `
        -InvokeGit $fakeGitCleanNeg `
        -GetOsInfo { throw 'blocked' } -InvokeRustc { throw 'not recognized' } -InvokeCargo { throw 'not recognized' } `
        -GetMpPreference { throw 'Access is denied' }
    Assert-Match $result.OverallDisposition '^BLOCKED' 'A genuinely blocked host-toolchain check must surface as overall BLOCKED, not be hidden by other passing checks'
    $hostCheck = $result.Checks | Where-Object { $_.Name -eq 'HostAndToolchain' }
    Assert-Equal $hostCheck.Verdict 'BLOCKED' 'HostAndToolchain must be BLOCKED when every sub-probe throws'
    $defenderCheck = $result.Checks | Where-Object { $_.Name -eq 'DefenderExclusionVisibility' }
    Assert-Equal $defenderCheck.Verdict 'UNPROVED' 'DefenderExclusionVisibility must be UNPROVED when Get-MpPreference is access-denied'
}
finally {
    Remove-Item -Path $tmpBaseNeg -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: complete positive run -- calls the real Invoke-ContentionPreflight aggregator end to end'
$tmpBase2 = Join-Path $env:TEMP ("row157-fixture-positive-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpBase2 -Force | Out-Null
$fakeHelperPath2 = Join-Path $tmpBase2 'helper.exe'
Set-Content -Path $fakeHelperPath2 -Value 'fake helper contents' -Encoding ascii
try {
    $fakeGitClean = {
        param($RepoRoot, $GitArgs)
        switch -Regex ($GitArgs -join ' ') {
            'rev-parse HEAD$'             { $global:LASTEXITCODE = 0; 'abc123abc123abc123abc123abc123abc123abcd' }
            'symbolic-full-name'          { $global:LASTEXITCODE = 0; 'origin/main' }
            'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
            'status --porcelain'          { $global:LASTEXITCODE = 0; '' }
        }
    }
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBase2 -TestedPaths @($tmpBase2) -HelperBinaryPaths @($fakeHelperPath2) `
        -ExpectedHead 'abc123abc123abc123abc123abc123abc123abcd' `
        -InvokeGit $fakeGitClean `
        -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
        -InvokeRustc { 'rustc 1.80.0' } `
        -InvokeCargo { 'cargo 1.80.0' } `
        -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @($tmpBase2); EnableControlledFolderAccess = 0 } } `
        -GetHash { param($Path) 'FAKEHASH' }
    $checks = $result.Checks
    $allReady = @($checks | Where-Object { $_.Verdict -ne 'READY' }).Count -eq 0
    if (-not $allReady) {
        $bad = $checks | Where-Object { $_.Verdict -ne 'READY' } | ForEach-Object { "$($_.Name)=$($_.Verdict) ($($_.Detail))" }
        Write-Output "FAIL: expected an all-READY positive run, got: $($bad -join '; ')"
        $script:failures++
    }
    else {
        $script:passed++
    }
    Assert-Match $result.OverallDisposition '^READY' 'Overall disposition for the positive run must be READY'
    if (-not (Test-Path -LiteralPath $tmpBase2)) {
        Write-Output 'FAIL: the caller-supplied TestedPaths root must never be deleted by the orchestrator'
        $script:failures++
    }
    else {
        $script:passed++
    }
}
finally {
    Remove-Item -Path $tmpBase2 -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: synthetic-root cleanup -- when no TestedPaths supplied, the orchestrator deletes its own synthetic temp root when done'
$beforeTempDirs = @(Get-ChildItem -Path $env:TEMP -Directory -Filter 'row157-preflight-*' -ErrorAction SilentlyContinue).Count
$fakeGitForSynthetic = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'abc123abc123abc123abc123abc123abc123abcd' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
    }
}
$null = Invoke-ContentionPreflight -RepoRoot $PSScriptRoot -InvokeGit $fakeGitForSynthetic `
    -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
    -InvokeRustc { 'rustc 1.80.0' } `
    -InvokeCargo { 'cargo 1.80.0' } `
    -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @(); EnableControlledFolderAccess = 0 } }
$afterTempDirs = @(Get-ChildItem -Path $env:TEMP -Directory -Filter 'row157-preflight-*' -ErrorAction SilentlyContinue).Count
Assert-Equal $afterTempDirs $beforeTempDirs 'Orchestrator must not leave its own synthetic TestedPaths root behind in $env:TEMP'

Write-Output ''
Write-Output "Fixtures complete: $passed passed, $failures failed."
if ($failures -gt 0) { exit 1 } else { exit 0 }
