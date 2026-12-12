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

# A standard 6-case git mock used by most identity fixtures: head/branch/
# status/top-level/upstream/remote all resolve cleanly and consistently for
# RepoRoot 'C:\fake'. Individual fixtures override specific cases to force a
# specific mismatch.
function New-CleanGitMock {
    param(
        [string]$Head = 'aaaa111111111111111111111111111111aaaa',
        [string]$Branch = 'main',
        [string]$Status = '',
        [string]$TopLevel = 'C:\fake',
        [string]$Upstream = 'origin/main',
        [int]$UpstreamExit = 0,
        [string]$Remote = 'https://example.com/onyxgolden/marketplace409.git',
        [int]$RemoteExit = 0
    )
    return {
        param($RepoRoot, $GitArgs)
        $argStr = $GitArgs -join ' '
        switch -Regex ($argStr) {
            'rev-parse HEAD$'             { $global:LASTEXITCODE = 0; $Head }
            'show-toplevel'                { $global:LASTEXITCODE = 0; $TopLevel }
            'symbolic-full-name'           { $global:LASTEXITCODE = $UpstreamExit; $Upstream }
            'rev-parse --abbrev-ref HEAD'  { $global:LASTEXITCODE = 0; $Branch }
            'remote get-url'               { $global:LASTEXITCODE = $RemoteExit; $Remote }
            'status --porcelain'           { $global:LASTEXITCODE = 0; $Status }
        }
    }.GetNewClosure()
}

# ===========================================================================
# Defender exclusion visibility (unchanged from round 3 -- ChatGPT round-3
# verdict says this area is "substantially corrected")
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

Write-Output 'Fixture: Defender genuinely readable, path IS excluded'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\real\path', 'C:\other') }
}
Assert-Equal $r.Verdict 'READY' 'Defender check verdict when genuinely readable'
Assert-Match $r.Detail 'excluded:True' 'Defender detail should show the tested path as excluded'

Write-Output 'Fixture: Defender path match -- sibling C:\foobar must NOT inherit C:\foo exclusion'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\foobar') -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @('C:\foo') } }
Assert-Equal $r.Verdict 'READY' 'Defender check verdict with a sibling path (readable, just not excluded)'
Assert-Match $r.Detail 'excluded:False' 'A sibling path (C:\foobar) must NOT be reported as excluded by a C:\foo exclusion'

Write-Output 'Fixture: Defender path match -- true child C:\foo\bar DOES inherit C:\foo exclusion'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\foo\bar') -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @('C:\foo') } }
Assert-Equal $r.Verdict 'READY' 'Defender check verdict with a true child path'
Assert-Match $r.Detail 'excluded:True' 'A true subdirectory (C:\foo\bar) of an excluded C:\foo must be reported as excluded'

Write-Output 'Fixture: Defender exclusion list with a null entry is ambiguous -- UNPROVED, not READY'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @('C:\real\path', $null) } }
Assert-Equal $r.Verdict 'UNPROVED' 'Defender check verdict when the exclusion list contains a null/ambiguous entry'

Write-Output 'Fixture: Defender mixed real-path + placeholder entries in the SAME list -- UNPROVED'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\real\path') -GetMpPreference {
    [PSCustomObject]@{ ExclusionPath = @('C:\real\path', 'N/A: Must be an administrator to view exclusions') }
}
Assert-Equal $r.Verdict 'UNPROVED' 'A mixed list of one real path and one placeholder must not be treated as authoritative'

Write-Output 'Fixture: Defender exclusion entry with unsupported syntax (wildcard) -- UNPROVED, never guess-matched'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\temp\foo') -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @('C:\temp\*') } }
Assert-Equal $r.Verdict 'UNPROVED' 'A wildcard exclusion entry must not be guess-matched against a tested path'

Write-Output 'Fixture: Defender exclusion entry with an environment-variable token -- UNPROVED'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\temp\foo') -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @('%TEMP%\foo') } }
Assert-Equal $r.Verdict 'UNPROVED' 'An %env% exclusion entry must not be guess-matched'

