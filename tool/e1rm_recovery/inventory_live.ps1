# ROLLOUT 3c / 3f.1 / 3f.7 inventory, read-only: exactly the 3c gcloud
# commands, plus functions-v2.json for tool/e1rm_recovery/release_routes.js.
# Writes only into a NEW folder outside the repository. It never changes
# anything in the project.
#
#   powershell -File tool\e1rm_recovery\inventory_live.ps1 -Project goodlift-us-storage -Dir "$HOME\Documents\goodlift-live-after-P-<stamp>"
param(
  [Parameter(Mandatory = $true)][string]$Project,
  [Parameter(Mandatory = $true)][string]$Dir
)
$ErrorActionPreference = 'Stop'
if ($Project -notmatch '^[a-z][a-z0-9-]{4,28}[a-z0-9]$') { throw "Not a project id: $Project" }
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$full = [IO.Path]::GetFullPath($Dir)
if ($full.StartsWith($repo + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'The folder must be outside the repository' }
if (Test-Path $full) { throw "Not a new folder: $full" }
New-Item -ItemType Directory $full | Out-Null

function Save([string]$name, [scriptblock]$cmd) {
  $out = & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$name failed ($LASTEXITCODE)" }
  $out | Out-File -Encoding utf8 (Join-Path $full $name)
}
Save 'project.json' { gcloud projects describe $Project --format=json }
Save 'database.json' { gcloud firestore databases describe --database="(default)" --project=$Project --format=json }
Save 'run-services.json' { gcloud run services list --project=$Project --region=us-central1 --format=json }
Save 'run-revisions.json' { gcloud run revisions list --project=$Project --region=us-central1 --format=json }
Save 'scheduler-jobs.json' { gcloud scheduler jobs list --project=$Project --location=us-central1 --format=json }
$db = gcloud firestore databases describe --database="(default)" --project=$Project --format="value(locationId)"
foreach ($loc in @('us-central1', $db) | Select-Object -Unique) {
  Save "eventarc-$loc.json" { gcloud eventarc triggers list --project=$Project --location=$loc --format=json }
}
Save 'functions-v2.json' { gcloud functions list --project=$Project --regions=us-central1 --format=json }
"read-only inventory of $Project saved in $full at $((Get-Date).ToUniversalTime().ToString('o'))"
