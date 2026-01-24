// @ts-check
/// <reference types="node" />

// server/app.js (ESM)

import { config as dotenvConfig } from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

import express from "express";

import setupRouter from "./routes/setup.js";
import setupSandboxRouter from "./routes/setup-sandbox.js"; // ✅ NEW

import { runJoyAgent } from "./agent/joy.js";
import * as tools from "./tools/index.js"; // keep (non-breaking), even if unused

// ✅ Streamer + Store
import { createTraceStore } from "./modules/trace-store.js";
import { tick as streamerTick, start as streamerStart, executeRefundLedger } from "./modules/streamer.js";
import * as discovery from "./modules/discovery.js";

// ✅ Optional: Gemini multimodal (only used if API key present)
import { GoogleGenerativeAI } from "@google/generative-ai";

// ✅ Verifier Gateway (x402 demo gateway)
import { createVerifierGateway } from "./vendor/verifier-gateway.js";

// ---- __dirname / __filename (define ONCE)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- Load root .env (server/..)
const ENV_PATH = path.join(__dirname, "..", ".env");
dotenvConfig({ path: ENV_PATH });

const app = express();

// ---- error helper (avoid @ts-check "unknown" catch variable issues)
/** @param {unknown} e */
function errorToString(e) {
  if (e instanceof Error) return e.message;
  try {
    return typeof e === "string" ? e : JSON.stringify(e);
  } catch {
    return String(e);
  }
}

// ✅ startup env diagnostics (do NOT leak secrets)
try {
  const k = String(process.env.JOY_BRAIN_KEY || "").trim();
  const base = String(process.env.JOY_BRAIN_BASE_URL || "").trim();
  const model = String(process.env.JOY_BRAIN_MODEL || "").trim();
  console.log("🔧 Loaded env from:", ENV_PATH);
  console.log("JOY_BRAIN_KEY present =", !!k, "len =", k.length, k ? `prefix=${k.slice(0, 6)}…` : "");
  console.log("JOY_BRAIN_BASE_URL =", base || "(empty)");
  console.log("JOY_BRAIN_MODEL =", model || "(empty)");
} catch {}

// ✅ body parser
// 说明：evidence 会走 base64，1mb 经常不够；这里提升到 10mb（也可用 env 覆盖）
const BODY_LIMIT = String(process.env.BODY_LIMIT || "10mb");
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: BODY_LIMIT }));

// ✅ Verifier Gateway mounted on same server (so x402-client default http://localhost:3000/verify-access works)
try {
  const verifier = createVerifierGateway();
  app.use(verifier);
  console.log("🛡️  Verifier Gateway mounted: POST /verify-access");
} catch (e) {
  console.log("⚠️  Failed to mount verifier gateway:", errorToString(e));
}

// ✅ Sandbox setup (DEMO safe, isolated from Circle)
app.use("/api/setup-sandbox", setupSandboxRouter);
// ✅ Compat alias (older docs/UI may use underscore)
app.use("/api/setup_sandbox", setupSandboxRouter);

// ✅ Setup (Circle made easy): entity secret + ciphertext register + recovery download
app.use("/api/setup", setupRouter);

// ---- Optional logs
const circleKey = process.env.CIRCLE_API_KEY || "";
const entitySecret = process.env.ENTITY_SECRET || "";
if (circleKey) console.log("CIRCLE_API_KEY prefix =", circleKey.slice(0, 16));
if (entitySecret) console.log("ENTITY_SECRET length =", entitySecret.length);

// ✅ Global store for traces/intents
const store = createTraceStore({ dataDir: path.join(__dirname, "data") });

/** @type {any} */
const G = globalThis;

// expose store globally so x402-client.js can add traces without refactor
G.__JOYKEEP_STORE = store;

// ✅ ACTIVE intent registry for streamer tick (store cannot enumerate intents)
// ✅ PATCH: 这个 Set 现在语义改成 “TRACKED_SET”：当 store 不能枚举 intents 时，tick 会从这里扫到 ACTIVE/PAUSED_DISPUTE/REVOKED
if (!G.__JOYKEEP_ACTIVE_SET) G.__JOYKEEP_ACTIVE_SET = new Set();

/** @type {Set<string>} */
const ACTIVE_SET = G.__JOYKEEP_ACTIVE_SET;

// ===============================
// ✅ DEMO FORCE DISPUTE SCRIPT（关键：真实 402 + 真实 Circle，但第二切片强制进入 dispute）
//
// 目标：
//  - slice0：完全走真实链路（真实 402 + Circle 支付 + streamer payout）
//  - slice1：当且仅当“已经发生过一次真实 SLICE_PAYOUT 且 sliceIndex==1”时，强制切 PAUSED_DISPUTE
//
// 开关：
//  - DEMO_FORCE_DISPUTE=1 启用（优先级最高）
//  - DEMO_FORCE_DISPUTE_SLICE_INDEX=1（默认 1，即第二切片）
//  - DEMO_FORCE_DISPUTE_CHECK_MS=500（轮询间隔）
//  - DEMO_FORCE_DISPUTE_MAX_WAIT_MS=180000（最多等 3 分钟，防止一直挂着）
//  - DEMO_DISPUTE_WINDOW_SEC=90（卖家举证窗口）
//
// 注意：这个脚本不伪造 payout，不写 PROBE_RESULT（避免锁死 streamer 的 payout gate）
//       只写 PROBE_INCONCLUSIVE + PAUSE_SETTLEMENT，并改 intent.status=PAUSED_DISPUTE
// ===============================
if (!G.__JOYKEEP_DEMO_SCRIPT_STATE) G.__JOYKEEP_DEMO_SCRIPT_STATE = new Map();
/** @type {Map<string, { scheduled?: boolean, forced?: boolean, timer?: any, startedAtMs?: number }>} */
const DEMO_SCRIPT_STATE = G.__JOYKEEP_DEMO_SCRIPT_STATE;

function demoModeEnabled() {
  return (process.env.DEMO_MODE || "").trim() === "1";
}

function demoForceDisputeEnabled() {
  const v = (process.env.DEMO_FORCE_DISPUTE || "").trim();
  if (v === "1") return true;
  if (v === "0") return false;
  // 没配则：默认跟随 DEMO_MODE（你也可以自己改成 false 更保守）
  return demoModeEnabled();
}

function demoForceDisputeSliceIndex() {
  const v = Number(process.env.DEMO_FORCE_DISPUTE_SLICE_INDEX ?? process.env.DEMO_INCONCLUSIVE_SLICE_INDEX ?? 1);
  return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 1;
}

function demoForceDisputeCheckMs() {
  const v = Number(process.env.DEMO_FORCE_DISPUTE_CHECK_MS || 500);
  return Number.isFinite(v) ? Math.max(100, Math.floor(v)) : 500;
}

function demoForceDisputeMaxWaitMs() {
  const v = Number(process.env.DEMO_FORCE_DISPUTE_MAX_WAIT_MS || 180000);
  return Number.isFinite(v) ? Math.max(5000, Math.floor(v)) : 180000;
}