Write-Output 'Fixture: Defender exclusion entry that is a relative path -- UNPROVED'
$r = Get-DefenderExclusionCheck -TestedPaths @('C:\temp\foo') -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @('relative\path') } }
Assert-Equal $r.Verdict 'UNPROVED' 'A relative-path exclusion entry must not be guess-matched'

Write-Output 'Fixture: Controlled Folder Access unreadable (access denied)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { throw 'Access is denied' }
Assert-Equal $r.Verdict 'UNPROVED' 'CFA check verdict on access denied'

Write-Output 'Fixture: Controlled Folder Access readable, recognized value'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = 0 } }
Assert-Equal $r.Verdict 'READY' 'CFA check verdict when readable and recognized'

Write-Output 'Fixture: Controlled Folder Access -- unrecognized/unknown numeric value -- UNPROVED, not READY'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = 99 } }
Assert-Equal $r.Verdict 'UNPROVED' 'An unrecognized CFA value must never be reported READY'

# ===========================================================================
# Elevation state -- genuinely asserted, not assumed
# ===========================================================================

Write-Output 'Fixture: elevation check genuinely asserts elevated=False deterministically'
$r = Get-ElevationCheck -GetIdentity { 'fake-identity' } -IsElevated { param($Identity) $false }
Assert-Equal $r.Verdict 'READY' 'Elevation check always READY'
Assert-Match $r.Detail 'elevated=False' 'Elevation detail must deterministically report elevated=False'

Write-Output 'Fixture: elevation check genuinely asserts elevated=True deterministically'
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
    -TestExists { param($Path) $false } `
    -NewItem { param($Path, $Type) } `
    -RenameItem { param($Path, $NewName) throw 'simulated rename failure' } `
    -RemoveItem { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict on forced failure'
if ($r.Errors.Count -eq 0) { Write-Output 'FAIL: expected a captured error on forced filesystem failure'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- probe dir already exists before creation -- refused, never reused (round-4 cleanup)'
$script:newItemCalledFsProbe = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -TestExists { param($Path) $true } `
    -NewItem { param($Path, $Type) $script:newItemCalledFsProbe = $true } `
    -RenameItem { param($Path, $NewName) } `
    -RemoveItem { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when the probe directory already exists'
Assert-Match ($r.Errors -join ' ; ') 'already exists' 'Detail/Errors should explain the pre-existence refusal'
if ($script:newItemCalledFsProbe) { Write-Output 'FAIL: NewItem must never be called when the probe dir already exists (cannot prove exclusive ownership)'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- never attempts cleanup for an artifact it did not create'
$script:removeCalledFsProbe = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -TestExists { param($Path) $false } `
    -NewItem { param($Path, $Type) throw 'simulated create failure' } `
    -RenameItem { param($Path, $NewName) } `
    -RemoveItem { param($Path) $script:removeCalledFsProbe = $true }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when creation itself fails'
if ($script:removeCalledFsProbe) { Write-Output 'FAIL: RemoveItem must not be called when nothing was created'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- a cleanup failure is reported in Errors, not swallowed'
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -TestExists { param($Path) $false } `
    -NewItem { param($Path, $Type) } `
    -RenameItem { param($Path, $NewName) throw 'simulated rename failure' } `
    -RemoveItem { param($Path) throw 'simulated cleanup failure' }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when both the probe and its cleanup fail'
Assert-Match ($r.Errors -join ' ; ') 'cleanup' 'A cleanup failure must be reported in Errors, not swallowed'

# ===========================================================================
# Executable launch smoke probe -- the ONLY process this script ever starts
# ===========================================================================

Write-Output 'Fixture: executable launch smoke probe -- executable not found -- BLOCKED, StartProcess never invoked (round-4 launch #2)'
$r = Invoke-ExecutableLaunchSmokeProbe -ExecutablePath 'C:\does\not\exist\powershell.exe' `
    -TestExists { param($Path) $false } `
    -StartProcess { param($FilePath, $ArgumentList) throw 'StartProcess must never be called when the executable was not found' }
Assert-Equal $r.Verdict 'BLOCKED' 'A missing synthetic-launch executable must be BLOCKED without attempting a launch'
Assert-Match $r.Detail 'not found' 'Detail should explain the executable was not found'

Write-Output 'Fixture: executable launch smoke probe -- nonzero exit is BLOCKED, not READY'
$fakeProcBadExit = [PSCustomObject]@{ ExitCode = 7 }
$fakeProcBadExit | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) return $true }
$r = Invoke-ExecutableLaunchSmokeProbe -TestExists { param($Path) $true } -StartProcess { param($FilePath, $ArgumentList) $fakeProcBadExit }
Assert-Equal $r.Verdict 'BLOCKED' 'A nonzero exit from the synthetic launch probe must not be reported READY'

