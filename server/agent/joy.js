// server/agent/joy.js
// Joy Brain gateway + tool-calling loop
// ✅ Goals:
// - robust input parsing
// - never return empty reply
// - support tool-calling AND JSON-only fallback for decision (kept, but NOT auto-used in confirm-first flow)
// - show A/B/C candidates + per-candidate analysis + recommendation strength (English)
// - confirm-first flow:
//   1) user request -> create DRAFT intent (no auto pick)
//   2) user says "OK" -> show 3 candidates (A/B/C) with analysis (MOCKED in this build)
//   3) user says "A/B/C" -> pick_candidate_tool (confirm) (still NOT activate)
//   4) user then calls /api/demo/activate (or UI Activate)
//
// ✅ DEMO PATCH (per your request):
// - Candidates are MOCKED locally (random but deterministic per intentId) to always produce A/B/C
// - A/B/C are always selectable (even if discovery only has 1 real listing)
// - We keep per-intent mock candidates in memory so "OK" then "B" uses the same set
// - Optional fallback: if user forgets intentId, we use last created intentId for OK/A/B/C/activate

import "dotenv/config";
import crypto from "crypto";
import * as tools from "../tools/index.js";

const BASE_URL = (process.env.JOY_BRAIN_BASE_URL || "").replace(/\/+$/, "");
const API_KEY = process.env.JOY_BRAIN_KEY || "";
const MODEL = process.env.JOY_BRAIN_MODEL || "gemini-3-flash-preview-all";

const TIMEOUT_MS = Number(process.env.JOY_BRAIN_TIMEOUT_MS || 120000);
const MAX_RETRIES = Number(process.env.JOY_BRAIN_MAX_RETRIES || 2);
const MAX_TOOL_TURNS = Number(process.env.JOY_BRAIN_MAX_TOOL_TURNS || 6);
const TOOL_TIMEOUT_MS = Number(process.env.JOY_TOOL_TIMEOUT_MS || 30000);

const DEBUG = String(process.env.JOY_DEBUG || "").toLowerCase() === "true";
const CHAT_PATH = process.env.JOY_BRAIN_CHAT_PATH || "/v1/chat/completions";

/**
 * ✅ Tool schemas (OpenAI-compatible)
 * NOTE: keep in sync with server/tools/index.js exports
 */
const TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: "get_intent_bundle_tool",
      description: "Read current intent status and traces. Must call first if intentId is present.",
      parameters: { type: "object", properties: { intentId: { type: "string" } }, required: ["intentId"] },
    },
  },
  {
    type: "function",
    function: {
      name: "create_intent_tool",
      description: "Create a draft intent using discovery quote (sku/region/budget etc).",
      parameters: {
        type: "object",
        properties: {
          sku: { type: "string" },
          region: { type: "string" },
          budget: { type: "number" },
          priceLimit: { type: "string" },
          natural_text: { type: "string" },
          durationDays: { type: "number" },
          quote: { type: "object" },
        },
        required: ["sku", "budget"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "discover_candidates_tool",
      description: "Return Top-K candidates for an intent, and write DISCOVERY_CANDIDATES trace.",
      parameters: {
        type: "object",
        properties: {
          intentId: { type: "string" },
          topK: { type: "number" },
        },
        required: ["intentId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_candidates_tool",
      description: "List Top-K candidates for (sku/region/budget) WITHOUT intentId. For showing A/B/C directly.",
      parameters: {
        type: "object",
        properties: {
          sku: { type: "string" },
          region: { type: "string" },
          durationDays: { type: "number" },
          budgetUSDC: { type: "number" },
          topK: { type: "number" },
          strictBudget: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "pick_candidate_tool",
      description:
        "Pick one candidate by targetId (must be from candidates list). Server validates, may fallback, writes DECISION_PICK trace (idempotent).",
      parameters: {
        type: "object",
        properties: {
          intentId: { type: "string" },
          targetId: { type: "string" },
          reason: { type: "string" },
          candidates: { type: "array", items: { type: "object" } },
        },
        required: ["intentId", "targetId", "candidates"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "confirm_and_lock_tool",
      description: "Lock funds in vault for the intent (idempotent).",
      parameters: {
        type: "object",
        properties: { intentId: { type: "string" }, amount: { type: "number" } },
        required: ["intentId", "amount"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "negotiate_402_tool",
      description: "Perform x402 negotiation: 402 -> treasury pay -> retry -> verify.",
      parameters: {
        type: "object",
        properties: {
          intentId: { type: "string" },
          targetId: { type: "string" },
          buyerId: { type: "string" },
          evidence: {
            type: "object",
            properties: { type: { type: "string" }, value: { type: "string" } },
            required: ["type", "value"],
          },
          evidenceId: { type: "string" },
        },
        required: ["intentId", "targetId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_audit_result_tool",
      description: "Apply audit result: PASSED -> ACTIVE; REJECTED -> PAUSED_DISPUTE (protective).",
      parameters: {
        type: "object",
        properties: {
          intentId: { type: "string", },
          status: { type: "string", enum: ["PASSED", "REJECTED"] },
          reason: { type: "string" },
          extractedFacts: { type: "object" },
        },
        required: ["intentId", "status"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "pause_dispute_tool",
      description: "Protective pause for dispute (agent no funds).",
      parameters: {
        type: "object",
        properties: {
          intentId: { type: "string" },
          reason: { type: "string" },
          meta: { type: "object" },
        },
        required: ["intentId"],
      },
    },
  },
];

function dlog(...args) {
  if (DEBUG) console.log("[joy:debug]", ...args);
}

function safeJsonParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function extractJsonObject(text) {
  const direct = safeJsonParse(text);
  if (direct && typeof direct === "object") return direct;

  const s = String(text || "");
  const i = s.indexOf("{");
  const j = s.lastIndexOf("}");
  if (i >= 0 && j > i) {
    const chunk = s.slice(i, j + 1);
    const obj = safeJsonParse(chunk);
    if (obj && typeof obj === "object") return obj;
  }
  return null;
}

function abortableTimeout(ms, label) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(label), ms);
  return { controller, clear: () => clearTimeout(t) };
}

/**
 * Normalize gateway response (OpenAI + some Gemini variants)
 */
function normalize(raw) {
  const msg = raw?.choices?.[0]?.message;
  if (msg) {
    const text = typeof msg.content === "string" ? msg.content : msg.content?.text || "";
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((tc, i) => ({
          id: tc.id || `call_${i + 1}`,
          name: tc.function?.name || tc.name,
          args: tc.function?.arguments ?? tc.arguments ?? "{}",
        }))
      : [];
    return { text, toolCalls };
  }

  const cand = raw?.candidates?.[0];
  const parts = cand?.content?.parts;
  if (Array.isArray(parts)) {
    const text = parts.map((p) => p?.text).filter(Boolean).join("");
    const toolCallsRaw = raw?.toolCalls || raw?.functionCalls || cand?.toolCalls || cand?.functionCalls || [];
    const toolCalls = Array.isArray(toolCallsRaw)
      ? toolCallsRaw.map((tc, i) => ({
          id: tc.id || `call_${i + 1}`,
          name: tc.name || tc.function?.name,
          args: tc.args || tc.arguments || tc.function?.arguments || "{}",
        }))
      : [];
    return { text, toolCalls };
  }

  return { text: raw?.text || raw?.output || "", toolCalls: [] };
}

async function callBrain(messages, requestId, opts = {}) {
  if (!BASE_URL) throw new Error("JOY_BRAIN_BASE_URL is empty");
  if (!API_KEY) throw new Error("JOY_BRAIN_KEY is empty");

  const url = `${BASE_URL}${CHAT_PATH}`;

  const toolsPayload = opts.tools ?? TOOL_SCHEMAS;
  const toolChoice = opts.tool_choice ?? "auto";

  const body = { model: MODEL, messages };

  if (toolsPayload && Array.isArray(toolsPayload) && toolsPayload.length > 0) {
    body.tools = toolsPayload;
    body.tool_choice = toolChoice;
  } else if (opts.force_tool_choice_field) {
    body.tool_choice = toolChoice;
  }

  const { controller, clear } = abortableTimeout(TIMEOUT_MS, "JOY_BRAIN_TIMEOUT");
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${API_KEY}`,
        "x-request-id": requestId,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    const json = safeJsonParse(text);

    if (!res.ok) throw new Error(`Brain HTTP ${res.status}: ${json ? JSON.stringify(json) : text}`);
    if (!json) throw new Error(`Brain returned non-JSON: ${text.slice(0, 300)}`);

    return json;
  } finally {
    clear();
  }
}

async function runTool(name, args) {
  const fn = tools?.[name];
  if (typeof fn !== "function") return { ok: false, error: `tool not found: ${name}` };

  const out = await Promise.race([
    fn(args),
    new Promise((_, rej) => setTimeout(() => rej(new Error("TOOL_TIMEOUT")), TOOL_TIMEOUT_MS)),
  ]);
  return out;
}

/**
 * Brain + tool loop (messages-based)
 */
export async function runJoy({ messages }) {
  const requestId = `joy_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const history = Array.isArray(messages) ? [...messages] : [];
  if (history.length === 0) history.push({ role: "user", content: "Hello" });

  let lastText = "";
  for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
    let raw = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        raw = await callBrain(history, requestId, { tools: TOOL_SCHEMAS, tool_choice: "auto" });

        if (DEBUG) {
          try {
            const preview = JSON.stringify(raw);
            console.log("[joy:debug] brain.raw.preview=", preview.slice(0, 800));
          } catch {}
        }

        break;
      } catch (e) {
        console.error("[joy] brain failed:", e?.message || e, "attempt", attempt + 1);
        if (attempt === MAX_RETRIES) {
          return {
            reply: `Joy agent error: brain gateway failed (${e?.message || "unknown"})`,
            meta: { requestId, stage: "brain_failed" },
          };
        }
      }
    }

    const { text, toolCalls } = normalize(raw);
    if (text) lastText = text;

    dlog("turn", turn + 1, "text.len=", (lastText || "").length);
    dlog("toolCalls=", toolCalls);

    if (!toolCalls || toolCalls.length === 0) {
      return { reply: lastText || "OK", meta: { requestId, stage: "final", turns: turn + 1 } };
    }

    for (const tc of toolCalls) {
      const toolName = tc?.name;
      const argsStr = typeof tc?.args === "string" ? tc.args : JSON.stringify(tc?.args || {});
      const args = safeJsonParse(argsStr) ?? {};

      let result;
      try {
        result = await runTool(toolName, args);
      } catch (e) {
        result = { ok: false, error: e?.message || String(e) };
      }

      history.push({
        role: "tool",
        tool_call_id: tc?.id || "unknown",
        name: toolName || "unknown",
        content: typeof result === "string" ? result : JSON.stringify(result),
      });
    }
  }

  return {
    reply: lastText || "Joy agent reached tool-turn limit; stopping to avoid loops.",
    meta: { requestId, stage: "tool_turn_limit" },
  };
}

/**
 * Extract message/intentId from many possible shapes
 */
function extractInput(input) {
  let obj = input;

  if (Buffer.isBuffer(obj)) {
    const s = obj.toString("utf-8");
    const j = safeJsonParse(s);
    obj = j ?? s;
  }

  if (typeof obj === "string") {
    const j = safeJsonParse(obj);
    obj = j ?? obj;
  }

  if (obj && typeof obj === "object") {
    const body = obj.body ?? obj.rawBody;
    if (Buffer.isBuffer(body)) {
      const s = body.toString("utf-8");
      const j = safeJsonParse(s);
      obj = j ?? { ...obj, body: s };
    } else if (typeof body === "string") {
      const j = safeJsonParse(body);
      if (j) obj = { ...obj, ...j };
    }
  }

  let message =
    (typeof obj?.message === "string" && obj.message) ||
    (typeof obj?.prompt === "string" && obj.prompt) ||
    (typeof obj?.text === "string" && obj.text) ||
    (typeof obj?.content === "string" && obj.content) ||
    "";

  let intentId = (typeof obj?.intentId === "string" && obj.intentId) || "";

  if (!message && Array.isArray(obj?.messages)) {
    const lastUser = [...obj.messages].reverse().find((m) => m?.role === "user");
    if (lastUser) {
      message =
        (typeof lastUser.content === "string" && lastUser.content) ||
        (typeof lastUser.content?.text === "string" && lastUser.content.text) ||
        "";
    }
  }

  if (!message && typeof obj === "string") message = obj;

  return { message: message || "", intentId: intentId || "", normalized: obj };
}

/**
 * -------- Candidate formatting & analysis (English, deterministic) --------
 */

function toNum(x) {
  if (x === null || x === undefined) return NaN;
  const n = typeof x === "number" ? x : Number(String(x).replace(/[^\d.]+/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function stars(level) {
  const k = clamp(Math.round(level), 1, 5);
  return "★★★★★".slice(0, k) + "☆☆☆☆☆".slice(0, 5 - k);
}

function scoreToLevel(score01) {
  const s = Number(score01);
  if (!Number.isFinite(s)) return 3;
  if (s >= 0.85) return 5;
  if (s >= 0.70) return 4;
  if (s >= 0.55) return 3;
  if (s >= 0.40) return 2;
  return 1;
}

function levelLabel(level) {
  if (level >= 5) return "Strongly recommended";
  if (level === 4) return "Recommended";
  if (level === 3) return "Consider";
  if (level === 2) return "Caution";
  return "Not recommended";
}

function tradeLabel(trades) {
  const t = toNum(trades);
  if (!Number.isFinite(t)) return "Unknown";
  if (t >= 50) return "Proven (high trade count)";
  if (t >= 10) return "Experienced (medium trade count)";
  if (t > 0) return "Some history";
  return "New/unknown history";
}

function uptimeLabel(u) {
  const n = toNum(u);
  if (!Number.isFinite(n)) return "Unknown";
  if (n >= 0.99) return "Excellent";
  if (n >= 0.97) return "Good";
  if (n >= 0.95) return "OK";
  return "Low";
}

function formatCandidateLine(prefix, c) {
  const seat = c?.seatId || "";
  const price = c?.price ?? "";
  const uptime = c?.uptime ?? "";
  const verified = c?.verified ? "Y" : "N";
  const bond = c?.sellerBondDays ?? "";
  const trades = c?.tradeCount ?? c?.meta?.tradeCount ?? c?.historyTrades ?? "";
  const notes = c?.notes || "";
  return `${prefix} seatId=${seat} price=${price} uptime=${uptime} verified=${verified} bondDays=${bond} trades=${trades} ${
    notes ? `notes="${notes}"` : ""
  }`.trim();
}

function analyzeCandidate(c, ctx = {}) {
  const price = toNum(c?.price);
  const budget = toNum(ctx?.budget);

  const uptime = toNum(c?.uptime);
  const verified = Boolean(c?.verified);
  const bondDays = toNum(c?.sellerBondDays);
  const trades = toNum(c?.tradeCount);

  const score01 = toNum(c?.score);
  const level = scoreToLevel(score01);
  const label = levelLabel(level);

  const reasons = [];

  // Value (price vs budget)
  let valueLine = "";
  if (Number.isFinite(price) && Number.isFinite(budget) && budget > 0) {
    const diff = budget - price;
    const pct = (Math.abs(diff) / budget) * 100;
    if (diff >= 0) {
      valueLine = `Price: ${price.toFixed(2)} (budget ${budget.toFixed(2)}, saved ${diff.toFixed(2)} / ${pct.toFixed(
        1
      )}%)`;
      if (diff >= budget * 0.15) reasons.push("Strong value (well under budget)");
      else if (diff > 0) reasons.push("Within budget");
    } else {
      valueLine = `Price: ${price.toFixed(2)} (budget ${budget.toFixed(2)}, over by ${Math.abs(diff).toFixed(
        2
      )} / ${pct.toFixed(1)}%)`;
      reasons.push("Over budget");
    }
  } else if (Number.isFinite(price)) {
    valueLine = `Price: ${price.toFixed(2)}`;
  } else {
    valueLine = `Price: (unknown)`;
  }

  // Reliability
  const rel = uptimeLabel(uptime);
  reasons.push(`Reliability ${rel.toLowerCase()} (uptime=${Number.isFinite(uptime) ? uptime : "?"})`);

  // Trust
  if (verified) reasons.push("Verified seller");
  else reasons.push("Not verified");
  if (Number.isFinite(bondDays)) reasons.push(`BondDays=${bondDays}`);

  // Track record
  if (Number.isFinite(trades)) {
    reasons.push(`Trades=${trades} (${tradeLabel(trades)})`);
  } else {
    reasons.push("Trades=unknown");
  }

  return {
    price,
    budget,
    uptime,
    verified,
    bondDays,
    trades,
    score01,
    level,
    label,
    valueLine,
    reasons,
  };
}

function formatCandidateBlock(prefix, c, ctx = {}, isTop = false) {
  const line = formatCandidateLine(prefix, c);
  const a = analyzeCandidate(c, ctx);

  const relText = Number.isFinite(a.uptime) ? `${a.uptime} (${uptimeLabel(a.uptime)})` : "Unknown";
  const trustText = `verified=${a.verified ? "Y" : "N"}${Number.isFinite(a.bondDays) ? `, bondDays=${a.bondDays}` : ""}`;
  const trackText = Number.isFinite(a.trades) ? `${a.trades} (${tradeLabel(a.trades)})` : "Unknown";

  const topTag = isTop ? " ⭐ Top pick" : "";
  const scoreTag = Number.isFinite(a.score01) ? ` (score=${a.score01.toFixed(3)})` : "";

  // Keep “Why” short & factual
  const why = a.reasons.filter(Boolean).slice(0, 4).join("; ");

  return (
    `${line}\n` +
    `- ${a.valueLine}\n` +
    `- Reliability: ${relText}\n` +
    `- Trust: ${trustText}\n` +
    `- Track record: ${trackText}\n` +
    `- Recommendation: ${stars(a.level)} ${a.label}${scoreTag}${topTag}\n` +
    (why ? `  Why: ${why}` : "").trim()
  );
}

/**
 * Try to recover candidates from previous DISCOVERY_CANDIDATES trace (avoid duplicate traces),
 * fallback to calling discover_candidates_tool if not found.
 */
function readLastCandidatesFromBundle(bundle) {
  const traces = Array.isArray(bundle?.traces) ? bundle.traces : [];
  const last = [...traces].reverse().find((t) => t?.type === "DISCOVERY_CANDIDATES");
  if (!last) return [];
  const meta = last?.meta || {};
  let cands =
    meta?.candidates ||
    meta?.result?.candidates ||
    meta?.items ||
    last?.candidates ||
    last?.result?.candidates ||
    null;

  if (typeof cands === "string") {
    const j = safeJsonParse(cands);
    if (Array.isArray(j)) cands = j;
  }
  return Array.isArray(cands) ? cands : [];
}

function parseChoiceABC(message) {
  const s = String(message || "").trim().toUpperCase();
  if (s === "A" || s === "B" || s === "C") return s;

  // also accept "choose A", "pick B", "I choose C", "选A"
  if (s.includes("CHOOSE A") || s.includes("PICK A") || s.includes("I CHOOSE A") || s.includes("选A")) return "A";
  if (s.includes("CHOOSE B") || s.includes("PICK B") || s.includes("I CHOOSE B") || s.includes("选B")) return "B";
  if (s.includes("CHOOSE C") || s.includes("PICK C") || s.includes("I CHOOSE C") || s.includes("选C")) return "C";
  return "";
}

function isOkToShowCandidates(message) {
  const s = String(message || "").trim().toLowerCase();
  if (!s) return false;
  return (
    s === "ok" ||
    s === "okay" ||
    s === "yes" ||
    s === "y" ||
    s === "confirm" ||
    s.includes("candidates") ||
    s.includes("list") ||
    s.includes("show")
  );
}

function isActivateIntent(message) {
  const s = String(message || "").trim().toLowerCase();
  if (!s) return false;
  return s === "activate" || s === "active" || s.includes("activate") || s.includes("激活") || s.includes("启动");
}

/**
 * ----------------------------
 * ✅ DEMO: Mock candidates cache
 * ----------------------------
 */
const MOCK_CANDIDATES_KEY = "__JOYKEEP_MOCK_CANDIDATES_BY_INTENT";
const LAST_INTENT_KEY = "__JOYKEEP_LAST_INTENT_ID";

function getMockMap() {
  if (!globalThis[MOCK_CANDIDATES_KEY]) globalThis[MOCK_CANDIDATES_KEY] = new Map();
  return globalThis[MOCK_CANDIDATES_KEY];
}

function setLastIntentId(id) {
  if (id) globalThis[LAST_INTENT_KEY] = String(id);
}

function getLastIntentId() {
  const v = globalThis[LAST_INTENT_KEY];
  return typeof v === "string" ? v : "";
}

// deterministic random [0,1)
function seededRand01(seedStr) {
  const h = crypto.createHash("sha256").update(String(seedStr)).digest();
  const v =
    (BigInt(h[0]) << 40n) |
    (BigInt(h[1]) << 32n) |
    (BigInt(h[2]) << 24n) |
    (BigInt(h[3]) << 16n) |
    (BigInt(h[4]) << 8n) |
    BigInt(h[5]);
  return Number(v) / Number(0xffffffffffffn);
}

function randBetween(seedStr, min, max) {
  const r = seededRand01(seedStr);
  return min + (max - min) * r;
}

function pickOne(seedStr, arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const r = seededRand01(seedStr);
  const i = Math.floor(r * arr.length);
  return arr[Math.max(0, Math.min(arr.length - 1, i))];
}

function normalizeTargetIdForMock(baseTargetId, idx) {
  const mode = String(process.env.JOY_MOCK_TARGETID_MODE || "BASE").toUpperCase();
  // BASE (default): all 3 share same targetId => maximizes compatibility if server validates strictly
  if (mode === "BASE") return baseTargetId || `target_demo_${idx + 1}`;

  // SUFFIX: try to create distinct targetIds
  const base = baseTargetId || "target_demo";
  const m = base.match(/(.*?)(\d+)\s*$/);
  if (m) {
    const prefix = m[1];
    const n0 = Number(m[2]);
    if (Number.isFinite(n0)) return `${prefix}${String(n0 + idx).padStart(m[2].length, "0")}`;
  }

  // if ends with _01 style
  const m2 = base.match(/(.*?)(_)(\d+)\s*$/);
  if (m2) {
    const prefix = m2[1];
    const sep = m2[2];
    const n0 = Number(m2[3]);
    if (Number.isFinite(n0)) return `${prefix}${sep}${String(n0 + idx).padStart(m2[3].length, "0")}`;
  }

  return `${base}_M${idx + 1}`;
}

function computeMockScore01({ budget, price, uptime, verified, bondDays, trades }) {
  const b = Number.isFinite(budget) && budget > 0 ? budget : NaN;

  const price01 =
    Number.isFinite(price) && Number.isFinite(b)
      ? clamp(1 - price / b, 0, 1) // cheaper -> higher
      : 0.55;

  const uptime01 = Number.isFinite(uptime) ? clamp((uptime - 0.90) / 0.10, 0, 1) : 0.5;
  const verified01 = verified ? 1 : 0.2;
  const bond01 = Number.isFinite(bondDays) ? clamp(bondDays / 10, 0, 1) : 0.4;

  const t = Number.isFinite(trades) ? trades : 0;
  const trade01 = clamp(Math.log10(t + 1) / 2.1, 0, 1);

  const score =
    0.30 * price01 +
    0.30 * uptime01 +
    0.15 * verified01 +
    0.10 * bond01 +
    0.15 * trade01;

  return clamp(score, 0, 1);
}

function buildMockCandidates({ intentId, bundle, budget }) {
  const it = bundle?.intent || {};
  const region = String(it.region || it?.quote?.region || it?.request?.region || process.env.DEMO_REGION || "US").toUpperCase();
  const sku = String(it.sku || it?.request?.sku || "seat");
  const durationDays = Number(it.durationDays || it.contractDays || it.request?.durationDays || process.env.DEFAULT_CONTRACT_DAYS || 90);

  const baseTargetId =
    String(it.targetId || it?.quote?.targetId || it?.request?.targetId || "").trim();

  const suppliers = ["AWS_Reseller", "GCP_Partner", "Azure_Market"];
  const notesPool = [
    "Fast activation",
    "Higher uptime history",
    "Cheapest option",
    "Verified + longer bond",
    "Newer seller but good metrics",
    "Stable performance in last 7d",
  ];

  const b = Number.isFinite(budget) && budget > 0 ? budget : 9;

  // prices: keep mostly within budget for demo
  const pA = clamp(randBetween(`mock:${intentId}:price:A`, b * 0.72, b * 0.92), 0.01, b);
  const pB = clamp(randBetween(`mock:${intentId}:price:B`, b * 0.78, b * 0.98), 0.01, b);
  const pC = clamp(randBetween(`mock:${intentId}:price:C`, b * 0.82, b * 0.995), 0.01, b);

  const makeOne = (idx, letter, price) => {
    const uptime = Number(randBetween(`mock:${intentId}:uptime:${letter}`, 0.945, 0.995).toFixed(3));
    const verified = seededRand01(`mock:${intentId}:verified:${letter}`) > 0.25;
    const bondDays = Math.max(1, Math.floor(randBetween(`mock:${intentId}:bond:${letter}`, 1, 10)));
    const tradeCount = Math.max(0, Math.floor(randBetween(`mock:${intentId}:trades:${letter}`, 3, 120)));

    const supplier = suppliers[idx] || suppliers[0];
    const seatId = `seat_${region}_${String(idx + 1).padStart(2, "0")}`;
    const targetId = normalizeTargetIdForMock(baseTargetId, idx);

    const score = computeMockScore01({
      budget: b,
      price,
      uptime,
      verified,
      bondDays,
      trades: tradeCount,
    });

    const notes = pickOne(`mock:${intentId}:notes:${letter}`, notesPool);

    return {
      sku,
      region,
      durationDays,

      seatId,
      supplier,
      price: Number(price.toFixed(2)),
      uptime,
      verified,
      sellerBondDays: bondDays,
      tradeCount,

      targetId,
      score: Number(score.toFixed(3)),

      notes,
      meta: { mocked: true, letter },
    };
  };

  const cands = [
    makeOne(0, "A", pA),
    makeOne(1, "B", pB),
    makeOne(2, "C", pC),
  ];

  // sort by score desc (top pick marker uses best score)
  cands.sort((x, y) => toNum(y?.score) - toNum(x?.score));

  return cands;
}

function getOrCreateMockCandidates(intentId, bundle, budget) {
  const m = getMockMap();
  const key = String(intentId || "");
  const hit = m.get(key);
  if (hit && Array.isArray(hit.candidates) && hit.candidates.length >= 3) return hit.candidates;

  const cands = buildMockCandidates({ intentId: key, bundle, budget });
  m.set(key, { candidates: cands, atMs: Date.now() });
  return cands;
}

/**
 * Kept for future use, but NOT auto-triggered in confirm-first demo flow.
 * (We do NOT want to auto-pick before user confirmation.)
 */
async function ensureDecisionByLLM({ intentId, candidates }) {
  const brainReady = Boolean(BASE_URL && API_KEY);
  if (!brainReady) return { usedLLM: false, reason: "brain_not_ready" };

  const requestId = `joy_pick_${Date.now()}_${Math.random().toString(16).slice(2)}`;

  // A) Ask LLM to call tool (best case)
  const systemTool = {
    role: "system",
    content:
      "You are Joy.\n" +
      "Task: choose exactly ONE candidate from candidates[] for the given intentId.\n" +
      "You MUST call pick_candidate_tool.\n" +
      "Hard constraints:\n" +
      "- targetId must exist in candidates.\n" +
      "- Reason MUST cite at least 2 factual fields among: price, uptime, verified, sellerBondDays, tradeCount, notes.\n" +
      "Do not invent targetId.\n",
  };
  const userTool = {
    role: "user",
    content: `intentId=${intentId}\ncandidates=${JSON.stringify(candidates)}`,
  };

  try {
    await runJoy({ messages: [systemTool, userTool] });
    const bundleAfter = await tools.get_intent_bundle_tool({ intentId });
    const hasDecision = (bundleAfter?.traces || []).some((t) => t.type === "DECISION_PICK");
    if (hasDecision) return { usedLLM: true, reason: "tool_calling_success" };
  } catch {
    // ignore and fallback
  }

  // B) JSON-only fallback
  const systemJson = {
    role: "system",
    content:
      "Return ONLY a JSON object, no extra words.\n" +
      'Schema: { "targetId": "<one of candidates.targetId>", "reason": "<cite >=2 fields: price/uptime/verified/sellerBondDays/tradeCount/notes>" }\n' +
      "Rules: targetId MUST be exactly one candidate.targetId.\n",
  };
  const userJson = {
    role: "user",
    content: `Choose one.\nintentId=${intentId}\ncandidates=${JSON.stringify(candidates)}`,
  };

  const raw = await callBrain([systemJson, userJson], requestId, { tools: [], tool_choice: "none" });
  if (DEBUG) {
    try {
      const preview = JSON.stringify(raw);
      console.log("[joy:debug] brain.jsonmode.preview=", preview.slice(0, 800));
    } catch {}
  }

  const { text } = normalize(raw);
  const obj = extractJsonObject(text);

  const wantedId = String(obj?.targetId || "");
  const reason = String(obj?.reason || "").trim();

  const chosen = candidates.find((c) => c.targetId === wantedId);
  const best = candidates[0];

  const finalTargetId = chosen ? chosen.targetId : best.targetId;
  const finalReason =
    reason && reason.length >= 8
      ? reason
      : `Auto reason fallback. price=${best.price}, uptime=${best.uptime}, verified=${best.verified}, bondDays=${best.sellerBondDays}, tradeCount=${best.tradeCount}.`;

  await tools.pick_candidate_tool({
    intentId,
    targetId: finalTargetId,
    reason: finalReason,
    candidates,
  });

  return { usedLLM: true, reason: chosen ? "json_mode_success" : "json_mode_invalid_target_fallback" };
}

function parseBudget(message) {
  // supports: 9usd / $9 / 9 usdc / budget=9 / 预算9
  const m =
    message.match(/预算\s*([0-9]+(\.[0-9]+)?)/) ||
    message.match(/budget\s*=?\s*([0-9]+(\.[0-9]+)?)/i) ||
    message.match(/\$\s*([0-9]+(\.[0-9]+)?)/i) ||
    message.match(/([0-9]+(\.[0-9]+)?)\s*(usdc|usd|u)\b/i);
  if (m?.[1]) return Number(m[1]);
  return null;
}

function parseRegion(message) {
  const s = message.toUpperCase();
  if (s.includes(" SG ")) return "SG";
  if (s.includes("SG")) return "SG";
  if (s.includes(" US ")) return "US";
  if (s.includes("US")) return "US";
  return "SG";
}

function parseDurationDays(message) {
  const s = String(message || "");

  if (s.includes("一年") || /1\s*year/i.test(s)) return 365;
  if (s.includes("半年") || /half\s*year/i.test(s)) return 180;
  if (s.includes("季度") || s.includes("一季") || /quarter/i.test(s)) return 90;
  if (s.includes("一个月") || /1\s*month/i.test(s)) return 30;

  const m1 = [...s.matchAll(/(\d+)\s*(天|日)/g)].map((x) => Number(x[1]));
  const m2 = [...s.matchAll(/(\d+)\s*(day|days)/gi)].map((x) => Number(x[1]));
  const all = [...m1, ...m2].filter((n) => Number.isFinite(n) && n > 0);

  if (all.length > 0) return Math.max(...all);

  return Number(process.env.DEFAULT_CONTRACT_DAYS || 90);
}

/**
 * ✅ The ONLY export app.js should use
 */
export async function runJoyAgent(input = {}) {
  const extracted = extractInput(input);
  let { message, intentId, normalized } = extracted;

  // ✅ Small safety: if user forgets intentId for OK/A/B/C/activate, reuse last intentId (demo convenience)
  if (!intentId) {
    const looksLikeConfirm = isOkToShowCandidates(message) || Boolean(parseChoiceABC(message)) || isActivateIntent(message);
    const last = getLastIntentId();
    if (looksLikeConfirm && last) intentId = last;
  }

  if (DEBUG) {
    const type = Buffer.isBuffer(input) ? "buffer" : typeof input;
    dlog("runJoyAgent input.type=", type);
    if (normalized && typeof normalized === "object") dlog("runJoyAgent input.keys=", Object.keys(normalized));
    dlog("runJoyAgent message.len=", message.length, "intentId=", intentId || "");
  }

  if (!message) {
    return {
      reply:
        "Joy agent error: no message received by runJoyAgent. " +
        "Ensure Express has app.use(express.json()). " +
        'Or pass {message: req.body.message} into runJoyAgent.',
      bundle: null,
    };
  }

  /**
   * ✅ Confirm-first flow handling (ONLY when intentId is present)
   * - OK => show candidates (A/B/C) with analysis (MOCKED)
   * - A/B/C => confirm selection via pick_candidate_tool (NO activate)
   * - activate => remind user to confirm first, then use /api/demo/activate
   */
  if (intentId) {
    const ok = isOkToShowCandidates(message);
    const choice = parseChoiceABC(message);
    const wantActivate = isActivateIntent(message);

    // Load bundle first (for budget recovery + existing traces)
    let bundle = null;
    try {
      bundle = await tools.get_intent_bundle_tool({ intentId });
    } catch {
      bundle = null;
    }

    // Try to recover budget from bundle (best effort)
    const budget =
      toNum(bundle?.intent?.budget) ||
      toNum(bundle?.intent?.budgetUSDC) ||
      toNum(bundle?.meta?.budget) ||
      toNum(bundle?.meta?.budgetUSDC) ||
      NaN;

    const ctx = { budget };

    if (ok) {
      try {
        // ✅ DEMO: always mock 3 candidates (A/B/C)
        const candidates = getOrCreateMockCandidates(intentId, bundle, budget);

        // Determine top pick by score
        let bestIdx = 0;
        let bestScore = -1e9;
        for (let i = 0; i < candidates.length; i++) {
          const s = toNum(candidates[i]?.score);
          if (Number.isFinite(s) && s > bestScore) {
            bestScore = s;
            bestIdx = i;
          }
        }

        // Important: A/B/C labels should map to current array order.
        // We want stable A/B/C even after score sort, so we re-map into display order:
        const display = candidates.slice(0, 3);

        const blocks = [];
        if (display[0]) blocks.push(formatCandidateBlock("A)", display[0], ctx, bestIdx === 0));
        if (display[1]) blocks.push(formatCandidateBlock("B)", display[1], ctx, bestIdx === 1));
        if (display[2]) blocks.push(formatCandidateBlock("C)", display[2], ctx, bestIdx === 2));

        return {
          reply:
            `Candidates (mocked demo, intentId=${intentId}):\n\n` +
            blocks.join("\n\n") +
            `\n\nReply A / B / C to confirm your choice (must include the same intentId).\n` +
            `Note: confirmation does NOT activate yet.`,
          bundle,
        };
      } catch (e) {
        return { reply: `Failed to list candidates: ${e?.message || String(e)}`, bundle };
      }
    }

    if (choice) {
      try {
        // ✅ Use the same mocked set used for OK
        const candidates = getOrCreateMockCandidates(intentId, bundle, budget);

        // For A/B/C selection, we bind A->0, B->1, C->2 (display order)
        const idx = choice === "A" ? 0 : choice === "B" ? 1 : 2;
        const picked = candidates?.[idx];

        if (!picked) {
          return {
            reply: `Invalid choice (${choice}). Reply OK to list candidates again (with the same intentId).`,
            bundle,
          };
        }

        const a = analyzeCandidate(picked, ctx);
        const reason =
          `User confirmed ${choice} (mocked demo candidate). ` +
          `price=${picked.price}, uptime=${picked.uptime}, verified=${picked.verified}, bondDays=${picked.sellerBondDays}, tradeCount=${picked.tradeCount}, score=${picked.score}. ` +
          `recommendation=${a.label}(${stars(a.level)}).`;

        // ✅ still call tool so DECISION_PICK trace exists (idempotent)
        await tools.pick_candidate_tool({
          intentId,
          targetId: picked.targetId,
          reason,
          candidates,
        });

        const bundleAfter = await tools.get_intent_bundle_tool({ intentId });

        return {
          reply:
            `Confirmed ${choice}.\n` +
            `picked: seatId=${picked.seatId} targetId=${picked.targetId} price=${picked.price}\n` +
            `recommendation: ${stars(a.level)} ${a.label}${Number.isFinite(a.score01) ? ` (score=${a.score01.toFixed(3)})` : ""}\n\n` +
            `Next: call /api/demo/activate with this intentId (or click Activate in UI).`,
          bundle: bundleAfter,
        };
      } catch (e) {
        return { reply: `Failed to confirm choice: ${e?.message || String(e)}`, bundle };
      }
    }

    if (wantActivate) {
      // Do NOT activate here: we only guide the flow
      try {
        const hasPick = (bundle?.traces || []).some((t) => t?.type === "DECISION_PICK");
        if (!hasPick) {
          return {
            reply: `Not ready to activate: no confirmed candidate yet.\nReply OK (with this intentId) to view candidates, then reply A/B/C (with the same intentId) to confirm.`,
            bundle,
          };
        }
        return {
          reply: `Ready to activate.\nPlease call /api/demo/activate (or click Activate in UI).`,
          bundle,
        };
      } catch (e) {
        return { reply: `Activate check failed: ${e?.message || String(e)}`, bundle };
      }
    }

    // Any other message with intentId: keep the demo flow stable (avoid LLM drift)
    return {
      reply:
        `I have an existing intentId: ${intentId}\n` +
        `Reply OK to view 3 candidates (A/B/C), then reply A/B/C to confirm.\n` +
        `After confirmation, use /api/demo/activate to activate.`,
      bundle,
    };
  }

  // ✅ Route A trigger: natural language renting
  const lower = message.toLowerCase();
  const looksLikeRent =
    message.includes("租") ||
    message.includes("我要") ||
    message.includes("想租") ||
    lower.includes("rent") ||
    lower.includes("lease") ||
    lower.includes("seat") ||
    lower.includes("saas") ||
    lower.includes("gpu");

  // If user asks to rent: create DRAFT intent only (NO auto pick)
  if (looksLikeRent) {
    const sku = "seat"; // hackathon demo scope
    const region = parseRegion(message);
    const durationDays = parseDurationDays(message);

    const budgetParsed = parseBudget(message);
    const budget = Number.isFinite(budgetParsed) ? budgetParsed : 0.9;

    try {
      // 1) create intent (draft). DO NOT discover/pick yet.
      const { intentId: newIntentId, quote } = await tools.create_intent_tool({
        sku,
        region,
        budget,
        durationDays,
        natural_text: message || "demo",
      });

      setLastIntentId(newIntentId);

      let bundle = null;
      try {
        bundle = await tools.get_intent_bundle_tool({ intentId: newIntentId });
      } catch {
        bundle = null;
      }

      // Warm mock candidates now (so OK is instant & stable)
      try {
        getOrCreateMockCandidates(newIntentId, bundle, budget);
      } catch {}

      return {
        reply:
          `Draft intent created.\n` +
          `intentId: ${newIntentId}\n` +
          `request: sku=${sku}, region=${region}, budget=${budget}, durationDays=${durationDays}\n` +
          `quote: ${JSON.stringify(quote)}\n\n` +
          `Reply OK (with this intentId) to view 3 candidates (A/B/C).`,
        bundle,
      };
    } catch (e) {
      return { reply: `Route A failed: ${e?.message || String(e)}`, bundle: null };
    }
  }

  // ---- normal brain/tool loop (free chat / follow-ups)
  const messages = Array.isArray(normalized?.messages) ? normalized.messages : [{ role: "user", content: message }];

  const out = await runJoy({ messages });

  let bundle = null;
  if (intentId) {
    try {
      bundle = await tools.get_intent_bundle_tool({ intentId });
    } catch {
      bundle = null;
    }
  }

  const reply = String(out?.reply || "OK");
  return { reply, bundle };
}
