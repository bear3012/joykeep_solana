// server/tools/index.js
// 作用：Joy Agent 的“双手”。AI 通过这里调用底层模块（Law/Modules）。
// ✅ 关键规则：所有状态变更必须写 Trace；所有支出必须过 Treasury 风控；工具必须幂等。
// ✅ 单例修正：全系统共用同一个 store（避免前端读不到 Agent 写的 trace）
//
// 本模块新增约束：agent 不得触碰资金动作（争议证据审计结果只允许“保护性暂停”）
// - 因此 apply_audit_result_tool 在 REJECTED 分支不再调用 vault.refund()
// - 新增 pause_dispute_tool 供前端/agent 明确进入 PAUSED_DISPUTE

import "dotenv/config";
import crypto from "crypto";

import { store } from "../modules/store.js"; // ✅ 关键：引用全局单例
import * as vault from "../modules/vault.js";
import * as treasury from "../modules/treasury.js";
import { x402PostJson } from "../modules/x402-client.js";
import * as discovery from "../modules/discovery.js";
import * as streamer from "../modules/streamer.js";

// -------------------- ✅ Mock candidates (A/B/C) --------------------
function envBool(name, defVal = false) {
  const v = process.env[name];
  if (v == null) return defVal;
  const s = String(v).trim().toLowerCase();
  if (!s) return defVal;
  return ["1", "true", "yes", "y", "on"].includes(s);
}

// ✅ 默认开（符合你“直接 mock”需求）；想关闭就 JOYKEEP_MOCK_CANDIDATES=0
const MOCK_CANDIDATES = envBool("JOYKEEP_MOCK_CANDIDATES", true) || envBool("MOCK_CANDIDATES", false);

