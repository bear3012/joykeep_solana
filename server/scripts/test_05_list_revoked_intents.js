// server/scripts/test_05_list_revoked_intents.js
// List REVOKED intents by asking server (read-only), then summarize key proof fields.
//
// Usage (PowerShell):
//   node server/scripts/test_05_list_revoked_intents.js
//   $env:BASE_URL="http://127.0.0.1:3000"; node server/scripts/test_05_list_revoked_intents.js
//   node server/scripts/test_05_list_revoked_intents.js REVOKED
//   node server/scripts/test_05_list_revoked_intents.js ACTIVE

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const STATUS = String(process.argv[2] || "REVOKED").trim().toUpperCase();

async function httpGetJson(url) {
  const r = await fetch(url, { method: "GET" });
  const text = await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: r.ok, status: r.status, data };
}

async function httpPostJson(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const text = await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: r.ok, status: r.status, data };
}

function pickLast(list, pred) {
  if (!Array.isArray(list)) return null;
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i];
    if (pred(t)) return t;
  }
  return null;
}

function fmt(x) {
  return x === undefined || x === null ? "" : String(x);
}

async function main() {
  console.log("BASE_URL =", BASE_URL);
  console.log("STATUS   =", STATUS);

  // 1) list intents
  const li = await httpGetJson(`${BASE_URL}/api/demo/intents?status=${encodeURIComponent(STATUS)}`);
  if (!li.ok) {
    console.error(`❌ GET /api/demo/intents failed (HTTP ${li.status}).`);
    console.error("Response:", li.data);
    console.error("\nHint: make sure app.js has the /api/demo/intents endpoint (read-only).");
    process.exit(1);
  }

  const intents = li.data?.intents || [];
  console.log(`[OK] intents count = ${intents.length}`);

  if (!intents.length) {
    console.log("No intents found for status =", STATUS);
    return;
  }

  // 2) For each intent, pull bundle and summarize evidence
  const rows = [];
  for (const it of intents) {
    const intentId = it.intentId || it.id;
    if (!intentId) continue;

    const b = await httpPostJson(`${BASE_URL}/api/demo/bundle`, { intentId });
    const bundle = b.data?.bundle || null;
    const traces = bundle?.traces || [];

    const lastProbe = pickLast(traces, (t) => t?.type === "PROBE_RESULT");
    const lastStop = pickLast(traces, (t) => t?.type === "STOPPED_BY_REVOKE");
    const lastPause = pickLast(traces, (t) => t?.type === "PAUSE_SETTLEMENT");
    const lastPayout = pickLast(traces, (t) => t?.type === "SLICE_PAYOUT");
    const lastX402 = pickLast(traces, (t) => t?.type === "X402_PAID");

    const sliceIndex =
      (lastProbe && lastProbe.meta && lastProbe.meta.sliceIndex) !== undefined
        ? lastProbe.meta.sliceIndex
        : "";

    const statusText = fmt(lastProbe?.meta?.statusText);
    const httpStatus = fmt(lastProbe?.meta?.status);
    const reasonCode = fmt(lastStop?.meta?.reasonCode || lastProbe?.meta?.raw?.raw?.data?.reasonCode);

    // tx evidence: prefer payout tx, else x402 tx
    const txHash = fmt(lastPayout?.txHash || lastPayout?.meta?.txHash || lastX402?.txHash || lastX402?.meta?.txHash);
    const explorerUrl = fmt(
      lastPayout?.meta?.explorerUrl || lastX402?.meta?.explorerUrl || lastProbe?.meta?.explorerUrl
    );

    rows.push({
      intentId,
      status: fmt(bundle?.status || it.status || ""),
      targetId: fmt(it.targetId || bundle?.intent?.targetId || ""),
      sliceIndex,
      probeStatus: httpStatus,
      statusText,
      reasonCode,
      hasStop: !!lastStop,
      hasPause: !!lastPause,
      txHash,
      explorerUrl,
    });
  }

  // 3) print as a compact table
  console.log("\n=== REVOKED INTENTS SUMMARY ===");
  console.table(rows);

  // 4) helpful “how to fetch one bundle”
  const first = rows[0];
  if (first?.intentId) {
    console.log("\nTip: fetch full bundle for an intentId:");
    console.log(
      `  Invoke-RestMethod -Method Post -Uri "${BASE_URL}/api/demo/bundle" -ContentType "application/json" -Body (@{ intentId="${first.intentId}" } | ConvertTo-Json)`
    );
  }
}

main().catch((e) => {
  console.error("❌ TEST_05 FAILED");
  console.error(e);
  process.exit(1);
});
