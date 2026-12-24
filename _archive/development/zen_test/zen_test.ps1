#Requires -Version 7.0
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$Action,
  [string]$ConfigPath,
  [string]$Path,
  [int]$Port
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$Actions = @('validate', 'launch', 'start', 'status', 'restart', 'stop', 'kill', 'cleanup')

function Fail-Config([string]$Message) {
  throw [System.ArgumentException]::new($Message)
}

function Write-Result {
  param(
    [string]$ForAction,
    [bool]$Ok,
    $Data,
    [string]$Code,
    [string]$Message
  )
  $result = if ($Ok) {
    @{ ok = $true; action = $ForAction; data = $Data }
  } else {
    @{ ok = $false; action = $ForAction; error = @{ code = $Code; message = $Message } }
  }
  [Console]::Out.Write(($result | ConvertTo-Json -Depth 8 -Compress))
}

function Get-FullPath([string]$Value) {
  if ([System.IO.Path]::IsPathRooted($Value)) {
    return [System.IO.Path]::GetFullPath($Value)
  }
  return [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $Value))
}

function Expand-Environment([string]$Value) {
  return [regex]::Replace($Value, '\$\{([A-Za-z_][A-Za-z0-9_]*)\}', {
    param($match)
    $name = $match.Groups[1].Value
    $item = Get-Item -Path "Env:$name" -ErrorAction SilentlyContinue
    if ($null -eq $item) { return '' }
    return [string]$item.Value
  })
}

function Read-EffectiveConfig {
  $file = if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    Join-Path $PSScriptRoot 'config.json'
  } else {
    Get-FullPath $ConfigPath
  }
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
    Fail-Config "Config file not found: $file"
  }
  $raw = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
  $required = @('executable', 'profilePath', 'statePath', 'host', 'launchArgs')
  foreach ($name in $required) {
    if ($null -eq $raw.$name) { Fail-Config "Missing config field: $name" }
  }
  $profile = if ([string]::IsNullOrWhiteSpace($Path)) {
    Expand-Environment ([string]$raw.profilePath)
  } else {
    $Path
  }
  $portValue = if ($PSBoundParameters.ContainsKey('Port')) { $Port } else { [int]$raw.port }
  $roots = @($raw.allowedProfileRoots | ForEach-Object { Get-FullPath (Expand-Environment ([string]$_)) })
  $config = @{
    Executable = Expand-Environment ([string]$raw.executable)
    ProfilePath = Get-FullPath $profile
    AllowedProfileRoots = $roots
    StatePath = Get-FullPath (Expand-Environment ([string]$raw.statePath))
    Host = [string]$raw.host
    Port = $portValue
    LaunchArgs = @($raw.launchArgs | ForEach-Object { [string]$_ })
    StartTimeoutSeconds = [int]$raw.startTimeoutSeconds
    StopTimeoutSeconds = [int]$raw.stopTimeoutSeconds
    KillTimeoutSeconds = [int]$raw.killTimeoutSeconds
    DeleteProfileOnStop = [bool]$raw.deleteProfileOnStop
  }
  if ($config.Host -ne '127.0.0.1') { Fail-Config 'host must be 127.0.0.1' }
  if ($config.Port -lt 1 -or $config.Port -gt 65535) { Fail-Config 'port must be between 1 and 65535' }
  if ($config.StartTimeoutSeconds -lt 1 -or $config.StopTimeoutSeconds -lt 1 -or $config.KillTimeoutSeconds -lt 1) {
    Fail-Config 'timeouts must be positive integers'
  }
  if ($config.LaunchArgs.Count -eq 0 -or ($config.LaunchArgs | Where-Object { [string]::IsNullOrWhiteSpace($_) })) {
    Fail-Config 'launchArgs must contain non-empty strings'
  }
  if ($config.AllowedProfileRoots.Count -eq 0) { Fail-Config 'allowedProfileRoots must not be empty' }
  return $config
}

