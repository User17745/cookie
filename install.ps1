# One-line install for Windows (PowerShell):
#   irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex
#
# Clones (or updates) the app into %USERPROFILE%\.cookiebot\app, then runs scripts\install.mjs,
# which does the real work: checks, skills, settings, pairing and the background service. Safe to
# re-run; it's also how you update. To pass options, set $env:INSTALL_ARGS first, e.g. "--yes".
#
# Missing git or Node 24 gets installed with winget (Git.Git, OpenJS.NodeJS.LTS, both from the
# winget community source); anything already there is left alone.
#
# INSTALL_REF picks a branch or tag other than main (for testing a change before it merges).
# The folder name must match SLUG in src/brand.ts (test/install-bootstrap.test.ts checks this).
$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/User17745/cookie.git"
$AppDir = Join-Path $env:USERPROFILE ".cookiebot\app"
$Ref = if ($env:INSTALL_REF) { $env:INSTALL_REF } else { "main" }

function Fail($msg) { Write-Host $msg -ForegroundColor Red; throw $msg }

# winget installs into folders this window's PATH doesn't know yet: read it again.
function Update-Path {
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

function Install-WithWinget($id, $what) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Fail "$what is missing, and winget isn't available to install it. Install $what yourself, then run this again."
  }
  Write-Host "$what is missing: installing it with winget ($id)"
  winget install --id $id --exact --source winget --accept-package-agreements --accept-source-agreements
  if ($LASTEXITCODE) { Fail "Installing $what failed (winget exit $LASTEXITCODE). Install it yourself, then run this again." }
  Update-Path
}

function Get-NodeMajor {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return 0 }
  return [int](node -p "process.versions.node.split('.')[0]")
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Install-WithWinget "Git.Git" "git" }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail "git still isn't found. Open a new PowerShell window and run this again." }

if ((Get-NodeMajor) -lt 24) { Install-WithWinget "OpenJS.NodeJS.LTS" "Node 24 or newer" }
$major = Get-NodeMajor
if ($major -lt 24) { Fail "Node 24 or newer is needed, but this window finds $(if ($major) { "Node $major" } else { 'no Node' }). Open a new PowerShell window and run this again; if it persists, install Node from https://nodejs.org" }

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

# @(...) keeps it a list: a single option (e.g. "--yes") would otherwise become a plain string,
# which @installArgs passes one character at a time.
$installArgs = @(if ($env:INSTALL_ARGS) { $env:INSTALL_ARGS.Trim() -split '\s+' })
node (Join-Path $AppDir "scripts\install.mjs") @installArgs
if ($LASTEXITCODE) { Fail "The installer stopped (exit $LASTEXITCODE). Fix what it says above, then run this again." }
