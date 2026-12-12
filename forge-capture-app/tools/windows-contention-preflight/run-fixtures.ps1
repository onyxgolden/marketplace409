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
        [string]$Head = 'aaaa11111111111111111111111111111111aaaa',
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

Write-Output 'Fixture: Controlled Folder Access -- a BOOL value must be rejected at the type-check stage, never cast to int (round-5 CFA: [int]$true=1 looks valid-looking)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = $true } }
Assert-Equal $r.Verdict 'UNPROVED' 'A bool CFA value must never be reported READY, even though [int]$true happens to equal a recognized value'
Assert-Match $r.Detail 'not a genuine scalar integral type' 'Detail must explain the type-shape rejection, not a guessed enum mismatch'

Write-Output 'Fixture: Controlled Folder Access -- a FRACTIONAL value must be rejected at the type-check stage, never truncated (round-5 CFA)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = [double]1.9 } }
Assert-Equal $r.Verdict 'UNPROVED' 'A fractional CFA value must never be reported READY, even though truncation happens to land on a recognized value'
Assert-Match $r.Detail 'not a genuine scalar integral type' 'Detail must explain the type-shape rejection'

Write-Output 'Fixture: Controlled Folder Access -- a numeric STRING value must be rejected at the type-check stage, never cast (round-5 CFA)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = '2' } }
Assert-Equal $r.Verdict 'UNPROVED' 'A numeric-looking string CFA value must never be reported READY -- it is not a genuine integral shape'
Assert-Match $r.Detail 'not a genuine scalar integral type' 'Detail must explain the type-shape rejection'

Write-Output 'Fixture: Controlled Folder Access -- an ARRAY value must be rejected at the type-check stage (round-5 CFA)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = @(1, 2) } }
Assert-Equal $r.Verdict 'UNPROVED' 'An array CFA value must never be reported READY'
Assert-Match $r.Detail 'not a genuine scalar integral type' 'Detail must explain the type-shape rejection'

Write-Output 'Fixture: Controlled Folder Access -- an explicit $null value (not a placeholder string) is UNPROVED (round-5 CFA)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = $null } }
Assert-Equal $r.Verdict 'UNPROVED' 'An explicit null CFA value must never be reported READY'

Write-Output 'Fixture: Controlled Folder Access -- a genuine integral enum-recognized value still reaches READY after the type check (sanity check the fix did not over-reject)'
$r = Get-ControlledFolderAccessCheck -GetMpPreference { [PSCustomObject]@{ EnableControlledFolderAccess = [byte]2 } }
Assert-Equal $r.Verdict 'READY' 'A genuine byte-typed recognized CFA value must still reach READY'
Assert-Match $r.Detail 'EnableControlledFolderAccess=2' 'READY detail should report the resolved integer value'

Write-Output 'Fixture: Test-IsRecognizedCfaScalar -- an ARBITRARY unrelated enum (e.g. DayOfWeek) is rejected by DEFAULT, not accepted just because it is *an* enum (round-6 CFA narrowing)'
Assert-Equal (Test-IsRecognizedCfaScalar -Value ([DayOfWeek]::Monday)) $false 'An arbitrary .NET enum unrelated to CFA must not pass the type check just because IsEnum is true'

Write-Output 'Fixture: Test-IsRecognizedCfaScalar -- the SAME arbitrary enum type IS accepted once explicitly named in -RecognizedEnumTypeNames (round-6 CFA narrowing: explicit allowlist, not a blanket rule)'
Assert-Equal (Test-IsRecognizedCfaScalar -Value ([DayOfWeek]::Monday) -RecognizedEnumTypeNames @('System.DayOfWeek')) $true 'An enum explicitly named as recognized must pass the type check'

Write-Output 'Fixture: Test-IsRecognizedCfaScalar -- a genuine integral scalar is accepted regardless of -RecognizedEnumTypeNames (unaffected by the enum narrowing)'
Assert-Equal (Test-IsRecognizedCfaScalar -Value ([byte]2)) $true 'A genuine integral scalar must still be accepted with no enum allowlist involved'

Write-Output 'Fixture: Test-IsRecognizedCfaScalar -- bool/fractional/string/array/null are still rejected after the round-6 narrowing (no regression on the round-5 fix)'
Assert-Equal (Test-IsRecognizedCfaScalar -Value $true) $false 'bool must still be rejected'
Assert-Equal (Test-IsRecognizedCfaScalar -Value ([double]1.9)) $false 'fractional must still be rejected'
Assert-Equal (Test-IsRecognizedCfaScalar -Value '2') $false 'numeric string must still be rejected'
Assert-Equal (Test-IsRecognizedCfaScalar -Value @(1, 2)) $false 'array must still be rejected'
Assert-Equal (Test-IsRecognizedCfaScalar -Value $null) $false 'null must still be rejected'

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

# A fake Get-ChildItem entry must carry a real .Attributes property --
# Remove-OwnedProbeArtifacts reads it (round-6 cleanup: type-check before
# deleting an owned name) and Set-StrictMode -Version Latest throws on a
# nonexistent property, so every fake entry below is a genuine FileInfo-
# shaped object, not a bare Name-only PSCustomObject.
function New-FakeFileEntry {
    param([string]$Name, [System.IO.FileAttributes]$Attributes = [System.IO.FileAttributes]::Archive)
    [PSCustomObject]@{ Name = $Name; Attributes = $Attributes }
}

