param(
  [string]$BASE = "http://localhost:3000",
  [int]$PollCount = 20,
  [int]$PollSleepMs = 500,

  # 传入已有 intentId 则复用；不传则脚本会 create+activate
  [string]$IntentId = "",

  # repo 根目录（可选：用于打包 server/data/*.jsonl）
  [string]$RepoRoot = ""
)

$ErrorActionPreference = "Stop"

function Save-Json($obj, $path) {
  ($obj | ConvertTo-Json -Depth 80) | Out-File -FilePath $path -Encoding UTF8
}

function Post-Json($url, $obj) {
  $body = $obj | ConvertTo-Json -Depth 40
  Invoke-RestMethod -Method Post -Uri $url -ContentType "application/json" -Body $body
}

function Get-Json($url) {
  Invoke-RestMethod -Method Get -Uri $url
}

function Normalize-Bundle($resp) {
  if ($null -eq $resp) { return $null }
  $names = $resp.PSObject.Properties.Name
  if ($names -contains "bundle" -and $null -ne $resp.bundle) {
    return $resp.bundle
  }
  return $resp
}

function Try-Bundle($intentId) {
  try {
    $raw = Post-Json "$BASE/api/demo/bundle" @{ intentId = $intentId }
    return $raw
  } catch {
    return $null
  }
}

function Extract-Traces($raw) {
  $b = Normalize-Bundle $raw
  if ($null -eq $b) { return @() }
  if ($b.traces) { return @($b.traces) }
  return @()
}

function Extract-Intent($raw) {
  $b = Normalize-Bundle $raw
  if ($null -eq $b) { return $null }
  return $b.intent
}

function Count-BySliceType($traces, [int]$sliceIndex, [string]$type) {
  if (-not $traces) { return 0 }
  return @($traces | Where-Object {
    $_.type -eq $type -and $_.meta -and ($_.meta.sliceIndex -ne $null) -and ([int]$_.meta.sliceIndex -eq $sliceIndex)
  }).Count
}

# ---- output folder
$ts = Get-Date -Format "yyyyMMdd_HHmmss"
$outDir = Join-Path (Get-Location) ("evidence_" + $ts)
New-Item -ItemType Directory -Path $outDir | Out-Null
Start-Transcript -Path (Join-Path $outDir "00_transcript.txt") | Out-Null

"BASE=$BASE" | Out-File (Join-Path $outDir "00_env.txt") -Encoding UTF8

# ---- quick sanity: service reachable?
try {
  $null = Get-Json "$BASE/api/demo/intents"
} catch {
  throw "Server not reachable at $BASE. Start your service first."
}

# ---- ensure intent
if ([string]::IsNullOrWhiteSpace($IntentId)) {
  $createReq = @{
    sku="seat-demo"
    region="sg"
    budget="0.30"
    durationDays=30
  }
  $createRes = Post-Json "$BASE/api/demo/create_intent" $createReq
  Save-Json $createReq (Join-Path $outDir "01_create_intent_req.json")
  Save-Json $createRes (Join-Path $outDir "01_create_intent_res.json")

  if (-not $createRes.intentId) { throw "create_intent: missing intentId" }
  $IntentId = $createRes.intentId

  $actRes = Post-Json "$BASE/api/demo/activate" @{ intentId=$IntentId }
  Save-Json $actRes (Join-Path $outDir "02_activate_res.json")
} else {
  "Using existing intentId=$IntentId" | Add-Content (Join-Path $outDir "00_env.txt")
}

"intentId=$IntentId" | Add-Content (Join-Path $outDir "00_env.txt")

# ---- bundle pre-activate snapshot (still useful even if already activated)
$bundlePre = Try-Bundle $IntentId
if ($null -ne $bundlePre) {
  Save-Json $bundlePre (Join-Path $outDir "03_bundle_initial.json")
}

# ---- poll bundles
$bundles = @()
for ($i=1; $i -le $PollCount; $i++) {
  Start-Sleep -Milliseconds $PollSleepMs
  $raw = Try-Bundle $IntentId
  if ($null -eq $raw) { continue }

  $bundles += $raw
  Save-Json $raw (Join-Path $outDir ("04_bundle_poll_{0:D2}.json" -f $i))
}

if ($bundles.Count -eq 0) {
  throw "No bundle snapshots collected. Check server logs and /api/demo/bundle endpoint."
}

# ---- choose latest snapshot with non-empty traces (avoid 'empty traces -> fake pass')
$latestRaw = $bundles[-1]
$latestRawWithTraces = $null
for ($j = $bundles.Count - 1; $j -ge 0; $j--) {
  $t = Extract-Traces $bundles[$j]
  if ($t.Count -gt 0) { $latestRawWithTraces = $bundles[$j]; break }
}
if ($null -eq $latestRawWithTraces) { $latestRawWithTraces = $latestRaw }

$latest = Normalize-Bundle $latestRawWithTraces
$tracesLatest = Extract-Traces $latestRawWithTraces
$intentLatest = $latest.intent

