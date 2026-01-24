// server/scripts/test_03_idempotency_by_slice_key.js
// Correct Idempotency Test:
// PASS if for each idempotencyKey, there is at most 1 distinct traceId in SLICE_PAYOUT.
// (Re-reading the same trace across polls is NOT a duplicate payout.)

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const POLL_MS = Number(process.env.POLL_MS || 1200);
const MAX_POLLS = Number(process.env.MAX_POLLS || 80);
const EXTRA_POLLS = Number(process.env.EXTRA_POLLS || 40);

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

function getTraces(bundleResp) {
  const b = normalizeBundle(bundleResp);
  return Array.isArray(b?.traces) ? b.traces : [];
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function payoutKey(p) {
  const m = p?.meta || {};
  return (
    m.idempotencyKey ||
    m.nonce ||
    m.sliceId ||
    `sliceIndex:${String(m.sliceIndex ?? "")}` ||
    m.windowId ||
    `windowStart:${String(m.windowStartMs ?? m.windowStart ?? "")}` ||
    // last resort
    String(p.traceId || "")
  );
}

async function main() {
  console.log("BASE_URL =", BASE);

  const create = await postJson(`${BASE}/api/demo/create_intent`, {
    sku: "seat",
    region: "SG",
    contractDays: Number(process.env.DEFAULT_CONTRACT_DAYS || 90),
    budget: Number(process.env.BUDGET_USDC || 9.0),
    strictBudget: true,
    topK: 3,
  });

  const intentId = create.intentId || "";
  if (!intentId) throw new Error("create_intent missing intentId");
  console.log("[OK] intentId =", intentId);

  await postJson(`${BASE}/api/demo/activate`, { intentId });
  console.log("[OK] activated");

  // Wait for first payout
  let bundleResp = null;
  for (let i = 0; i < MAX_POLLS; i++) {
    bundleResp = await postJson(`${BASE}/api/demo/bundle`, { intentId });
    const traces = getTraces(bundleResp);
    const payouts = traces.filter(t => t?.type === "SLICE_PAYOUT");
    console.log(`[wait ${i}] payouts=${payouts.length}`);
    if (payouts.length >= 1) break;
    await sleep(POLL_MS);
  }

  /** @type {Map<string, Set<string>>} */
  const keyToTraceIds = new Map();

  for (let j = 0; j < EXTRA_POLLS; j++) {
    const b = await postJson(`${BASE}/api/demo/bundle`, { intentId });
    const traces = getTraces(b);
    const payouts = traces.filter(t => t?.type === "SLICE_PAYOUT");

    for (const p of payouts) {
      const k = payoutKey(p);
      const tid = String(p.traceId || "");
      if (!keyToTraceIds.has(k)) keyToTraceIds.set(k, new Set());
      keyToTraceIds.get(k).add(tid);

      // Fail only if same key has multiple DISTINCT traceIds
      if (keyToTraceIds.get(k).size > 1) {
        throw new Error(
          `Duplicate payout detected for same idempotencyKey: ${k} (traceIds=${[...keyToTraceIds.get(k)].join(",")})`
        );
      }
    }

    console.log(`[extra ${j}] payouts=${payouts.length} uniqueKeys=${keyToTraceIds.size}`);
    await sleep(POLL_MS);
  }

  console.log("✅ TEST_03 PASSED (idempotency by idempotencyKey -> unique traceId)");
}

main().catch((e) => {
  console.error(e?.stack || e?.message || String(e));
  process.exitCode = 1;
});