Write-Output 'Fixture: filesystem smoke probe -- forced failure on rename is reported BLOCKED, not swallowed'
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) } `
    -NewFile { param($Path) } `
    -RenameItem { param($Path, $NewName) throw 'simulated rename failure' } `
    -TestExists { param($Path) $false } `
    -GetChildEntries { param($Path) @() } `
    -RemoveFile { param($Path) } `
    -RemoveEmptyDirectory { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict on forced failure'
if ($r.Errors.Count -eq 0) { Write-Output 'FAIL: expected a captured error on forced filesystem failure'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- exclusive directory creation collides with an existing path at the create boundary -- refused, never adopted (round-5 cleanup: replaces the old Test-Path-then-create pattern)'
$script:newFileCalledFsProbe = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) throw "Directory already exists -- exclusive creation refused, this script never adopts a pre-existing directory: '$Path'" } `
    -NewFile { param($Path) $script:newFileCalledFsProbe = $true } `
    -RenameItem { param($Path, $NewName) } `
    -TestExists { param($Path) $false } `
    -GetChildEntries { param($Path) @() } `
    -RemoveFile { param($Path) } `
    -RemoveEmptyDirectory { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when exclusive directory creation collides with an existing path'
Assert-Match ($r.Errors -join ' ; ') 'already exists' 'Errors should explain the exclusive-creation collision'
if ($script:newFileCalledFsProbe) { Write-Output 'FAIL: NewFile must never be called when exclusive directory creation itself failed'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- never attempts cleanup for an artifact it did not create'
$script:removeCalledFsProbe = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) throw 'simulated create failure (not a collision)' } `
    -NewFile { param($Path) } `
    -RenameItem { param($Path, $NewName) } `
    -TestExists { param($Path) $false } `
    -GetChildEntries { param($Path) @() } `
    -RemoveFile { param($Path) $script:removeCalledFsProbe = $true } `
    -RemoveEmptyDirectory { param($Path) $script:removeCalledFsProbe = $true }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when creation itself fails'
if ($script:removeCalledFsProbe) { Write-Output 'FAIL: no removal call must ever fire when nothing was created'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- a cleanup failure is reported in Errors, not swallowed'
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) } `
    -NewFile { param($Path) } `
    -RenameItem { param($Path, $NewName) throw 'simulated rename failure' } `
    -TestExists { param($Path) $true } `
    -GetChildEntries { param($Path) @((New-FakeFileEntry 'probe.txt')) } `
    -RemoveFile { param($Path) throw 'simulated cleanup failure' } `
    -RemoveEmptyDirectory { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when both the probe and its cleanup fail'
Assert-Match ($r.Errors -join ' ; ') 'cleanup' 'A cleanup failure must be reported in Errors, not swallowed'

Write-Output 'Fixture: filesystem smoke probe -- cleanup refuses to delete ANYTHING when the probe directory contains an entry this run did not itself create (round-6 cleanup: owned-names tracking, not a static allowlist)'
$script:removeCalledUnexpectedFsProbe = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) } `
    -NewFile { param($Path) } `
    -RenameItem { param($Path, $NewName) throw 'simulated rename failure' } `
    -TestExists { param($Path) $true } `
    -GetChildEntries { param($Path) @((New-FakeFileEntry 'probe.txt'), (New-FakeFileEntry 'some-other-unexpected-file.dat')) } `
    -RemoveFile { param($Path) $script:removeCalledUnexpectedFsProbe = $true } `
    -RemoveEmptyDirectory { param($Path) $script:removeCalledUnexpectedFsProbe = $true }
Assert-Equal $r.Verdict 'BLOCKED' 'Filesystem smoke probe verdict when cleanup finds an entry this run did not create'
Assert-Match ($r.Errors -join ' ; ') 'did not itself verify creating' 'Errors should explain the refusal, by ownership, not just "unexpected"'
if ($script:removeCalledUnexpectedFsProbe) { Write-Output 'FAIL: no removal call must ever fire when the probe directory contains anything this run did not itself create'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- an owned name that is actually a DIRECTORY (not the plain file this probe creates) is refused, not deleted, even though the name matches (round-6 cleanup)'
$script:removeFileCalledTypeMismatch = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) } `
    -NewFile { param($Path) } `
    -RenameItem { param($Path, $NewName) } `
    -TestExists { param($Path) $true } `
    -GetChildEntries { param($Path) @((New-FakeFileEntry 'probe-renamed.txt' -Attributes ([System.IO.FileAttributes]::Directory))) } `
    -RemoveFile { param($Path) $script:removeFileCalledTypeMismatch = $true } `
    -RemoveEmptyDirectory { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'A type mismatch at an owned name (directory where a file was expected) must BLOCK, not be deleted'
Assert-Match ($r.Errors -join ' ; ') 'isDirectory=True' 'Errors should name the type mismatch explicitly'
if ($script:removeFileCalledTypeMismatch) { Write-Output 'FAIL: RemoveFile must never be called on an entry whose type does not match what this probe creates'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- an owned name that is a REPARSE POINT is refused, not deleted, even though the name matches (round-6 cleanup)'
$script:removeFileCalledReparse = $false
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) } `
    -NewFile { param($Path) } `
    -RenameItem { param($Path, $NewName) } `
    -TestExists { param($Path) $true } `
    -GetChildEntries { param($Path) @((New-FakeFileEntry 'probe-renamed.txt' -Attributes ([System.IO.FileAttributes]::ReparsePoint))) } `
    -RemoveFile { param($Path) $script:removeFileCalledReparse = $true } `
    -RemoveEmptyDirectory { param($Path) }
