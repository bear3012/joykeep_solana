param(
  [string]$BASE = "http://localhost:3000",

  # 传已有 intentId 推荐；不传则脚本 create+activate
  [string]$IntentId = "",

  [int]$MaxWaitForPayoutSec = 180,
  [int]$PostRestartPollCount = 40,
  [int]$PollSleepMs = 500,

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

function Try-BundleRaw($intentId) {
  try {
    return Post-Json "$BASE/api/demo/bundle" @{ intentId = $intentId }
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
$outDir = Join-Path (Get-Location) ("restart_evidence_" + $ts)
New-Item -ItemType Directory -Path $outDir | Out-Null
Start-Transcript -Path (Join-Path $outDir "00_transcript.txt") | Out-Null

"BASE=$BASE" | Out-File (Join-Path $outDir "00_env.txt") -Encoding UTF8

# ---- sanity: server reachable?
try {
  $null = Get-Json "$BASE/api/demo/intents"
} catch {
  throw "Server not reachable at $BASE. Start your service first."
}

# ---- ensure intent
if ([string]::IsNullOrWhiteSpace($IntentId)) {
  $createReq = @{ sku="seat-demo"; region="sg"; budget="0.30"; durationDays=30 }
  $createRes = Post-Json "$BASE/api/demo/create_intent" $createReq
  Save-Json $createReq (Join-Path $outDir "01_create_intent_req.json")
  Save-Json $createRes (Join-Path $outDir "01_create_intent_res.json")

  if (-not $createRes.intentId) { throw "create_intent missing intentId" }
  $IntentId = $createRes.intentId

  $actRes = Post-Json "$BASE/api/demo/activate" @{ intentId=$IntentId }
  Save-Json $actRes (Join-Path $outDir "02_activate_res.json")
}

"intentId=$IntentId" | Add-Content (Join-Path $outDir "00_env.txt")

# ---- wait for first SLICE_PAYOUT
Write-Host ""
Write-Host ("Waiting for first SLICE_PAYOUT (timeout {0}s) ..." -f $MaxWaitForPayoutSec)

$deadline = (Get-Date).AddSeconds($MaxWaitForPayoutSec)
$targetSlice = $null
$baselineRaw = $null
$waitIdx = 0

while ((Get-Date) -lt $deadline) {
  $waitIdx++
  Start-Sleep -Milliseconds $PollSleepMs

  $raw = Try-BundleRaw $IntentId
  if ($null -eq $raw) { continue }

  Save-Json $raw (Join-Path $outDir ("03_wait_bundle_{0:D3}.json" -f $waitIdx))

  $tr = Extract-Traces $raw
  $payout = $tr | Where-Object { $_.type -eq "SLICE_PAYOUT" -and $_.meta -and $_.meta.sliceIndex -ne $null } | Select-Object -Last 1

  $intent = Extract-Intent $raw
  $status = $(if ($intent) { $intent.status } else { "" })
  $sliceNow = $(if ($intent) { $intent.sliceIndex } else { "" })

  if ($null -ne $payout) {
    $targetSlice = [int]$payout.meta.sliceIndex
    $baselineRaw = $raw
    Write-Host ("Found SLICE_PAYOUT at sliceIndex={0}" -f $targetSlice)
    break
  } else {
    Write-Host ("... poll #{0}: status={1} slice={2} traces={3}" -f $waitIdx, $status, $sliceNow, $tr.Count)
  }
}

if ($null -eq $targetSlice) {
  throw "Timeout: no SLICE_PAYOUT observed within MaxWaitForPayoutSec=$MaxWaitForPayoutSec"
}

# ---- baseline counts at target slice
$baselineTr = Extract-Traces $baselineRaw
$baselineProbe = Count-BySliceType $baselineTr $targetSlice "PROBE_RESULT"
$baselinePayout = Count-BySliceType $baselineTr $targetSlice "SLICE_PAYOUT"

$baselineInfo = [PSCustomObject]@{
  intentId = $IntentId
  targetSliceIndex = $targetSlice
  baselineProbeResultCount = $baselineProbe
  baselineSlicePayoutCount = $baselinePayout
  baselineTracesCount = $baselineTr.Count
}
Save-Json $baselineInfo (Join-Path $outDir "04_baseline.json")

Write-Host ""
Write-Host "==================== MANUAL STEP ===================="
Write-Host "Now RESTART your server process."
Write-Host "When the server is back up and /api/demo/bundle responds, press ENTER here."
Write-Host "====================================================="
Read-Host | Out-Null

# ---- post-restart monitor
Write-Host ""
Write-Host ("Monitoring after restart for duplicates on sliceIndex={0} ..." -f $targetSlice)

$violations = @()
$postOkPolls = 0

for ($i=1; $i -le $PostRestartPollCount; $i++) {
  Start-Sleep -Milliseconds $PollSleepMs
  $raw = Try-BundleRaw $IntentId

  if ($null -eq $raw) {
    Write-Host ("post-restart poll #{0}: server not ready / request failed" -f $i)
    continue
  }

  $postOkPolls++
  Save-Json $raw (Join-Path $outDir ("05_post_restart_bundle_{0:D3}.json" -f $i))

  $tr = Extract-Traces $raw
  $intent = Extract-Intent $raw
  $status = $(if ($intent) { $intent.status } else { "" })
  $sliceNow = $(if ($intent) { $intent.sliceIndex } else { "" })

  $cProbe = Count-BySliceType $tr $targetSlice "PROBE_RESULT"
  $cPayout = Count-BySliceType $tr $targetSlice "SLICE_PAYOUT"

  Write-Host ("poll #{0}: PROBE_RESULT={1} SLICE_PAYOUT={2} status={3} slice={4}" -f $i, $cProbe, $cPayout, $status, $sliceNow)

  if ($cProbe -gt $baselineProbe) {
    $violations += "VIOLATION: PROBE_RESULT duplicate after restart. slice=$targetSlice baseline=$baselineProbe now=$cProbe"
  }
  if ($cPayout -gt $baselinePayout) {
    $violations += "VIOLATION: SLICE_PAYOUT duplicate after restart. slice=$targetSlice baseline=$baselinePayout now=$cPayout"
  }

  if ($violations.Count -gt 0) { break }
}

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

# ---- summary + zip
$summary = [PSCustomObject]@{
  intentId = $IntentId
  targetSliceIndex = $targetSlice
  baselineProbeResultCount = $baselineProbe
  baselineSlicePayoutCount = $baselinePayout
  postRestartSuccessfulPolls = $postOkPolls
  violationCount = $violations.Count
  violations = $violations
  result = $(if ($violations.Count -eq 0 -and $postOkPolls -gt 0) { "PASS" } else { "FAIL_OR_INCONCLUSIVE" })
}
Save-Json $summary (Join-Path $outDir "08_restart_safety_summary.json")

Stop-Transcript | Out-Null

$zipPath = $outDir + ".zip"
Compress-Archive -Path (Join-Path $outDir "*") -DestinationPath $zipPath -Force

Write-Host ""
Write-Host ("Evidence folder: {0}" -f $outDir)
Write-Host ("Evidence zip:    {0}" -f $zipPath)
Write-Host ("intentId:        {0}" -f $IntentId)
Write-Host ("targetSlice:     {0}" -f $targetSlice)
Write-Host ("RESULT:          {0}" -f $summary.result)
if ($violations.Count -gt 0) {
  Write-Host "Violations:"
  $violations | ForEach-Object { Write-Host ("  - " + $_) }
}