Write-Output 'Fixture: executable launch smoke probe -- timeout reports the Kill() cleanup outcome explicitly (round-4 launch)'
$script:killCalledExeProbe = $false
$fakeProcTimeoutExe = [PSCustomObject]@{ ExitCode = $null }
$fakeProcTimeoutExe | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) return $false }
$fakeProcTimeoutExe | Add-Member -MemberType ScriptMethod -Name Kill -Value { $script:killCalledExeProbe = $true }
$r = Invoke-ExecutableLaunchSmokeProbe -TestExists { param($Path) $true } -StartProcess { param($FilePath, $ArgumentList) $fakeProcTimeoutExe }
Assert-Equal $r.Verdict 'BLOCKED' 'A launch timeout must be BLOCKED'
Assert-Match ($r.Errors -join ' ; ') 'killSucceeded=True' 'The timeout-cleanup (Kill) outcome must be reported explicitly in the receipt, not silently assumed'
if (-not $script:killCalledExeProbe) { Write-Output 'FAIL: expected Kill() to actually be called on a launch timeout'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: real trusted executable path resolves and exists on this host (non-fixture sanity check)'
$realTrustedPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
Assert-Equal (Test-Path -LiteralPath $realTrustedPath) $true 'The default trusted absolute system executable path must actually exist on this host'

# ===========================================================================
# Helper-binary evidence -- existence + hash ONLY, never a launch (round 4
# removed the real-helper-launch capability entirely: the caller previously
# supplied both the allowlist and the arbitrary executable/args, which is
# self-approval, not a real safety contract)
# ===========================================================================

Write-Output 'Fixture: no helper binary paths supplied at all -- UNPROVED, not READY-by-default'
$r = Get-HelperBinaryCheck -HelperBinaryPaths @()
Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict when no paths supplied'

Write-Output 'Fixture: helper binary path missing -- UNPROVED, never silently skipped'
$r = Get-HelperBinaryCheck -HelperBinaryPaths @('C:\does\not\exist\helper.exe') -TestExists { param($Path) $false }
Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict when the path does not exist'
Assert-Match $r.Detail 'missing' 'Helper-binary detail should say the path is missing'

Write-Output 'Fixture: helper binary exists, hash computed -- READY, with an explicit "not launch proof" disclaimer (round-4 launch #1)'
$r = Get-HelperBinaryCheck -HelperBinaryPaths @('C:\fake\helper.exe') -TestExists { param($Path) $true } -GetHash { param($Path) 'FAKEHASH' }
Assert-Equal $r.Verdict 'READY' 'Existence+hash evidence alone is READY for this check'
Assert-Match $r.Detail 'never launches a helper binary' 'Detail must explicitly state this script never launches a helper binary'
Assert-Match $r.Detail 'NOT proof' 'Detail must explicitly state hash-only evidence is not proof of a successful launch'

Write-Output 'Fixture: helper binary hash computation throws -- UNPROVED with captured error'
$r = Get-HelperBinaryCheck -HelperBinaryPaths @('C:\fake\helper.exe') -TestExists { param($Path) $true } -GetHash { param($Path) throw 'simulated hash failure' }
Assert-Equal $r.Verdict 'UNPROVED' 'Helper-binary check verdict when hash computation fails'
if ($r.Errors.Count -eq 0) { Write-Output 'FAIL: expected a captured error on failed hash computation'; $script:failures++ } else { $script:passed++ }

# ===========================================================================
# Repo identity: ExpectedHead + ExpectedRemoteUrl mandatory, canonical
# top-level, canonical ref, expected remote (round-4 identity)
# ===========================================================================

Write-Output 'Fixture: stale HEAD / worktree moved since the run was requested -- BLOCKED, receipt invalid'
$fakeGitStale = New-CleanGitMock -Head 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead '0000000000000000000000000000000000000000' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitStale
Assert-Equal $r.Verdict 'BLOCKED' 'Repo identity check verdict on stale/mismatched expected HEAD'
Assert-Match $r.Detail 'Stale HEAD' 'Repo identity detail should name the staleness explicitly'

Write-Output 'Fixture: no -ExpectedHead or -ExpectedRemoteUrl supplied at all -- UNPROVED, never READY (mandatory inputs missing)'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -InvokeGit $fakeGitStale
Assert-Equal $r.Verdict 'UNPROVED' 'Missing mandatory inputs must never produce a READY identity result'
Assert-Match $r.Detail 'ExpectedHead' 'Detail should name ExpectedHead as a missing mandatory input'
Assert-Match $r.Detail 'ExpectedRemoteUrl' 'Detail should name ExpectedRemoteUrl as a missing mandatory input'

Write-Output 'Fixture: -ExpectedHead supplied but -ExpectedRemoteUrl missing -- UNPROVED (remote is mandatory too, round-4 identity)'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'aaaa111111111111111111111111111111aaaa' -InvokeGit $fakeGitStale
Assert-Equal $r.Verdict 'UNPROVED' 'ExpectedRemoteUrl is mandatory for READY just like ExpectedHead'

Write-Output 'Fixture: worktree dirty (uncommitted changes) -- still READY given a matching ExpectedHead + ExpectedRemoteUrl + canonical ref'
$fakeGitDirty = New-CleanGitMock -Head 'cafebabecafebabecafebabecafebabecafebabe' -Status ' M some/file.rs'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'cafebabecafebabecafebabecafebabecafebabe' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitDirty
Assert-Equal $r.Verdict 'READY' 'Repo identity check verdict with a dirty worktree (evidence-only, not pass/fail)'
Assert-Match $r.Detail 'worktreeClean=False' 'Repo identity detail should report worktreeClean=False'
Assert-Match $r.Detail 'remote=' 'Repo identity READY detail must report the actual resolved remote, not just a boolean'
Assert-Match $r.Detail 'repoTopLevel=' 'Repo identity READY detail must report the actual resolved top-level path, not just a boolean'

Write-Output 'Fixture: detached HEAD -- BLOCKED, not a canonical trackable ref'
$fakeGitDetached = New-CleanGitMock -Head 'cccc333333333333333333333333333333cccc' -Branch 'HEAD'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'cccc333333333333333333333333333333cccc' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitDetached
Assert-Equal $r.Verdict 'BLOCKED' 'Detached HEAD must not be reported READY -- not a canonical trackable ref'
Assert-Match $r.Detail 'canonical' 'Detail should explain the canonical-ref requirement'

Write-Output 'Fixture: branch with no upstream configured -- BLOCKED'
$fakeGitNoUpstream = New-CleanGitMock -Head 'dddd444444444444444444444444444444dddd' -Branch 'feature/local-only' -UpstreamExit 1
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'dddd444444444444444444444444444444dddd' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitNoUpstream
Assert-Equal $r.Verdict 'BLOCKED' 'Branch with no upstream must not be reported READY'

Write-Output 'Fixture: RepoRoot is a SUBDIRECTORY of its git working tree -- still READY (equality with top-level is NOT required, round-4 identity correction)'
$fakeGitSubdir = New-CleanGitMock -Head 'ffff666666666666666666666666666666ffff' -TopLevel 'C:\fake\parent-repo'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake\parent-repo\subdir-app' -ExpectedHead 'ffff666666666666666666666666666666ffff' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitSubdir
Assert-Equal $r.Verdict 'READY' 'RepoRoot being a legitimate subdirectory of the real git working tree (e.g. forge-capture-app inside the marketplace409 monorepo) must still be READY -- equality with the resolved top-level is not required'
Assert-Match $r.Detail 'repoTopLevel=C:\\fake\\parent-repo' 'Detail must report the actually-resolved top-level, which may differ from RepoRoot'

Write-Output 'Fixture: RepoRoot does NOT resolve to any git working tree at all -- BLOCKED (round-4 identity)'
$fakeGitNoRepo = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'ffff666666666666666666666666666666ffff' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
        'show-toplevel'              { $global:LASTEXITCODE = 128; 'fatal: not a git repository' }
    }
}
$r = Get-RepoIdentityCheck -RepoRoot 'C:\not\a\repo' -ExpectedHead 'ffff666666666666666666666666666666ffff' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitNoRepo
Assert-Equal $r.Verdict 'BLOCKED' 'A RepoRoot outside any git working tree must not be READY'
Assert-Match $r.Detail 'does not resolve' 'Detail should explain RepoRoot does not resolve to a git working tree'