Assert-Equal $r.Verdict 'BLOCKED' 'A reparse point at an owned name must BLOCK, not be deleted'
Assert-Match ($r.Errors -join ' ; ') 'reparsePoint=True' 'Errors should name the reparse-point mismatch explicitly'
if ($script:removeFileCalledReparse) { Write-Output 'FAIL: RemoveFile must never be called on a reparse point'; $script:failures++ } else { $script:passed++ }

Write-Output 'Fixture: filesystem smoke probe -- successful run removes exactly the owned file via RemoveFile, then the now-empty directory via RemoveEmptyDirectory -- never a bare recursive delete (round-5/6 cleanup)'
$script:removedFilesFsProbe = @()
$script:removedDirsFsProbe = @()
$r = Invoke-FilesystemSmokeProbe -TestedPaths @('C:\does\not\matter') `
    -NewExclusiveDirectory { param($Path) } `
    -NewFile { param($Path) } `
    -RenameItem { param($Path, $NewName) } `
    -TestExists { param($Path) $true } `
    -GetChildEntries { param($Path) @((New-FakeFileEntry 'probe-renamed.txt')) } `
    -RemoveFile { param($Path) $script:removedFilesFsProbe += $Path } `
    -RemoveEmptyDirectory { param($Path) $script:removedDirsFsProbe += $Path }
Assert-Equal $r.Verdict 'READY' 'A successful probe run must be READY'
Assert-Equal $script:removedFilesFsProbe.Count 1 'Cleanup must remove exactly the one owned file via RemoveFile'
Assert-Match $script:removedFilesFsProbe[0] 'probe-renamed\.txt' 'The file removal must target the specific owned file by name'
Assert-Equal $script:removedDirsFsProbe.Count 1 'Cleanup must remove exactly the now-empty directory via RemoveEmptyDirectory (never Remove-Item -Recurse)'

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
# Repo identity: ExpectedHead mandatory (and must be a genuine full
# 40-char SHA), canonical top-level, canonical ref, trusted remote compared
# against a hardcoded constant rather than a caller-supplied value
# (round-4/5 identity)
# ===========================================================================
$fakeTrustedRemote = 'https://example.com/onyxgolden/marketplace409.git'

Write-Output 'Fixture: stale HEAD / worktree moved since the run was requested -- BLOCKED, receipt invalid'
$fakeGitStale = New-CleanGitMock -Head 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead '0000000000000000000000000000000000000000' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitStale
Assert-Equal $r.Verdict 'BLOCKED' 'Repo identity check verdict on stale/mismatched expected HEAD'
Assert-Match $r.Detail 'Stale HEAD' 'Repo identity detail should name the staleness explicitly'

Write-Output 'Fixture: no -ExpectedHead supplied at all -- UNPROVED, never READY (mandatory input missing)'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitStale
Assert-Equal $r.Verdict 'UNPROVED' 'Missing mandatory ExpectedHead must never produce a READY identity result'
Assert-Match $r.Detail 'ExpectedHead' 'Detail should name ExpectedHead as the missing mandatory input'

Write-Output 'Fixture: -ExpectedHead is an ABBREVIATED SHA, not the full 40 characters -- UNPROVED, never guessed/expanded (round-5 identity)'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'aaaa1111' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitStale
Assert-Equal $r.Verdict 'UNPROVED' 'An abbreviated/short SHA must never be accepted as a valid ExpectedHead'
Assert-Match $r.Detail 'full 40-character' 'Detail should explain the full-SHA requirement'

Write-Output 'Fixture: -ExpectedHead contains a non-hex character -- UNPROVED (round-5 identity)'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'gggg111111111111111111111111111111gggg' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitStale
Assert-Equal $r.Verdict 'UNPROVED' 'A non-hex ExpectedHead must never be accepted'

Write-Output 'Fixture: worktree dirty (uncommitted changes) -- still READY given a matching ExpectedHead + trusted remote + canonical ref (point-in-time check only -- cleanliness is evidence, not failure, HERE; the end-of-run stability check is stricter)'
$fakeGitDirty = New-CleanGitMock -Head 'cafebabecafebabecafebabecafebabecafebabe' -Status ' M some/file.rs' -Remote $fakeTrustedRemote
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'cafebabecafebabecafebabecafebabecafebabe' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitDirty
Assert-Equal $r.Verdict 'READY' 'Repo identity check verdict with a dirty worktree (evidence-only, not pass/fail, for this point-in-time check)'
Assert-Match $r.Detail 'worktreeClean=False' 'Repo identity detail should report worktreeClean=False'
Assert-Match $r.Detail 'remote=' 'Repo identity READY detail must report the actual resolved remote, not just a boolean'
Assert-Match $r.Detail 'repoTopLevel=' 'Repo identity READY detail must report the actual resolved top-level path, not just a boolean'

Write-Output 'Fixture: detached HEAD -- BLOCKED, not a canonical trackable ref'
$fakeGitDetached = New-CleanGitMock -Head 'cccc33333333333333333333333333333333cccc' -Branch 'HEAD' -Remote $fakeTrustedRemote
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'cccc33333333333333333333333333333333cccc' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitDetached
Assert-Equal $r.Verdict 'BLOCKED' 'Detached HEAD must not be reported READY -- not a canonical trackable ref'
Assert-Match $r.Detail 'canonical' 'Detail should explain the canonical-ref requirement'

Write-Output 'Fixture: branch with no upstream configured -- BLOCKED'
$fakeGitNoUpstream = New-CleanGitMock -Head 'dddd44444444444444444444444444444444dddd' -Branch 'feature/local-only' -UpstreamExit 1 -Remote $fakeTrustedRemote
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'dddd44444444444444444444444444444444dddd' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitNoUpstream
Assert-Equal $r.Verdict 'BLOCKED' 'Branch with no upstream must not be reported READY'

Write-Output 'Fixture: RepoRoot is a SUBDIRECTORY of its git working tree -- still READY (equality with top-level is NOT required, round-4 identity correction)'
$fakeGitSubdir = New-CleanGitMock -Head 'ffff66666666666666666666666666666666ffff' -TopLevel 'C:\fake\parent-repo' -Remote $fakeTrustedRemote
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake\parent-repo\subdir-app' -ExpectedHead 'ffff66666666666666666666666666666666ffff' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitSubdir
Assert-Equal $r.Verdict 'READY' 'RepoRoot being a legitimate subdirectory of the real git working tree (e.g. forge-capture-app inside the marketplace409 monorepo) must still be READY -- equality with the resolved top-level is not required'
Assert-Match $r.Detail 'repoTopLevel=C:\\fake\\parent-repo' 'Detail must report the actually-resolved top-level, which may differ from RepoRoot'

Write-Output 'Fixture: RepoRoot does NOT resolve to any git working tree at all -- BLOCKED (round-4 identity)'
$fakeGitNoRepo = {
    param($RepoRoot, $GitArgs)
    switch -Regex ($GitArgs -join ' ') {
        'rev-parse HEAD$'            { $global:LASTEXITCODE = 0; 'ffff66666666666666666666666666666666ffff' }
        'rev-parse --abbrev-ref HEAD' { $global:LASTEXITCODE = 0; 'main' }
        'status --porcelain'         { $global:LASTEXITCODE = 0; '' }
        'show-toplevel'              { $global:LASTEXITCODE = 128; 'fatal: not a git repository' }
    }
}
$r = Get-RepoIdentityCheck -RepoRoot 'C:\not\a\repo' -ExpectedHead 'ffff66666666666666666666666666666666ffff' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitNoRepo
Assert-Equal $r.Verdict 'BLOCKED' 'A RepoRoot outside any git working tree must not be READY'
Assert-Match $r.Detail 'does not resolve' 'Detail should explain RepoRoot does not resolve to a git working tree'

Write-Output 'Fixture: WRONG REPO despite a matching expected SHA -- remote mismatch against the trusted remote is caught, not just SHA matching (round-4/5 identity, the key coverage gap ChatGPT flagged)'
$fakeGitWrongRepoSameSha = New-CleanGitMock -Head 'aaaa11111111111111111111111111111111aaaa' -Remote 'https://example.com/some-other-org/unrelated-repo.git'
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'aaaa11111111111111111111111111111111aaaa' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitWrongRepoSameSha
Assert-Equal $r.Verdict 'BLOCKED' 'A matching HEAD SHA in the WRONG repo (different remote) must be BLOCKED, not READY -- SHA matching alone is not proof of repo identity'
Assert-Match $r.Detail 'WRONG REPO' 'Detail should explicitly call out the wrong-repo-despite-matching-SHA case'

Write-Output 'Fixture: no origin remote configured -- BLOCKED, cannot verify repo identity by remote (round-4 identity)'
$fakeGitNoRemote = New-CleanGitMock -Head 'bbbb22222222222222222222222222222222bbbb' -RemoteExit 1 -Remote "fatal: No such remote 'origin'"
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'bbbb22222222222222222222222222222222bbbb' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitNoRemote
Assert-Equal $r.Verdict 'BLOCKED' 'A repo with no configured origin remote must not be READY'

Write-Output 'Fixture: fully matching identity (head + top-level + ref + remote) -- READY, receipt reports resolved head/branch/upstream/remote/topLevel'
$fakeGitFullMatch = New-CleanGitMock -Head 'eeee55555555555555555555555555555555eeee' -Remote $fakeTrustedRemote
$r = Get-RepoIdentityCheck -RepoRoot 'C:\fake' -ExpectedHead 'eeee55555555555555555555555555555555eeee' -TrustedRemoteUrl $fakeTrustedRemote -InvokeGit $fakeGitFullMatch
Assert-Equal $r.Verdict 'READY' 'A fully matching identity must be READY'
Assert-Match $r.Detail 'head=eeee55555555555555555555555555555555eeee' 'READY receipt must report the actual resolved head'
Assert-Match $r.Detail 'branch=main' 'READY receipt must report the actual resolved branch'
Assert-Match $r.Detail 'upstream=origin/main' 'READY receipt must report the actual resolved upstream'
Assert-Match $r.Detail 'remote=https://example.com/onyxgolden/marketplace409.git' 'READY receipt must report the actual resolved remote URL, not just a boolean'
Assert-Match $r.Detail 'repoTopLevel=C:\\fake' 'READY receipt must report the actual resolved top-level path, not just a boolean'

Write-Output 'Fixture: the real top-level script never exposes a flag to override the trusted remote (round-5 identity: not caller self-attestation)'
$preflightSource = Get-Content -LiteralPath $scriptPath -Raw
Assert-Match $preflightSource '(?m)^\s*\[string\]\$RepoRoot\s*=' 'Sanity check the param block is being read from the right file'
if ($preflightSource -match '(?m)^\s*\[string\]\$ExpectedRemoteUrl\b') {
    Write-Output 'FAIL: the top-level script param() block must never expose an -ExpectedRemoteUrl (or similar) CLI flag -- that would be caller self-attestation'
    $script:failures++
}
else {
    $script:passed++
}

# ===========================================================================
# Repo identity stability across the run (start vs. end). Round-5 fix: now
# compares the FULL field set (head, branch, remote, top-level, upstream)
# at both endpoints, not just head/cleanliness, and either endpoint being
# dirty blocks READY, not just a clean<->dirty transition.
# ===========================================================================

function New-FullIdentitySnapshot {
    param(
        [string]$Head = 'aaaa11111111111111111111111111111111aaaa',
        [string]$Branch = 'main',
        [bool]$IsClean = $true,
        [int]$DirtyCount = 0,
        [string]$TopLevel = 'C:\fake',
        [string]$Upstream = 'origin/main',
        [string]$Remote = 'https://example.com/onyxgolden/marketplace409.git'
    )
    [PSCustomObject]@{
        Head = $Head; Branch = $Branch; IsClean = $IsClean; DirtyCount = $DirtyCount
        TopLevel = $TopLevel; Upstream = $Upstream; Remote = $Remote
    }
}

Write-Output 'Fixture: repo identity stability -- end-of-run full field set matches start -- READY'
$startSnapStable = New-FullIdentitySnapshot
$fakeGitSameAll = New-CleanGitMock -Head 'aaaa11111111111111111111111111111111aaaa'
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapStable -InvokeGit $fakeGitSameAll
Assert-Equal $r.Verdict 'READY' 'Identity stability check verdict when the full field set is unchanged end to end'
Assert-Match $r.Detail 'endpoint-only' 'READY detail must state the endpoint-only limitation explicitly'

Write-Output 'Fixture: repo identity stability -- mid-run worktree move (HEAD changes) is caught, BLOCKED invalid'
$startSnapMoved = New-FullIdentitySnapshot
$fakeGitMovedHead = New-CleanGitMock -Head 'bbbb22222222222222222222222222222222bbbb'
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapMoved -InvokeGit $fakeGitMovedHead
Assert-Equal $r.Verdict 'BLOCKED' 'Identity stability check must catch a mid-run worktree/HEAD move and invalidate the result'
Assert-Match $r.Detail 'head' 'Detail should name head as the field that changed'

Write-Output 'Fixture: repo identity stability -- mid-run cleanliness change (clean -> dirty) is also caught'
$startSnapClean = New-FullIdentitySnapshot
$fakeGitBecameDirty = New-CleanGitMock -Status ' M some/file.rs'
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapClean -InvokeGit $fakeGitBecameDirty
Assert-Equal $r.Verdict 'BLOCKED' 'Identity stability check must catch a mid-run clean->dirty transition and invalidate the result'

Write-Output 'Fixture: repo identity stability -- dirty at BOTH start and end (no transition at all) is STILL caught -- round-5 fix (either endpoint dirty blocks, not just a transition)'
$startSnapDirtyThroughout = New-FullIdentitySnapshot -IsClean $false -DirtyCount 1
$fakeGitDirtyThroughout = New-CleanGitMock -Status ' M some/file.rs'
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapDirtyThroughout -InvokeGit $fakeGitDirtyThroughout
Assert-Equal $r.Verdict 'BLOCKED' 'A worktree dirty at BOTH endpoints (never transitioning) must still BLOCK the stability check -- comparing IsClean-equality alone would miss this'
Assert-Match $r.Detail 'dirty' 'Detail should explain the dirty-at-an-endpoint reason, not just a field-diff reason'

Write-Output 'Fixture: repo identity stability -- REMOTE-ONLY movement (SHA unchanged, remote changed mid-run) is caught (round-5 identity, the gap ChatGPT named precisely)'
$startSnapRemoteMove = New-FullIdentitySnapshot -Remote 'https://example.com/onyxgolden/marketplace409.git'
$fakeGitRemoteMoved = New-CleanGitMock -Remote 'https://example.com/some-other-org/unrelated-repo.git'
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapRemoteMove -InvokeGit $fakeGitRemoteMoved
Assert-Equal $r.Verdict 'BLOCKED' 'A remote-only movement (SHA unchanged) during the run must be caught by the stability check, not just HEAD-based comparison'
Assert-Match $r.Detail 'remote' 'Detail should name the remote field as having changed'

Write-Output 'Fixture: repo identity stability -- top-level-only movement (SHA unchanged, top-level changed mid-run) is caught (round-5 identity, full-field-set binding)'
$startSnapTopLevelMove = New-FullIdentitySnapshot -TopLevel 'C:\fake\original-location'
$fakeGitTopLevelMoved = New-CleanGitMock -TopLevel 'C:\fake\different-location'
$r = Get-RepoIdentityStabilityCheck -RepoRoot 'C:\fake' -StartSnapshot $startSnapTopLevelMove -InvokeGit $fakeGitTopLevelMoved
Assert-Equal $r.Verdict 'BLOCKED' 'A top-level-only movement (SHA unchanged) during the run must be caught by the stability check'
Assert-Match $r.Detail 'topLevel' 'Detail should name topLevel as the field that changed'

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
            if ($script:orchHeadCallCount -eq 1) { 'aaaa11111111111111111111111111111111aaaa' } else { 'bbbb22222222222222222222222222222222bbbb' }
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
        -ExpectedHead 'aaaa11111111111111111111111111111111aaaa' -TrustedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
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
            'cccc33333333333333333333333333333333cccc'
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
        -ExpectedHead 'cccc33333333333333333333333333333333cccc' -TrustedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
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
    $fakeGitCleanNeg = New-CleanGitMock -Head 'eeee55555555555555555555555555555555eeee' -TopLevel $tmpBaseNeg
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseNeg -TestedPaths @($tmpBaseNeg) `
        -ExpectedHead 'eeee55555555555555555555555555555555eeee' -TrustedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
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
        -ExpectedHead 'abc123abc123abc123abc123abc123abc123abcd' -TrustedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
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

