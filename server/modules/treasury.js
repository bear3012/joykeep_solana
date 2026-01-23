// server/modules/treasury.js
import "dotenv/config";
import crypto from "crypto";
import dns from "node:dns";
import { circleClient } from "./circle-client.js";
import fs from "node:fs";
import path from "node:path";

dns.setDefaultResultOrder("ipv4first");

// ==============================
// Purpose-aware caps
// - X402: cap per tx + cap per day (safety budget)
// - PAYOUT: cap per payout (usually high / effectively unlimited for demo)
// ==============================

function n(v, d) {
  const x = Number(v);
  return Number.isFinite(x) ? x : d;
}

function maxPerX402() {
  // v1.9 canonical: TREASURY_MAX_PER_TX_USDC (legacy: TREASURY_MAX_PER_X402_USDC)
  return n(process.env.TREASURY_MAX_PER_TX_USDC ?? process.env.TREASURY_MAX_PER_X402_USDC, 0.1);
}

function maxDailyX402() {
  // v1.9 canonical: TREASURY_DAILY_MAX_USDC (legacy: TREASURY_MAX_DAILY_X402_USDC)
  return n(process.env.TREASURY_DAILY_MAX_USDC ?? process.env.TREASURY_MAX_DAILY_X402_USDC, 2.0);
}

function maxPerPayout() {
  // payout should NOT be constrained by 0.1; set high cap for demo/production sanity
  return n(process.env.TREASURY_MAX_PER_PAYOUT_USDC, 999);
}