Write-Output 'Fixture: WRONG REPO despite a matching expected SHA -- remote mismatch is caught, not just SHA matching (round-4 identity, the key coverage gap ChatGPT flagged)'
$fakeGitWrongRepoSameSha = New-CleanGitMock -Head 'aaaa111111111111111111111111111111aaaa' -Remote 'https://example.com/some-other-org/unrelated-repo.git'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'aaaa111111111111111111111111111111aaaa' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitWrongRepoSameSha
Assert-Equal $r.Verdict 'BLOCKED' 'A matching HEAD SHA in the WRONG repo (different remote) must be BLOCKED, not READY -- SHA matching alone is not proof of repo identity'
Assert-Match $r.Detail 'WRONG REPO' 'Detail should explicitly call out the wrong-repo-despite-matching-SHA case'

Write-Output 'Fixture: no origin remote configured -- BLOCKED, cannot verify repo identity by remote (round-4 identity)'
$fakeGitNoRemote = New-CleanGitMock -Head 'bbbb222222222222222222222222222222bbbb' -RemoteExit 1 -Remote "fatal: No such remote 'origin'"
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'bbbb222222222222222222222222222222bbbb' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitNoRemote
Assert-Equal $r.Verdict 'BLOCKED' 'A repo with no configured origin remote must not be READY'

