<#
.SYNOPSIS
  Fixture tests for preflight.ps1 (row 157). Self-contained -- no Pester
  dependency, since only Pester 3.4 (legacy syntax) is guaranteed present on
  this host and version drift is not worth the risk for a small diagnostic
  tool. Exits 0 only if every fixture's assertions pass.

.DESCRIPTION
  Each fixture dot-sources preflight.ps1 to get its functions, then calls the
  relevant check function with fake scriptblocks standing in for the real
  cmdlets/processes, so the fixtures never touch a real Defender setting, a
  real file outside a throwaway temp dir, or a real process.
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

Write-Output 'Fixture: unavailable Defender cmdlets (Get-MpPreference throws "not recognized")'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\x') -GetMpPreference { throw 'The term ''Get-MpPreference'' is not recognized' }
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict when cmdlet unavailable'

Write-Output 'Fixture: Defender access denied (bare-string placeholder, not a real exclusion list)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\x') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = 'N/A: Must be an administrator and running with elevated permissions to view this setting.' }
}
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict on access-denied placeholder (bare string)'
Assert-Match $r.Detail 'placeholder' 'Defender detail should name the placeholder, not report a real exclusion list'

Write-Output 'Fixture: Defender access denied -- REAL shape observed on this host (single-element System.String[], not a bare string)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\x') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = [string[]]@('N/A: Must be an administrator to view exclusions') }
}
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict on access-denied placeholder (array-wrapped, the real on-host shape)'
Assert-Match $r.Detail 'placeholder' 'Defender detail should name the placeholder even when array-wrapped'

Write-Output 'Fixture: Defender genuinely readable, path IS excluded'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\real\path', 'C:\other') }
}
Assert-Equal $r.Verdict 'READY' 'Defender check verdict when genuinely readable'
Assert-Match $r.Detail 'excluded:True' 'Defender detail should show the tested path as excluded'

Write-Output 'Fixture: Defender path match -- sibling C:\foobar must NOT inherit C:\foo exclusion (round-1 P1 #4)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\foobar') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\foo') }
}
Assert-Equal $r.Verdict 'READY' 'Defender check verdict with a sibling path (readable, just not excluded)'
Assert-Match $r.Detail 'excluded:False' 'A sibling path (C:\foobar) must NOT be reported as excluded by a C:\foo exclusion'

Write-Output 'Fixture: Defender path match -- true child C:\foo\bar DOES inherit C:\foo exclusion (round-1 P1 #4)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\foo\bar') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\foo') }
}
Assert-Equal $r.Verdict 'READY' 'Defender check verdict with a true child path'
Assert-Match $r.Detail 'excluded:True' 'A true subdirectory (C:\foo\bar) of an excluded C:\foo must be reported as excluded'

Write-Output 'Fixture: Defender exclusion list with a null entry is ambiguous -- UNPROVED, not READY (round-1 P1 #4)'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\real\path', $null) }
}
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict when the exclusion list contains a null/ambiguous entry'
Assert-Match $r.Detail 'ambiguous' 'Defender detail should name the ambiguous shape, not report a confident exclusion list'

Write-Output 'Fixture: Controlled Folder Access unreadable (access denied)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { throw 'Access is denied' }
Assert-Equal $r.Verdict 'UNPROVED' 'CFA check verdict on access denied'

Write-Output 'Fixture: Controlled Folder Access readable'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = 0 } }
Assert-Equal $r.Verdict 'READY' 'CFA check verdict when readable'

Write-Output 'Fixture: non-elevated host -- elevation check still READY, reports elevated=false'
$fakeIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$r = Get-ElevationCheck -GetIdentity { $fakeIdentity }
Assert-Equal $r.Verdict 'READY' 'Elevation check always READY (it never fails to answer true/false)'
Assert-Match $r.Detail 'elevated=' 'Elevation detail should report elevated=<bool>'

Write-Output 'Fixture: host toolchain -- rustc/cargo not found on PATH'
$r = Get-HostToolchainCheck -GetOsInfo { throw 'blocked' } -InvokeRustc { throw 'not recognized' } -InvokeCargo { throw 'not recognized' }
Assert-Equal $r.Verdict 'BLOCKED' 'Host toolchain check verdict when nothing resolves'

Write-Output 'Fixture: host toolchain -- rustc resolves, cargo does not (partial = UNPROVED)'
$r = Get-HostToolchainCheck -GetOsInfo { throw 'blocked' } -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { throw 'not recognized' }
Assert-Equal $r.Verdict 'UNPROVED' 'Host toolchain check verdict when partially resolved'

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

Write-Output 'Fixture: ConvertTo-WindowsArgumentString escapes a space AND a quote in the same argument (round-1 P1 #3)'
$escaped = ConvertTo-WindowsArgumentString -ArgumentList @('arg with "quote" and space')
Assert-Equal $escaped '"arg with \"quote\" and space"' 'Argument with both a space and a quote must be escaped per CommandLineToArgvW rules, not naively joined'

