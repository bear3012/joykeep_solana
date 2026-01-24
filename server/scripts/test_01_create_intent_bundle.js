// server/scripts/test_01_create_intent_bundle.js
// Test #01 (Step1 only): DISCOVERY / DISCOVERY_CANDIDATES / DECISION_PICK
// According to README demo flow, LOCK/POE/SLICES happen after user confirm & activation.

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");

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
  return { res, text, json };
}

function must(cond, msg) {
  if (!cond) throw new Error(msg);
}

function pickIntentId(createJson) {
  if (!createJson || typeof createJson !== "object") return "";
  return createJson.intentId || createJson?.intent?.intentId || createJson?.data?.intentId || "";
}

// Prefer the canonical place: resp.bundle (your output shows { ok, bundle })
function normalizeBundle(respJson) {
  if (!respJson || typeof respJson !== "object") return null;
  if (respJson.bundle && typeof respJson.bundle === "object") return respJson.bundle;
  return respJson;
}

// Heuristic: find the first array that looks like traces (array of objects with .type)
function findTracesDeep(obj, depth = 0) {
  if (!obj || depth > 6) return null;

  if (Array.isArray(obj)) {
    // traces-like?
    const looks = obj.length > 0 && obj.every(x => x && typeof x === "object" && typeof x.type === "string");
    if (looks) return obj;
    for (const it of obj) {
      const found = findTracesDeep(it, depth + 1);
      if (found) return found;
    }
    return null;
  }

  if (typeof obj === "object") {
    // direct hit
    if (Array.isArray(obj.traces)) return obj.traces;
    for (const k of Object.keys(obj)) {
      const found = findTracesDeep(obj[k], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function hasTrace(traces, type) {
  return Array.isArray(traces) && traces.some(t => t && t.type === type);
}

async function main() {
  console.log("BASE_URL =", BASE);

  // Step1: create intent (discovery happens here)
  const createBody = {
    sku: "seat",
    region: "SG",
    contractDays: Number(process.env.DEFAULT_CONTRACT_DAYS || 90),
    budget: Number(process.env.BUDGET_USDC || 9.0),
    strictBudget: true,
    topK: 3,
  };

  const create = await postJson(`${BASE}/api/demo/create_intent`, createBody);
  must(create.res.ok, `POST /api/demo/create_intent -> HTTP ${create.res.status}\n${create.text}`);

  const intentId = pickIntentId(create.json);
  must(intentId, "create_intent ok but missing intentId.\nResponse:\n" + create.text);
  console.log("[OK] intentId =", intentId);

  // Bundle: should include traces (likely at resp.bundle.traces)
  const bund = await postJson(`${BASE}/api/demo/bundle`, { intentId });
  must(bund.res.ok, `POST /api/demo/bundle -> HTTP ${bund.res.status}\n${bund.text}`);

  const bundleObj = normalizeBundle(bund.json);
  must(bundleObj && typeof bundleObj === "object", "bundle response JSON invalid.\nRaw:\n" + bund.text);

  console.log("[OK] top-level response keys =", Object.keys(bund.json || {}));
  console.log("[OK] normalized bundle keys =", Object.keys(bundleObj || {}));

  const traces = findTracesDeep(bundleObj) || [];
  console.log("[INFO] traces.length =", traces.length);
  console.log("[INFO] last 10 traces =", traces.slice(-10).map(t => t.type));

  // README Step1 minimal
  const required = ["DISCOVERY", "DISCOVERY_CANDIDATES", "DECISION_PICK"];
  const missing = required.filter(t => !hasTrace(traces, t));

  if (missing.length) {
    console.log("❌ Missing Step1 traces:", missing.join(", "));
    // print a short snapshot for debugging without flooding
    console.log("[DEBUG] bundle snapshot:", JSON.stringify(bundleObj, null, 2).slice(0, 1200));
    throw new Error("Step1 traces missing (DISCOVERY / DISCOVERY_CANDIDATES / DECISION_PICK).");
  }

  console.log("✅ TEST_01 PASSED (Step1 discovery traces present)");
}

main().catch((e) => {
  console.error("❌ TEST_01 FAILED");
  console.error(e?.stack || e?.message || String(e));
  process.exitCode = 1;
});
