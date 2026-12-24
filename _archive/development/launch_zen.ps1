#Requires -Version 7.0
<#
.SYNOPSIS
  Compatibility shim for the shared disposable-Zen manager.
.DESCRIPTION
  Use _archive/development/zen_test/ for config.json, Node/Python wrappers,
  status/restart/kill/cleanup, and listener-ownership checks. This file only
  maps the historical -Start/-Stop, -Path, and -Port arguments.
#>
[CmdletBinding()]
param(
  [switch]$Start,
  [switch]$Stop,
  [string]$Path,
  [int]$Port = 9444,
  [string]$ConfigPath
)

if ($Start -eq $Stop) {
  throw 'Usage: launch_zen.ps1 -Start | -Stop [-Path <profile dir>] [-Port <port>]'
}

$manager = Join-Path $PSScriptRoot 'zen_test/zen_test.ps1'
$action = if ($Start) { 'launch' } else { 'stop' }
$parameters = @{ Action = $action }
if (-not [string]::IsNullOrWhiteSpace($Path)) { $parameters.Path = $Path }
if ($PSBoundParameters.ContainsKey('Port')) { $parameters.Port = $Port }
if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) { $parameters.ConfigPath = $ConfigPath }
& $manager @parameters