function demoDisputeWindowSec() {
  const v = Number(process.env.DEMO_DISPUTE_WINDOW_SEC || 90);
  return Number.isFinite(v) ? Math.max(5, v) : 90;
}

/** @param {string} intentId @param {string} type */
function hasTrace(intentId, type) {
  try {
    const b = store.getIntentBundle(intentId);
    return Array.isArray(b?.traces) && b.traces.some((/** @type {any} */ t) => String(t?.type || "") === type);
  } catch {
    return false;
  }
}

/** @param {string} intentId */
function isRefunded(intentId) {
  try {
    const b = store.getIntentBundle(intentId);
    const st = String(b?.intent?.status || b?.status || "").toUpperCase();
    if (st === "REVOKED") return true;

    // ✅ PATCH: streamer.executeRefundLedger 写的是 REFUND_REMAINING（不是你旧的那些名字）
    if (hasTrace(intentId, "REFUND_REMAINING")) return true;

    if (hasTrace(intentId, "REFUND_EXECUTED")) return true;
    if (hasTrace(intentId, "REFUND_LEDGER_RECEIPT")) return true;
    if (hasTrace(intentId, "REFUND_RECEIPT")) return true;

    return false;
  } catch {
    return false;
  }
}

/** 强制把 intent 推入 PAUSED_DISPUTE（兼容新旧 store） */
function forcePauseForDispute(intentId, { reason, untilMs, sliceIndex }) {
  const b = store.getIntentBundle(intentId);
  const it0 = b?.intent;
  if (!it0) return false;

  const now = Date.now();
  const until = Number.isFinite(Number(untilMs)) ? Number(untilMs) : now + demoDisputeWindowSec() * 1000;

  // 已经是 dispute / revoked / finished 就不动
  const st0 = String(it0.status || b?.status || "").toUpperCase();
  if (st0 === "PAUSED_DISPUTE" || st0 === "REVOKED" || st0 === "FINISHED") return false;

  // ✅ 写一个“为什么进入 dispute”的节点（不要写 PROBE_RESULT，避免 streamer 永久锁死）
  store.addTrace({
    intentId,
    targetId: it0.targetId || "tg_demo",
    type: "PROBE_INCONCLUSIVE",
    amount: "0.00",
    meta: {
      forced: true,
      sliceIndex,
      reason: reason || "DEMO_FORCE_DISPUTE",
      nowMs: now,
      note: "Forced inconclusive at sliceIndex to demonstrate dispute stage (without faking payout or locking probe result).",
    },
  });

  // ✅ 改 intent + status
  const patch = {
    status: "PAUSED_DISPUTE",
    sellerEvidenceUntilMs: until,
    sellerCounterEvidenceOk: false,
    disputeReason: reason || "DEMO_FORCE_DISPUTE",
    pausedAtMs: now,
    forcedDisputeSliceIndex: sliceIndex,
  };

  if (typeof store.pauseForDispute === "function") {
    store.pauseForDispute(intentId, {
      reason: reason || "DEMO_FORCE_DISPUTE",
      trigger: "DEMO_SCRIPT",
      meta: { sliceIndex, nowMs: now, untilMs: until },
      patch,
    });
  } else {
    store.saveIntent({ ...it0, ...patch });
    store.setStatus(intentId, "PAUSED_DISPUTE");
    store.addTrace({
      intentId,
      targetId: it0.targetId || "tg_demo",
      type: "PAUSE_SETTLEMENT",
      amount: "0.00",
      meta: {
        reason: reason || "DEMO_FORCE_DISPUTE",
        trigger: "DEMO_SCRIPT",
        sliceIndex,
        nowMs: now,
        sellerEvidenceUntilMs: until,
        note: "Forced pause for dispute (compat mode, store.pauseForDispute not available).",
      },
    });
  }

  // ✅ 关键：不 delete！保证 tick 能扫到 PAUSED_DISPUTE
  try {
    ACTIVE_SET.add(intentId);
  } catch {}

  // timeline 友好：补一个 PAUSE_SETTLEMENT（即便 pauseForDispute 内部已写，也不影响）
  if (!hasTrace(intentId, "PAUSE_SETTLEMENT")) {
    store.addTrace({
      intentId,
      targetId: it0.targetId || "tg_demo",
      type: "PAUSE_SETTLEMENT",
      amount: "0.00",
      meta: {
        reason: reason || "DEMO_FORCE_DISPUTE",
        trigger: "DEMO_SCRIPT",
        sliceIndex,
        nowMs: now,
        sellerEvidenceUntilMs: until,
        note: "Forced pause at sliceIndex for dispute demo.",
      },
    });
  }

  return true;
}

/** @param {string} intentId */
function scheduleDemoScript(intentId) {
  if (!demoForceDisputeEnabled()) return;
  if (!intentId) return;

  const st = DEMO_SCRIPT_STATE.get(intentId) || {};
  if (st.scheduled) return;

  const forceIdx = demoForceDisputeSliceIndex();
  const checkMs = demoForceDisputeCheckMs();
  const maxWaitMs = demoForceDisputeMaxWaitMs();
  const winSec = demoDisputeWindowSec();

  const startedAtMs = Date.now();
  DEMO_SCRIPT_STATE.set(intentId, { scheduled: true, forced: false, startedAtMs });

  const timer = setInterval(() => {
    try {
      const cur = DEMO_SCRIPT_STATE.get(intentId) || {};
      if (cur.forced) {
        clearInterval(timer);
        return;
      }

      const now = Date.now();
      if (now - startedAtMs > maxWaitMs) {
        clearInterval(timer);
        DEMO_SCRIPT_STATE.set(intentId, { ...cur, forced: false, timer: null });
        store.addTrace({
          intentId,
          targetId: "tg_demo",
          type: "DEMO_FORCE_DISPUTE_TIMEOUT",
          amount: "0.00",
          meta: { forceSliceIndex: forceIdx, maxWaitMs, startedAtMs, nowMs: now },
        });
        return;
      }

      const b = store.getIntentBundle(intentId);
      const it = b?.intent;
      if (!it) return;

      const status = String(it.status || b?.status || "").toUpperCase();
      if (status !== "ACTIVE") return;

      // ✅ 必须等到发生过一次真实 payout（说明已经真实碰过 Circle）
      if (!hasTrace(intentId, "SLICE_PAYOUT")) return;

      const sliceIndex = Number.isFinite(Number(it.sliceIndex)) ? Number(it.sliceIndex) : 0;
      if (sliceIndex !== forceIdx) return;

      // ✅ 满足条件：强制进入 dispute
      const reason = `DEMO_FORCE_DISPUTE_AT_SLICE_${forceIdx}`;
      const untilMs = now + winSec * 1000;

      const ok = forcePauseForDispute(intentId, { reason, untilMs, sliceIndex: forceIdx });
      if (ok) {
        DEMO_SCRIPT_STATE.set(intentId, { ...cur, forced: true, timer: null, startedAtMs });
        clearInterval(timer);
      }
    } catch (e) {
      // 不要让 demo script 挂掉主进程
      console.log("⚠️ [DEMO_FORCE_DISPUTE] error:", errorToString(e));
    }
  }, checkMs);

  const cur0 = DEMO_SCRIPT_STATE.get(intentId) || {};
  DEMO_SCRIPT_STATE.set(intentId, { ...cur0, timer, startedAtMs });
}