function Get-LaunchArgs($Config) {
  return @($Config.LaunchArgs | ForEach-Object {
    $_.Replace('{profilePath}', $Config.ProfilePath).Replace('{port}', [string]$Config.Port)
  })
}

function Assert-LaunchConfig($Config) {
  if ([string]::IsNullOrWhiteSpace($Config.Executable)) {
    Fail-Config 'ZEN_EXE is required for launch/restart'
  }
  if (-not (Test-Path -LiteralPath $Config.Executable -PathType Leaf)) {
    Fail-Config "Zen executable not found: $($Config.Executable)"
  }
  $args = Get-LaunchArgs $Config
  if (-not ($args -contains $Config.ProfilePath) -or -not ($args -contains "--remote-debugging-port=$($Config.Port)")) {
    Fail-Config 'launchArgs must substitute the exact profilePath and port'
  }
}

function Get-State($Config) {
  if (-not (Test-Path -LiteralPath $Config.StatePath -PathType Leaf)) { return $null }
  try {
    return Get-Content -LiteralPath $Config.StatePath -Raw | ConvertFrom-Json
  } catch {
    throw "Invalid manager state; refusing process actions: $($Config.StatePath)"
  }
}

function Fail-Code([string]$Code, [string]$Message) {
  $error = [System.Exception]::new($Message)
  $error.Data['Code'] = $Code
  throw $error
}

function Get-ZenProcesses($Config) {
  $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'zen.exe'" -ErrorAction SilentlyContinue)
  return @($processes | Where-Object {
    $commandLine = [string]$_.CommandLine
    $commandLine -and $commandLine.Contains($Config.ProfilePath, [System.StringComparison]::OrdinalIgnoreCase)
  })
}

function Get-ListenerPids($Config) {
  $listeners = @(Get-NetTCPConnection -LocalPort $Config.Port -State Listen -ErrorAction SilentlyContinue)
  return @($listeners | ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique)
}

function Assert-ListenerOwnership($Config) {
  $listenerPids = @(Get-ListenerPids $Config)
  if ($listenerPids.Count -ne 1) {
    Fail-Code 'OWNERSHIP_CONFLICT' "Expected one listener on port $($Config.Port); found $($listenerPids.Count)"
  }
  $processes = @(Get-ZenProcesses $Config)
  $owners = @($processes | Where-Object { [int]$_.ProcessId -eq $listenerPids[0] })
  if ($owners.Count -ne 1) {
    Fail-Code 'OWNERSHIP_CONFLICT' "Port $($Config.Port) listener is not the configured disposable Zen"
  }
  return $listenerPids[0]
}

function Write-State($Config, $ProcessIds, $LaunchArgs) {
  $directory = Split-Path -Parent $Config.StatePath
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $state = @{
    profilePath = $Config.ProfilePath
    port = $Config.Port
    executable = $Config.Executable
    pids = @($ProcessIds | Sort-Object -Unique)
    launchArgs = $LaunchArgs
    startedAt = [DateTimeOffset]::UtcNow.ToString('o')
  }
  $temp = "$($Config.StatePath).$PID.$([Guid]::NewGuid().ToString('N')).tmp"
  try {
    [System.IO.File]::WriteAllText($temp, ($state | ConvertTo-Json -Depth 5 -Compress))
    Move-Item -LiteralPath $temp -Destination $Config.StatePath -Force
  } finally {
    Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
  }
}

function Get-VerifiedStateProcesses($Config, [switch]$Required) {
  $state = Get-State $Config
  if ($null -eq $state) {
    if ($Required) { Fail-Code 'OWNERSHIP_REQUIRED' 'No managed state exists for this profile' }
    return @()
  }
  if ([string]$state.profilePath -ne $Config.ProfilePath -or [int]$state.port -ne $Config.Port) {
    Fail-Code 'OWNERSHIP_REQUIRED' 'State does not match the configured profile and port'
  }
  $recorded = @($state.pids | ForEach-Object { [int]$_ })
  $matching = @(Get-ZenProcesses $Config)
  if ($Required -and $matching.Count -eq 0) {
    Fail-Code 'OWNERSHIP_REQUIRED' 'No running zen.exe process matches the exact disposable profile'
  }
  $verified = @($matching | Where-Object { $recorded -contains [int]$_.ProcessId })
  if ($Required -and $verified.Count -eq 0) {
    Fail-Code 'OWNERSHIP_REQUIRED' 'Current profile processes do not match the recorded managed PIDs'
  }
  return $verified
}

