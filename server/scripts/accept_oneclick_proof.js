#!/usr/bin/env node
/* eslint-disable no-console */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function nowStamp() {
  // YYYYMMDD_HHMMSS
  const d = new Date();
  const p2 = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function safeWrite(file, content) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, content, "utf8");
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function parseFirst(re, text) {
  const m = text.match(re);
  return m ? m[1] : "";
}

async function waitHealth(base, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

async function postJson(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) {
    throw new Error(`HTTP ${r.status} ${r.statusText}\n${t}`);
  }
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}

function countPayouts(bundle) {
  const traces = bundle?.traces || bundle?.bundle?.traces || [];
  const payouts = traces.filter((t) => t?.type === "SLICE_PAYOUT");
  const txHashes = new Set(
    payouts
      .map((t) => t?.txHash || t?.meta?.txHash || "")
      .filter((h) => typeof h === "string" && h.startsWith("0x"))
  );
  return { payouts: payouts.length, txHashes: txHashes.size };
}

async function getBundle(base, intentId) {
  // your server supports /api/demo/bundle
  return await postJson(`${base}/api/demo/bundle`, { intentId });
}

function startServer(nodeBin, serverEntry, env, logFile) {
  ensureDir(path.dirname(logFile));
  const out = fs.openSync(logFile, "a");
  const err = fs.openSync(logFile, "a");

  const child = spawn(nodeBin, [serverEntry], {
    env: { ...process.env, ...env },
    stdio: ["ignore", out, err],
    windowsHide: true,
  });

  child.on("exit", (code) => {
    console.log(`\n[server] exit code=${code}`);
  });

  return child;
}

function killServer(child) {
  if (!child) return;
  try {
    child.kill();
  } catch {}
}

async function runNodeScript(nodeBin, scriptPath, extraEnv = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(nodeBin, [scriptPath], {
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    let err = "";

    child.stdout.on("data", (d) => {
      const s = d.toString();
      out += s;
      process.stdout.write(s);
    });

    child.stderr.on("data", (d) => {
      const s = d.toString();
      err += s;
      process.stderr.write(s);
    });

    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      if (code === 0) return resolve({ code, out, err });
      reject(new Error(`Script failed: ${scriptPath} (code=${code})`));
    });
  });
}

// -----------------------------
// Resolve paths (this script is expected to live in server/scripts)
// -----------------------------
const DEFAULT_ROOT = path.resolve(__dirname, "..", "..");
const ROOT = process.env.JOYKEEP_ROOT ? path.resolve(process.env.JOYKEEP_ROOT) : DEFAULT_ROOT;

const BASE = (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/+$/, "");
const NODE_BIN = process.env.NODE_BIN || process.execPath;

const SERVER_ENTRY = path.join(ROOT, "server", "app.js");
const TEST_02 = path.join(ROOT, "server", "scripts", "test_02_activate_and_first_slice.js");
const TEST_06 = path.join(ROOT, "server", "scripts", "test_06_real_payout_txhash.js");

const DATA_DIR = process.env.TRACE_DATA_DIR ? path.resolve(process.env.TRACE_DATA_DIR) : path.join(ROOT, "data");
const LOG_FILE = path.join(DATA_DIR, "logs", "server.log");

const PROOF_RUN_DIR = path.join(ROOT, "docs", "proof", "runs", `${nowStamp()}`);