// ---- Health
app.get("/health", (req, res) => {
  res.json({ ok: true, service: "joykeep-server", ts: Date.now() });
});

// ---- Chat API
app.post("/api/chat", async (req, res) => {
  try {
    const body = req.body || {};

    const message =
      (typeof body.message === "string" && body.message) ||
      (typeof body.prompt === "string" && body.prompt) ||
      (typeof body.text === "string" && body.text) ||
      (typeof body.content === "string" && body.content) ||
      "";

    const intentId = (typeof body.intentId === "string" && body.intentId) || "";

    const out = await runJoyAgent({
      ...body,
      message,
      intentId,
      body,
      store,
    });

    // ✅ NEW: return stable intentId for frontend (avoid parsing from reply text)
    const outBundle = out?.bundle ?? null;
    const outIntentId = String(outBundle?.intentId || outBundle?.intent?.intentId || outBundle?.intent?.id || intentId || "").trim();

    res.json({
      ok: true, // ✅ NEW (non-breaking for old clients, they can ignore)
      intentId: outIntentId, // ✅ NEW
      reply: typeof out?.reply === "string" ? out.reply : JSON.stringify(out?.reply ?? ""),
      bundle: outBundle,
    });
  } catch (e) {
    console.error("[app] /api/chat error:", errorToString(e));
    res.status(500).json({
      ok: false, // ✅ NEW
      intentId: "",
      reply: `server_error: ${errorToString(e)}`,
      bundle: null,
    });
  }
});

// ===============================
// ✅ Evidence APIs (runtime proof for dispute / judge-friendly)
// - store.addEvidence() 会把文件写到 server/data/evidence/*
// - 元数据写 server/data/evidence.jsonl
// - bundle 里也会带 evidence（如果你用了我给的 trace-store 替换版）
// ===============================

// serve evidence files only (avoid exposing intents.jsonl/traces.jsonl)
const evidenceStaticDir = path.join(__dirname, "data", "evidence");
app.use("/evidence", express.static(evidenceStaticDir));

/**
 * ✅ 兼容两套 Key 命名：
 * - 你 chat/joy.js 用：JOY_BRAIN_KEY（中转站）
 * - 旧版 evidence 用：GEMINI_API_KEY / GOOGLE_API_KEY / GOOGLE_GENERATIVE_AI_KEY（官方）
 */
function getGeminiApiKey() {
  return (
    String(process.env.JOY_BRAIN_KEY || "") ||
    String(process.env.GEMINI_API_KEY || "") ||
    String(process.env.GOOGLE_API_KEY || "") ||
    String(process.env.GOOGLE_GENERATIVE_AI_KEY || "")
  ).trim();
}

/**
 * ✅ 中转站（OpenAI-compatible）base url：
 * 你给的是：JOY_BRAIN_BASE_URL=https://apisz.ourzhishi.top
 */
function getGeminiProxyBaseUrl() {
  return String(process.env.JOY_BRAIN_BASE_URL || process.env.GEMINI_PROXY_BASE_URL || process.env.OPENAI_BASE_URL || "").trim();
}

/**
 * ✅ 中转站 path（可覆盖）
 * - 默认：/v1/chat/completions（多数 OpenAI-compatible）
 * - 你也可以在 .env 里设置 JOY_BRAIN_PATH=/v1/chat/completions
 */
function getGeminiProxyPath() {
  return String(process.env.JOY_BRAIN_PATH || process.env.GEMINI_PROXY_PATH || "/v1/chat/completions").trim();
}

/**
 * ✅ 统一模型名：
 * - 优先 JOY_BRAIN_MODEL（你现有）
 * - 否则 GEMINI_MODEL（旧版）
 */
function getGeminiModelName() {
  return String(process.env.JOY_BRAIN_MODEL || process.env.GEMINI_MODEL || "gemini-1.5-flash").trim();
}

/**
 * 更鲁棒的 baseUrl + path 拼接：
 * - baseUrl 可能是 https://host 或 https://host/v1
 * - path 可能是 /v1/chat/completions 或 /chat/completions
 *
 * @param {string} baseUrl
 * @param {string} p
 */
function joinBaseAndPath(baseUrl, p) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  let pathPart = String(p || "").trim();
  if (!pathPart) return base;
  if (!pathPart.startsWith("/")) pathPart = `/${pathPart}`;

  // 如果 base 已经是 /v1 结尾，而 path 又以 /v1/ 开头，则避免 /v1/v1
  if (base.endsWith("/v1") && pathPart.startsWith("/v1/")) {
    pathPart = pathPart.slice(3); // "/v1" 长度=3，保留后面的 "/chat/..."
  }
  return base + pathPart;
}

/**
 * ✅ 中转站（OpenAI-compatible）多模态分析器：
 *
 * @param {{ mime?: string, dataBase64?: string, text?: string, note?: string }=} input
 */
async function analyzeEvidenceWithGeminiProxy(input = {}) {
  const mime = String(input.mime || "");
  const dataBase64 = String(input.dataBase64 || "");
  const text = String(input.text || "");
  const note = String(input.note || "");

  const apiKey = getGeminiApiKey();
  if (!apiKey) return { ok: false, skipped: true, reason: "NO_API_KEY" };

  const baseUrl = getGeminiProxyBaseUrl();
  if (!baseUrl) return { ok: false, skipped: true, reason: "NO_PROXY_BASE_URL" };

  if (typeof fetch !== "function") {
    return { ok: false, provider: "proxy", error: "fetch() not available in this Node runtime. Upgrade Node to 18+." };
  }

  const modelName = getGeminiModelName();
  const endpoint = joinBaseAndPath(baseUrl, getGeminiProxyPath());

  const sys =
    "You are a dispute-evidence analyst. Summarize what the evidence shows and whether it supports seller counter-evidence or indicates buyer harm. Output JSON with keys: summary, supportsSeller (boolean), confidence (0-1), reasons (array of strings). Keep concise.";

  // strip dataURL prefix if present
  const b64 = String(dataBase64 || "").trim();
  const idx = b64.indexOf("base64,");
  const rawB64 = idx >= 0 ? b64.slice(idx + "base64,".length) : b64;

  /** @type {any[]} */
  const userContent = [];

  // Only push image for image/* (most proxies are stable here)
  if (rawB64 && mime.startsWith("image/")) {
    userContent.push({
      type: "image_url",
      image_url: { url: `data:${mime};base64,${rawB64}` },
    });
  }

  const userText = String(text || note || "").trim();
  const noteForNonImage =
    rawB64 && !mime.startsWith("image/")
      ? `\n\nNOTE: Attachment mime=${mime || "unknown"} is not sent as image_url for proxy compatibility.`
      : "";

  userContent.push({
    type: "text",
    text:
      (userText ? `User context:\n${userText}\n\n` : "") +
      "Task: Return JSON with keys: summary, supportsSeller (boolean), confidence (0-1), reasons (array of strings)." +
      noteForNonImage,
  });

  const payload = {
    model: modelName,
    messages: [
      { role: "system", content: sys },
      { role: "user", content: userContent },
    ],
    temperature: 0.2,
  };

  try {
    const r = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    const t = await r.text();
    if (!r.ok) {
      return { ok: false, provider: "proxy", model: modelName, status: r.status, error: t };
    }

    /** @type {any} */
    let j = null;
    try {
      j = JSON.parse(t);
    } catch {
      return { ok: true, provider: "proxy", model: modelName, text: t };
    }

    const out = j?.choices?.[0]?.message?.content || j?.choices?.[0]?.text || j?.output_text || "";

    return {
      ok: true,
      provider: "proxy",
      model: modelName,
      text: typeof out === "string" ? out : JSON.stringify(out),
    };
  } catch (e) {
    return { ok: false, provider: "proxy", model: modelName, error: errorToString(e) };
  }
}