function Assert-NoUnrecordedProfileProcesses($Config) {
  $state = Get-State $Config
  $matching = @(Get-ZenProcesses $Config)
  if ($null -eq $state) {
    if ($matching.Count -gt 0) {
      Fail-Code 'OWNERSHIP_REQUIRED' 'Profile processes exist without managed state; refusing termination or cleanup'
    }
    return
  }
  $recorded = @($state.pids | ForEach-Object { [int]$_ })
  $unrecorded = @($matching | Where-Object { $recorded -notcontains [int]$_.ProcessId })
  if ($unrecorded.Count -gt 0) {
    Fail-Code 'OWNERSHIP_REQUIRED' 'Unrecorded profile processes detected; refusing termination or cleanup'
  }
}

function Assert-NoLinksInPath([string]$PathValue) {
  $full = [System.IO.Path]::GetFullPath($PathValue)
  $current = $full
  while (-not [string]::IsNullOrWhiteSpace($current)) {
    if (Test-Path -LiteralPath $current) {
      $item = Get-Item -LiteralPath $current -Force
      if ($item.LinkType) {
        Fail-Code 'UNSAFE_PROFILE' "Link in profile/allowed-root ancestry: $current"
      }
    }
    $parent = Split-Path -Parent $current
    if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $current) { break }
    $current = $parent
  }
}

function Assert-ProfileDeletion($Config) {
  if (-not $Config.DeleteProfileOnStop) { return $false }
  $profile = [System.IO.Path]::GetFullPath($Config.ProfilePath)
  Assert-NoLinksInPath $profile
  foreach ($rootValue in $Config.AllowedProfileRoots) {
    Assert-NoLinksInPath ([string]$rootValue)
  }
  $contained = $false
  foreach ($rootValue in $Config.AllowedProfileRoots) {
    $root = [System.IO.Path]::GetFullPath($rootValue)
    $prefix = $root.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    if ($profile.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) -and $profile.Length -gt $prefix.Length) {
      $contained = $true
      break
    }
  }
  if (-not $contained) {
    Fail-Code 'UNSAFE_PROFILE' 'Profile is not strictly beneath an allowed root; refusing deletion'
  }
  if (Test-Path -LiteralPath $profile) {
    $item = Get-Item -LiteralPath $profile -Force
    if ($item.LinkType) { Fail-Code 'UNSAFE_PROFILE' 'Profile is a link; refusing deletion' }
  }
  return $true
}

