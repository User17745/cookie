# One-line install for Windows (PowerShell):
#   irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex
#
# Clones (or updates) the app into %USERPROFILE%\.cookiebot\app, then runs scripts\install.mjs,
# which does the real work: checks, skills, settings, pairing and the background service. Safe to
# re-run; it's also how you update. To pass options, set $env:INSTALL_ARGS first, e.g. "--yes".
#
# INSTALL_REF picks a branch or tag other than main (for testing a change before it merges).
# The folder name must match SLUG in src/brand.ts (test/install-bootstrap.test.ts checks this).
$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/User17745/cookie.git"
$AppDir = Join-Path $env:USERPROFILE ".cookiebot\app"
$Ref = if ($env:INSTALL_REF) { $env:INSTALL_REF } else { "main" }

function Fail($msg) { Write-Host $msg -ForegroundColor Red; throw $msg }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail "git is missing. Run: winget install --id Git.Git, open a new PowerShell window, then run this again." }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "Node 24 or newer is missing. Run: winget install OpenJS.NodeJS, open a new PowerShell window, then run this again." }
$major = [int](node -p "process.versions.node.split('.')[0]")
if ($major -lt 24) { Fail "Node $(node --version) is too old; Node 24 or newer is needed. Run: winget upgrade OpenJS.NodeJS, then run this again." }

if (Test-Path (Join-Path $AppDir ".git")) {
  Write-Host "Updating $AppDir ($Ref)"
  git -C $AppDir fetch --quiet origin $Ref; if ($LASTEXITCODE) { Fail "git fetch failed" }
  git -C $AppDir checkout --quiet $Ref; if ($LASTEXITCODE) { Fail "git checkout failed" }
  git -C $AppDir merge --quiet --ff-only FETCH_HEAD; if ($LASTEXITCODE) { Fail "git merge failed" }
} else {
  Write-Host "Downloading into $AppDir ($Ref)"
  New-Item -ItemType Directory -Force -Path (Split-Path $AppDir) | Out-Null
  git clone --quiet --branch $Ref $RepoUrl $AppDir; if ($LASTEXITCODE) { Fail "git clone failed" }
}

$installArgs = if ($env:INSTALL_ARGS) { $env:INSTALL_ARGS -split '\s+' } else { @() }
node (Join-Path $AppDir "scripts\install.mjs") @installArgs
if ($LASTEXITCODE) { Fail "The installer stopped (exit $LASTEXITCODE). Fix what it says above, then run this again." }