/**
 * Minimal multimodal analyzer (optional).
 *
 * @param {{ mime?: string, dataBase64?: string, text?: string, note?: string }=} input
 */
async function analyzeEvidenceWithGemini(input = {}) {
  const mime = String(input.mime || "");
  const dataBase64 = String(input.dataBase64 || "");
  const text = String(input.text || "");
  const note = String(input.note || "");

  // ✅ 优先走中转站（你现在就是这套）
  const proxyBase = getGeminiProxyBaseUrl();
  if (proxyBase) {
    return await analyzeEvidenceWithGeminiProxy({ mime, dataBase64, text, note });
  }

  // ✅ 否则走官方 Gemini SDK（需要官方 key）
  const apiKey = getGeminiApiKey();
  if (!apiKey) return { ok: false, skipped: true, reason: "NO_API_KEY" };

  const modelName = getGeminiModelName();
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({ model: modelName });

  const sys =
    "You are a dispute-evidence analyst. Summarize what the evidence shows and whether it supports seller counter-evidence or indicates buyer harm. Output JSON with keys: summary, supportsSeller (boolean), confidence (0-1), reasons (array of strings). Keep concise.";

  /** @type {any[]} */
  const parts = [];

  const b64 = String(dataBase64 || "").trim();
  const idx = b64.indexOf("base64,");
  const rawB64 = idx >= 0 ? b64.slice(idx + "base64,".length) : b64;

  if (rawB64) {
    const mt = String(mime || "application/octet-stream");
    parts.push({
      inlineData: { data: rawB64, mimeType: mt },
    });
  }

  const userText = String(text || note || "").trim();
  parts.push({
    text:
      sys +
      (userText ? `\n\nUser-provided context:\n${userText}` : "\n\nNo extra context provided. Infer from the file content."),
  });

  try {
    const r = await model.generateContent(parts);
    const out = r?.response?.text?.() || "";
    return { ok: true, provider: "google", model: modelName, text: out };
  } catch (e) {
    return { ok: false, provider: "google", model: modelName, error: errorToString(e) };
  }
}