function Remove-ProfileAndState($Config, [switch]$RequireSafe) {
  $delete = Assert-ProfileDeletion $Config
  if ($delete) {
    Remove-Item -LiteralPath $Config.ProfilePath -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $Config.StatePath -Force -ErrorAction SilentlyContinue
  $profileExists = Test-Path -LiteralPath $Config.ProfilePath
  $stateExists = Test-Path -LiteralPath $Config.StatePath
  if ($delete -and ($profileExists -or $stateExists)) {
    Fail-Code 'CLEANUP_FAILED' 'Profile or state remains after cleanup'
  }
  return @{ profileRemoved = $delete -and -not $profileExists; stateRemoved = -not $stateExists }
}

function Start-Zen($Config) {
  Assert-LaunchConfig $Config
  $state = Get-State $Config
  $listeners = @(Get-ListenerPids $Config)
  if ($listeners.Count -gt 0) {
    if ($null -ne $state -and [string]$state.profilePath -eq $Config.ProfilePath -and [int]$state.port -eq $Config.Port) {
      $ownerPid = Assert-ListenerOwnership $Config
      $verified = @(Get-VerifiedStateProcesses $Config -Required)
      if ($verified.Count -gt 0) {
        return @{ status = 'running'; owned = $true; profilePath = $Config.ProfilePath; port = $Config.Port; listenerPid = $ownerPid; pids = @($verified.ProcessId) }
      }
    }
    Fail-Code 'OWNERSHIP_CONFLICT' "Port $($Config.Port) is already occupied by an unrelated or ambiguous process"
  }

  New-Item -ItemType Directory -Force -Path $Config.ProfilePath | Out-Null
  $launchArgs = Get-LaunchArgs $Config
  $processArgs = @($launchArgs | ForEach-Object { if ($_ -match '\s') { '"{0}"' -f $_ } else { $_ } })
  $launched = $null
  try {
    $launched = Start-Process -FilePath $Config.Executable -ArgumentList $processArgs -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds($Config.StartTimeoutSeconds)
    $ownerPid = $null
    while ((Get-Date) -lt $deadline) {
      if ($launched.HasExited) { Fail-Code 'LAUNCH_FAILED' "Zen exited during startup with code $($launched.ExitCode)" }
      if (@(Get-ListenerPids $Config).Count -gt 0) {
        $ownerPid = Assert-ListenerOwnership $Config
        break
      }
      Start-Sleep -Milliseconds 500
    }
    if ($null -eq $ownerPid) { Fail-Code 'START_TIMEOUT' "Zen did not open the managed port within $($Config.StartTimeoutSeconds)s" }
    $processes = @(Get-ZenProcesses $Config)
    Write-State $Config @($processes.ProcessId) $launchArgs
    return @{ status = 'running'; owned = $true; profilePath = $Config.ProfilePath; port = $Config.Port; listenerPid = $ownerPid; pids = @($processes.ProcessId) }
  } catch {
    if ($null -ne $launched -and -not $launched.HasExited) {
      Stop-Process -Id $launched.Id -Force -ErrorAction SilentlyContinue
    }
    throw
  }
}

function Stop-Zen($Config, [switch]$Force, [switch]$RequireOwnership) {
  $processes = @(Get-VerifiedStateProcesses $Config -Required:$RequireOwnership)
  Assert-NoUnrecordedProfileProcesses $Config
  if ($processes.Count -eq 0 -and @(Get-ListenerPids $Config).Count -gt 0) {
    Fail-Code 'OWNERSHIP_REQUIRED' 'A listener exists without verified managed ownership; refusing cleanup'
  }
  if ($processes.Count -gt 0) {
    if (-not $Force) {
      foreach ($process in $processes) {
        Assert-NoUnrecordedProfileProcesses $Config
        $item = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
        if ($item -and $item.MainWindowHandle -ne 0) { $null = $item.CloseMainWindow() }
      }
      $deadline = (Get-Date).AddSeconds($Config.StopTimeoutSeconds)
      while ((Get-Date) -lt $deadline -and @(Get-VerifiedStateProcesses $Config).Count -gt 0) {
        Assert-NoUnrecordedProfileProcesses $Config
        Start-Sleep -Milliseconds 500
      }
    }
    $remaining = @(Get-VerifiedStateProcesses $Config)
    Assert-NoUnrecordedProfileProcesses $Config
    foreach ($process in $remaining) {
      Assert-NoUnrecordedProfileProcesses $Config
      try {
        Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
      } catch {
        # Graceful close can win the race before the forced call. Tolerate only
        # a process that is confirmed gone; every other termination error stays fatal.
        if (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue) { throw }
      }
    }
    $deadline = (Get-Date).AddSeconds($Config.KillTimeoutSeconds)
    while ((Get-Date) -lt $deadline -and @(Get-ZenProcesses $Config).Count -gt 0) {
      Assert-NoUnrecordedProfileProcesses $Config
      Start-Sleep -Milliseconds 250
    }
    Assert-NoUnrecordedProfileProcesses $Config
    if (@(Get-ZenProcesses $Config).Count -gt 0) { Fail-Code 'KILL_TIMEOUT' 'Managed Zen processes did not exit' }
  }
  Assert-NoUnrecordedProfileProcesses $Config
  $cleanup = Remove-ProfileAndState $Config
  return @{ status = 'stopped'; owned = $false; profilePath = $Config.ProfilePath; port = $Config.Port; cleanup = $cleanup }
}

function Get-StatusData($Config) {
  $state = Get-State $Config
  if ($null -eq $state) {
    return @{ status = 'stopped'; owned = $false; profilePath = $Config.ProfilePath; port = $Config.Port }
  }
  $processes = @(Get-VerifiedStateProcesses $Config)
  $listeners = @(Get-ListenerPids $Config)
  if ($processes.Count -eq 0 -and $listeners.Count -eq 0) {
    return @{ status = 'stopped'; owned = $false; profilePath = $Config.ProfilePath; port = $Config.Port; pids = @() }
  }
  if ($listeners.Count -eq 1) {
    $owners = @($processes | Where-Object { [int]$_.ProcessId -eq $listeners[0] })
    if ($owners.Count -eq 1) {
      return @{ status = 'running'; owned = $true; profilePath = $Config.ProfilePath; port = $Config.Port; listenerPid = $listeners[0]; pids = @($processes.ProcessId) }
    }
  }
  return @{ status = 'unhealthy'; owned = $false; profilePath = $Config.ProfilePath; port = $Config.Port; listenerPids = $listeners; pids = @($processes.ProcessId) }
}

try {
  if ([string]::IsNullOrWhiteSpace($Action) -or $Actions -notcontains $Action) {
    Fail-Config "action must be one of: $($Actions -join ', ')"
  }
  $config = Read-EffectiveConfig
  switch ($Action) {
    'validate' {
      Assert-LaunchConfig $config
      Write-Result -ForAction $Action -Ok $true -Data @{
        executable = $config.Executable
        profilePath = $config.ProfilePath
        allowedProfileRoots = $config.AllowedProfileRoots
        statePath = $config.StatePath
        host = $config.Host
        port = $config.Port
        launchArgs = Get-LaunchArgs $config
        startTimeoutSeconds = $config.StartTimeoutSeconds
        stopTimeoutSeconds = $config.StopTimeoutSeconds
        killTimeoutSeconds = $config.KillTimeoutSeconds
        deleteProfileOnStop = $config.DeleteProfileOnStop
      }
    }
    'status' {
      Write-Result -ForAction $Action -Ok $true -Data (Get-StatusData $config)
    }
    { $_ -in @('launch', 'start') } {
      Write-Result -ForAction $Action -Ok $true -Data (Start-Zen $config)
    }
    'restart' {
      $null = Stop-Zen $config
      Write-Result -ForAction $Action -Ok $true -Data (Start-Zen $config)
    }
    'stop' {
      Write-Result -ForAction $Action -Ok $true -Data (Stop-Zen $config)
    }
    'kill' {
      Write-Result -ForAction $Action -Ok $true -Data (Stop-Zen $config -Force -RequireOwnership)
    }
    'cleanup' {
      $null = Assert-ProfileDeletion $config
      Write-Result -ForAction $Action -Ok $true -Data (Stop-Zen $config)
    }
  }
} catch [System.ArgumentException] {
  Write-Result -ForAction $Action -Ok $false -Code 'INVALID_CONFIG' -Message $_.Exception.Message
  exit 2
} catch {
  $code = if ($_.Exception.Data['Code']) { [string]$_.Exception.Data['Code'] } else { 'OPERATION_FAILED' }
  Write-Result -ForAction $Action -Ok $false -Code $code -Message $_.Exception.Message
  if ($code -eq 'UNSAFE_PROFILE') { exit 2 }
  exit 1
}