Write-Output 'Fixture: orchestration -- synthetic-root CREATION collision exactly at the exclusive-create boundary is refused, never adopted (round-5 cleanup: no separate pre-check, the create call itself fails)'
$result = Invoke-ContentionPreflight -RepoRoot $PSScriptRoot `
    -InvokeGit (New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $PSScriptRoot) `
    -GetOsInfo { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } } `
    -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
    -GetMpPreference { [PSCustomObject]@{ ExclusionPath = @(); EnableControlledFolderAccess = 0 } } `
    -CreateSyntheticRoot { param($Path) throw "Directory already exists -- exclusive creation refused, this script never adopts a pre-existing directory: '$Path'" }
$lifecycleCheck = $result.Checks | Where-Object { $_.Name -eq 'SyntheticTestedPathsRootLifecycle' }
if ($null -eq $lifecycleCheck) { Write-Output 'FAIL: expected a SyntheticTestedPathsRootLifecycle check to be present'; $script:failures++ } else { $script:passed++ }
Assert-Equal $lifecycleCheck.Verdict 'BLOCKED' 'A synthetic-root creation collision must be reported as its own BLOCKED check'
Assert-Match ($lifecycleCheck.Errors -join ' ; ') 'already exists' 'Lifecycle check Errors must name the exclusive-creation collision explicitly'
Assert-Equal $result.TestedPaths.Count 1 'On a creation collision, TestedPaths must fall back to just RepoRoot, not the (unverified) synthetic path'