function todayKey() {
  // local day key is fine for demo; if you need timezone, set TZ env at node start
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Track ONLY X402 daily spend budget (NOT user payout).
let _x402DailySpend = 0;
let _x402DailyKey = todayKey();

// In-process idempotency cache (prevents double-send in same runtime)
const _payCache = new Map();
// ✅ Disk idempotency cache (prevents double-send across restarts)
// Keyed by cacheKey = `${purpose}:${refId}`
// Format: JSONL append-only; last write wins.
const _payDisk = new Map();

function ensureDir(dir) {
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

function readJsonl(file) {
  if (!file) return [];
  try {
    if (!fs.existsSync(file)) return [];
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return [];
    return text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function appendJsonl(file, obj) {
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify(obj) + "\n", "utf8");
  } catch (e) {
    console.log("⚠️ [treasury] appendJsonl failed:", e?.message || e);
  }
}

// Default dir: <cwd>/server/data (you said you already have a data dir)
const _treasuryDir = (process.env.TREASURY_DATA_DIR || "").toString().trim() || path.join(process.cwd(), "server", "data");

const _treasuryIdemFile = path.join(_treasuryDir, "treasury_idem.jsonl");

(function loadTreasuryIdemOnce() {
  try {
    ensureDir(_treasuryDir);
    const rows = readJsonl(_treasuryIdemFile);
    for (const r of rows) {
      const k = r?.cacheKey;
      if (!k) continue;
      _payDisk.set(k, r);
      // warm in-process cache too (non-breaking)
      _payCache.set(k, r);
    }
    if (rows.length) {
      console.log(`💾 [treasury] loaded idem rows=${rows.length} from ${_treasuryIdemFile}`);
    }
  } catch (e) {
    console.log("⚠️ [treasury] loadTreasuryIdemOnce failed:", e?.message || e);
  }
})();

// ---------- helpers ----------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function mustEnv(name) {
  const v = (process.env[name] || "").trim();
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function circleBaseUrl() {
  const base = (process.env.CIRCLE_W3S_BASE_URL || "https://api.circle.com/v1/w3s").trim();
  return base.replace(/\/+$/, "");
}

function normalizeBaseUrl(u) {
  return (u || "").toString().trim().replace(/\/+$/, "");
}

function buildExplorerUrl(txHash) {
  if (!txHash) return "";
  const baseEnv = process.env.ARC_EXPLORER_BASE || "https://testnet.arcscan.app";
  const base = normalizeBaseUrl(baseEnv);

  if (base.toLowerCase().endsWith("/tx")) return `${base}/${txHash}`;
  return `${base}/tx/${txHash}`;
}

function isDemo() {
  const mode = (process.env.TREASURY_MODE || "").trim().toUpperCase();
  if (mode === "DEMO") return true;
  if (mode === "CIRCLE") return false;
  return (process.env.TREASURY_DEMO_MODE || "").trim() === "1";
}

function purposeOf(opts) {
  const p = (opts?.purpose || "PAYOUT").toString().toUpperCase();
  return p === "X402" ? "X402" : "PAYOUT";
}

// Circle idempotencyKey requires UUIDv4. We deterministically derive it from refId.
function uuidV4FromSeed(seedStr) {
  const buf = crypto.createHash("sha256").update(String(seedStr)).digest();
  const b = Buffer.from(buf.subarray(0, 16));
  // version 4
  b[6] = (b[6] & 0x0f) | 0x40;
  // variant RFC 4122
  b[8] = (b[8] & 0x3f) | 0x80;

  const hex = b.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ✅ DEMO txHash: deterministic by cacheKey (so "same refId" => same txHash across runs)
function demoTxHashFromCacheKey(cacheKey) {
  const h = crypto.createHash("sha256").update(String(cacheKey)).digest("hex");
  // keep 0x + 64 hex
  return "0x" + h.slice(0, 64);
}

// ---------- spend guard ----------
export async function assertCanSpend(amountStr, opts = {}) {
  const amount = Number(amountStr);
  if (Number.isNaN(amount)) throw new Error("TREASURY_REJECT: amount 不是数字");

  const purpose = purposeOf(opts);

  if (purpose === "X402") {
    // reset daily counter if day changed
    const k = todayKey();
    if (k !== _x402DailyKey) {
      _x402DailyKey = k;
      _x402DailySpend = 0;
    }

    const per = maxPerX402();
    const daily = maxDailyX402();

    if (amount > per) {
      throw new Error(`TREASURY_REJECT: X402 单笔超过上限 ${per}`);
    }
    if (_x402DailySpend + amount > daily) {
      throw new Error(`TREASURY_REJECT: X402 今日已超上限 ${daily}`);
    }
    return true;
  }

  // PAYOUT cap: should be high; mainly a sanity guard
  const perPayout = maxPerPayout();
  if (amount > perPayout) {
    throw new Error(`TREASURY_REJECT: PAYOUT 单笔超过上限 ${perPayout}`);
  }
  return true;
}

// ---------- chain mismatch preflight ----------
let _checkedOnce = false;
let _preflightOk = false;

async function fetchWalletAndTokenMetaOnce() {
  if (_checkedOnce) return { ok: _preflightOk };
  _checkedOnce = true;

  // In demo mode, skip all Circle calls.
  if (isDemo()) {
    _preflightOk = true;
    return { ok: true, skipped: true };
  }

  const apiKey = mustEnv("CIRCLE_API_KEY");
  const base = circleBaseUrl();

  const walletId = mustEnv("TREASURY_WALLET_ID");
  const tokenId = mustEnv("USDC_TOKEN_ID");

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
    "X-Request-Id": crypto.randomUUID(),
  };

  const wResp = await fetch(`${base}/wallets/${walletId}`, { method: "GET", headers });
  const wJson = await wResp.json().catch(() => ({}));
  const w = wJson?.data?.wallet || wJson?.data || {};
  const walletBlockchain = (w?.blockchain || w?.chain || "").toString().toUpperCase();

  const tResp = await fetch(`${base}/tokens/${tokenId}`, { method: "GET", headers });
  const tJson = await tResp.json().catch(() => ({}));
  const t = tJson?.data?.token || tJson?.data || {};
  const tokenBlockchain = (t?.blockchain || t?.chain || "").toString().toUpperCase();

  if (wResp.status >= 400) {
    throw new Error(`Treasury preflight failed: cannot read wallet ${walletId} (HTTP ${wResp.status}).`);
  }
  if (tResp.status >= 400) {
    throw new Error(`Treasury preflight failed: cannot read token ${tokenId} (HTTP ${tResp.status}).`);
  }

  if (walletBlockchain && tokenBlockchain && walletBlockchain !== tokenBlockchain) {
    throw new Error(
      `TREASURY_CHAIN_MISMATCH: wallet.blockchain=${walletBlockchain} but token.blockchain=${tokenBlockchain}.\n` +
        `Fix: set TREASURY_WALLET_ID to a wallet on ${tokenBlockchain}, OR set USDC_TOKEN_ID to the USDC token on ${walletBlockchain}.\n` +
        `Tip: for Arc testnet demo, both should be ARC-TESTNET.`
    );
  }

  _preflightOk = true;
  return { ok: true, walletBlockchain, tokenBlockchain };
}

// ---------- retry helpers (429 cooldown) ----------
async function withRetry(fn, label = "circle", opts = {}) {
  const maxAttempts = n(opts.maxAttempts, 6);
  const baseDelayMs = n(opts.baseDelayMs, 800);
  const maxDelayMs = n(opts.maxDelayMs, 8000);

  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      lastErr = e;

      const msg = (e?.message || String(e)).toLowerCase();
      const status = e?.status || e?.statusCode || 0;

      // Heuristic: treat 429 / rate limit / too many requests as retryable
      const is429 = status === 429 || msg.includes("429") || msg.includes("rate") || msg.includes("too many");

      // Retry also on transient network-ish failures
      const isTransient =
        is429 ||
        msg.includes("fetch failed") ||
        msg.includes("econnreset") ||
        msg.includes("etimedout") ||
        msg.includes("socket") ||
        msg.includes("temporarily");

      if (!isTransient || attempt === maxAttempts) {
        throw e;
      }

      const delay = Math.min(maxDelayMs, Math.floor(baseDelayMs * Math.pow(2, attempt - 1)));
      console.log(`⏳ [treasury] ${label} retry ${attempt}/${maxAttempts} after ${delay}ms (reason=${e?.message || e})`);
      await sleep(delay);
    }
  }

  throw lastErr || new Error(`[treasury] ${label} failed (unknown)`);
}