Write-Output 'Fixture: fully matching identity (head + top-level + ref + remote) -- READY, receipt reports resolved head/branch/upstream/remote/topLevel'
$fakeGitFullMatch = New-CleanGitMock -Head 'eeee555555555555555555555555555555eeee'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'eeee555555555555555555555555555555eeee' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' -InvokeGit $fakeGitFullMatch
Assert-Equal $r.Verdict 'READY' 'A fully matching identity must be READY'
Assert-Match $r.Detail 'head=eeee555555555555555555555555555555eeee' 'READY receipt must report the actual resolved head'
Assert-Match $r.Detail 'branch=main' 'READY receipt must report the actual resolved branch'
Assert-Match $r.Detail 'upstream=origin/main' 'READY receipt must report the actual resolved upstream'
Assert-Match $r.Detail 'remote=https://example.com/onyxgolden/marketplace409.git' 'READY receipt must report the actual resolved remote URL, not just a boolean'
Assert-Match $r.Detail 'repoTopLevel=C:\\fake' 'READY receipt must report the actual resolved top-level path, not just a boolean'

# ===========================================================================
# Repo identity stability across the run (start vs. end) -- unchanged from
# round 3 other than being exercised through the orchestrator below too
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
Assert-Match $r.Detail 'endpoint-only' 'READY detail must state the endpoint-only limitation explicitly'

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

