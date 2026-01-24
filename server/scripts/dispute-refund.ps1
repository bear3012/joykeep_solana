param(
  [string]$BASE = "http://localhost:3000",
  [string]$IntentId = "",
  [int]$PollSleepMs = 500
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
  if ($names -contains "bundle" -and $null -ne $resp.bundle) { return $resp.bundle }
  return $resp
}

function Try-BundleRaw($intentId) {
  try { return Post-Json "$BASE/api/demo/bundle" @{ intentId = $intentId } } catch { return $null }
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

function Has-Trace($traces, [string]$type) {
  if (-not $traces) { return $false }
  return (@($traces | Where-Object { $_.type -eq $type }).Count -gt 0)
}

function Try-Post($url, $body, [string]$savePath) {
  try {
    $r = Post-Json $url $body
    if ($savePath) { Save-Json $r $savePath }
    return @{ ok=$true; res=$r; error="" }
  } catch {
    return @{ ok=$false; res=$null; error=$_.Exception.Message }
  }
}

# ---- output folder
$ts = Get-Date -Format "yyyyMMdd_HHmmss"
$outDir = Join-Path (Get-Location) ("dispute_evidence_" + $ts)
New-Item -ItemType Directory -Path $outDir | Out-Null
Start-Transcript -Path (Join-Path $outDir "00_transcript.txt") | Out-Null
"BASE=$BASE" | Out-File (Join-Path $outDir "00_env.txt") -Encoding UTF8

# sanity
try { $null = Get-Json "$BASE/api/demo/intents" } catch { throw "Server not reachable at $BASE" }

# ensure intent
if ([string]::IsNullOrWhiteSpace($IntentId)) {
  $createRes = Post-Json "$BASE/api/demo/create_intent" @{ sku="seat-demo"; region="sg"; budget="0.30"; durationDays=30 }
  Save-Json $createRes (Join-Path $outDir "01_create_intent_res.json")
  if (-not $createRes.intentId) { throw "create_intent missing intentId" }
  $IntentId = $createRes.intentId

  $actRes = Post-Json "$BASE/api/demo/activate" @{ intentId=$IntentId }
  Save-Json $actRes (Join-Path $outDir "02_activate_res.json")
}

"intentId=$IntentId" | Add-Content (Join-Path $outDir "00_env.txt")

# snapshot before
$raw0 = Try-BundleRaw $IntentId
if ($null -ne $raw0) { Save-Json $raw0 (Join-Path $outDir "03_bundle_before.json") }

# ---- summary object
$summary = [ordered]@{
  intentId = $IntentId
  result = "FAIL_OR_INCONCLUSIVE"
  reason = ""
  usedEndpoints = @{}
  checks = @()
}

function Add-Check($name, $ok, $note) {
  $summary.checks += [ordered]@{ check=$name; ok=$ok; note=$note }
}

# ---- Step 1: open dispute (try /api/dispute/open then /api/demo/dispute/open)
$open1 = Try-Post "$BASE/api/dispute/open" @{ intentId=$IntentId; reason="judge-test: open"; windowMs=60000 } (Join-Path $outDir "04_open_api_dispute_open.json")
if ($open1.ok) {
  $summary.usedEndpoints.open = "/api/dispute/open"
} else {
  $open2 = Try-Post "$BASE/api/demo/dispute/open" @{ intentId=$IntentId; reason="judge-test: open"; durationDays=1 } (Join-Path $outDir "04_open_api_demo_dispute_open.json")
  if ($open2.ok) {
    $summary.usedEndpoints.open = "/api/demo/dispute/open"
  } else {
    $summary.result = "SKIPPED"
    $summary.reason = "No dispute open endpoint available. Tried /api/dispute/open and /api/demo/dispute/open."
    Add-Check "open.endpoint" $false ("api/dispute/open err=" + $open1.error + " | api/demo/dispute/open err=" + $open2.error)

    Save-Json $summary (Join-Path $outDir "dispute_summary.json")
    Stop-Transcript | Out-Null
    $zipPath = $outDir + ".zip"
    Compress-Archive -Path (Join-Path $outDir "*") -DestinationPath $zipPath -Force

    Write-Host ""
    Write-Host ("Evidence folder: {0}" -f $outDir)
    Write-Host ("Evidence zip:    {0}" -f $zipPath)
    Write-Host ("RESULT:          {0}" -f $summary.result)
    Write-Host ("Reason:          {0}" -f $summary.reason)
    exit 0
  }
}

Add-Check "open.endpoint" $true ("used=" + $summary.usedEndpoints.open)
Start-Sleep -Milliseconds $PollSleepMs

# ---- Step 2: verify paused + pause traces
$raw1 = Try-BundleRaw $IntentId
Save-Json $raw1 (Join-Path $outDir "05_bundle_after_open.json")
$intent1 = Extract-Intent $raw1
$tr1 = Extract-Traces $raw1

$paused = ($null -ne $intent1 -and $intent1.status -eq "PAUSED_DISPUTE")
$hasPause = (Has-Trace $tr1 "PAUSE_SETTLEMENT" -or Has-Trace $tr1 "DISPUTE_OPENED")

Add-Check "verify.status.PAUSED_DISPUTE" $paused ("status=" + $(if($intent1){$intent1.status}else{"(none)"}))
Add-Check "verify.pause.trace" $hasPause ("PAUSE_SETTLEMENT or DISPUTE_OPENED=" + $hasPause)

# ---- Step 3: request refund (prefer /api/dispute/close action=REFUND; fallback /api/demo/dispute/refund_now)
$refund1 = Try-Post "$BASE/api/dispute/close" @{ intentId=$IntentId; action="REFUND"; reason="judge-test: refund"; note="test3" } (Join-Path $outDir "06_refund_api_dispute_close.json")
if ($refund1.ok) {
  $summary.usedEndpoints.refund = "/api/dispute/close"
  Add-Check "refund.endpoint" $true "used=/api/dispute/close"
} else {
  $refund2 = Try-Post "$BASE/api/demo/dispute/refund_now" @{ intentId=$IntentId; reason="judge-test: refund_now" } (Join-Path $outDir "06_refund_api_demo_refund_now.json")
  if ($refund2.ok) {
    $summary.usedEndpoints.refund = "/api/demo/dispute/refund_now"
    Add-Check "refund.endpoint" $true "used=/api/demo/dispute/refund_now"
  } else {
    Add-Check "refund.endpoint" $false ("api/dispute/close err=" + $refund1.error + " | api/demo/dispute/refund_now err=" + $refund2.error)
  }
}

Start-Sleep -Milliseconds $PollSleepMs

# ---- Step 4: verify REFUND_REMAINING trace (scheme A receipt)
$raw2 = Try-BundleRaw $IntentId
Save-Json $raw2 (Join-Path $outDir "07_bundle_after_refund.json")
$tr2 = Extract-Traces $raw2
$hasRefund = Has-Trace $tr2 "REFUND_REMAINING"
Add-Check "verify.trace.REFUND_REMAINING" $hasRefund ("REFUND_REMAINING=" + $hasRefund)

# ---- final decision
if ($paused -and $hasPause -and $hasRefund) {
  $summary.result = "PASS"
  $summary.reason = "Observed dispute pause + refund receipt trace (scheme A)."
} else {
  $summary.result = "FAIL_OR_PARTIAL"
  $summary.reason = "Some checks did not pass; see checks[] for details."
}

Save-Json $summary (Join-Path $outDir "dispute_summary.json")
Stop-Transcript | Out-Null

$zipPath = $outDir + ".zip"
Compress-Archive -Path (Join-Path $outDir "*") -DestinationPath $zipPath -Force

Write-Host ""
Write-Host ("Evidence folder: {0}" -f $outDir)
Write-Host ("Evidence zip:    {0}" -f $zipPath)
Write-Host ("intentId:        {0}" -f $IntentId)
Write-Host ("RESULT:          {0}" -f $summary.result)
Write-Host ("Reason:          {0}" -f $summary.reason)