Write-Output 'Fixture: helper launch exits nonzero (not a timeout) -- UNPROVED, not a false READY (round-1 P1 #3)'
$fakeHelperPath0 = Join-Path $env:TEMP ("row157-fixture-helper-nonzero-" + [Guid]::NewGuid().ToString('N') + '.exe')
Set-Content -Path $fakeHelperPath0 -Value 'not a real binary' -Encoding ascii
try {
    $fakeProcNonzero = [PSCustomObject]@{ ExitCode = 1 }
    $fakeProcNonzero | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) return $true }
    $r = Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPath0) -LaunchHelpers `
        -GetHash { param($Path) 'FAKEHASH' } `
        -StartProcess { param($FilePath, $ArgumentList) $fakeProcNonzero }
    Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict when the launched helper exits nonzero (previously silently READY)'
    Assert-Match $r.Detail 'exitCode:1' 'Helper-binary detail should surface the nonzero exit code'
    if ($r.Errors.Count -eq 0) { Write-Output 'FAIL: expected a captured error on nonzero helper exit code'; $script:failures++ } else { $script:passed++ }
}
finally {
    Remove-Item -Path $fakeHelperPath0 -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: failed helper launch -- Start-Process throws, reported UNPROVED with captured error'
$fakeHelperPath = Join-Path $env:TEMP ("row157-fixture-helper-" + [Guid]::NewGuid().ToString('N') + '.exe')
Set-Content -Path $fakeHelperPath -Value 'not a real binary' -Encoding ascii
try {
    $r = Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPath) -LaunchHelpers `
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

Write-Output 'Fixture: repo identity stability -- end-of-run HEAD matches start -- READY (round-1 P1 #2)'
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

Write-Output 'Fixture: repo identity stability -- mid-run worktree move (HEAD changes) is caught, BLOCKED invalid (round-1 P1 #2)'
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

Write-Output 'Fixture: repo identity stability -- mid-run cleanliness change (clean -> dirty) is also caught (round-1 P1 #2)'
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

Write-Output 'Fixture: Test-SafeOutputJsonPath -- wildcard path rejected outright (round-1 P1 #1)'
$safety = Test-SafeOutputJsonPath -Path 'C:\temp\row157-out-*.json'
Assert-Equal $safety.Ok $false 'A wildcard OutputJsonPath must be rejected outright'

Write-Output 'Fixture: Test-SafeOutputJsonPath -- already-existing file rejected outright (round-1 P1 #1)'
$existingPath = Join-Path $env:TEMP ("row157-fixture-existing-" + [Guid]::NewGuid().ToString('N') + '.json')
Set-Content -Path $existingPath -Value '{}' -Encoding ascii
try {
    $safety = Test-SafeOutputJsonPath -Path $existingPath
    Assert-Equal $safety.Ok $false 'An OutputJsonPath that already exists must never be silently overwritten'
}
finally {
    Remove-Item -Path $existingPath -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: Test-SafeOutputJsonPath -- fresh non-wildcard path in an existing directory is accepted'
$freshPath = Join-Path $env:TEMP ("row157-fixture-fresh-" + [Guid]::NewGuid().ToString('N') + '.json')
$safety = Test-SafeOutputJsonPath -Path $freshPath
Assert-Equal $safety.Ok $true 'A fresh, non-wildcard, non-existing OutputJsonPath in an existing directory must be accepted'

Write-Output 'Fixture: worktree dirty (uncommitted changes) -- still READY, cleanliness is evidence not a failure'
$fakeGitDirty = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'cafebabecafebabecafebabecafebabecafebabe' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; ' M some/file.rs' }
    }
}
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -InvokeGit $fakeGitDirty
Assert-Equal $r.Verdict 'READY' 'Repo identity check verdict with a dirty worktree (evidence-only, not pass/fail)'
Assert-Match $r.Detail 'worktreeClean=False' 'Repo identity detail should report worktreeClean=False'

Write-Output 'Fixture: complete positive run -- calls the real Invoke-ContentionPreflight aggregator end to end (round-1 P2: this previously bypassed the production code path)'
$tmpBase2 = Join-Path $env:TEMP ("row157-fixture-positive-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpBase2 -Force | Out-Null
$fakeHelperPath2 = Join-Path $tmpBase2 'helper.exe'
Set-Content -Path $fakeHelperPath2 -Value 'fake helper contents' -Encoding ascii
try {
    $fakeGitClean = {
        param($RepoRoot, $GitArgs)
        switch -Regex ($GitArgs -join ' ') {
            'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'abc123abc123abc123abc123abc123abc123abcd' }
            'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
            'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
        }
    }
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBase2 -TestedPaths @($tmpBase2) -HelperBinaryPaths @($fakeHelperPath2) `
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

Write-Output 'Fixture: synthetic-root cleanup -- when no TestedPaths supplied, the orchestrator deletes its own synthetic temp root when done (round-1 P2)'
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