Write-Output 'Fixture: orchestration -- mid-run worktree movement caught through the REAL aggregator (round-4 identity, now with ExpectedRemoteUrl)'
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
        'show-toplevel'                { $global:LASTEXITCODE = 0; $script:tmpBaseOrchMovePath }
        'symbolic-full-name'           { $global:LASTEXITCODE = 0; 'origin/main' }
        'rev-parse --abbrev-ref HEAD'  { $global:LASTEXITCODE = 0; 'main' }
        'remote get-url'               { $global:LASTEXITCODE = 0; 'https://example.com/onyxgolden/marketplace409.git' }
        'status --porcelain'           { $global:LASTEXITCODE = 0; '' }
    }
}
$tmpBaseOrchMove = Join-Path $env:TEMP ("row157-fixture-orchmove-" + [Guid]::NewGuid().ToString('N'))
$script:tmpBaseOrchMovePath = $tmpBaseOrchMove
New-Item -ItemType Directory -Path $tmpBaseOrchMove -Force | Out-Null
try {
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseOrchMove -TestedPaths @($tmpBaseOrchMove) `
        -ExpectedHead 'aaaa111111111111111111111111111111aaaa' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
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

Write-Output 'Fixture: orchestration -- mid-run dirty-transition caught through the REAL aggregator (round-4 identity: "verify dirty state actually blocks")'
$fakeGitOrchDirty = {
    param($RepoRoot, $GitArgs)
    $argStr = $GitArgs -join ' '
    switch -Regex ($argStr) {
        'rev-parse HEAD$' {
            $script:orchDirtyCallCount++
            $global:LASTEXITCODE = 0
            'cccc333333333333333333333333333333cccc'
        }
        'show-toplevel'                { $global:LASTEXITCODE = 0; $script:tmpBaseOrchDirtyPath }
        'symbolic-full-name'           { $global:LASTEXITCODE = 0; 'origin/main' }
        'rev-parse --abbrev-ref HEAD'  { $global:LASTEXITCODE = 0; 'main' }
        'remote get-url'               { $global:LASTEXITCODE = 0; 'https://example.com/onyxgolden/marketplace409.git' }
        'status --porcelain' {
            $script:orchDirtyStatusCallCount++
            $global:LASTEXITCODE = 0
            if ($script:orchDirtyStatusCallCount -eq 1) { '' } else { ' M some/file.rs' }
        }
    }
}
$script:orchDirtyCallCount = 0
$script:orchDirtyStatusCallCount = 0
$tmpBaseOrchDirty = Join-Path $env:TEMP ("row157-fixture-orchdirty-" + [Guid]::NewGuid().ToString('N'))
$script:tmpBaseOrchDirtyPath = $tmpBaseOrchDirty
New-Item -ItemType Directory -Path $tmpBaseOrchDirty -Force | Out-Null
try {
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseOrchDirty -TestedPaths @($tmpBaseOrchDirty) `
        -ExpectedHead 'cccc333333333333333333333333333333cccc' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
        -InvokeGit $fakeGitOrchDirty `
        -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
        -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
        -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @($tmpBaseOrchDirty); EnableControlledFolderAccess = 0 } }
    $stabilityCheckResult = $result.Checks | Where-Object { $_.Name -eq 'RepoIdentityStableAcrossRun' }
    Assert-Equal $stabilityCheckResult.Verdict 'BLOCKED' 'A mid-run clean->dirty transition, driven through the real aggregator, must BLOCK the stability check'
    Assert-Match $result.OverallDisposition '^BLOCKED' 'A mid-run dirty-state transition must flip the WHOLE result to BLOCKED'
}
finally {
    Remove-Item -Path $tmpBaseOrchDirty -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: orchestration -- negative/mixed-outcome run (Defender UNPROVED, HostToolchain BLOCKED) surfaces correctly'
$tmpBaseNeg = Join-Path $env:TEMP ("row157-fixture-negative-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpBaseNeg -Force | Out-Null
try {
    $fakeGitCleanNeg = New-CleanGitMock -Head 'eeee555555555555555555555555555555eeee' -TopLevel $tmpBaseNeg
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseNeg -TestedPaths @($tmpBaseNeg) `
        -ExpectedHead 'eeee555555555555555555555555555555eeee' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
        -InvokeGit $fakeGitCleanNeg `
        -GetOsInfo { throw 'blocked' } -InvokeRustc { throw 'not recognized' } -InvokeCargo { throw 'not recognized' } `
        -GetMpPreference { throw 'Access is denied' }
    Assert-Match $result.OverallDisposition '^BLOCKED' 'A genuinely blocked host-toolchain check must surface as overall BLOCKED'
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
    $fakeGitClean = New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $tmpBase2
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBase2 -TestedPaths @($tmpBase2) -HelperBinaryPaths @($fakeHelperPath2) `
        -ExpectedHead 'abc123abc123abc123abc123abc123abc123abcd' -ExpectedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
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
$fakeGitForSynthetic = New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $PSScriptRoot
$null = Invoke-ContentionPreflight -RepoRoot $PSScriptRoot -InvokeGit $fakeGitForSynthetic `
    -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
    -InvokeRustc { 'rustc 1.80.0' } `
    -InvokeCargo { 'cargo 1.80.0' } `
    -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @(); EnableControlledFolderAccess = 0 } }