/**
 * Circle createTransaction returns Circle transaction id (not txHash).
 * We poll GET /transactions/{id} to obtain onchain txHash.
 */
async function fetchOnchainTxHashById(circleTransactionId) {
  const apiKey = mustEnv("CIRCLE_API_KEY");
  const base = circleBaseUrl();

  // up to ~45s total with backoff-ish sleep
  for (let i = 0; i < 30; i++) {
    const resp = await fetch(`${base}/transactions/${circleTransactionId}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "X-Request-Id": crypto.randomUUID(),
      },
    });

    if (resp.status === 429) {
      // Cooldown on Circle 429
      await sleep(1500 + i * 100);
      continue;
    }

    if (resp.status === 401 || resp.status === 403) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Circle GET /transactions/{id} unauthorized: ${resp.status}\n${text}`);
    }

    const json = await resp.json().catch(() => ({}));
    const tx = json?.data?.transaction;
    const txHash = tx?.txHash || "";
    const state = tx?.state || "";

    if (txHash && txHash.startsWith("0x")) {
      return { txHash, state, raw: tx };
    }

    await sleep(1500);
  }

  return { txHash: "", state: "PENDING_TXHASH" };
}

/**
 * pay(address, amountStr, opts?)
 * opts.purpose: "X402" | "PAYOUT" (default PAYOUT)
 * opts.refId: override Circle refId
 * opts.refPrefix: optional prefix (x402_/payout_)
 */