# ---- build rows from tracesLatest
$rows = @()
foreach ($t in $tracesLatest) {
  $slice = -1
  if ($t.meta -and $t.meta.sliceIndex -ne $null) { $slice = [int]$t.meta.sliceIndex }
  $rows += [PSCustomObject]@{
    type = $t.type
    sliceIndex = $slice
    statusText = $(if ($t.meta) { $t.meta.statusText } else { "" })
    txHash = $(if ($t.meta) { $t.meta.txHash } else { "" })
    explorerUrl = $(if ($t.meta) { $t.meta.explorerUrl } else { "" })
  }
}

# ---- counts
$counts = $rows | Group-Object sliceIndex, type | ForEach-Object {
  $k = $_.Name.Split(",").Trim()
  [PSCustomObject]@{
    sliceIndex = [int]$k[0]
    type = $k[1]
    count = $_.Count
  }
} | Sort-Object sliceIndex, type

# ---- export CSV (always with header)
$csvPath = Join-Path $outDir "05_counts_by_slice_and_type.csv"
if ($null -eq $counts -or $counts.Count -eq 0) {
  "sliceIndex,type,count" | Out-File -FilePath $csvPath -Encoding UTF8
} else {
  $counts | Export-Csv -NoTypeInformation -Encoding UTF8 $csvPath
}

# ---- invariant checks
$violations = @()

if ($tracesLatest.Count -eq 0) {
  $violations += "INCONCLUSIVE: tracesLatest is empty (no traces observed in any poll). This is not a PASS. Check streamer/tick and bundle response."
}

foreach ($c in $counts) {
  if (($c.type -eq "PROBE_RESULT" -or $c.type -eq "SLICE_PAYOUT") -and $c.count -gt 1) {
    $violations += "VIOLATION: slice=$($c.sliceIndex) type=$($c.type) count=$($c.count) (should be <= 1)"
  }
}

# payout gate: payout slice must have PROBE_RESULT with statusText==ACTIVE
$payoutSlices = @()
if ($rows) {
  $payoutSlices = ($rows | Where-Object { $_.type -eq "SLICE_PAYOUT" } | Select-Object -ExpandProperty sliceIndex -Unique)
}

foreach ($s in $payoutSlices) {
  $probe = $rows | Where-Object { $_.sliceIndex -eq $s -and $_.type -eq "PROBE_RESULT" } | Select-Object -First 1
  if (-not $probe) {
    $violations += "VIOLATION: slice=$s has SLICE_PAYOUT but missing PROBE_RESULT"
  } elseif ($probe.statusText -ne "ACTIVE") {
    $violations += "VIOLATION: slice=$s has SLICE_PAYOUT but PROBE_RESULT.statusText=$($probe.statusText) (expected ACTIVE)"
  }
}

# ---- tx proofs
$txProofs = $rows | Where-Object { $_.txHash -or $_.explorerUrl } | Select-Object type, sliceIndex, txHash, explorerUrl
Save-Json $txProofs (Join-Path $outDir "07_tx_proofs.json")

# ---- summary
$summary = [PSCustomObject]@{
  intentId = $IntentId
  latestIntentStatus = $(if ($intentLatest) { $intentLatest.status } else { "" })
  latestSliceIndex = $(if ($intentLatest) { $intentLatest.sliceIndex } else { $null })
  latestTracesCount = $tracesLatest.Count
  countsRows = $(if ($counts) { $counts.Count } else { 0 })
  payoutSlices = $payoutSlices
  violationCount = $violations.Count
  violations = $violations
  result = $(if ($violations.Count -eq 0) { "PASS" } else { "FAIL_OR_INCONCLUSIVE" })
}
Save-Json $summary (Join-Path $outDir "06_invariant_summary.json")

# ---- include JSONL (optional)
if ($RepoRoot -ne "") {
  $candidates = @(
    Join-Path $RepoRoot "server\data\intents.jsonl",
    Join-Path $RepoRoot "server\data\traces.jsonl",
    Join-Path $RepoRoot "server\data\vault.jsonl",
    Join-Path $RepoRoot "server\data\receipts.jsonl",
    Join-Path $RepoRoot "server/data/intents.jsonl",
    Join-Path $RepoRoot "server/data/traces.jsonl",
    Join-Path $RepoRoot "server/data/vault.jsonl",
    Join-Path $RepoRoot "server/data/receipts.jsonl"
  )
  foreach ($p in $candidates) {
    if (Test-Path $p) {
      $name = Split-Path $p -Leaf
      Copy-Item $p (Join-Path $outDir ("09_" + $name)) -Force
    }
  }
}

Stop-Transcript | Out-Null

# ---- zip
$zipPath = $outDir + ".zip"
Compress-Archive -Path (Join-Path $outDir "*") -DestinationPath $zipPath -Force

Write-Host ""
Write-Host ("Evidence folder: {0}" -f $outDir)
Write-Host ("Evidence zip:    {0}" -f $zipPath)
Write-Host ("intentId:        {0}" -f $IntentId)
Write-Host ("latestTracesCount:{0}  countsRows:{1}" -f $summary.latestTracesCount, $summary.countsRows)
Write-Host ("violationCount:  {0}" -f $summary.violationCount)
Write-Host ("RESULT:          {0}" -f $summary.result)
