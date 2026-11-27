# Web XCPC Tool (TS) quick start: install deps and run the server.
# The admin console's assets are embedded at build time, so there is no
# separate frontend build step.
$ErrorActionPreference = "Stop"
$root = Join-Path $PSScriptRoot "..\.." | Resolve-Path
Set-Location $root

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
  Write-Error "Bun is not installed. See script/deploy/deploy.md"
}

Set-Location (Join-Path $root "apps\server")
bun install
bun run src/index.ts