function seedFromString(s) {
  try {
    const h = crypto.createHash("sha256").update(String(s || "")).digest();
    // take 4 bytes -> uint32
    return (h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3];
  } catch {
    return Math.floor(Math.random() * 0xffffffff);
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function toFiniteNum(x, fallback = NaN) {
  const n = typeof x === "number" ? x : Number(String(x ?? "").replace(/[^\d.]+/g, ""));
  return Number.isFinite(n) ? n : fallback;
}

function makeMockCandidates({
  seedKey,
  sku = "seat",
  region = "SG",
  durationDays = 90,
  budgetUSDC = 0,
  topK = 3,
} = {}) {
  const seed = seedFromString(seedKey || `${sku}|${region}|${durationDays}|${budgetUSDC}|mock`);
  const rnd = mulberry32(seed);

  const b = toFiniteNum(budgetUSDC, 0);
  // ✅ 关键：为了保证 A/B/C “都能选”，若 budget>0 则 price 一定 <= budget
  const safeBudget = b > 0 ? b : 0;

  const letters = ["A", "B", "C"];
  const k = clamp(Number(topK || 3), 1, 3);

  const mkPrice = (i) => {
    if (safeBudget > 0) {
      // 0.78~1.00 * budget（最后一个贴近上限）
      const base = [0.78, 0.88, 1.0][i] ?? 0.9;
      const wiggle = (rnd() - 0.5) * 0.02; // ±1%
      const p = safeBudget * (base + wiggle);
      // 保证 <= budget
      return Number(clamp(p, Math.max(0.0001, safeBudget * 0.5), safeBudget).toFixed(6));
    }
    // 没预算就给固定小额，避免校验触发 OVER_BUDGET（budget<=0 时不会检查）
    return Number((0.15 + rnd() * 0.15).toFixed(6));
  };

  /** @type {any[]} */
  const candidates = [];
  for (let i = 0; i < k; i++) {
    const L = letters[i] || "X";
    const price = mkPrice(i);

    const uptime = Number((0.965 + rnd() * 0.03).toFixed(3)); // 0.965~0.995
    const verified = rnd() > 0.35; // 大部分为真
    const sellerBondDays = Math.floor(7 + rnd() * 24); // 7~30
    const tradeCount = Math.floor(3 + rnd() * 90); // 3~93

    // score 只用于推荐星级/排序（joy.js 会读）
    const score = Number((0.55 + rnd() * 0.4 - i * 0.03).toFixed(3)); // A略高

    const short = crypto.createHash("sha256").update(`${seedKey || "mock"}:${L}`).digest("hex").slice(0, 8);

    candidates.push({
      kind: "MOCK",
      sku,
      region,
      durationDays: Number(durationDays ?? 90),
      seatId: `mock_${L}_${short.slice(0, 4)}`,
      targetId: `tg_${L}_${short}`, // ✅ A/B/C 各自唯一
      price,
      uptime,
      verified,
      sellerBondDays,
      tradeCount,
      score,
      notes: `Mock candidate ${L}`,
    });
  }

  return {
    mock: true,
    seed,
    input: { sku, region, durationDays: Number(durationDays ?? 90), budgetUSDC: Number(budgetUSDC ?? 0) },
    topK: k,
    filteredOut: [],
    candidates,
  };
}

// Helper: 幂等性检查（防止 AI 重复扣款/重复写关键 trace）
function checkIdempotency(intentId, type, filterFn) {
  const ts = store.getTraces(intentId);
  return ts.find((t) => t.type === type && (!filterFn || filterFn(t)));
}

// Helper: 生成 evidenceId（稳定幂等键）
function makeEvidenceId({ intentId, targetId, evidence }) {
  try {
    const raw = JSON.stringify(evidence ?? {});
    return crypto.createHash("sha256").update(raw).digest("hex");
  } catch {
    return crypto.createHash("sha256").update(`${intentId}:${targetId}`).digest("hex");
  }
}

// Helper: 兼容 LLM 传入 quote 的字符串 JSON
function parseMaybeJson(v) {
  if (!v) return v;
  if (typeof v === "object") return v;
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

/** Tool 1: 读取记忆（必做） */
export const get_intent_bundle_tool = async ({ intentId }) => {
  const bundle = store.getBundle(intentId);
  return bundle || { error: "Not found" };
};

/** ✅ Tool NEW: 直接列出候选（无需 intentId，给 Gemini 报 A/B/C 用） */
export const list_candidates_tool = async ({
  sku = "seat",
  region = "SG",
  durationDays = 90,
  budgetUSDC,
  topK = 3,
  strictBudget = true,
} = {}) => {
  // ✅ 强制 mock（默认开）；可通过 env 关掉
  if (MOCK_CANDIDATES) {
    return makeMockCandidates({
      seedKey: `list:${sku}|${region}|${durationDays}|${budgetUSDC}|${topK}`,
      sku,
      region,
      durationDays: Number(durationDays ?? 90),
      budgetUSDC: Number(budgetUSDC ?? 0),
      topK: Number(topK ?? 3),
    });
  }

  // 尝试真实 discovery；失败/空则 fallback mock（避免 demo 翻车）
  try {
    const result = await discovery.listCandidates({
      sku,
      region,
      durationDays: Number(durationDays ?? 90),
      budgetUSDC: Number(budgetUSDC ?? 0),
      topK: Number(topK ?? 3),
      strictBudget: !!strictBudget,
    });

    const cands = Array.isArray(result?.candidates) ? result.candidates : [];
    if (cands.length > 0) return result;
  } catch {
    // ignore -> fallback mock
  }

  return makeMockCandidates({
    seedKey: `list_fallback:${sku}|${region}|${durationDays}|${budgetUSDC}|${topK}`,
    sku,
    region,
    durationDays: Number(durationDays ?? 90),
    budgetUSDC: Number(budgetUSDC ?? 0),
    topK: Number(topK ?? 3),
  });
};

/** Tool 2: 起草意图（支持带 quote 创建；否则走 pick） */
export const create_intent_tool = async (args) => {
  // ✅ 支持：如果上一步 Gemini 已经列候选并选好了，就带 quote 进来创建 intent
  // args.quote 可以是 list_candidates_tool 返回 candidates[] 里的任意一个元素
  let quote = parseMaybeJson(args?.quote);

  const sku = args?.sku || "seat";
  const region = args?.region || "SG";
  const budgetNum = toFiniteNum(args?.budget ?? args?.priceLimit, 0);

  // ✅ mock 模式：不给 discovery 任何机会翻车，直接给一个默认 quote
  if (MOCK_CANDIDATES && (!quote || !quote?.targetId || quote?.price == null)) {
    const mock = makeMockCandidates({
      seedKey: `create_intent:${sku}|${region}|${budgetNum}`,
      sku,
      region,
      durationDays: Number(args?.durationDays ?? 90),
      budgetUSDC: Number(budgetNum ?? 0),
      topK: 3,
    });
    quote = mock.candidates[0];
  }

  // 兼容：quote 不存在 → 走旧逻辑（但用 try/catch 避免 demo 翻车）
  if (!quote) {
    try {
      quote = await discovery.pick(sku, args.budget, region);
    } catch {
      // fallback mock（即便 MOCK_CANDIDATES=false，也兜底）
      const mock = makeMockCandidates({
        seedKey: `create_intent_fallback:${sku}|${region}|${budgetNum}`,
        sku,
        region,
        durationDays: Number(args?.durationDays ?? 90),
        budgetUSDC: Number(budgetNum ?? 0),
        topK: 3,
      });
      quote = mock.candidates[0];
    }
  }

  // 最小校验：必须有 targetId/price，否则回退 pick()/mock
  if (!quote?.targetId || quote?.price == null) {
    try {
      quote = await discovery.pick(sku, args.budget, region);
    } catch {
      const mock = makeMockCandidates({
        seedKey: `create_intent_fallback2:${sku}|${region}|${budgetNum}`,
        sku,
        region,
        durationDays: Number(args?.durationDays ?? 90),
        budgetUSDC: Number(budgetNum ?? 0),
        topK: 3,
      });
      quote = mock.candidates[0];
    }
  }

  const base = store.createIntent({
    sku,
    region,
    priceLimit: String(args.budget || args.priceLimit || "0"),
  });

  const intentId = base.intentId;
  const intent = {
    ...base,
    id: intentId, // 兼容旧字段
    ...args,
    // ✅ 关键：targetId/price 必须来自 quote，而不是 LLM 自己拼
    targetId: quote.targetId,
    price: quote.price,
    status: "DRAFT",
  };

  store.saveIntent(intent);
  store.setStatus(intentId, "DRAFT");

  store.addTrace({
    intentId,
    targetId: intent.targetId || "tg_demo",
    type: "DISCOVERY",
    amount: "0.00",
    meta: {
      quote,
      // ✅ 如果 LLM 把候选也传进来，trace 里可直接看到 A/B/C
      candidates: Array.isArray(args?.candidates) ? args.candidates.slice(0, 10) : [],
      natural_text: args.natural_text || "",
      mockCandidates: MOCK_CANDIDATES || quote?.kind === "MOCK" ? true : false,
    },
  });

  return { intentId, quote };
};

/** ✅ Tool 2b: Discovery 多候选（TopK），并写入 Trace（接口级测试用） */
export const discover_candidates_tool = async ({ intentId, topK = 5 }) => {
  const bundle = store.getBundle(intentId);
  if (!bundle?.intent) return { error: "Intent not found", intentId };

  const intent = bundle.intent;
  const region = intent.region || "SG";
  const budgetUSDC = Number(intent.budget ?? intent.priceLimit ?? 0);
  const sku = intent.sku || "seat";
  const durationDays = Number(intent.durationDays ?? 3);

  let result;

  // ✅ mock 模式：直接生成 3 个候选，稳定（按 intentId seed）
  if (MOCK_CANDIDATES) {
    result = makeMockCandidates({
      seedKey: `intent:${intentId}|${sku}|${region}|${durationDays}|${budgetUSDC}`,
      sku,
      region,
      durationDays,
      budgetUSDC,
      topK: Number(topK ?? 3),
    });
  } else {
    // 尝试真实 discovery；失败/空则 fallback mock（避免 demo 翻车）
    try {
      const real = discovery.discoverCandidates({
        sku,
        region,
        durationDays,
        budgetUSDC,
        topK: Number(topK ?? 5),
        strictBudget: true,
      });

      const cands = Array.isArray(real?.candidates) ? real.candidates : [];
      result = cands.length > 0 ? real : null;
    } catch {
      result = null;
    }

    if (!result) {
      result = makeMockCandidates({
        seedKey: `intent_fallback:${intentId}|${sku}|${region}|${durationDays}|${budgetUSDC}`,
        sku,
        region,
        durationDays,
        budgetUSDC,
        topK: Number(topK ?? 3),
      });
    }
  }

  store.addTrace({
    intentId,
    type: "DISCOVERY_CANDIDATES",
    amount: "0.00",
    meta: {
      input: result.input,
      topK: result.topK,
      filteredOut: result.filteredOut,
      candidates: result.candidates,
      mock: !!result.mock,
      seed: result.seed,
    },
  });

  return result;
};

/** Tool 3: 锁定资金（Vault） */
export const confirm_and_lock_tool = async ({ intentId, amount }) => {
  const existing = checkIdempotency(intentId, "LOCK");
  if (existing) {
    return { status: "LOCKED", txHash: existing.meta?.txHash || "", cached: true };
  }

  const tx = await vault.lock(intentId, amount);

  store.addTrace({
    intentId,
    type: "LOCK",
    amount: String(amount),
    meta: { txHash: tx?.id || "" },
  });

  store.setStatus(intentId, "LOCKED");

  return { status: "LOCKED", txHash: tx?.id || "" };
};

/** Tool 4: 自动谈判 402（真闭环：402→Treasury→Proof Header→200） */
export const negotiate_402_tool = async ({
  intentId,
  targetId,
  buyerId = "buyer_demo",
  evidence = { type: "INVITE_URL", value: "https://invite.example/demo" },
  evidenceId,
}) => {
  const stableEvidenceId = evidenceId || makeEvidenceId({ intentId, targetId, evidence });

  const existingPay = checkIdempotency(intentId, "X402_PAYMENT", (t) => t.meta?.evidenceId === stableEvidenceId);
  const existingVerified = checkIdempotency(intentId, "VERIFY");

  if (existingVerified && existingPay) {
    return { success: true, verified: true, cached: true };
  }

  const traceFn = (t) => {
    store.addTrace({
      intentId,
      targetId,
      type: t.type,
      amount: t.amount || "0.00",
      meta: { ...(t.meta || {}), evidenceId: stableEvidenceId },
    });
  };

  const payFn = async ({ price, address, challengeId, domain }) => {
    await treasury.assertCanSpend(price);
    const paid = await treasury.pay(address, price); // { txHash, state }
    return { paymentProof: paid.txHash, state: paid.state, challengeId, domain };
  };

  const url = process.env.VERIFIER_GATEWAY_URL
    ? `${process.env.VERIFIER_GATEWAY_URL}/verify-access`
    : "http://localhost:3999/verify-access";

  const res = await x402PostJson({
    url,
    body: { intentId, targetId, buyerId, evidence },
    payFn,
    traceFn,
  });

  store.addTrace({
    intentId,
    targetId,
    type: "VERIFY",
    amount: "0.00",
    meta: { status: res.status, data: res.data, evidenceId: stableEvidenceId },
  });

  const verified = res.status === 200 && res.data?.ok === true;

  return {
    success: true,
    verified,
    checkHash: res.data?.entitlementCheckHash || "",
  };
};

/**
 * ✅ NEW Tool: 争议保护性暂停（不触碰资金）
 * 用于：多模态证据审计建议 PAUSE_DISPUTE 时，明确进入 PAUSED_DISPUTE，并写 PAUSE_SETTLEMENT trace。
 */
export const pause_dispute_tool = async ({ intentId, reason = "DISPUTE", meta = {} }) => {
  if (!intentId) return { error: "intentId required" };

  // 幂等：如果已经是 PAUSED_DISPUTE，就不重复写关键 trace
  const b = store.getBundle(intentId);
  const current = b?.intent?.status || b?.state || "UNKNOWN";
  if (current === "PAUSED_DISPUTE") {
    return { ok: true, cached: true, status: "PAUSED_DISPUTE" };
  }

  const t = store.pauseForDispute(intentId, {
    reason,
    meta: { ...meta, agentNoFunds: true },
    trigger: "AGENT_PROTECTIVE_ACTION",
  });

  return { ok: true, cached: false, status: "PAUSED_DISPUTE", traceId: t?.traceId || "" };
};

/** Tool 5: 视觉审计结果执行（PASSED→可进入 ACTIVE；REJECTED→保护性暂停 PAUSED_DISPUTE） */
export const apply_audit_result_tool = async ({ intentId, status, reason, extractedFacts }) => {
  // 幂等：避免重复写审计结论
  const existing = checkIdempotency(intentId, status === "PASSED" ? "POE_VERIFIED" : "POE_FAILED");
  if (existing) {
    const bundle = store.getBundle(intentId);
    const s = bundle?.intent?.status || bundle?.state || "UNKNOWN";
    return { state: s, cached: true };
  }

  if (status === "PASSED") {
    store.addTrace({
      intentId,
      type: "POE_VERIFIED",
      amount: "0.00",
      meta: { reason, facts: extractedFacts || {}, agentNoFunds: true },
    });

    // ✅ 关键：激活时补齐 streamer 需要字段（否则 ACTIVE 也跑不起来）
    const b = store.getBundle(intentId);
    const cur = b?.intent || {};

    const sellerAddress =
      cur.sellerAddress ||
      cur.sellerWallet ||
      cur.seller ||
      (process.env.DEMO_SELLER_ADDRESS || "").trim();

    if (!sellerAddress) {
      store.addTrace({
        intentId,
        type: "STREAMER_WARN",
        amount: "0.00",
        meta: { msg: "Missing sellerAddress. Set intent.sellerAddress or DEMO_SELLER_ADDRESS in .env" },
      });
      return { error: "Missing sellerAddress. Set DEMO_SELLER_ADDRESS in .env" };
    }

    const contractDays = Number(cur.contractDays || cur.durationDays || process.env.DEFAULT_CONTRACT_DAYS || 30);

    const totalRentUSDC = Number(
      cur.totalRentUSDC ||
        cur.totalAmountUSDC ||
        cur.budget ||
        cur.priceLimit ||
        process.env.DEFAULT_TOTAL_RENT_USDC ||
        30
    );

    // demo 快速触发：默认让 startAtMs 进入“首切片最后24h窗口”，方便你马上看到 probe+结算
    const demoFastStart = (process.env.DEMO_FAST_START || "1").trim() === "1";
    const isDemoMode = (process.env.DEMO_MODE || "").trim() === "1";
    const dayMs = isDemoMode ? Number(process.env.DEMO_DAY_MS || 1000) : 24 * 60 * 60 * 1000;

    const startAtMs =
      cur.startAtMs ||
      (demoFastStart
        ? Date.now() - (2 * dayMs) // 首切片3天：往回2天 -> 落在第3天的结算窗口（最后24h）
        : Date.now());

    const nextIntent = {
      ...cur,
      intentId,
      id: cur.id || intentId, // 兼容旧字段
      sellerAddress,
      contractDays,
      totalRentUSDC,
      startAtMs,
    };

    // 写回 intent（不触碰资金）
    store.saveIntent(nextIntent);

    // 状态推进：ACTIVE
    store.setStatus(intentId, "ACTIVE");

    // streamer.start 不涉及资金；保留
    await streamer.start(intentId);

    // 写一条激活 trace（方便前端/评委理解为什么 streamer 会动）
    store.addTrace({
      intentId,
      type: "INTENT_ACTIVATED",
      amount: "0.00",
      meta: { sellerAddress, contractDays, totalRentUSDC, startAtMs, demoFastStart, isDemoMode },
    });

    return { state: "ACTIVE" };
  } else {
    // ❗关键改动：REJECTED/FAILED 不再 refund，不再触碰资金
    store.addTrace({
      intentId,
      type: "POE_FAILED",
      amount: "0.00",
      meta: { reason, agentNoFunds: true },
    });

    // 保护性动作：进入争议暂停（会写 PAUSE_SETTLEMENT trace）
    const t = store.pauseForDispute(intentId, {
      reason: reason || "EVIDENCE_REJECTED",
      meta: { agentNoFunds: true },
      trigger: "EVIDENCE_AUDIT",
    });

    return { state: "PAUSED_DISPUTE", pauseTraceId: t?.traceId || "" };
  }
};

/** ✅ Tool 2c: Joy 自主选择（带硬校验 + fallback + 幂等） */
export const pick_candidate_tool = async ({ intentId, targetId, reason = "", candidates = [] }) => {
  if (!intentId) return { error: "intentId required" };
  if (!targetId) return { error: "targetId required" };
  if (!Array.isArray(candidates) || candidates.length === 0) return { error: "candidates[] required" };

  // 幂等：如果已经 pick 过，就直接返回
  const existing = checkIdempotency(intentId, "DECISION_PICK");
  if (existing) {
    return { ok: true, cached: true, picked: existing.meta?.picked };
  }

  const bundle = store.getBundle(intentId);
  if (!bundle?.intent) return { error: "Intent not found", intentId };

  const intent = bundle.intent;
  const region = intent.region || "SG";
  const budgetUSDC = Number(intent.budget ?? intent.priceLimit ?? 0);

  const chosen = candidates.find((c) => c.targetId === targetId);
  const issues = [];

  if (!chosen) issues.push("TARGET_NOT_IN_CANDIDATES");
  if (chosen && chosen.region && chosen.region !== region) issues.push("REGION_MISMATCH");
  if (chosen && budgetUSDC > 0 && Number(chosen.price) > budgetUSDC) issues.push("OVER_BUDGET");

  // fallback：从 candidates 里选一个合法且 score 最高的
  let finalPick = chosen;
  let fallbackUsed = false;

  if (issues.length > 0) {
    const valid = candidates.filter((c) => {
      if (c.region && c.region !== region) return false;
      if (budgetUSDC > 0 && Number(c.price) > budgetUSDC) return false;
      return true;
    });

    valid.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    if (valid[0]) {
      finalPick = valid[0];
      fallbackUsed = true;
    } else {
      return { error: `No valid candidates. issues=${issues.join(",")}` };
    }
  }

  // 写回 intent：把 targetId/quote 更新为 finalPick
  const nextIntent = {
    ...intent,
    targetId: finalPick.targetId,
    price: finalPick.price,
  };
  store.saveIntent(nextIntent);

  // 写 Trace：DECISION_PICK（可审计）
  store.addTrace({
    intentId,
    targetId: finalPick.targetId,
    type: "DECISION_PICK",
    amount: "0.00",
    meta: {
      llmRequested: { targetId, reason },
      validator: { ok: issues.length === 0, issues },
      fallbackUsed,
      picked: finalPick,
      candidatesTopK: candidates.slice(0, 10),
    },
  });

  return { ok: true, cached: false, picked: finalPick, fallbackUsed, issues };
};