// -----------------------------
// Main
// -----------------------------
(async function main() {
  let server = null;
  let transcript = "";

  function logLine(s) {
    transcript += s + "\n";
    console.log(s);
  }

  try {
    logLine("=== JoyKeep One-Click Acceptance + Proof Pack ===");
    logLine(`NODE_BIN = ${NODE_BIN}`);
    logLine(`ROOT = ${ROOT}`);
    logLine(`BASE = ${BASE}`);
    logLine(`DATA_DIR = ${DATA_DIR}`);
    logLine(`LOG = ${LOG_FILE}`);
    logLine(`PROOF_RUN_DIR = ${PROOF_RUN_DIR}`);

    // A) start server
    logLine("\n[A] start server...");
    server = startServer(NODE_BIN, SERVER_ENTRY, {}, LOG_FILE);
    const ok = await waitHealth(BASE, 40000);
    if (!ok) throw new Error("Server not ready (health timeout)");
    logLine("✅ server ready");

    // B) test_02
    logLine("\n[B] run test_02_activate_and_first_slice.js ...");
    const r02 = await runNodeScript(NODE_BIN, TEST_02);
    transcript += r02.out + r02.err;
    logLine("✅ TEST_02 PASS");

    // C) test_06
    logLine("\n[C] run test_06_real_payout_txhash.js ...");
    const r06 = await runNodeScript(NODE_BIN, TEST_06);
    transcript += r06.out + r06.err;

    // Parse intentId / txHash / ArcScan from output
    const intentId = parseFirst(/intentId\s*=\s*(i_[A-Za-z0-9\-]+)/, r06.out) ||
      parseFirst(/intentId\s*:\s*(i_[A-Za-z0-9\-]+)/, r06.out);

    const txHash = parseFirst(/txHash\s*=\s*(0x[0-9a-fA-F]{64})/, r06.out);
    const arcscan = parseFirst(/ArcScan\s*=\s*(https?:\/\/\S+)/, r06.out);

    if (!intentId) throw new Error("Cannot parse intentId from TEST_06 output");
    if (!txHash) throw new Error("Cannot parse txHash from TEST_06 output");

    logLine("✅ TEST_06 PASS");
    logLine(`   intentId = ${intentId}`);
    logLine(`   txHash = ${txHash}`);
    logLine(`   ArcScan = ${arcscan || "(not found)"}`);

    // D) restart proof
    logLine("\n[D] Proof: restart should NOT double pay (idempotency + persistence) ...");

    const before = await getBundle(BASE, intentId);
    const bCount = countPayouts(before);
    logLine(`   before restart: payouts=${bCount.payouts}, txHashes=${bCount.txHashes}`);

    logLine("   restarting server (kill -> start) ...");
    killServer(server);
    await sleep(1200);

    server = startServer(NODE_BIN, SERVER_ENTRY, {}, LOG_FILE);
    const ok2 = await waitHealth(BASE, 40000);
    if (!ok2) throw new Error("Server not back (health timeout)");
    logLine("   ✅ server back");

    let after = null;
    for (let i = 0; i < 4; i++) {
      after = await getBundle(BASE, intentId);
      const aCount = countPayouts(after);
      logLine(`   after restart poll#${i}: payouts=${aCount.payouts}, txHashes=${aCount.txHashes}`);
      await sleep(800);
    }

    const aCount = countPayouts(after);
    const restartOk = aCount.payouts === bCount.payouts && aCount.txHashes === bCount.txHashes;
    if (!restartOk) {
      throw new Error(
        `RESTART PROOF FAIL: before(payouts=${bCount.payouts},txHashes=${bCount.txHashes}) after(payouts=${aCount.payouts},txHashes=${aCount.txHashes})`
      );
    }
    logLine("✅ RESTART PROOF PASS: no extra SLICE_PAYOUT, no new txHash after restart");

    // -----------------------------
    // Freeze as Proof Pack (write files)
    // -----------------------------
    ensureDir(PROOF_RUN_DIR);

    // Save transcript
    safeWrite(path.join(PROOF_RUN_DIR, "00_console_transcript.txt"), transcript);

    // Save bundles
    safeWrite(path.join(PROOF_RUN_DIR, `01_bundle_before_${intentId}.json`), JSON.stringify(before, null, 2));
    safeWrite(path.join(PROOF_RUN_DIR, `02_bundle_after_restart_${intentId}.json`), JSON.stringify(after, null, 2));

    // Extract key traces
    const traces = (after?.traces || after?.bundle?.traces || []).filter(Boolean);
    const keyTypes = new Set(["DISCOVERY", "DISCOVERY_CANDIDATES", "DECISION_PICK", "POE_VERIFIED", "INTENT_ACTIVATED", "SLICE_OPEN", "PROBE_RESULT", "X402_PAID", "GAS_WATCH", "SLICE_PAYOUT", "STREAM_FINISHED"]);
    const keyTraces = traces.filter((t) => keyTypes.has(t?.type));
    safeWrite(path.join(PROOF_RUN_DIR, `03_key_traces_${intentId}.json`), JSON.stringify(keyTraces, null, 2));

    // A compact proof summary
    const proof = {
      project: "JoyKeep",
      intentId,
      txHash,
      arcscan: arcscan || "",
      generatedAt: new Date().toISOString(),
      checks: {
        test02: true,
        test06: true,
        restartNoDoublePay: true,
      },
      counts: {
        payouts: aCount.payouts,
        uniqueTxHashes: aCount.txHashes,
      },
      files: {
        transcript: "00_console_transcript.txt",
        bundleBefore: `01_bundle_before_${intentId}.json`,
        bundleAfterRestart: `02_bundle_after_restart_${intentId}.json`,
        keyTraces: `03_key_traces_${intentId}.json`,
      },
    };
    safeWrite(path.join(PROOF_RUN_DIR, `proof_pack_${intentId}.json`), JSON.stringify(proof, null, 2));

    // Update docs/proof/LATEST.md
    const latestFile = path.join(ROOT, "docs", "proof", "LATEST.md");
    const latestMd = [
      `# JoyKeep Demo Proof (Latest)`,
      ``,
      `- intentId: \`${intentId}\``,
      `- txHash: \`${txHash}\``,
      `- ArcScan: ${arcscan || "(not found)"}`,
      `- proof pack dir: \`${path.relative(ROOT, PROOF_RUN_DIR)}\``,
      ``,
      `## What to screenshot for judges`,
      `1) This file (LATEST.md)`,
      `2) The ArcScan page`,
      `3) \`00_console_transcript.txt\` (shows PASS + restart proof)`,
      ``,
    ].join("\n");
    safeWrite(latestFile, latestMd);

    logLine("\n=== ACCEPTANCE RESULT: PASS ===");
    logLine(`ArcScan proof: ${arcscan || "(not found)"}`);
    logLine(`Proof pack written: ${path.relative(ROOT, PROOF_RUN_DIR)}`);
    logLine(`Latest pointer: ${path.relative(ROOT, latestFile)}`);

    // Keep server running? Default: stop.
    if ((process.env.ACCEPT_KEEP_SERVER || "").trim() === "1") {
      logLine("\n[keep] ACCEPT_KEEP_SERVER=1 -> server left running.");
    } else {
      killServer(server);
    }

    process.exit(0);
  } catch (e) {
    console.error("\n❌ ACCEPTANCE FAILED:");
    console.error(e?.stack || e?.message || e);
    try {
      if (server) killServer(server);
    } catch {}

    // attempt to persist transcript even on failure
    try {
      ensureDir(PROOF_RUN_DIR);
      safeWrite(path.join(PROOF_RUN_DIR, "00_console_transcript.txt"), transcript + `\nERROR: ${String(e?.stack || e)}`);
    } catch {}

    process.exit(1);
  }
})();
