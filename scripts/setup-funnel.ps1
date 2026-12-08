<#
.SYNOPSIS
  Publishes the local MCP server through Tailscale Funnel, or shows / removes that one Funnel entry.

.DESCRIPTION
  Only the HTTPS port given by -HttpsPort is touched. Existing Serve or Funnel entries on
  other ports are left alone, and a port that already maps somewhere else is refused.

.EXAMPLE
  .\scripts\setup-funnel.ps1                      # Funnel on 10000 -> 127.0.0.1:8080
  .\scripts\setup-funnel.ps1 -Port 9000           # Funnel on 10000 -> 127.0.0.1:9000
  .\scripts\setup-funnel.ps1 -Status
  .\scripts\setup-funnel.ps1 -Off                 # removes only the 10000 Funnel entry
#>
[CmdletBinding()]
param(
  [int]$Port = 8080,
  [ValidateSet(443, 8443, 10000)]
  [int]$HttpsPort = 10000,
  [switch]$Status,
  [switch]$Off
)

$ErrorActionPreference = 'Stop'

$tailscale = Get-Command tailscale -ErrorAction SilentlyContinue
if (-not $tailscale) {
  throw 'tailscale was not found in PATH.'
}

$state = & $tailscale.Source status --json 2>$null | ConvertFrom-Json
if (-not $state -or $state.BackendState -ne 'Running') {
  $backend = if ($state) { $state.BackendState } else { 'unknown' }
  throw "Tailscale is not logged in or not running (BackendState=$backend). Run 'tailscale up' first."
}

$dnsName = ($state.Self.DNSName -replace '\.$', '')
$publicPort = "$dnsName" + ':' + $HttpsPort
$target = "http://127.0.0.1:$Port"

if ($Status) {
  & $tailscale.Source funnel status
  exit 0
}

if ($Off) {
  # Turns off this one Funnel entry only; other Serve and Funnel mappings stay as they are.
  & $tailscale.Source funnel "--https=$HttpsPort" off
  exit $LASTEXITCODE
}

$current = & $tailscale.Source serve status --json 2>$null | ConvertFrom-Json
$existing = $current.Web.$publicPort
if ($existing) {
  $mappings = @($existing.Handlers.PSObject.Properties | ForEach-Object { "$($_.Name) -> $($_.Value.Proxy)" }) -join ', '
  if ($mappings -eq "/ -> $target") {
    Write-Host "Already configured: https://$publicPort/ -> $target"
    & $tailscale.Source funnel status
    exit 0
  }
  throw "HTTPS port $HttpsPort is already mapped ($mappings). Pick another -HttpsPort (Funnel allows 443, 8443, 10000)."
}

& $tailscale.Source funnel "--https=$HttpsPort" --bg --yes "127.0.0.1:$Port"
Write-Host ''
& $tailscale.Source funnel status
Write-Host ''
Write-Host "MCP endpoint : https://$publicPort/mcp"
Write-Host 'Auth header  : Authorization: Bearer <MCP_AUTH_TOKEN>'
