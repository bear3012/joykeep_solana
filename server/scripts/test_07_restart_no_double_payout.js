// server/scripts/test_07_restart_no_double_payout.js
// One-click proof: restart without double payout.
// Requirements (assumed demo endpoints based on your existing scripts):
//  - GET  /health
//  - POST /api/demo/create_intent
//  - POST /api/demo/activate
//  - POST /api/demo/bundle  { intentId }
//
// Usage (PowerShell, from repo root):
//   node server/scripts/test_07_restart_no_double_payout.js
//
// Options:
//   --base=http://127.0.0.1:3000
//   --slice=0                (which sliceIndex to prove; default 0)
//   --intentId=i_xxx         (skip create/activate, reuse existing intent)
//   --noSpawn                (assume server already running; won't start/kill/restart server)
//
// Notes:
// - If another server is already using the port, don't use auto spawn (use --noSpawn).
// - This script proves: same sliceIndex should end with ONLY ONE unique non-empty txHash.

import "dotenv/config";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function arg(name, def = "") {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (!hit) return def;
  return hit.slice(name.length + 3);
}
function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

const BASE = arg("base", process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const TARGET_SLICE = Number(arg("slice", "0"));
const INTENT_ID_CLI = arg("intentId", "");
const NO_SPAWN = hasFlag("noSpawn");

const DEMO_SELLER_ADDRESS = (process.env.DEMO_SELLER_ADDRESS || "").trim();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function httpJson(method, url, body) {
  const resp = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text().catch(() => "");
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!resp.ok) {
    throw new Error(`[HTTP ${resp.status}] ${method} ${url} :: ${json?.message || json?.error || text}`);
  }
  return json;
}

async function waitForHealth(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return true;
    } catch {}
    await sleep(400);
  }
  throw new Error(`Health check timeout: ${BASE}/health`);
}

function startServer() {
  // spawn node server/app.js from repo root
  const repoRoot = path.resolve(__dirname, "..", ".."); // -> /server/scripts/../../ = repo root
  const appPath = path.resolve(repoRoot, "server", "app.js");

  const child = spawn(process.execPath, [appPath], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (d) => process.stdout.write(String(d)));
  child.stderr.on("data", (d) => process.stderr.write(String(d)));

  return child;
}

function killServer(child) {
  return new Promise((resolve) => {
    if (!child) return resolve();
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };

    child.on("exit", finish);

    try {
      // SIGINT may not work on Windows in all cases; try SIGTERM fallback
      child.kill("SIGINT");
      setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
      }, 800);
      setTimeout(() => {
        try {
          child.kill();
        } catch {}
      }, 1500);
    } catch {
      finish();
    }

    // hard timeout
    setTimeout(finish, 3000);
  });
}

async function createIntentIfNeeded() {
  if (INTENT_ID_CLI) return INTENT_ID_CLI;

  // Body shape tries to match your earlier discovery_test input:
  // { sku, region, durationDays, budgetUSDC, strictBudget }
  // Also pass sellerAddress if server accepts it; otherwise it should fallback to env.
  const body = {
    sku: "seat",
    region: "SG",
    durationDays: 30,
    budgetUSDC: 9,
    strictBudget: true,
    sellerAddress: DEMO_SELLER_ADDRESS || undefined,
  };

  const j = await httpJson("POST", `${BASE}/api/demo/create_intent`, body);
  const intentId =
    j?.intentId ||
    j?.data?.intentId ||
    j?.bundle?.intent?.intentId ||
    j?.bundle?.intentId ||
    "";

  if (!intentId) {
    throw new Error(
      `create_intent did not return intentId. Response keys: ${Object.keys(j || {}).join(", ")}`
    );
  }
  console.log(`[OK] intentId = ${intentId}`);
  return intentId;
}

async function activate(intentId) {
  const j = await httpJson("POST", `${BASE}/api/demo/activate`, { intentId });
  const st = j?.bundle?.intent?.status || j?.bundle?.status || j?.status || "UNKNOWN";
  console.log(`[OK] activated. status = ${st}`);
  return true;
}

async function getBundle(intentId) {
  return await httpJson("POST", `${BASE}/api/demo/bundle`, { intentId });
}

function pickSlicePayoutTraces(bundle, sliceIndex) {
  const traces = bundle?.bundle?.traces || bundle?.traces || [];
  return traces.filter((t) => t?.type === "SLICE_PAYOUT" && Number(t?.meta?.sliceIndex) === sliceIndex);
}

function uniqueNonEmptyTxHashes(traces) {
  const set = new Set();
  for (const t of traces) {
    const h = (t?.txHash || t?.meta?.txHash || t?.proof?.txHash || "").trim();
    if (h) set.add(h);
  }
  return Array.from(set);
}

