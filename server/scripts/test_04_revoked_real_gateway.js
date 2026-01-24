// server/scripts/test_04_revoked_real_gateway.js
// Real gateway REVOKED test: waits until PROBE_RESULT indicates REVOKED.
//
// Prereq:
// 1) verifier-gateway running on 3001:
//    $env:VERIFIER_GATEWAY_PORT="3001"
//    $env:VERIFIER_REVOKE_AFTER_SLICE="2"
//    node server\scripts\start_verifier_gateway.js
//
// 2) main server running on 3000, and x402 points to 3001:
//    $env:VERIFIER_GATEWAY_BASE="http://127.0.0.1:3001"
//    Remove-Item Env:X402_DEMO_MODE -ErrorAction SilentlyContinue
//    node server\app.js

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const POLL_MS = Number(process.env.POLL_MS || 1200);
const MAX_POLLS = Number(process.env.MAX_POLLS || 260);

async function safeText(res) {
  try { return await res.text(); } catch { return ""; }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const text = await safeText(res);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(`POST ${url} HTTP ${res.status}\n${text}`);
  return json;
}

function normalizeBundle(respJson) {
  return respJson && respJson.bundle ? respJson.bundle : respJson;
}

function getTraces(bundleResp) {
  const b = normalizeBundle(bundleResp);
  return Array.isArray(b?.traces) ? b.traces : [];
}

function lastOfType(traces, type) {
  for (let i = traces.length - 1; i >= 0; i--) {
    if (traces[i]?.type === type) return traces[i];
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function looksRevoked(probeTrace) {
  const m = probeTrace?.meta || {};
  const s = JSON.stringify(m).toUpperCase();
  if (m.state === "REVOKED") return true;
  if (m.status === 403) return true;
  if (s.includes("REVOKED") || s.includes("DENY") || s.includes("FORBIDDEN")) return true;
  return false;
}

async function main() {
  console.log("BASE_URL =", BASE);
  console.log("NOTE: verifier-gateway should be on 3001, main server on 3000.");

  const create = await postJson(`${BASE}/api/demo/create_intent`, {
    sku: "seat",
    region: "SG",
    budget: Number(process.env.BUDGET_USDC || 9.0),
    strictBudget: true,
    topK: 3,
  });

  const intentId = create.intentId || "";
  if (!intentId) throw new Error("create_intent missing intentId");
  console.log("[OK] intentId =", intentId);

  await postJson(`${BASE}/api/demo/activate`, { intentId });
  console.log("[OK] activated");

  let lastProbeTraceId = "";

  for (let i = 0; i < MAX_POLLS; i++) {
    const b = await postJson(`${BASE}/api/demo/bundle`, { intentId });
    const traces = getTraces(b);

    const probe = lastOfType(traces, "PROBE_RESULT");
    const payouts = traces.filter((t) => t?.type === "SLICE_PAYOUT").length;

    if (probe && probe.traceId !== lastProbeTraceId) {
      lastProbeTraceId = probe.traceId;
      console.log(`\n[poll ${i}] NEW PROBE_RESULT. payouts=${payouts}`);
      console.log("probe.meta =", JSON.stringify(probe.meta || {}, null, 2));
    } else {
      console.log(`[poll ${i}] payouts=${payouts} probe=${probe ? "yes" : "no"}`);
    }

    if (probe && looksRevoked(probe)) {
      console.log("✅ TEST_04 reached REVOKED (observed in PROBE_RESULT)");
      return;
    }

    await sleep(POLL_MS);
  }

  throw new Error(
    "Timeout: did not observe REVOKED. Check VERIFIER_REVOKE_AFTER_SLICE / VERIFIER_DENY_TARGET_IDS and ensure X402_DEMO_MODE is not enabled."
  );
}

main().catch((e) => {
  console.error(e?.stack || e?.message || String(e));
  process.exitCode = 1;
});