Write-Output 'Fixture: CLI invocation wires both Commands (per-check) and TestedPaths (top-level) into the printed receipt (round-5 cleanup: previously present on the object but omitted from CLI output)'
$cliScriptPath = Join-Path $PSScriptRoot 'preflight.ps1'
$cliOutput = & $cliScriptPath -RepoRoot $PSScriptRoot -ExpectedHead '' 2>&1 | Out-String
Assert-Match $cliOutput 'TestedPaths:' 'CLI output must print the TestedPaths header line'
Assert-Match $cliOutput 'CMD:' 'CLI output must print at least one per-check Commands line'

# ===========================================================================
# Round-6 cleanup: REAL aggregator + REAL filesystem fixtures (not mocked
# removers). Each plants a genuine foreign file on real disk, driving a
# genuine OS-level collision through the actual production default
# scriptblocks (New-ExclusiveDirectory, the real [System.IO.File]::Open
# CreateNew, the real Rename-Item, the real [System.IO.Directory]::Delete),
# then asserts the foreign content survives on disk afterward -- not just
# that a mocked function was or wasn't called.
# ===========================================================================

$cfaReadyDefault = { [PSCustomObject]@{ ExclusionPath = @(); EnableControlledFolderAccess = 0 } }
$hostReadyDefault = { [PSCustomObject]@{ Caption = 'Windows 11 Pro'; BuildNumber = '26300'; OSArchitecture = '64-bit' } }