$afterTempDirs = @(Get-ChildItem -Path $env:TEMP -Directory -Filter 'row157-preflight-*' -ErrorAction SilentlyContinue).Count
Assert-Equal $afterTempDirs $beforeTempDirs 'Orchestrator must not leave its own synthetic TestedPaths root behind in $env:TEMP'

Write-Output 'Fixture: orchestration -- default-root CLEANUP failure is reported in the receipt, not swallowed (round-4 cleanup)'
$result = Invoke-ContentionPreflight -RepoRoot $PSScriptRoot `
    -InvokeGit (New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $PSScriptRoot) `
    -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
    -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
    -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @(); EnableControlledFolderAccess = 0 } } `
    -RemoveSyntheticRoot { param($Path) throw 'simulated cleanup failure' }
$lifecycleCheck = $result.Checks | Where-Object { $_.Name -eq 'SyntheticTestedPathsRootLifecycle' }
if ($null -eq $lifecycleCheck) { Write-Output 'FAIL: expected a SyntheticTestedPathsRootLifecycle check to be present'; $script:failures++ } else { $script:passed++ }
Assert-Equal $lifecycleCheck.Verdict 'BLOCKED' 'A synthetic-root cleanup failure must be reported as its own BLOCKED check'
Assert-Match ($lifecycleCheck.Errors -join ' ; ') 'cleanup' 'Lifecycle check Errors must name the cleanup failure, not swallow it'
Assert-Match $result.OverallDisposition '^BLOCKED' 'A synthetic-root cleanup failure must surface in the aggregate OverallDisposition'

Write-Output 'Fixture: orchestration -- synthetic-root CREATION collision is refused, never reused (round-4 cleanup)'
$script:createSyntheticRootCalled = $false
$result = Invoke-ContentionPreflight -RepoRoot $PSScriptRoot `
    -InvokeGit (New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $PSScriptRoot) `
    -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
    -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
    -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @(); EnableControlledFolderAccess = 0 } } `
    -TestSyntheticRootExists { param($Path) $true } `
    -CreateSyntheticRoot { param($Path) $script:createSyntheticRootCalled = $true }
$lifecycleCheck = $result.Checks | Where-Object { $_.Name -eq 'SyntheticTestedPathsRootLifecycle' }
if ($null -eq $lifecycleCheck) { Write-Output 'FAIL: expected a SyntheticTestedPathsRootLifecycle check to be present'; $script:failures++ } else { $script:passed++ }
Assert-Equal $lifecycleCheck.Verdict 'BLOCKED' 'A synthetic-root creation collision must be reported as its own BLOCKED check'
Assert-Match ($lifecycleCheck.Errors -join ' ; ') 'collision' 'Lifecycle check Errors must name the collision explicitly'
if ($script:createSyntheticRootCalled) { Write-Output 'FAIL: CreateSyntheticRoot must never be called when a collision was already detected (fail rather than reuse)'; $script:failures++ } else { $script:passed++ }
Assert-Equal $result.TestedPaths.Count 1 'On a creation collision, TestedPaths must fall back to just RepoRoot, not the (unverified) synthetic path'

Write-Output ''
Write-Output "Fixtures complete: $passed passed, $failures failed."
if ($failures -gt 0) { exit 1 } else { exit 0 }
