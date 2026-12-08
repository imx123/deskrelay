<#
.SYNOPSIS
  Runs the MCP server in the current console window. Used by start-console.ps1.

.DESCRIPTION
  stdout stays attached to this console, so the destructive-command prompt is
  readable and "yes" can be typed there. stderr (server logs and any crash output)
  is appended to logs/console.log, so a failed start can be diagnosed afterwards.
#>
$ErrorActionPreference = 'Continue'

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$env:MCP_LOG_FILE = Join-Path $logs 'server.log'
$consoleLog = Join-Path $logs 'console.log'

function Write-Marker([string]$text) {
  $line = "$(Get-Date -Format o) $text"
  Add-Content -LiteralPath $consoleLog -Value $line -Encoding utf8
  Write-Host $line
}

Write-Marker "run-server.ps1 started (pid $PID, powershell $($PSVersionTable.PSVersion))"

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Marker 'node was not found on PATH; the server cannot start'
  Read-Host 'Press Enter to close this window'
  exit 1
}

$entry = Join-Path $root 'dist/server.js'
if (-not (Test-Path -LiteralPath $entry)) {
  Write-Marker 'dist/server.js is missing; run: npm run build'
  Read-Host 'Press Enter to close this window'
  exit 1
}

Write-Marker "node: $($node.Source)"

# stdout is deliberately not redirected: the confirmation prompt must reach the console.
node dist/server.js 2>> $consoleLog
$code = $LASTEXITCODE

Write-Marker "node exited with code $code"
Read-Host 'The server has stopped. Press Enter to close this window'
