// server/scripts/test_06_real_payout_txhash.js
// ESM script. Run: node server/scripts/test_06_real_payout_txhash.js
import "dotenv/config";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function must(v, msg) {
  if (!v) throw new Error(msg);
  return v;
}

const BASE = (process.env.TEST_BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");

async function postJson(path, body) {
  const resp = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const text = await resp.text().catch(() => "");
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${path}: ${json?.error || json?.message || text}`);
  }
  return json;
}

function findSlicePayoutTrace(bundle) {
  const traces = bundle?.traces || bundle?.bundle?.traces || [];
  if (!Array.isArray(traces)) return null;

  // pick the latest SLICE_PAYOUT
  const payouts = traces.filter((t) => t && t.type === "SLICE_PAYOUT");
  if (!payouts.length) return null;
  return payouts[payouts.length - 1];
}

function pickTxHashAndUrl(trace) {
  // Your streamer writes:
  // - trace.txHash (top-level)
  // - trace.meta.txHash + trace.meta.explorerUrl
  // - trace.proof.txHash + trace.proof.explorerUrl
  const txHash =
    trace?.txHash ||
    trace?.meta?.txHash ||
    trace?.proof?.txHash ||
    "";

  const explorerUrl =
    trace?.meta?.explorerUrl ||
    trace?.proof?.explorerUrl ||
    "";

  return { txHash, explorerUrl };
}

async function main() {
  console.log("=== test_06_real_payout_txhash ===");
  console.log("BASE =", BASE);
  console.log("TREASURY_MODE =", process.env.TREASURY_MODE || "(unset)");
  console.log("DEMO_MODE =", process.env.DEMO_MODE || "(unset)");
  console.log("DEMO_FAST_START =", process.env.DEMO_FAST_START || "(unset)");
  console.log("DEMO_SELLER_ADDRESS =", process.env.DEMO_SELLER_ADDRESS ? "(set)" : "(unset)");

  // 1) create_intent
  const create = await postJson("/api/demo/create_intent", {
    sku: "seat",
    region: "SG",
    budget: "0.30",
    durationDays: 30,
    // sellerAddress optional here; activate will ensure it
  });

  const intentId = must(create?.intentId, "create_intent missing intentId");
  console.log("intentId =", intentId);

  // 2) activate (will require sellerAddress either in env or request)
  const activate = await postJson("/api/demo/activate", { intentId });
  if (!activate?.ok) throw new Error("activate failed");

  console.log("activated. polling bundle for SLICE_PAYOUT...");

  // 3) poll bundle until SLICE_PAYOUT appears
  const timeoutMs = Number(process.env.TEST_TIMEOUT_MS || 120000);
  const started = Date.now();

  while (true) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timeout waiting for SLICE_PAYOUT (>${timeoutMs}ms). Check streamer logs + DEMO_FAST_START/clock.`);
    }

    const b = await postJson("/api/demo/bundle", { intentId });
    const bundle = b?.bundle;

    const t = findSlicePayoutTrace(bundle);
    if (t) {
      const { txHash, explorerUrl } = pickTxHashAndUrl(t);

      if (txHash && explorerUrl) {
        // Assertions
        if (txHash.startsWith("0xDEMO_")) {
          throw new Error(`Expected real txHash, got DEMO txHash: ${txHash}. Did you set TREASURY_MODE=CIRCLE ?`);
        }
        if (!explorerUrl.includes("testnet.arcscan.app/tx/")) {
          throw new Error(`explorerUrl not ArcScan testnet tx url: ${explorerUrl}`);
        }

        console.log("\n✅ SLICE_PAYOUT found");
        console.log("txHash =", txHash);
        console.log("ArcScan =", explorerUrl);
        console.log("\nPASS");
        return;
      }
    }

    await sleep(Number(process.env.TEST_POLL_MS || 1000));
  }
}

main().catch((e) => {
  console.error("\nFAIL:", e?.message || e);
  process.exit(1);
});