Write-Output 'Fixture: REAL aggregator -- a CreateNew collision (foreign probe.txt wins the race) leaves the foreign file untouched on real disk, never deleted just because the name matches (round-6 cleanup)'
$tmpBaseCollideCreate = Join-Path $env:TEMP ("row157-fixture-collide-create-" + [Guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($tmpBaseCollideCreate) | Out-Null
$script:foreignCreatePathCaptured = $null
# Genuinely writes a real foreign file at the exact target path immediately
# before the real exclusive CreateNew attempt, so the resulting collision is
# an actual OS-level IOException, not a scripted throw.
$sabotagedNewFile = {
    param($Path)
    $script:foreignCreatePathCaptured = $Path
    [System.IO.File]::WriteAllText($Path, 'FOREIGN-CONTENT-MUST-SURVIVE-CREATE')
    $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew)
    $stream.Close()
}
try {
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseCollideCreate -TestedPaths @($tmpBaseCollideCreate) `
        -ExpectedHead 'abc123abc123abc123abc123abc123abc123abcd' -TrustedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
        -InvokeGit (New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $tmpBaseCollideCreate) `
        -GetOsInfo $hostReadyDefault -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
        -GetMpPreference $cfaReadyDefault `
        -NewFile $sabotagedNewFile
    $fsCheck = $result.Checks | Where-Object { $_.Name -eq 'FilesystemCreateRenameDeleteSmokeProbe' }
    Assert-Equal $fsCheck.Verdict 'BLOCKED' 'A real CreateNew collision must BLOCK the filesystem probe check'
    if ($null -eq $script:foreignCreatePathCaptured) {
        Write-Output 'FAIL: expected the sabotaged NewFile to have been invoked and to have captured a real path'
        $script:failures++
    }
    else {
        Assert-Equal (Test-Path -LiteralPath $script:foreignCreatePathCaptured) $true 'The foreign file must still exist on real disk after cleanup'
        Assert-Equal (Get-Content -LiteralPath $script:foreignCreatePathCaptured -Raw) 'FOREIGN-CONTENT-MUST-SURVIVE-CREATE' 'The foreign file''s content must be untouched -- cleanup must never have deleted-and-recreated it'
    }
}
finally {
    Remove-Item -LiteralPath $tmpBaseCollideCreate -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: REAL aggregator -- a rename-target collision (foreign probe-renamed.txt already at the target) leaves the foreign target untouched on real disk (round-6 cleanup)'
$tmpBaseCollideRename = Join-Path $env:TEMP ("row157-fixture-collide-rename-" + [Guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($tmpBaseCollideRename) | Out-Null
$script:foreignRenameTargetCaptured = $null
$sabotagedRenameItem = {
    param($Path, $NewName)
    $target = Join-Path (Split-Path $Path -Parent) $NewName
    $script:foreignRenameTargetCaptured = $target
    [System.IO.File]::WriteAllText($target, 'FOREIGN-RENAME-TARGET-MUST-SURVIVE')
    Rename-Item -LiteralPath $Path -NewName $NewName -ErrorAction Stop
}
try {
    $result = Invoke-ContentionPreflight -RepoRoot $tmpBaseCollideRename -TestedPaths @($tmpBaseCollideRename) `
        -ExpectedHead 'abc123abc123abc123abc123abc123abc123abcd' -TrustedRemoteUrl 'https://example.com/onyxgolden/marketplace409.git' `
        -InvokeGit (New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $tmpBaseCollideRename) `
        -GetOsInfo $hostReadyDefault -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
        -GetMpPreference $cfaReadyDefault `
        -RenameItem $sabotagedRenameItem
    $fsCheck = $result.Checks | Where-Object { $_.Name -eq 'FilesystemCreateRenameDeleteSmokeProbe' }
    Assert-Equal $fsCheck.Verdict 'BLOCKED' 'A real rename-target collision must BLOCK the filesystem probe check'
    if ($null -eq $script:foreignRenameTargetCaptured) {
        Write-Output 'FAIL: expected the sabotaged RenameItem to have been invoked and to have captured a real target path'
        $script:failures++
    }
    else {
        Assert-Equal (Test-Path -LiteralPath $script:foreignRenameTargetCaptured) $true 'The foreign rename-target file must still exist on real disk after cleanup'
        Assert-Equal (Get-Content -LiteralPath $script:foreignRenameTargetCaptured -Raw) 'FOREIGN-RENAME-TARGET-MUST-SURVIVE' 'The foreign rename-target''s content must be untouched'
        # The original probe.txt this run genuinely created is ALSO still
        # present -- the whole-directory "anything unexpected present"
        # refusal fires before any individual owned-file deletion, so this
        # run's own real artifact is left alone too rather than partially
        # cleaned up around the foreign collision.
        $probeDirOfCollision = Split-Path $script:foreignRenameTargetCaptured -Parent
        $originalProbeFile = Join-Path $probeDirOfCollision 'probe.txt'
        Assert-Equal (Test-Path -LiteralPath $originalProbeFile) $true 'This run''s own real probe.txt must also survive -- the directory-level refusal blocks ALL deletion, not just the foreign file'
    }
}
finally {
    Remove-Item -LiteralPath $tmpBaseCollideRename -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'Fixture: REAL aggregator -- a nonempty synthetic TestedPaths root is refused (not deleted), via the REAL default RemoveSyntheticRoot (round-6 cleanup: fixes the outer finally block that previously still recursed)'
$script:syntheticRootCapturedNonempty = $null
$sabotagedCreateSyntheticRoot = {
    param($Path)
    New-ExclusiveDirectory -Path $Path
    $script:syntheticRootCapturedNonempty = $Path
    [System.IO.File]::WriteAllText((Join-Path $Path 'foreign-leftover.txt'), 'SYNTHETIC-ROOT-FOREIGN-CONTENT-MUST-SURVIVE')
}
try {
    $result = Invoke-ContentionPreflight -RepoRoot $PSScriptRoot `
        -InvokeGit (New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $PSScriptRoot) `
        -GetOsInfo $hostReadyDefault -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
        -GetMpPreference $cfaReadyDefault `
        -CreateSyntheticRoot $sabotagedCreateSyntheticRoot
    $lifecycleCheck = $result.Checks | Where-Object { $_.Name -eq 'SyntheticTestedPathsRootLifecycle' }
    if ($null -eq $lifecycleCheck) { Write-Output 'FAIL: expected a SyntheticTestedPathsRootLifecycle check to be present'; $script:failures++ } else { $script:passed++ }
    Assert-Equal $lifecycleCheck.Verdict 'BLOCKED' 'A genuinely nonempty synthetic root must be reported BLOCKED by the REAL default RemoveSyntheticRoot, not silently force-deleted'
    Assert-Match ($lifecycleCheck.Errors -join ' ; ') 'not empty' 'Lifecycle Errors must explain the real Directory.Delete(path,false) nonempty failure'
    if ($null -eq $script:syntheticRootCapturedNonempty) {
        Write-Output 'FAIL: expected the sabotaged CreateSyntheticRoot to have been invoked and to have captured a real path'
        $script:failures++
    }
    else {
        Assert-Equal (Test-Path -LiteralPath $script:syntheticRootCapturedNonempty) $true 'The nonempty synthetic root must still exist on real disk -- the REAL RemoveSyntheticRoot must never fall back to a recursive delete'
        Assert-Equal (Get-Content -LiteralPath (Join-Path $script:syntheticRootCapturedNonempty 'foreign-leftover.txt') -Raw) 'SYNTHETIC-ROOT-FOREIGN-CONTENT-MUST-SURVIVE' 'The foreign content inside the synthetic root must be untouched'
    }
}
finally {
    if ($script:syntheticRootCapturedNonempty) { Remove-Item -LiteralPath $script:syntheticRootCapturedNonempty -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Output 'Fixture: REAL aggregator -- unexpected content survives BOTH the inner probe-directory cleanup AND the outer synthetic-root cleanup in the same run (round-6 cleanup: both levels refuse independently, neither papers over the other)'
# Uses a dedicated scratch RepoRoot, NOT $PSScriptRoot -- this fixture
# sabotages NewFile for every TestedPaths entry, including RepoRoot's own
# probe, and that leftover must never land inside the real repo checkout.
$scratchRepoRootR6 = Join-Path $env:TEMP ("row157-fixture-scratchrepo-" + [Guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($scratchRepoRootR6) | Out-Null
$script:innerProbeDirCaptured = $null
$sabotagedNewFileForOuter = {
    param($Path)
    $script:innerProbeDirCaptured = Split-Path $Path -Parent
    [System.IO.File]::WriteAllText($Path, 'INNER-FOREIGN-CONTENT-MUST-SURVIVE')
    $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew)
    $stream.Close()
}
try {
    $result = Invoke-ContentionPreflight -RepoRoot $scratchRepoRootR6 `
        -InvokeGit (New-CleanGitMock -Head 'abc123abc123abc123abc123abc123abc123abcd' -TopLevel $scratchRepoRootR6) `
        -GetOsInfo $hostReadyDefault -InvokeRustc { 'rustc 1.80.0' } -InvokeCargo { 'cargo 1.80.0' } `
        -GetMpPreference $cfaReadyDefault `
        -NewFile $sabotagedNewFileForOuter
    $fsCheck = $result.Checks | Where-Object { $_.Name -eq 'FilesystemCreateRenameDeleteSmokeProbe' }
    $lifecycleCheck = $result.Checks | Where-Object { $_.Name -eq 'SyntheticTestedPathsRootLifecycle' }
    Assert-Equal $fsCheck.Verdict 'BLOCKED' 'The inner probe-directory cleanup must refuse and BLOCK'
    if ($null -eq $lifecycleCheck) { Write-Output 'FAIL: expected a SyntheticTestedPathsRootLifecycle check because the inner refusal leaves the synthetic root nonempty'; $script:failures++ } else { $script:passed++ }
    if ($null -ne $lifecycleCheck) { Assert-Equal $lifecycleCheck.Verdict 'BLOCKED' 'The outer synthetic-root cleanup must ALSO refuse, independently, because the inner leftover makes it nonempty too' }
    Assert-Match $result.OverallDisposition '^BLOCKED' 'Both-level refusal must surface in the aggregate OverallDisposition'
    if ($null -eq $script:innerProbeDirCaptured) {
        Write-Output 'FAIL: expected the sabotaged NewFile to have captured a real inner probe directory path'
        $script:failures++
    }
    else {
        Assert-Equal (Test-Path -LiteralPath $script:innerProbeDirCaptured) $true 'The inner probe directory (left nonempty by the refused cleanup) must still exist on real disk'
        $syntheticRootOfThisRun = Split-Path $script:innerProbeDirCaptured -Parent
        Assert-Equal (Test-Path -LiteralPath $syntheticRootOfThisRun) $true 'The outer synthetic root (left nonempty because the inner directory survives inside it) must ALSO still exist -- neither level force-deleted the other''s leftover'
    }
}
catch {
    Write-Output "FAIL: unexpected exception driving the combined inner/outer fixture: $($_.Exception.Message)"
    $script:failures++
}
finally {
    # Full teardown: both the scratch RepoRoot (which received its own
    # sabotaged, never-cleaned-up probe directory) and the synthetic root
    # the orchestrator created elsewhere under $env:TEMP.
    Remove-Item -LiteralPath $scratchRepoRootR6 -Recurse -Force -ErrorAction SilentlyContinue
    if ($result -and $result.TestedPaths) {
        foreach ($p in $result.TestedPaths) {
            if ($p -ne $scratchRepoRootR6 -and (Test-Path -LiteralPath $p)) {
                Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

Write-Output 'Fixture: static source guard -- every directory removal in preflight.ps1 goes through the non-interactive exclusive empty-only .NET API, never a live Remove-Item -Recurse call (round-6 cleanup: confirms no interactive confirmation prompt can ever fire)'
$preflightSourceR6 = Get-Content -LiteralPath $cliScriptPath -Raw
Assert-Match $preflightSourceR6 '\[System\.IO\.Directory\]::Delete\(\$Path,\s*\$false\)' 'Directory removal must use the non-interactive exclusive empty-only .NET API'
# Only live code lines count -- comment lines are allowed to reference the
# old pattern by name when explaining what round 6 removed and why.
$liveCodeLinesR6 = (Get-Content -LiteralPath $cliScriptPath) | Where-Object { $_.TrimStart() -notlike '#*' }
$recursiveRemoveLines = @($liveCodeLinesR6 | Where-Object { $_ -match '(?i)Remove-Item[^#]*-Recurse' })
if ($recursiveRemoveLines.Count -gt 0) {
    Write-Output "FAIL: preflight.ps1 must never contain a LIVE Remove-Item -Recurse call -- that is exactly the prompt-capable, non-exclusive pattern round 6 removed. Found: $($recursiveRemoveLines -join ' | ')"
    $script:failures++
}
else {
    $script:passed++
}

Write-Output ''
Write-Output "Fixtures complete: $passed passed, $failures failed."
if ($failures -gt 0) { exit 1 } else { exit 0 }