export async function pay(address, amountStr, opts = {}) {
  const purpose = purposeOf(opts);

  await assertCanSpend(amountStr, { purpose });

  if (!address) throw new Error("pay() 缺少 address");

  // ✅ (moved up) build refId/cacheKey FIRST so DEMO can also be idempotent
  const refPrefix = (opts?.refPrefix || (purpose === "X402" ? "x402_" : "payout_")).toString();
  const refId = (opts?.refId || `${refPrefix}${Date.now()}_${crypto.randomUUID()}`).toString();
  const cacheKey = `${purpose}:${refId}`;

  // ✅ 1) In-process cache hit
  const cached = _payCache.get(cacheKey);
  if (cached) return { ...cached, cached: true };

  // ✅ 2) Disk cache hit (survives restarts)
  const diskHit = _payDisk.get(cacheKey);
  if (diskHit) {
    // If txHash already known, return directly.
    if (diskHit.txHash && String(diskHit.txHash).startsWith("0x")) {
      _payCache.set(cacheKey, diskHit);
      return { ...diskHit, cached: true, disk: true };
    }

    // If we have circleId but not txHash yet, poll and persist update (no new transfer!)
    if (diskHit.circleId && diskHit.circleId !== "demo") {
      const { txHash, state } = await fetchOnchainTxHashById(diskHit.circleId);
      const explorerUrl = buildExplorerUrl(txHash);
      const updated = {
        ...diskHit,
        txHash: txHash || diskHit.txHash || "",
        explorerUrl: explorerUrl || diskHit.explorerUrl || "",
        state: state || diskHit.state || "UNKNOWN",
        ts: Date.now(),
      };
      _payDisk.set(cacheKey, updated);
      _payCache.set(cacheKey, updated);
      appendJsonl(_treasuryIdemFile, updated);
      return { ...updated, cached: true, disk: true };
    }

    // Otherwise return what we know
    _payCache.set(cacheKey, diskHit);
    return { ...diskHit, cached: true, disk: true };
  }

  const idempotencyKey = uuidV4FromSeed(refId);

  // ✅ Demo mode: STILL idempotent + persisted (so restart won't change txHash)
  if (isDemo()) {
    const txHash = demoTxHashFromCacheKey(cacheKey);
    const out = {
      cacheKey,
      circleId: "demo",
      txHash,
      explorerUrl: buildExplorerUrl(txHash),
      state: "DEMO_OK",
      refId,
      to: address,
      amount: String(amountStr),
      blockchain: (process.env.TREASURY_BLOCKCHAIN || "ARC-TESTNET").trim(),
      purpose,
      idempotencyKey,
      ts: Date.now(),
      demo: true,
    };

    _payCache.set(cacheKey, out);
    _payDisk.set(cacheKey, out);
    appendJsonl(_treasuryIdemFile, out);

    return out;
  }

  // Preflight blockchain match once to prevent infinite tick errors
  await fetchWalletAndTokenMetaOnce();

  const walletId = mustEnv("TREASURY_WALLET_ID");
  const tokenId = mustEnv("USDC_TOKEN_ID");

  const created = await withRetry(
    async () => {
      return await circleClient.createTransaction({
        walletId,
        tokenId,
        amounts: [String(amountStr)],
        destinationAddress: address,
        fee: { type: "level", config: { feeLevel: "HIGH" } },
        refId,
        idempotencyKey,
      });
    },
    `createTransaction(${purpose})`,
    { maxAttempts: 6, baseDelayMs: 800, maxDelayMs: 8000 }
  );

  const circleId = created?.data?.id || "";
  const createdState = created?.data?.state || "UNKNOWN";
  if (!circleId) throw new Error("Circle createTransaction 没返回 data.id（异常）");

  // ✅ Persist immediately after createTransaction so restart won't create again
  const preRecord = {
    cacheKey,
    purpose,
    refId,
    idempotencyKey,
    circleId,
    txHash: "",
    explorerUrl: "",
    state: createdState,
    to: address,
    amount: String(amountStr),
    blockchain: (process.env.TREASURY_BLOCKCHAIN || "ARC-TESTNET").trim(),
    ts: Date.now(),
  };
  _payDisk.set(cacheKey, preRecord);
  _payCache.set(cacheKey, preRecord);
  appendJsonl(_treasuryIdemFile, preRecord);

  // txHash polling (already has basic 429 cooldown)
  const { txHash, state } = await fetchOnchainTxHashById(circleId);

  // Only count against X402 daily budget
  if (purpose === "X402") {
    const k = todayKey();
    if (k !== _x402DailyKey) {
      _x402DailyKey = k;
      _x402DailySpend = 0;
    }
    _x402DailySpend += Number(amountStr);
  }

  const explorerUrl = buildExplorerUrl(txHash);
  const blockchain = (process.env.TREASURY_BLOCKCHAIN || "ARC-TESTNET").trim();

  const out = {
    cacheKey, // ✅ harmless extra field (only for disk/debug; doesn't break callers)
    circleId,
    txHash,
    explorerUrl,
    state: state || createdState,
    refId,
    to: address,
    amount: String(amountStr),
    blockchain,
    purpose,
    idempotencyKey, // ✅ harmless extra field
    ts: Date.now(),
  };

  _payCache.set(cacheKey, out);
  _payDisk.set(cacheKey, out);
  appendJsonl(_treasuryIdemFile, out);

  return out;
}
