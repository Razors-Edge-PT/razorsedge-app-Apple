# V03 part 2: the ROLLOUT 3c inventory files, for the SYNTHETIC project only,
# with exactly 3c's gcloud commands, plus functions-v2.json for
# tool/e1rm_recovery/release_routes.js. Refuses production.
param(
  [Parameter(Mandatory = $true)][string]$Project,
  [Parameter(Mandatory = $true)][string]$Dir
)
$ErrorActionPreference = 'Stop'
if ($Project -eq 'goodlift-us-storage' -or $Project -notmatch '^[a-z][a-z0-9-]{4,28}[a-z0-9]$') { throw "Refused project: $Project" }
if (Test-Path $Dir) { if (Get-ChildItem $Dir -Filter *.json) { throw "Not a new folder: $Dir" } } else { New-Item -ItemType Directory $Dir | Out-Null }

function Save([string]$name, [scriptblock]$cmd) {
  $out = & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$name failed ($LASTEXITCODE)" }
  $out | Out-File -Encoding utf8 (Join-Path $Dir $name)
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
"inventory of $Project saved in $Dir"
