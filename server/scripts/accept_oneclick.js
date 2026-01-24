// server/scripts/accept_oneclick.js
// One-click acceptance runner for JoyKeep Hackathon MVP (Windows-safe)
// - starts server/app.js
// - runs existing tests
// - proves "restart won't double pay" by comparing payouts before/after restart

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// repo root = <repo>/server/scripts/.. / ..  => <repo>
const ROOT = path.resolve(__dirname, "..", "..");

// base url
const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";

// persistence dir
const DATA_DIR = path.join(ROOT, "data");
const LOG_DIR = path.join(DATA_DIR, "logs");
const SERVER_LOG = path.join(LOG_DIR, "server.log");

function ensureDir(p) {
  try {
    fs.mkdirSync(p, { recursive: true });
  } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pickNodeBin() {
  // Allow explicit override:
  //   set NODE_BINARY=C:\Program Files\nodejs\node.exe
  const byEnv = (process.env.NODE_BINARY || "").trim();
  if (byEnv && fs.existsSync(byEnv)) return byEnv;

  // Prefer current node, but only if it exists
  try {
    const ep = process.execPath;
    if (ep && fs.existsSync(ep)) return ep;
  } catch {}

  // Fallback to PATH lookup
  return "node";
}

const NODE_BIN = pickNodeBin();

function spawnNode(args, opts = {}) {
  // If we use "node" string, Windows PATH lookup works.
  // shell=false is fine for PATH lookup; keep shell=false by default.
  return spawn(NODE_BIN, args, {
    shell: false,
    ...opts,
  });
}

function httpJson(method, urlStr, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = bodyObj ? Buffer.from(JSON.stringify(bodyObj), "utf8") : null;

    const req = http.request(
      {
        method,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        headers: {
          "Content-Type": "application/json",
          ...(body ? { "Content-Length": body.length } : {}),
        },
      },
      (res) => {
        let chunks = "";
        res.on("data", (d) => (chunks += d));
        res.on("end", () => {
          const text = chunks || "";
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode || 0, text, json });
        });
      }
    );

    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitHealth(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await httpJson("GET", `${BASE}/health`, null);
      if (r.status === 200) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

function runNodeScript(relPath, args = []) {
  return new Promise((resolve) => {
    const abs = path.join(ROOT, relPath);
    const p = spawnNode([abs, ...args], {
      cwd: ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err += d.toString()));

    p.on("close", (code) => {
      resolve({ code: code ?? 0, out, err });
    });
  });
}

function startServer() {
  ensureDir(DATA_DIR);
  ensureDir(LOG_DIR);

  const logStream = fs.createWriteStream(SERVER_LOG, { flags: "a" });

  const env = {
    ...process.env,
    // ✅ enable disk persistence for trace-store
    TRACE_DATA_DIR: process.env.TRACE_DATA_DIR || DATA_DIR,
  };

  const p = spawnNode(["server/app.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  p.stdout.on("data", (d) => logStream.write(d));
  p.stderr.on("data", (d) => logStream.write(d));

  p.on("error", (e) => {
    // make error readable
    logStream.write(`\n[accept_oneclick] spawn error: ${e?.message || e}\n`);
  });

  return {
    proc: p,
    stop: async () => {
      try {
        p.kill("SIGTERM");
      } catch {}
      await sleep(800);
      try {
        if (!p.killed) p.kill("SIGKILL");
      } catch {}
      try {
        logStream.end();
      } catch {}
    },
  };
}

function extractIntentId(s) {
  const m =
    s.match(/intentId\s*=\s*(i_[0-9a-fA-F-]+)/) ||
    s.match(/intentId:\s*(i_[0-9a-fA-F-]+)/);
  return m ? m[1] : "";
}

function extractTxHash(s) {
  const m = s.match(/txHash\s*=\s*(0x[0-9a-fA-F]{64})/);
  return m ? m[1] : "";
}

function extractArcScan(s) {
  const m = s.match(/ArcScan\s*=\s*(https?:\/\/[^\s]+)/);
  return m ? m[1] : "";
}

function countPayouts(bundleJson) {
  const traces = bundleJson?.bundle?.traces || bundleJson?.traces || [];
  const payouts = traces.filter((t) => t?.type === "SLICE_PAYOUT");
  const txs = new Set();
  for (const t of payouts) {
    const h = t?.txHash || t?.meta?.txHash || "";
    if (h) txs.add(h);
  }
  return { payoutsCount: payouts.length, txHashes: txs };
}

async function getBundle(intentId) {
  const r = await httpJson("POST", `${BASE}/api/demo/bundle`, { intentId });
  if (r.status !== 200 || !r.json) throw new Error(`bundle http ${r.status}`);
  return r.json;
}

async function main() {
  console.log("=== JoyKeep One-Click Acceptance ===");
  console.log("NODE_BIN =", NODE_BIN);
  console.log("ROOT =", ROOT);
  console.log("BASE =", BASE);
  console.log("TRACE_DATA_DIR =", process.env.TRACE_DATA_DIR || DATA_DIR);
  console.log("LOG =", SERVER_LOG);
  console.log("");

  // A) start server
  console.log("[A] start server...");
  let server = startServer();
  const ok = await waitHealth(30000);
  if (!ok) {
    console.log("❌ server /health not ready. Check log:", SERVER_LOG);
    await server.stop();
    process.exit(1);
  }
  console.log("✅ server ready\n");

  // B) run test_02
  console.log("[B] run test_02_activate_and_first_slice.js ...");
  const t02 = await runNodeScript("server/scripts/test_02_activate_and_first_slice.js");
  process.stdout.write(t02.out);
  process.stderr.write(t02.err);
  if (t02.code !== 0 || !t02.out.includes("✅ TEST_02 PASSED")) {
    console.log("\n❌ TEST_02 failed");
    await server.stop();
    process.exit(1);
  }
  console.log("✅ TEST_02 PASS\n");

  // C) run test_06
  console.log("[C] run test_06_real_payout_txhash.js ...");
  const t06 = await runNodeScript("server/scripts/test_06_real_payout_txhash.js");
  process.stdout.write(t06.out);
  process.stderr.write(t06.err);

  const intentId = extractIntentId(t06.out) || extractIntentId(t06.err);
  const txHash = extractTxHash(t06.out) || extractTxHash(t06.err);
  const arc = extractArcScan(t06.out) || extractArcScan(t06.err);

  if (t06.code !== 0 || !t06.out.includes("PASS") || !intentId) {
    console.log("\n❌ TEST_06 failed or intentId not found");
    await server.stop();
    process.exit(1);
  }
  console.log("✅ TEST_06 PASS");
  if (txHash) console.log("   txHash =", txHash);
  if (arc) console.log("   ArcScan =", arc);
  console.log("");

  // D) restart proof
  console.log("[D] Proof: restart should NOT double pay (idempotency + persistence) ...");

  const b1 = await getBundle(intentId);
  const s1 = countPayouts(b1);
  console.log(`   before restart: payouts=${s1.payoutsCount}, txHashes=${Array.from(s1.txHashes).length}`);

  console.log("   restarting server (kill -> start) ...");
  await server.stop();
  await sleep(800);

  server = startServer();
  const ok2 = await waitHealth(30000);
  if (!ok2) {
    console.log("❌ server did not come back after restart. Check log:", SERVER_LOG);
    await server.stop();
    process.exit(1);
  }
  console.log("   ✅ server back\n");

  let stable = true;
  for (let i = 0; i < 4; i++) {
    const b2 = await getBundle(intentId);
    const s2 = countPayouts(b2);

    const sameCount = s2.payoutsCount === s1.payoutsCount;
    const noNewTx =
      Array.from(s2.txHashes).every((h) => s1.txHashes.has(h)) &&
      Array.from(s1.txHashes).every((h) => s2.txHashes.has(h));

    console.log(`   after restart poll#${i}: payouts=${s2.payoutsCount}, txHashes=${Array.from(s2.txHashes).length}`);

    if (!sameCount || !noNewTx) {
      stable = false;
      console.log("   ❌ detected payout change after restart!");
      break;
    }
    await sleep(1000);
  }

  if (!stable) {
    console.log("\n❌ RESTART PROOF FAILED (double payout risk)");
    await server.stop();
    process.exit(1);
  }

  console.log("✅ RESTART PROOF PASS: no extra SLICE_PAYOUT, no new txHash after restart\n");

  console.log("=== ACCEPTANCE RESULT: PASS ===");
  if (arc) console.log("ArcScan proof:", arc);
  else if (txHash) console.log("txHash proof:", txHash);

  await server.stop();
}

main().catch((e) => {
  console.error("FATAL:", e?.stack || e);
  process.exit(1);
});