function findInitiatedEmptyTx(traces) {
  // INITIATED + empty txHash stage
  return traces.find((t) => {
    const state = String(t?.meta?.state || "").toUpperCase();
    const h = (t?.txHash || t?.meta?.txHash || t?.proof?.txHash || "").trim();
    return state === "INITIATED" && !h;
  });
}

function findCompleteWithTx(traces) {
  return traces.find((t) => {
    const state = String(t?.meta?.state || "").toUpperCase();
    const h = (t?.txHash || t?.meta?.txHash || t?.proof?.txHash || "").trim();
    return (state === "COMPLETE" || state === "CONFIRMED" || state === "SETTLED") && !!h;
  });
}

async function pollUntil(intentId, sliceIndex, predicate, timeoutMs = 60000) {
  const t0 = Date.now();
  let poll = 0;
  while (Date.now() - t0 < timeoutMs) {
    const b = await getBundle(intentId);
    const traces = pickSlicePayoutTraces(b, sliceIndex);
    const hit = predicate(traces, b);
    if (hit) return { hit, bundle: b, traces };
    poll++;
    if (poll % 5 === 0) {
      console.log(`[poll ${poll}] slice=${sliceIndex} payoutTraces=${traces.length}`);
    }
    await sleep(700);
  }
  throw new Error(`Timeout polling bundle for slice=${sliceIndex}`);
}

async function main() {
  console.log("=== test_07_restart_no_double_payout ===");
  console.log("BASE =", BASE);
  console.log("TARGET_SLICE =", TARGET_SLICE);
  console.log("NO_SPAWN =", NO_SPAWN);

  let child = null;

  try {
    if (!NO_SPAWN) {
      console.log("[A] starting server/app.js ...");
      child = startServer();
      await waitForHealth(30000);
      console.log("[A] server healthy.");
    } else {
      await waitForHealth(15000);
      console.log("[A] using existing server (healthy).");
    }

    const intentId = await createIntentIfNeeded();
    if (!INTENT_ID_CLI) await activate(intentId);

    console.log("[B] waiting for SLICE_PAYOUT INITIATED (txHash empty) ...");
    const r1 = await pollUntil(
      intentId,
      TARGET_SLICE,
      (traces) => findInitiatedEmptyTx(traces),
      90000
    );

    const initiated = r1.hit;
    const idem = initiated?.meta?.idempotencyKey || initiated?.meta?.idempotency_key || "";
    console.log("[B] found INITIATED (pending) payout. idempotencyKey =", idem || "(missing)");

    if (!NO_SPAWN) {
      console.log("[C] SIMULATE CRASH: killing server now ...");
      await killServer(child);
      child = null;

      console.log("[D] restart server ...");
      child = startServer();
      await waitForHealth(30000);
      console.log("[D] server healthy again.");
    } else {
      console.log("[C] --noSpawn mode: please restart server manually NOW if you want the crash proof.");
      console.log("    (The script will still validate no-duplicate txHash for the slice.)");
    }

    console.log("[E] waiting for SLICE_PAYOUT COMPLETE with txHash ...");
    const r2 = await pollUntil(
      intentId,
      TARGET_SLICE,
      (traces) => findCompleteWithTx(traces),
      120000
    );

    const complete = r2.hit;
    const txHash = (complete?.txHash || complete?.meta?.txHash || complete?.proof?.txHash || "").trim();
    const explorerUrl =
      (complete?.meta?.explorerUrl || complete?.proof?.explorerUrl || "").trim() ||
      (txHash ? `https://testnet.arcscan.app/tx/${txHash}` : "");

    // Final validation: only 1 unique non-empty txHash for this slice
    const allTraces = r2.traces;
    const uniq = uniqueNonEmptyTxHashes(allTraces);

    if (uniq.length !== 1) {
      console.error("❌ FAIL: expected exactly 1 unique non-empty txHash for slice", TARGET_SLICE);
      console.error("unique txHashes =", uniq);
      console.error("hint: this usually means payout was initiated more than once after restart.");
      process.exitCode = 1;
      return;
    }

    console.log("✅ PASS: restart-safe payout (no double transfer) for slice", TARGET_SLICE);
    console.log("intentId =", intentId);
    console.log("idempotencyKey =", idem || "(missing)");
    console.log("txHash =", uniq[0]);
    console.log("ArcScan =", explorerUrl);
  } finally {
    if (!NO_SPAWN && child) {
      console.log("[Z] cleanup: stop server ...");
      await killServer(child);
    }
  }
}

main().catch((e) => {
  console.error("❌ ERROR:", e?.message || e);
  process.exitCode = 1;
});
