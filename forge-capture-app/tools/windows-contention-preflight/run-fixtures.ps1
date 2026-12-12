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

Write-Output 'Fixture: complete positive run -- every check returns READY, overall disposition says READY'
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
    # Exercise every check function directly with all-success fakes, mirroring
    # what Invoke-ContentionPreflight aggregates, without spawning real
    # processes or touching real Defender state.
    $checks = @(
        (Get-RepoIdentityCheck -RepoRoot $tmpBase2 -InvokeGit $fakeGitClean)
        (Get-HostToolchainCheck -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' })
        (Get-ElevationCheck)
        (Get-DefenderExclusionCheck -TestedPaths @($tmpBase2) -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @($tmpBase2) } })
        (Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = 0 } })
        (Invoke-FilesystemSmokeProbe -TestedPaths @($tmpBase2))
        (Invoke-ExecutableLaunchSmokeProbe)
        (Get-HelperBinaryCheck -HelperBinaryPaths @($fakeHelperPath2))
    )
    $allReady = @($checks | Where-Object { $_.Verdict -ne 'READY' }).Count -eq 0
    if (-not $allReady) {
        $bad = $checks | Where-Object { $_.Verdict -ne 'READY' } | ForEach-Object { "$($_.Name)=$($_.Verdict) ($($_.Detail))" }
        Write-Output "FAIL: expected an all-READY positive run, got: $($bad -join '; ')"
        $script:failures++
    }
    else {
        $script:passed++
    }
}
finally {
    Remove-Item -Path $tmpBase2 -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output ''
Write-Output "Fixtures complete: $passed passed, $failures failed."
if ($failures -gt 0) { exit 1 } else { exit 0 }