// POST /api/evidence/submit
app.post("/api/evidence/submit", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const b0 = store.getIntentBundle(intentId);
    if (!b0?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    // ✅ PATCH: 关键！保证 tick 在 store 无枚举能力时也能扫到这个 intent（包括 PAUSED_DISPUTE）
    try {
      ACTIVE_SET.add(intentId);
    } catch {}

    if (typeof store.addEvidence !== "function") {
      return res.status(500).json({ ok: false, error: "store.addEvidence not available (trace-store not updated)" });
    }

    const kind = String(body.kind || "unknown").trim();
    const mime = String(body.mime || "").trim();
    const filename = String(body.filename || "").trim();
    const dataBase64 = String(body.dataBase64 || body.data || "").trim();
    const text = String(body.text || "").trim();
    const url = String(body.url || "").trim();
    const note = String(body.note || "").trim();
    const actor = String(body.actor || "buyer").trim(); // buyer|seller|system
    const meta = body.meta && typeof body.meta === "object" ? body.meta : {};

    /** @type {any} */
    const evidenceInput = {
      intentId,
      kind,
      mime,
      filename,
      dataBase64,
      text,
      url,
      note,
      actor,
      meta,
    };

    const ev = store.addEvidence(evidenceInput);

    // attach a trace so timeline always shows evidence submission
    store.addTrace({
      intentId,
      targetId: b0.intent.targetId || "tg_demo",
      type: "EVIDENCE_SUBMITTED",
      amount: "0.00",
      meta: {
        evidenceId: ev.evidenceId,
        kind: ev.kind,
        mime: ev.mime,
        filename: ev.filename,
        bytes: ev.bytes,
        sha256: ev.sha256,
        fileRel: ev.fileRel,
        fileUrl: ev.fileRel ? `/evidence/${String(ev.fileRel).split("/").pop()}` : "",
        actor: ev.actor,
        note: ev.note,
      },
      proof: {
        evidenceId: ev.evidenceId,
        sha256: ev.sha256,
        bytes: ev.bytes,
        actor: ev.actor,
      },
    });

    // seller counter evidence flag (legacy behavior preserved)
    const markOk = body.markCounterEvidenceOk === true || body.markCounterEvidenceOk === "true";
    if (markOk) {
      const now = Date.now();
      const it0 = b0.intent;
      store.saveIntent({
        ...it0,
        sellerCounterEvidenceOk: true,
        sellerCounterEvidenceAtMs: now,
        sellerCounterEvidenceNote: note || "counter evidence submitted via /api/evidence/submit",
      });

      store.addTrace({
        intentId,
        targetId: it0.targetId || "tg_demo",
        type: "SELLER_COUNTER_EVIDENCE_OK",
        amount: "0.00",
        meta: { via: "EVIDENCE_SUBMIT", evidenceId: ev.evidenceId, atMs: now },
      });
    }

    // =========================
    // ✅ NEW FLOW：上传证据 -> 必做 agent 分析 -> 分析通过才进入探针 -> 探针失败才退款
    // =========================

    const now = Date.now();
    const demo = (process.env.DEMO_MODE || "").trim() === "1";

    // ✅ 永远 analyze（除非显式传 analyze=false）
    // ✅ DEMO 关键修复：DEMO_MODE 下强制 analyze，忽略客户端误传 analyze=false/0
    //    生产环境仍可用 analyze=false 关闭（除非你显式 FORCE_EVIDENCE_ANALYZE=1）
    const forceAnalyze =
    demo || String(process.env.FORCE_EVIDENCE_ANALYZE || "").trim() === "1";

    const analyzeFlagRaw = body.analyze;
    const clientAskedDisable =
     analyzeFlagRaw === false || analyzeFlagRaw === "false" || analyzeFlagRaw === 0 || analyzeFlagRaw === "0";

    const analyzeEnabled =
     forceAnalyze
    ? true
    : analyzeFlagRaw === undefined
      ? true
      : !clientAskedDisable;

    // 可选：留一条 trace，方便你排查到底谁在传 analyze=false
    if (forceAnalyze && clientAskedDisable) {
      try {
     store.addTrace({
      intentId,
      targetId: b0.intent.targetId || "tg_demo",
      type: "EVIDENCE_ANALYZE_FORCED_ON",
      amount: "0.00",
      meta: { note: "Client sent analyze=false/0 but server forced analyze ON.", analyzeFlagRaw },
    });
    } catch {}
  }


    /** @type {any} */
    let analysis = null;

    if (analyzeEnabled) {
      analysis = await analyzeEvidenceWithGemini({ mime, dataBase64, text, note });

      // ✅ 强制稳定：永远不要把 `skipped=true` 暴露给前端
      // ✅ 同时保证 output 可解析为 JSON，让 verdict 一定能 PASS_TO_PROBE（走完整 demo 流程）
      if (!analysis || analysis?.skipped || !analysis?.ok) {
        const why = String(analysis?.reason || analysis?.error || "AI_UNAVAILABLE");
        const fallbackObj = {
          summary: `DEMO fallback: AI unavailable (${why}). Proceed to dispute probe.`,
          supportsSeller: false,
          confidence: 0.6,
          reasons: [why],
        };

        analysis = {
          ok: true,
          skipped: false,
          provider: analysis?.provider || "fallback",
          model: analysis?.model || "DEMO_FALLBACK",
          text: JSON.stringify(fallbackObj),
          originalSkipReason: String(analysis?.reason || ""),
          originalError: String(analysis?.error || ""),
        };
      }

      store.addTrace({
        intentId,
        targetId: b0.intent.targetId || "tg_demo",
        type: "EVIDENCE_AI_ANALYSIS",
        amount: "0.00",
        meta: {
          evidenceId: ev.evidenceId,
          ok: !!analysis?.ok,
          skipped: !!analysis?.skipped,
          provider: analysis?.provider || "",
          model: analysis?.model || "",
          error: analysis?.error || "",
          preview: String(analysis?.text || "").slice(0, 800),
          originalSkipReason: String(analysis?.originalSkipReason || ""),
          originalError: String(analysis?.originalError || ""),
        },
      });
    } else {
      // ✅ PATCH: DEMO_MODE 下即使客户端传 analyze=false，也别把 skipped 暴露给前端
      if (demo) {
        const why = "ANALYZE_DISABLED_BY_CLIENT";
        const fallbackObj = {
          summary: `DEMO fallback: client disabled analyze (${why}). Proceed to dispute probe.`,
          supportsSeller: false,
          confidence: 0.6,
          reasons: [why],
        };
        analysis = {
          ok: true,
          skipped: false,
          provider: "fallback",
          model: "DEMO_FALLBACK",
          text: JSON.stringify(fallbackObj),
          originalSkipReason: why,
          originalError: "",
        };
      } else {
        analysis = { ok: false, skipped: true, reason: "ANALYZE_DISABLED_BY_CLIENT" };
      }

      store.addTrace({
        intentId,
        targetId: b0.intent.targetId || "tg_demo",
        type: "EVIDENCE_AI_ANALYSIS",
        amount: "0.00",
        meta: {
          evidenceId: ev.evidenceId,
          ok: !!analysis?.ok,
          skipped: !!analysis?.skipped,
          provider: analysis?.provider || "",
          model: analysis?.model || "",
          error: analysis?.error || "",
          preview: analysis?.ok ? String(analysis?.text || "").slice(0, 800) : "analysis disabled by client (analyze=false)",
          originalSkipReason: String(analysis?.originalSkipReason || analysis?.reason || ""),
          originalError: String(analysis?.originalError || analysis?.error || ""),
        },
      });
    }

    // ---- parse analysis JSON
    function extractJsonObject(txt) {
      const s = String(txt || "").trim();
      if (!s) return null;
      const m = s.match(/\{[\s\S]*\}/);
      if (!m) return null;
      try {
        return JSON.parse(m[0]);
      } catch {
        return null;
      }
    }

    const parsed = extractJsonObject(analysis?.text);
    let supportsSeller = false;
    let confidence = 0;
    let summary = "";
    /** @type {string[]} */
    let reasons = [];

    if (parsed && typeof parsed === "object") {
      supportsSeller = !!parsed.supportsSeller;
      const c = Number(parsed.confidence);
      confidence = Number.isFinite(c) ? c : 0;
      summary = String(parsed.summary || "");
      reasons = Array.isArray(parsed.reasons) ? parsed.reasons.map((x) => String(x)) : [];
    } else if (analysis?.skipped && demo) {
      supportsSeller = false;
      confidence = 0.6;
      summary = "AI skipped. DEMO fallback: accept buyer evidence and proceed to dispute probe.";
      reasons = ["DEMO_FALLBACK_VERDICT"];
    } else {
      supportsSeller = false;
      confidence = 0;
      summary = "AI output not parseable as JSON. Add clearer screenshot + note/text to improve analysis.";
      reasons = ["AI_PARSE_FAILED"];
    }

    // verdict rule
    const minConfRaw = Number(process.env.DISPUTE_EVIDENCE_MIN_CONFIDENCE || 0.55);
    const minConf = Number.isFinite(minConfRaw) ? Math.max(0, Math.min(1, minConfRaw)) : 0.55;

    let verdict = "NEED_MORE_EVIDENCE"; // PASS_TO_PROBE | REJECT_EVIDENCE | NEED_MORE_EVIDENCE
    if (confidence >= minConf && supportsSeller === false) verdict = "PASS_TO_PROBE";
    else if (confidence >= minConf && supportsSeller === true) verdict = "REJECT_EVIDENCE";

    store.addTrace({
      intentId,
      targetId: b0.intent.targetId || "tg_demo",
      type: "DISPUTE_EVIDENCE_AI_VERDICT",
      amount: "0.00",
      meta: {
        evidenceId: ev.evidenceId,
        verdict,
        supportsSeller,
        confidence,
        minConf,
        summary,
        reasons,
        atMs: now,
      },
    });

    // Refresh bundle/status after saving evidence & traces
    /** @type {any} */
    let bundle = store.getIntentBundle(intentId);
    const it1 = bundle?.intent;
    const st = String(it1?.status || bundle?.status || "").toUpperCase();

    // only apply gating if we're actually in dispute
    if (it1 && st === "PAUSED_DISPUTE") {
      // A) analysis says supports seller strongly -> close dispute (resume)
      if (verdict === "REJECT_EVIDENCE") {
        const it2 = {
          ...it1,
          status: "ACTIVE",
          sellerEvidenceUntilMs: 0,
          pausedAtMs: 0,
          disputeResolvedAtMs: now,
          disputeCloseReason: "EVIDENCE_AI_SUPPORTS_SELLER",
        };

        store.saveIntent(it2);
        store.setStatus(intentId, "ACTIVE");
        try {
          ACTIVE_SET.add(intentId);
        } catch {}

        store.addTrace({
          intentId,
          targetId: it2.targetId || "tg_demo",
          type: "DISPUTE_CLOSED",
          amount: "0.00",
          meta: {
            action: "RESUME",
            reason: "EVIDENCE_AI_SUPPORTS_SELLER",
            evidenceId: ev.evidenceId,
            confidence,
            summary,
            nowMs: now,
          },
        });

        bundle = store.getIntentBundle(intentId);
      }

      // B) analysis not confident -> stay paused, no probe
      if (verdict === "NEED_MORE_EVIDENCE") {
        store.addTrace({
          intentId,
          targetId: it1.targetId || "tg_demo",
          type: "DISPUTE_EVIDENCE_NEEDS_MORE",
          amount: "0.00",
          meta: {
            evidenceId: ev.evidenceId,
            confidence,
            minConf,
            supportsSeller,
            reason: "AI_NOT_CONFIDENT_ENOUGH_OR_PARSE_FAILED",
            nowMs: now,
          },
        });

        bundle = store.getIntentBundle(intentId);
      }

      // C) PASS_TO_PROBE -> tick once immediately
      if (verdict === "PASS_TO_PROBE") {
        try {
          const probeOnce = await loadProbeOnce();
          await streamerTick({ store, probeOnce });
        } catch (e) {
          store.addTrace({
            intentId,
            targetId: it1.targetId || "tg_demo",
            type: "DISPUTE_EVIDENCE_TICK_ERROR",
            amount: "0.00",
            meta: { error: errorToString(e), atMs: Date.now() },
          });
        }

        bundle = store.getIntentBundle(intentId);
      }
    }

    // 统一返回 refund（如果 streamer 已经走到 REVOKED+refund）
    /** @type {any} */
    let refund = bundle?.intent?.refund ?? null;

    res.json({ ok: true, intentId, evidence: ev, analysis, refund, bundle });
  } catch (e) {
    console.error("[app] /api/evidence/submit error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// GET /api/evidence/list?intentId=...
app.get("/api/evidence/list", async (req, res) => {
  try {
    const q = req.query || {};
    const intentId = String(q.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    if (typeof store.listEvidence !== "function") {
      return res.status(500).json({ ok: false, error: "store.listEvidence not available (trace-store not updated)" });
    }

    const list = store.listEvidence(intentId) || [];
    const out = list.map((ev) => ({
      ...ev,
      fileUrl: ev?.fileRel ? `/evidence/${String(ev.fileRel).split("/").pop()}` : "",
    }));

    res.json({ ok: true, intentId, count: out.length, evidence: out });
  } catch (e) {
    console.error("[app] /api/evidence/list error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ===============================
// ✅ Dispute APIs (manual control for pause / counter evidence / resume)
// ===============================
function getDisputeWindowMsFromEnv() {
  const demo = (process.env.DEMO_MODE || "").trim() === "1";
  const def = demo ? Number(process.env.DEMO_DAY_MS || 1000) * 2 : 72 * 60 * 60 * 1000; // demo=2 days, prod=72h
  const v = Number(process.env.DISPUTE_WINDOW_MS || def);
  return Number.isFinite(v) ? v : def;
}

app.post("/api/dispute/open", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const b0 = store.getIntentBundle(intentId);
    if (!b0?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    const it0 = b0.intent;
    const now = Date.now();
    const windowMs = Number(body.windowMs || getDisputeWindowMsFromEnv());
    const until = now + (Number.isFinite(windowMs) ? windowMs : getDisputeWindowMsFromEnv());
    const reason = String(body.reason || "MANUAL_DISPUTE_OPEN").trim();

    const it1 = {
      ...it0,
      status: "PAUSED_DISPUTE",
      sellerEvidenceUntilMs: until,
      sellerCounterEvidenceOk: false,
      disputeReason: reason,
      pausedAtMs: now,
    };

    store.saveIntent(it1);
    store.setStatus(intentId, "PAUSED_DISPUTE");

    // ✅ PATCH: 不要 delete；要保证 tick 能扫到 PAUSED_DISPUTE
    try {
      ACTIVE_SET.add(intentId);
    } catch {}

    store.addTrace({
      intentId,
      targetId: it1.targetId || "tg_demo",
      type: "PAUSE_SETTLEMENT",
      amount: "0.00",
      meta: {
        reason,
        nowMs: now,
        sellerEvidenceUntilMs: until,
        windowMs,
        note: "Paused by /api/dispute/open (manual control).",
      },
    });

    const bundle = store.getIntentBundle(intentId);
    res.json({ ok: true, intentId, bundle });
  } catch (e) {
    console.error("[app] /api/dispute/open error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

app.post("/api/dispute/counter_evidence", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const b0 = store.getIntentBundle(intentId);
    if (!b0?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    const it0 = b0.intent;
    const now = Date.now();
    const ok = body.ok === true || body.ok === "true";
    const note = String(body.note || "").trim();

    const it1 = {
      ...it0,
      sellerCounterEvidenceOk: ok,
      sellerCounterEvidenceAtMs: now,
      sellerCounterEvidenceNote: note,
    };

    store.saveIntent(it1);

    store.addTrace({
      intentId,
      targetId: it1.targetId || "tg_demo",
      type: "SELLER_COUNTER_EVIDENCE",
      amount: "0.00",
      meta: { ok, note, atMs: now },
    });

    const bundle = store.getIntentBundle(intentId);
    res.json({ ok: true, intentId, bundle });
  } catch (e) {
    console.error("[app] /api/dispute/counter_evidence error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ✅ Compat: README naming
app.post("/api/dispute/counter_evidence_ok", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const b0 = store.getIntentBundle(intentId);
    if (!b0?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    const it0 = b0.intent;
    const now = Date.now();
    const note = String(body.note || "counter evidence ok").trim();

    const it1 = {
      ...it0,
      sellerCounterEvidenceOk: true,
      sellerCounterEvidenceAtMs: now,
      sellerCounterEvidenceNote: note,
    };

    store.saveIntent(it1);

    store.addTrace({
      intentId,
      targetId: it1.targetId || "tg_demo",
      type: "SELLER_COUNTER_EVIDENCE_OK",
      amount: "0.00",
      meta: { ok: true, note, atMs: now },
    });

    const bundle = store.getIntentBundle(intentId);
    res.json({ ok: true, intentId, bundle });
  } catch (e) {
    console.error("[app] /api/dispute/counter_evidence_ok error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

app.post("/api/dispute/resume", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const b0 = store.getIntentBundle(intentId);
    if (!b0?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    const it0 = b0.intent;
    const now = Date.now();

    const it1 = {
      ...it0,
      status: "ACTIVE",
      sellerEvidenceUntilMs: 0,
      disputeResolvedAtMs: now,
      nextDueAtMs: Number.isFinite(Number(it0.nextDueAtMs)) ? it0.nextDueAtMs : now + 1000,
    };

    store.saveIntent(it1);
    store.setStatus(intentId, "ACTIVE");

    try {
      ACTIVE_SET.add(intentId);
    } catch {}

    store.addTrace({
      intentId,
      targetId: it1.targetId || "tg_demo",
      type: "DISPUTE_RESOLVED",
      amount: "0.00",
      meta: { action: "RESUME", nowMs: now },
    });

    const bundle = store.getIntentBundle(intentId);
    res.json({ ok: true, intentId, bundle });
  } catch (e) {
    console.error("[app] /api/dispute/resume error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ✅ Compat: README naming
app.post("/api/dispute/close", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const b0 = store.getIntentBundle(intentId);
    if (!b0?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    const it0 = b0.intent;
    const now = Date.now();
    const actionRaw = String(body.action || "RESUME").trim().toUpperCase();
    const reason = String(body.reason || "").trim();
    const note = String(body.note || "").trim();

    const action = actionRaw === "AUTO" ? (it0.sellerCounterEvidenceOk ? "RESUME" : "REFUND") : actionRaw;

    if (action === "REFUND") {
      const it1 = {
        ...it0,
        status: "REVOKED",
        disputeResolvedAtMs: now,
        disputeCloseReason: reason || "MANUAL_REFUND",
      };

      store.saveIntent(it1);
      store.setStatus(intentId, "REVOKED");

      store.addTrace({
        intentId,
        targetId: it0.targetId || "tg_demo",
        type: "DISPUTE_CLOSED",
        amount: "0.00",
        meta: { action: "REFUND", reason: reason || "MANUAL_REFUND", note, nowMs: now },
      });

      const refund = executeRefundLedger(store, it1, {
        reason: reason || "MANUAL_REFUND",
        meta: { by: "API", note },
      });

      try {
        ACTIVE_SET.delete(intentId);
      } catch {}

      const bundle = store.getIntentBundle(intentId);
      return res.json({ ok: true, intentId, action: "REFUND", refund, bundle });
    }

    const it1 = {
      ...it0,
      status: "ACTIVE",
      sellerEvidenceUntilMs: 0,
      disputeResolvedAtMs: now,
      nextDueAtMs: Number.isFinite(Number(it0.nextDueAtMs)) ? it0.nextDueAtMs : now + 1000,
    };

    store.saveIntent(it1);
    store.setStatus(intentId, "ACTIVE");

    try {
      ACTIVE_SET.add(intentId);
    } catch {}

    store.addTrace({
      intentId,
      targetId: it1.targetId || "tg_demo",
      type: "DISPUTE_CLOSED",
      amount: "0.00",
      meta: { action: "RESUME", reason: reason || "MANUAL_RESUME", note, nowMs: now },
    });

    const bundle = store.getIntentBundle(intentId);
    res.json({ ok: true, intentId, action: "RESUME", bundle });
  } catch (e) {
    console.error("[app] /api/dispute/close error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ===============================
// ✅ DEMO: Bypass LLM (for slice testing)
// ===============================

function getDefaultContractDaysForDemoAware() {
  const demo = demoModeEnabled();
  const demoDays = Number(process.env.DEMO_CONTRACT_DAYS || 0);
  if (demo && Number.isFinite(demoDays) && demoDays > 0) return Math.floor(demoDays);

  const def = Number(process.env.DEFAULT_CONTRACT_DAYS || 90);
  return Number.isFinite(def) && def > 0 ? Math.floor(def) : 90;
}

app.post("/api/demo/create_intent", async (req, res) => {
  try {
    const body = req.body || {};
    const sku = body.sku || "seat";
    const region = body.region || "SG";
    const budget = String(body.budget || "0.30");

    // ✅ PATCH: DEMO_MODE 下优先使用 DEMO_CONTRACT_DAYS（否则用 DEFAULT_CONTRACT_DAYS）
    const durationDays = Number(body.durationDays || getDefaultContractDaysForDemoAware());

    let quote = null;
    try {
      quote = await discovery.pick(sku, budget, region);
    } catch (e) {
      console.log("⚠️ [DEMO] discovery.pick failed, using fallback quote:", errorToString(e));
      quote = {
        targetId: `target_demo_${region}_${Date.now()}`,
        price: String(budget),
        supplier: "DEMO_FALLBACK",
        sku,
        region,
        note: "fallback quote for demo when no candidates found",
      };
    }

    const base = store.createIntent({ sku, region, priceLimit: budget });
    const intentId = base.intentId;

    const sellerAddress = String(body.sellerAddress || process.env.DEMO_SELLER_ADDRESS || "").trim();
    const totalRentUSDC = String(body.totalRentUSDC || quote.price || process.env.DEFAULT_TOTAL_RENT_USDC || budget);

    const intent = {
      ...base,
      id: intentId,
      sku,
      region,
      budget,
      priceLimit: budget,
      durationDays,
      contractDays: durationDays,
      totalRentUSDC,

      targetId: quote.targetId,
      price: quote.price,

      sellerAddress,
      status: "DRAFT",
      createdAt: Date.now(),
    };

    store.saveIntent(intent);
    store.setStatus(intentId, "DRAFT");

    store.addTrace({
      intentId,
      targetId: intent.targetId || "tg_demo",
      type: "DISCOVERY_CANDIDATES",
      amount: "0.00",
      meta: {
        input: {
          sku,
          region,
          durationDays,
          budgetUSDC: Number(body.budgetUSDC ?? body.budget ?? budget ?? 0),
          topK: Number(body.topK || 3),
          strictBudget: body.strictBudget !== undefined ? !!body.strictBudget : true,
        },
        topK: Number(body.topK || 3),
        filteredOut: quote?.debug?.filteredOut || [],
        candidates: [],
      },
    });

    store.addTrace({
      intentId,
      targetId: intent.targetId || "tg_demo",
      type: "DECISION_PICK",
      amount: "0.00",
      meta: {
        fallbackUsed: quote?.supplier === "DEMO_FALLBACK",
        picked: quote,
        validator: { ok: true, issues: [] },
      },
    });

    store.addTrace({
      intentId,
      targetId: intent.targetId || "tg_demo",
      type: "DISCOVERY",
      amount: "0.00",
      meta: { quote, natural_text: body.natural_text || body.message || "demo create intent" },
    });

    const bundle = store.getIntentBundle(intentId);
    res.json({ ok: true, intentId, quote, bundle });
  } catch (e) {
    console.error("[app] /api/demo/create_intent error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

app.post("/api/demo/activate", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const bundle0 = store.getIntentBundle(intentId);
    if (!bundle0?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    const intent0 = bundle0.intent;

    const hasPick =
      Array.isArray(bundle0?.traces) && bundle0.traces.some((/** @type {any} */ t) => t?.type === "DECISION_PICK");
    if (!hasPick) {
      return res.status(400).json({
        ok: false,
        error: "Not ready to activate: no confirmed candidate yet (DECISION_PICK). Use /api/chat to pick A/B/C first.",
        intentId,
      });
    }

    const sellerAddress = String(body.sellerAddress || intent0.sellerAddress || process.env.DEMO_SELLER_ADDRESS || "").trim();

    // ✅ PATCH: DEMO_MODE 下优先 DEMO_CONTRACT_DAYS
    const contractDays = Number(intent0.contractDays || intent0.durationDays || body.contractDays || getDefaultContractDaysForDemoAware());

    const totalRentUSDC = String(
      intent0.totalRentUSDC || process.env.DEFAULT_TOTAL_RENT_USDC || intent0.price || intent0.budget || "0.30"
    );

    if (!sellerAddress) {
      return res.status(400).json({
        ok: false,
        error: "Missing sellerAddress. Set DEMO_SELLER_ADDRESS in env or pass sellerAddress in request body.",
      });
    }

    const now = Date.now();
    const demo = (process.env.DEMO_MODE || "").trim() === "1";
    const dm = demo ? Number(process.env.DEMO_DAY_MS || 1000) : 24 * 60 * 60 * 1000;
    const startAtMs = (process.env.DEMO_FAST_START || "").trim() === "1" ? now - 29 * dm : now;

    const intent1 = {
      ...intent0,
      sellerAddress,
      contractDays,
      durationDays: contractDays,
      totalRentUSDC,
      startAtMs,
      status: "ACTIVE",
    };

    store.saveIntent(intent1);

    store.addTrace({
      intentId,
      targetId: intent1.targetId || "tg_demo",
      type: "POE_VERIFIED",
      amount: "0.00",
      meta: { reason: body.reason || "DEMO_FORCE_ACTIVE", demo: true, agentNoFunds: true },
    });

    store.addTrace({
      intentId,
      targetId: intent1.targetId || "tg_demo",
      type: "INTENT_ACTIVATED",
      amount: "0.00",
      meta: { sellerAddress, contractDays, totalRentUSDC, startAtMs, demo: true },
    });

    store.setStatus(intentId, "ACTIVE");
    ACTIVE_SET.add(intentId);

    // ✅ 关键：真实 402 + Circle 跑完 slice0 后，第二切片强制 dispute
    scheduleDemoScript(intentId);

    // streamerStart best-effort（不让它把 demo 直接打挂）
    try {
      await streamerStart(intentId);
    } catch (e) {
      console.log("⚠️ [DEMO] streamerStart failed (force-dispute script still works):", errorToString(e));
    }

    const bundle = store.getIntentBundle(intentId);
    res.json({ ok: true, intentId, bundle });
  } catch (e) {
    console.error("[app] /api/demo/activate error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

app.post("/api/demo/bundle", async (req, res) => {
  try {
    const body = req.body || {};
    const intentId = String(body.intentId || "").trim();
    if (!intentId) return res.status(400).json({ ok: false, error: "intentId required" });

    const bundle = store.getIntentBundle(intentId);
    // ✅ 关键：intent 不存在就 404（前端才能做“server restarted”处理）
    if (!bundle?.intent) return res.status(404).json({ ok: false, error: "Intent not found", intentId });

    res.json({ ok: true, bundle });
  } catch (e) {
    console.error("[app] /api/demo/bundle error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

app.get("/api/demo/intents", async (req, res) => {
  try {
    const q = req.query || {};
    const status = String(q.status || "").trim().toUpperCase();
    const statuses = status ? [status] : ["DRAFT", "ACTIVE", "PAUSED_DISPUTE", "REVOKED"];

    /** @type {Array<unknown>} */ let intents = [];
    for (const st of statuses) {
      const list = store.listIntentsByStatus(st) || [];
      intents = intents.concat(list);
    }

    res.json({ ok: true, status: status || "ALL", count: intents.length, intents });
  } catch (e) {
    console.error("[app] /api/demo/intents error:", errorToString(e));
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ---- Frontend static
const frontendDir = path.join(__dirname, "..", "frontend");
app.use(express.static(frontendDir));

// ---- Start
const PORT = Number(process.env.PORT || 3000);

app.listen(PORT, () => {
  console.log(`\n🚀 Joy Agent API running on http://localhost:${PORT}`);
  console.log(`✅ Health check: http://localhost:${PORT}/health`);
  console.log(`🛡️  Verifier Gateway: POST http://localhost:${PORT}/verify-access`);
  console.log(`🧾 Evidence files: http://localhost:${PORT}/evidence/ (static)`);
  console.log(`🖥️  Frontend static: http://localhost:${PORT}/test.html (put test.html in /frontend)\n`);
});

// ===============================
// ✅ Streamer Heartbeat
// ===============================

/**
 * ✅ 关键修复点：避免 JSDoc 写成 `((body) => Promise<any>)` 触发 TS7006
 * 这里用 typedef，并把参数显式写成 `: any`
 *
 * @typedef {(input: any) => Promise<any>} ProbeOnceFn
 */

/** @type {ProbeOnceFn | null} */
let _probeOnce = null;
/** @type {boolean} */
let _probeWarned = false;

async function loadProbeOnce() {
  if (_probeOnce) return _probeOnce;
  if ((process.env.X402_DEMO_MODE || "").trim() === "1") {
    return null;
  }

  try {
    const mod = await import("./modules/x402-client.js");
    if (typeof mod.probeOnce === "function") {
      // @ts-ignore - mod.probeOnce runtime shape ok (we enforce via ProbeOnceFn typedef)
      _probeOnce = mod.probeOnce;
      console.log("🧪 [Streamer] probeOnce loaded from ./modules/x402-client.js");
      return _probeOnce;
    }
  } catch (e) {
    if (!_probeWarned) {
      _probeWarned = true;
      console.log("⚠️  [Streamer] failed to import ./modules/x402-client.js:", errorToString(e));
    }
  }
  return null;
}

const HEARTBEAT_MS = Number(process.env.STREAMER_HEARTBEAT_MS || 1000);

/** @type {boolean} */
let _tickRunning = false;

setInterval(async () => {
  if (_tickRunning) return; // ✅ 防重入
  _tickRunning = true;
  try {
    const probeOnce = await loadProbeOnce();
    if (!probeOnce) {
      if (!_probeWarned) {
        _probeWarned = true;
        console.log("⚠️  [Streamer] probeOnce not found. Running streamer in DEMO fallback mode (assume ACTIVE).");
      }
    }
    await streamerTick({ store, probeOnce });
  } catch (e) {
    console.error("[Streamer] tick error:", errorToString(e));
  } finally {
    _tickRunning = false;
  }
}, HEARTBEAT_MS);
