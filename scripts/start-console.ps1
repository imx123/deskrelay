<#
.SYNOPSIS
  Starts the MCP server in its own console window, so destructive commands can be
  approved there by typing yes. Any previously running instance is stopped first,
  stale server windows are closed, and the script waits until the new server
  answers /healthz. A window that dies during startup is retried.

.DESCRIPTION
  Safe to run from any terminal, including an old server window that is sitting at
  its "press Enter to close" prompt: the window this script runs in, and every
  window above it, are never closed.

.EXAMPLE
  .\scripts\start-console.ps1
  .\scripts\start-console.ps1 -Stop
#>
[CmdletBinding()]
param(
  [switch]$Stop,
  [int]$Port = 8080,
  [int]$WaitSeconds = 40,
  [int]$Attempts = 3
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot 'run-server.ps1'
$logs = Join-Path $root 'logs'

# -like treats [ ] * ? as wildcards; escape them in case the path ever contains one.
$launcherPattern = '*' + ($launcher -replace '([\[\]\*\?])', '`$1') + '*'

function Get-ServerNode {
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*dist/server.js*' })
}

# Only windows this script starts: a shell launched with -NoExit and the launcher path.
# A terminal that merely mentions the file is never matched.
function Get-LauncherShell {
  @(Get-CimInstance Win32_Process -Filter "Name='pwsh.exe' OR Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*-NoExit*' -and $_.CommandLine -like $launcherPattern })
}

# This process and its ancestors: closing one of them would kill the script itself.
function Get-ProtectedPids {
  $ids = New-Object System.Collections.Generic.List[int]
  $current = [int]$PID
  for ($i = 0; $i -lt 20; $i++) {
    if ($current -le 0) { break }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$current" -ErrorAction SilentlyContinue
    if (-not $proc) { break }
    $ids.Add([int]$proc.ProcessId)
    $current = [int]$proc.ParentProcessId
  }
  return $ids.ToArray()
}

function Get-PortOwner([int]$p) {
  Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Wait-PortFree([int]$p, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-PortOwner $p)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  return $false
}

function Stop-Server {
  $protected = Get-ProtectedPids

  foreach ($node in Get-ServerNode) {
    try {
      Stop-Process -Id $node.ProcessId -Force -ErrorAction Stop
      Write-Host "Stopped server process $($node.ProcessId)."
    } catch {
      Write-Host "Server process $($node.ProcessId) was already gone."
    }
  }

  # Close launcher windows that no longer own a server process.
  $owners = @(Get-ServerNode | ForEach-Object { $_.ParentProcessId })
  foreach ($shell in Get-LauncherShell) {
    if ($protected -contains $shell.ProcessId) {
      Write-Host "Keeping the window this script runs in (pid $($shell.ProcessId))."
      continue
    }
    if ($owners -notcontains $shell.ProcessId) {
      try {
        Stop-Process -Id $shell.ProcessId -Force -ErrorAction Stop
        Write-Host "Closed stale server window $($shell.ProcessId)."
      } catch {
        Write-Host "Server window $($shell.ProcessId) was already gone."
      }
    }
  }
}

function Show-FailureReport {
  foreach ($name in @('console.log', 'server.log')) {
    $path = Join-Path $logs $name
    if (Test-Path -LiteralPath $path) {
      Write-Host "--- logs/$name (last 15 lines) ---"
      Get-Content -LiteralPath $path -Tail 15
    }
  }

  Write-Host '--- recent pwsh crashes (Application log, last 10 minutes) ---'
  Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddMinutes(-10) } -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -match 'pwsh' } |
    Select-Object -First 3 |
    ForEach-Object {
      $text = $_.Message -replace '\s+', ' '
      if ($text.Length -gt 400) { $text = $text.Substring(0, 400) }
      Write-Host ('[' + $_.TimeCreated.ToString('HH:mm:ss') + '] id=' + $_.Id + ' ' + $text)
    }

  Write-Host '--- processes ---'
  Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='pwsh.exe' OR Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*dist/server.js*' -or $_.CommandLine -like $launcherPattern } |
    Select-Object ProcessId, ParentProcessId, Name, CommandLine | Format-List
}

if ($Stop) {
  if ((Get-ServerNode).Count -eq 0 -and (Get-LauncherShell).Count -eq 0) {
    Write-Host 'No server process or window is running.'
    exit 0
  }
  Stop-Server
  if (Wait-PortFree -p $Port -seconds 15) {
    Write-Host "Port $Port is free."
  } else {
    Write-Host "Port $Port is still in use."
  }
  exit 0
}

# PowerShell 7.6 aborts at startup while drawing its "update available" banner when a
# freshly created console reports a width of 0; the window then closes before the
# server starts. Turning the update check off removes that crash path.
$env:POWERSHELL_UPDATECHECK = 'Off'

$pwsh = Get-Command pwsh -ErrorAction SilentlyContinue
$shell = if ($pwsh) { $pwsh.Source } else { (Get-Command powershell).Source }

$health = $null
for ($attempt = 1; $attempt -le $Attempts -and $null -eq $health; $attempt++) {
  Stop-Server
  if (-not (Wait-PortFree -p $Port -seconds 15)) {
    $owner = Get-PortOwner $Port
    $ownerPid = if ($owner) { $owner.OwningProcess } else { 'unknown' }
    Write-Host "Port $Port is still in use (pid $ownerPid); the server was not started."
    exit 1
  }

  $window = Start-Process -FilePath $shell -ArgumentList @('-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$launcher`"") -WorkingDirectory $root -PassThru
  Write-Host "Server window opened (pid $($window.Id), attempt $attempt). Type yes there when a destructive command needs approval."

  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/healthz" -TimeoutSec 2 -ErrorAction Stop
      break
    } catch {
      $window.Refresh()
      if ($window.HasExited) { break }
      Start-Sleep -Milliseconds 500
    }
  }

  if ($null -eq $health) {
    $window.Refresh()
    if ($window.HasExited) {
      Write-Host "Attempt $attempt failed: the server window exited with code $($window.ExitCode)."
    } else {
      Write-Host "Attempt $attempt failed: the server did not answer within $WaitSeconds seconds."
    }
  }
}

if ($null -eq $health) {
  Write-Host "The server did not come up after $Attempts attempt(s)."
  Show-FailureReport
  exit 1
}

Write-Host "Server is up: $($health | ConvertTo-Json -Compress)"
if ($health.confirm_channel -ne 'console') {
  Write-Host 'Warning: the confirmation channel is not the console; destructive commands fall back to the web link.'
}
