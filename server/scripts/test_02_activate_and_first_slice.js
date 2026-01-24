// server/scripts/test_02_activate_and_first_slice.js
// Test #02: Activate intent and wait for first slice events.
// Required traces after activation (eventually):
// - INTENT_ACTIVATED (or POE_VERIFIED)
// - SLICE_OPEN
// - PROBE_RESULT
// - SLICE_PAYOUT (with txHash possibly empty in demo, but trace must exist)

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const POLL_MS = Number(process.env.POLL_MS || 1200);
const MAX_POLLS = Number(process.env.MAX_POLLS || 80);

async function safeText(res) {
  try { return await res.text(); } catch { return ""; }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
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

function getTraces(bundle) {
  const b = normalizeBundle(bundle);
  return Array.isArray(b?.traces) ? b.traces : [];
}

function hasTrace(traces, type) {
  return traces.some(t => t && t.type === type);
}

function lastTypes(traces, n = 12) {
  return traces.slice(-n).map(t => t.type);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log("BASE_URL =", BASE);

  // 1) create intent
  const create = await postJson(`${BASE}/api/demo/create_intent`, {
    sku: "seat",
    region: "SG",
    contractDays: Number(process.env.DEFAULT_CONTRACT_DAYS || 90),
    budget: Number(process.env.BUDGET_USDC || 9.0),
    strictBudget: true,
    topK: 3,
  });

  const intentId = create.intentId || create?.bundle?.intent?.intentId || "";
  if (!intentId) throw new Error("create_intent missing intentId");
  console.log("[OK] intentId =", intentId);

  // 2) activate
  const act = await postJson(`${BASE}/api/demo/activate`, { intentId });
  console.log("[OK] activated. bundle.status =", normalizeBundle(act)?.status);

  // 3) poll bundle until slice events appear
  let bundleResp = null;
  for (let i = 0; i < MAX_POLLS; i++) {
    bundleResp = await postJson(`${BASE}/api/demo/bundle`, { intentId });
    const traces = getTraces(bundleResp);

    const okActivated = hasTrace(traces, "INTENT_ACTIVATED") || hasTrace(traces, "POE_VERIFIED");
    const okOpen = hasTrace(traces, "SLICE_OPEN");
    const okProbe = hasTrace(traces, "PROBE_RESULT");
    const okPayout = hasTrace(traces, "SLICE_PAYOUT");

    console.log(`[poll ${i}] traces=${traces.length} activated=${okActivated} open=${okOpen} probe=${okProbe} payout=${okPayout}`);
    if (traces.length) console.log("  last:", lastTypes(traces).join(", "));

    if (okActivated && okOpen && okProbe && okPayout) {
      console.log("✅ TEST_02 PASSED");
      return;
    }
    await sleep(POLL_MS);
  }

  // timeout
  const traces = getTraces(bundleResp);
  console.log("❌ TEST_02 FAILED (timeout)");
  console.log("Last traces:", lastTypes(traces, 30).join(", "));
  throw new Error("Did not observe SLICE_OPEN/PROBE_RESULT/SLICE_PAYOUT within polling window.");
}

main().catch((e) => {
  console.error(e?.stack || e?.message || String(e));
  process.exitCode = 1;
});
