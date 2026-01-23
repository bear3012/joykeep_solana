// server/modules/streamer.js
// 作用：切片结算 Heartbeat 的核心逻辑（demo 可跑，生产可扩展）

import crypto from "crypto";
import * as treasury from "./treasury.js";

// ✅ tick re-entry lock (avoid concurrent ticks -> duplicate probe/pay/traces)
const TICK_LOCK_KEY = "__JOYKEEP_STREAMER_TICKING";

/**
 * @typedef {any} Trace
 * @typedef {(t: Trace) => boolean} TraceFilter
 */

// ---- awaited store helpers (critical for dedupe across ticks)
async function addTraceA(store, obj) {
  if (!store || typeof store.addTrace !== "function") return;
  await Promise.resolve(store.addTrace(obj));
}
async function saveIntentA(store, obj) {
  if (!store || typeof store.saveIntent !== "function") return;
  await Promise.resolve(store.saveIntent(obj));
}
async function setStatusA(store, intentId, status) {
  if (!store || typeof store.setStatus !== "function") return;
  await Promise.resolve(store.setStatus(intentId, status));
}
async function pauseForDisputeA(store, intentId, payload) {
  if (!store || typeof store.pauseForDispute !== "function") return false;
  await Promise.resolve(store.pauseForDispute(intentId, payload));
  return true;
}

// ---- small helpers
function n(v, def = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}
function s(v, def = "") {
  return (v ?? def).toString();
}
function toFixed6(x) {
  return (Math.round(Number(x) * 1e6) / 1e6).toFixed(6);
}

// ✅ sliceIndex compare helper (handles string/number mismatch)
function sameSlice(t, sliceIndex) {
  return n(t?.meta?.sliceIndex, -999999) === n(sliceIndex, -999999);
}

// ✅ deterministic rand must use 48-bit safely (JS bitops are 32-bit only)
function seededRand01(seedStr) {
  const h = crypto.createHash("sha256").update(seedStr).digest();
  const v =
    (BigInt(h[0]) << 40n) |
    (BigInt(h[1]) << 32n) |
    (BigInt(h[2]) << 24n) |
    (BigInt(h[3]) << 16n) |
    (BigInt(h[4]) << 8n) |
    BigInt(h[5]);
  return Number(v) / Number(0xffffffffffffn);
}
function seededShuffle(arr, seed) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const r = seededRand01(`${seed}:${i}`);
    const j = Math.floor(r * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---- Demo clock
function isDemoMode() {
  return (process.env.DEMO_MODE || "").trim() === "1";
}
function dayMs() {
  const demo = isDemoMode();
  if (!demo) return 24 * 60 * 60 * 1000;
  return n(process.env.DEMO_DAY_MS, 1000);
}
function hourMs() {
  const demo = isDemoMode();
  if (!demo) return 60 * 60 * 1000;
  const fallback = Math.max(1, Math.floor(dayMs() / 24));
  return n(process.env.DEMO_HOUR_MS, fallback);
}
function settlementWindowMs() {
  return 24 * hourMs();
}
function minAttemptMs() {
  return n(process.env.DEMO_MIN_ATTEMPT_MS, 800);
}

// ✅ dispute window (seller counter evidence time)
function disputeWindowMs() {
  const demo = isDemoMode();
  // ✅ CHANGE: demo 默认拉长，避免 PAUSED_DISPUTE 2秒就超时退款导致“看不到 dispute 阶段”
  // demo: default 60 "days" ; prod: default 72h
  const def = demo ? 60 * dayMs() : 72 * 60 * 60 * 1000;
  return n(process.env.DISPUTE_WINDOW_MS, def);
}

// ---- fees
function getGasFeeUSDC() {
  return n(process.env.DEMO_GAS_FEE_USDC, 0);
}
function getProbeFeeUSDCFromEnv() {
  return n(process.env.X402_DEMO_PRICE, 0.001);
}
function getSellerAddress(intent) {
  return s(intent.sellerAddress || intent.seller || process.env.DEMO_SELLER_ADDRESS || "").trim();
}

// ---- fee cap & force-exec helpers
function getFirstProbeFeeUSDC(it, probeFeeNow) {
  const v = n(it.firstProbeFeeUSDC, 0);
  return v > 0 ? v : probeFeeNow;
}
function probeFeeCapUSDC(firstProbeFee) {
  return firstProbeFee * 1.3;
}
function getAnchorFeeUSDC(it, gasFeeNow) {
  const v = n(it.anchorFeeUSDC, 0);
  return v > 0 ? v : gasFeeNow;
}
function costSpikeThresholdUSDC(firstProbeFee, anchorFee) {
  return (firstProbeFee + anchorFee) * 1.3;
}

// ---- idempotency via traces
/**
 * @param {any} store
 * @param {string} intentId
 * @param {string} type
 * @param {TraceFilter=} filterFn
 */
function hasTrace(store, intentId, type, filterFn) {
  const ts = store.getTraces(intentId) || [];
  return ts.find((/** @type {any} */ t) => t?.type === type && (!filterFn || filterFn(t)));
}

/**
 * @param {any} store
 * @param {string} intentId
 * @param {string} type
 * @param {TraceFilter=} filterFn
 */
function getLastTrace(store, intentId, type, filterFn) {
  const ts = store.getTraces(intentId) || [];
  for (let i = ts.length - 1; i >= 0; i--) {
    const t = ts[i];
    if (!t || t.type !== type) continue;
    if (filterFn && !filterFn(t)) continue;
    return t;
  }
  return null;
}

// ✅ unified pause helper (uses store.pauseForDispute if available)
async function pauseSettlement(store, intentId, { reason, sliceIndex, idemKey, meta = {}, patch = {} } = {}) {
  const used = await pauseForDisputeA(store, intentId, {
    reason: reason || "DISPUTE",
    trigger: "STREAMER",
    meta: { sliceIndex, idempotencyKey: idemKey, ...meta },
    patch,
  });
  if (used) return;

  await setStatusA(store, intentId, "PAUSED_DISPUTE");
  await addTraceA(store, {
    intentId,
    type: "PAUSE_SETTLEMENT",
    amount: "0.000000",
    meta: { sliceIndex, reason, idempotencyKey: idemKey, ...meta },
  });

  // best-effort patch for older store
  if (store && typeof store.getIntentBundle === "function" && typeof store.saveIntent === "function") {
    try {
      const b = store.getIntentBundle(intentId);
      const it = b?.intent;
      if (it) await saveIntentA(store, { ...it, status: "PAUSED_DISPUTE", ...patch });
    } catch {}
  }
}

// ✅ feeSpent accumulator (buyer-funded narrative)
async function bumpFeeSpentUSDC(store, it, delta) {
  const d = n(delta, 0);
  if (!(d > 0)) return it;
  const cur = n(it.feeSpentUSDC, 0);
  const nextVal = cur + d;
  const next = { ...it, feeSpentUSDC: toFixed6(nextVal) };
  try {
    await saveIntentA(store, next);
  } catch {}
  return next;
}

// ✅ Refund scheme A: internal ledger receipt (no onchain refund tx)
function calcRemainingRefundableUSDC(it) {
  const total = n(it.totalRentUSDC || it.budget || "0", 0);
  const released = n(it.releasedUSDC, 0);
  const refunded = n(it.refundedUSDC, 0);
  const feeSpent = n(it.feeSpentUSDC, 0);
  return Math.max(0, total - released - feeSpent - refunded);
}

// ✅ (optional) in-process refund lock to avoid double issue from tick + API
const REFUND_LOCK_KEY = "__JOYKEEP_REFUND_LOCKS";
function getRefundLocks() {
  if (!globalThis[REFUND_LOCK_KEY]) globalThis[REFUND_LOCK_KEY] = new Set();
  return globalThis[REFUND_LOCK_KEY];
}

// ✅ EXPORT: so app.js can trigger refund immediately for dispute close (Scheme A)
export function executeRefundLedger(store, it, { reason = "REFUND", meta = {} } = {}) {
  const intentId = it.intentId || it.id;
  const receiptId = `refund_receipt:${intentId}`;
  const idempotencyKey = `refund:${intentId}`;

  // ✅ in-process lock (avoid double issue from tick + API)
  const locks = getRefundLocks();
  if (locks.has(intentId)) {
    try {
      const existing = hasTrace(store, intentId, "REFUND_REMAINING");
      if (existing?.meta?.receiptId) {
        return {
          status: "EXECUTED",
          receiptId: existing.meta.receiptId,
          idempotencyKey: existing.meta.idempotencyKey || idempotencyKey,
          amountUSDC: n(existing.meta.amountUSDC, 0),
          reason: existing.meta.reason || reason,
        };
      }
    } catch {}
    return { status: "PENDING", receiptId, idempotencyKey, amountUSDC: 0, reason };
  }

  locks.add(intentId);
  try {
    if (it?.refund?.status === "EXECUTED") return it.refund;

    const existing = hasTrace(store, intentId, "REFUND_REMAINING");
    if (existing?.meta?.receiptId) {
      const refund0 = {
        status: "EXECUTED",
        receiptId: existing.meta.receiptId,
        idempotencyKey: existing.meta.idempotencyKey || idempotencyKey,
        amountUSDC: n(existing.meta.amountUSDC, 0),
        reason: existing.meta.reason || reason,
      };
      void Promise.resolve(store.saveIntent({ ...it, refund: refund0, status: it.status || "PAUSED_DISPUTE" }));
      return refund0;
    }

    const amount = calcRemainingRefundableUSDC(it);
    void Promise.resolve(
      store.addTrace({
        intentId,
        targetId: it.targetId || "tg_demo",
        type: "REFUND_REMAINING",
        amount: toFixed6(amount),
        meta: {
          amountUSDC: toFixed6(amount),
          receiptId,
          idempotencyKey,
          reason,
          feeSpentUSDC: toFixed6(n(it.feeSpentUSDC, 0)),
          releasedUSDC: toFixed6(n(it.releasedUSDC, 0)),
          refundedUSDC: toFixed6(n(it.refundedUSDC, 0)),
          ...meta,
        },
        proof: {
          receiptId,
          amountUSDC: toFixed6(amount),
          reason,
        },
      })
    );

    const refund = {
      status: "EXECUTED",
      receiptId,
      idempotencyKey,
      amountUSDC: Number(toFixed6(amount)),
      reason,
    };

    void Promise.resolve(
      store.saveIntent({
        ...it,
        refundedUSDC: toFixed6(n(it.refundedUSDC, 0) + amount),
        refund,
      })
    );

    return refund;
  } finally {
    locks.delete(intentId);
  }
}

// ---- slice plan builder
// ✅ 支持范围：30天的整数倍（30/60/90/.../360）+ 365（1Y）
function isSupportedContractDays(d) {
  if (d === 365) return true;
  return d >= 30 && d <= 360 && d % 30 === 0;
}
function normalizeContractDays(rawDays) {
  const v = Number(rawDays);
  const d = Number.isFinite(v) ? Math.floor(v) : NaN;
  if (Number.isFinite(d) && isSupportedContractDays(d)) return d;
  const demo = isDemoMode();
  return demo ? 30 : 90;
}
function buildSlicePlan(intentId, contractDays) {
  const days = normalizeContractDays(contractDays);
  const first = 3;
  const last = 3;
  const midDays = days - first - last;
  if (midDays <= 0) return [{ days, kind: "ALL" }];

  // find minimal b (5-day slices) such that midDays = 4a + 5b
  let b = -1;
  const maxB = Math.min(24, Math.floor(midDays / 5));
  for (let k = 0; k <= maxB; k++) {
    const rest = midDays - 5 * k;
    if (rest >= 0 && rest % 4 === 0) {
      b = k;
      break;
    }
  }

  // fallback: degrade to (mostly 4d) and absorb remainder
  if (b < 0) {
    const midSlices = [];
    let rem = midDays;
    while (rem >= 4) {
      midSlices.push(4);
      rem -= 4;
    }
    if (rem > 0) midSlices[midSlices.length - 1] += rem;

    const plan0 = [{ days: first, kind: "FIRST_3D" }];
    for (let i = 0; i < midSlices.length; i++) {
      const d = midSlices[i];
      const kind = i === 0 ? "EARLY_4D" : i === midSlices.length - 1 ? "LATE_4D" : d === 5 ? "MID_5D" : "MID_4D";
      plan0.push({ days: d, kind, midIndex: i });
    }
    plan0.push({ days: last, kind: "LAST_3D" });
    return plan0;
  }

  const a = (midDays - 5 * b) / 4;
  const midCount = a + b;
  const midSlices = new Array(midCount).fill(4);

  if (b > 0) {
    // only middle region eligible (exclude first/last mid slice)
    const eligible = [];
    for (let i = 1; i <= midCount - 2; i++) eligible.push(i);
    const shuffled = seededShuffle(eligible, `sliceplan:${intentId}`);
    const picks = shuffled.slice(0, b);
    for (const i of picks) midSlices[i] = 5;
  }

  const plan = [];
  plan.push({ days: first, kind: "FIRST_3D" });
  for (let i = 0; i < midSlices.length; i++) {
    const d = midSlices[i];
    let kind = "MID_4D";
    if (i === 0) kind = "EARLY_4D";
    else if (i === midSlices.length - 1) kind = "LATE_4D";
    else kind = d === 5 ? "MID_5D" : "MID_4D";
    plan.push({ days: d, kind, midIndex: i });
  }
  plan.push({ days: last, kind: "LAST_3D" });
  return plan;
}

// ---- public API
export async function start(intentId) {
  console.log(`🌊 [Streamer] Stream STARTED for ${intentId}`);
  return true;
}

// ---- helper: get paid probe fee for this slice (best effort)
function getPaidProbeFeeUSDC(store, it, intentId, sliceIndex) {
  // 1) intent cached
  const idx = n(it?.probePaidFeeSliceIndex, -1);
  if (idx === n(sliceIndex, -1)) {
    const v = n(it?.probePaidFeeUSDC, 0);
    if (v > 0) return v;
  }
  // 2) from X402_PAID trace (written by x402-client)
  const x = hasTrace(store, intentId, "X402_PAID", (/** @type {any} */ t) => sameSlice(t, sliceIndex));
  const v2 = n(x?.amount, 0);
  if (v2 > 0) return v2;
  return 0;
}

// ✅ DEMO: deterministic probe plan when probeOnce is missing
function demoProbePlan(sliceIndex) {
  // default: slice0 ACTIVE -> payout; slice1 INCONCLUSIVE -> dispute
  const inconclusiveIdx = n(process.env.DEMO_INCONCLUSIVE_SLICE_INDEX, 1);
  if (n(sliceIndex, -1) === inconclusiveIdx) return "INCONCLUSIVE";
  return "ACTIVE";
}

/**
 * ✅ NEW: DEMO 强制探针脚本（解决“你接上 probeOnce 后 demoProbePlan 不生效”的老问题）
 *
 * 默认行为（DEMO_MODE=1 且未配置时）：
 * - slice0 => ACTIVE（允许走 probe+pay）
 * - slice1 => INCONCLUSIVE（直接进入 PAUSED_DISPUTE）
 *
 * 控制项：
 * - DEMO_FORCE_PROBE_PLAN=0  关闭强制（完全按 probeOnce 真实结果）
 * - DEMO_PROBE_SCRIPT=ACTIVE,INCONCLUSIVE,ACTIVE,...  按 sliceIndex 映射
 * - 若无 DEMO_PROBE_SCRIPT，则 fallback 到 DEMO_INCONCLUSIVE_SLICE_INDEX（你的旧配置）
 */
function shouldForceDemoProbePlan() {
  if (!isDemoMode()) return false;
  const v = String(process.env.DEMO_FORCE_PROBE_PLAN ?? "1").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}
function normalizeDemoProbeStatus(x) {
  const u = String(x || "").trim().toUpperCase();
  if (!u) return "";
  if (u === "A" || u === "OK" || u === "ACTIVE") return "ACTIVE";
  if (u === "I" || u === "INC" || u === "INCONCLUSIVE" || u === "FAIL") return "INCONCLUSIVE";
  if (u === "R" || u === "REVOKED" || u === "REVOKE") return "REVOKED";
  return "";
}
function parseDemoProbeScript() {
  const raw = String(process.env.DEMO_PROBE_SCRIPT || "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((x) => normalizeDemoProbeStatus(x))
    .filter(Boolean);
}
function demoPlannedProbeStatus(sliceIndex) {
  const script = parseDemoProbeScript();
  if (script.length > 0) {
    // 超出长度时，复用最后一个（方便你只写 "ACTIVE,INCONCLUSIVE"）
    const idx = Math.max(0, Math.min(script.length - 1, n(sliceIndex, 0)));
    return script[idx] || "INCONCLUSIVE";
  }
  // 兼容旧逻辑：只用一个 index 指定 inconclusive
  return demoProbePlan(sliceIndex);
}

// ✅ NEW: helpers for dispute-evidence triggered probe + AI gate
function traceTs(t) {
  return n(t?.ts ?? t?.meta?.ts ?? t?.meta?.atMs ?? t?.meta?.createdAtMs ?? 0, 0);
}
function evidenceIdOf(t) {
  return String(t?.meta?.evidenceId || t?.meta?.id || t?.meta?.receiptId || "").trim();
}
function actorOf(t) {
  return String(t?.meta?.actor || t?.meta?.by || "").trim().toLowerCase();
}
function getDemoDisputeProbeMockMode() {
  // FAIL | OK | AUTO
  return String(process.env.DEMO_DISPUTE_PROBE_MOCK || "FAIL").trim().toUpperCase();
}
function classifyProbeFromProbeOnce(pr) {
  const httpStatus = n(pr?.status ?? pr?.data?.status, 0);
  const stateUpper = String(pr?.state || "").toUpperCase();
  if (stateUpper === "REVOKED" || httpStatus === 403 || httpStatus === 410) {
    return { statusText: "REVOKED", probeOk: false, httpStatus, stateUpper };
  }
  if (stateUpper === "ACTIVE" || httpStatus === 200 || pr?.ok === true) {
    return { statusText: "ACTIVE", probeOk: true, httpStatus, stateUpper };
  }
  return { statusText: "INCONCLUSIVE", probeOk: false, httpStatus, stateUpper };
}

function aiGateMinConf() {
  // demo 默认 0（方便演示不卡）；prod 默认 0.6
  const demo = isDemoMode();
  const def = demo ? 0 : 0.6;
  return Math.max(0, Math.min(1, n(process.env.EVIDENCE_AI_GATE_MIN_CONF, def)));
}
function demoAiGateMock() {
  // PASS | FAIL | AUTO
  return String(process.env.DEMO_EVIDENCE_AI_GATE_MOCK || "AUTO").trim().toUpperCase();
}

/**
 * 从一段文本里尽量提取 JSON 对象（LLM 输出经常是 “```json ...```” 或前后带说明）
 * @param {string} txt
 */
function extractJsonObject(txt) {
  const s0 = String(txt || "").trim();
  if (!s0) return null;
  // 先尝试直接 parse
  try {
    return JSON.parse(s0);
  } catch {}

  // 再尝试抓第一个 { ... }
  const m = s0.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

/**
 * 找到与 evidenceId 匹配的 AI 分析 trace，并给出 gate 决策
 * gate 通过：analysis ok && confidence >= minConf（confidence 缺失时视为通过）
 *
 * @param {any} store
 * @param {string} intentId
 * @param {string} evidenceId
 */
function getAIGateForEvidence(store, intentId, evidenceId) {
  const minConf = aiGateMinConf();
  const a = getLastTrace(
    store,
    intentId,
    "EVIDENCE_AI_ANALYSIS",
    (/** @type {any} */ t) => String(t?.meta?.evidenceId || "") === String(evidenceId || "")
  );
  if (!a) return { has: false, passed: false, minConf, confidence: null, supportsSeller: null, raw: null, trace: null };

  const ok = !!a?.meta?.ok && !a?.meta?.skipped;
  const preview = String(a?.meta?.text || a?.meta?.output || a?.meta?.preview || "");
  const parsed = extractJsonObject(preview);

  const confidence =
    parsed && typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : null;

  const supportsSeller =
    parsed && typeof parsed.supportsSeller === "boolean" ? parsed.supportsSeller : null;

  const passed = ok && (confidence === null ? true : confidence >= minConf);

  return {
    has: true,
    passed,
    minConf,
    confidence,
    supportsSeller,
    raw: parsed,
    trace: a,
  };
}

export async function tick({ store, probeOnce }) {
  // ✅ prevent concurrent overlapping tick() executions
  if (globalThis[TICK_LOCK_KEY]) return;
  globalThis[TICK_LOCK_KEY] = true;

  try {
    const activeSet = globalThis.__JOYKEEP_ACTIVE_SET;

    // ✅ enumerate intents (ACTIVE + PAUSED_DISPUTE + REVOKED) if store supports it
    const intents = [];
    if (store && typeof store.listIntentsByStatus === "function") {
      const a = store.listIntentsByStatus("ACTIVE") || [];
      const p = store.listIntentsByStatus("PAUSED_DISPUTE") || [];
      const r = store.listIntentsByStatus("REVOKED") || [];
      const seen = new Set();
      for (const it of [...a, ...p, ...r]) {
        const id = it?.intentId || it?.id;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        intents.push(it);
      }
    } else {
      // fallback: KEEP OLD BEHAVIOR but include PAUSED_DISPUTE/REVOKED (critical)
      const map = (store && (store.intents || store._intents || store.__intents || store._intentsMap)) || null;
      if (map && typeof map.values === "function") {
        for (const intent of map.values()) {
          if (!intent) continue;
          const st = String(intent.status || "UNKNOWN").toUpperCase();
          if (st === "ACTIVE" || st === "PAUSED_DISPUTE" || st === "REVOKED") intents.push(intent);
        }
      } else if (activeSet && activeSet instanceof Set) {
        for (const intentId of Array.from(activeSet)) {
          const b = store.getIntentBundle(intentId);
          if (!b?.intent) continue;
          const st = String(b.intent.status || b.status || "").toUpperCase();
          if (st !== "ACTIVE" && st !== "PAUSED_DISPUTE" && st !== "REVOKED") continue;
          intents.push(b.intent);
        }
      } else {
        return;
      }
    }

    const now = Date.now();
    const dm = dayMs();
    const demo = isDemoMode();

    for (const intent of intents) {
      const intentId = intent.intentId || intent.id;
      if (!intentId) continue;

      // Reload latest
      const b0 = store.getIntentBundle(intentId);
      const it0 = b0?.intent || intent;

      // ✅ Stage2: dispute timeout / evidence-gated probe -> refund (scheme A)
      if ((it0.status || "") === "PAUSED_DISPUTE") {
        const until = n(it0.sellerEvidenceUntilMs, 0);
        const sellerOk = !!it0.sellerCounterEvidenceOk;

        if (it0?.refund?.status === "EXECUTED" || hasTrace(store, intentId, "REFUND_REMAINING")) {
          if (activeSet && activeSet instanceof Set) activeSet.delete(intentId);
          continue;
        }

        // ✅ 证据触发：必须先 AI 分析通过 gate，才会进入 dispute probe
        const ev = getLastTrace(store, intentId, "EVIDENCE_SUBMITTED");
        if (ev) {
          const pausedAt = n(it0.pausedAtMs, 0);
          const evTs = traceTs(ev) || now;
          const evActor = actorOf(ev) || "buyer";
          const evId = evidenceIdOf(ev);
          const isAfterPause = pausedAt > 0 ? evTs >= pausedAt : true;

          // one evidence -> one probe (idempotent)
          const probeKey = evId ? `evidence:${evId}` : `evidence_ts:${evTs}`;
          const actionKey = `dispute_probe:${intentId}:${probeKey}`;

          const alreadyDispute = hasTrace(
            store,
            intentId,
            "DISPUTE_EVIDENCE_PROBE_RESULT",
            (/** @type {any} */ t) => String(t?.meta?.probeKey || "") === probeKey
          );

          // ---- AI gate (idempotent)
          const gateTrace = hasTrace(
            store,
            intentId,
            "DISPUTE_EVIDENCE_AI_GATE",
            (/** @type {any} */ t) => String(t?.meta?.probeKey || "") === probeKey
          );

          let gate = { has: false, passed: false, minConf: aiGateMinConf(), confidence: null, supportsSeller: null, raw: null, trace: null };
          if (evId) {
            gate = getAIGateForEvidence(store, intentId, evId);
          }

          // DEMO：如果你没开 analyze，也别卡死（可用 DEMO_EVIDENCE_AI_GATE_MOCK=PASS/FAIL 控制）
          let demoMockUsed = false;
          if (demo && !gate.has) {
            const mm = demoAiGateMock();
            if (mm === "PASS" || mm === "FAIL") {
              demoMockUsed = true;
              gate = {
                ...gate,
                has: true,
                passed: mm === "PASS",
                confidence: mm === "PASS" ? 1 : 0,
                raw: { simulated: true, demoEvidenceAIGateMock: mm },
              };
            }
          }

          if (!gateTrace) {
            await addTraceA(store, {
              intentId,
              targetId: it0.targetId || "tg_demo",
              type: "DISPUTE_EVIDENCE_AI_GATE",
              amount: "0.00",
              meta: {
                probeKey,
                evidenceId: evId || "",
                evidenceTs: evTs,
                actor: evActor,
                pausedAtMs: pausedAt || 0,
                gatePassed: !!gate.passed,
                minConf: gate.minConf,
                confidence: gate.confidence,
                supportsSeller: gate.supportsSeller,
                demoMockUsed,
                note: gate.has
                  ? "AI gate evaluated (must pass before dispute probe)."
                  : "AI gate missing (no EVIDENCE_AI_ANALYSIS).",
                raw: gate.raw || null,
              },
            });
          }

          // ✅ 只有在 PAUSED_DISPUTE + AI gate 通过 + 未 probe 过 才会做 dispute probe
          if (isAfterPause && gate.passed && !alreadyDispute) {
            let usedMock = false;
            let raw = null;
            let httpStatus = 0;
            let stateUpper = "";
            let statusText = "INCONCLUSIVE";
            let probeOk = false;

            try {
              const mm = demo ? getDemoDisputeProbeMockMode() : "AUTO";
              if (demo && (mm === "OK" || mm === "FAIL")) {
                usedMock = true;
                statusText = mm === "OK" ? "ACTIVE" : "INCONCLUSIVE";
                probeOk = statusText === "ACTIVE";
                httpStatus = probeOk ? 200 : 0;
                stateUpper = statusText;
                raw = { simulated: true, demoDisputeProbeMock: mm, note: "dispute probe mock" };
              } else if (typeof probeOnce === "function") {
                const pr = await probeOnce(it0, {
                  intentId,
                  targetId: it0.targetId || "tg_demo",
                  sliceIndex: n(it0.sliceIndex, 0),
                  actionKey, // stable key (x402 caching / idempotency)
                });
                raw = pr;
                const cls = classifyProbeFromProbeOnce(pr);
                statusText = cls.statusText;
                probeOk = cls.probeOk;
                httpStatus = cls.httpStatus;
                stateUpper = cls.stateUpper;
              } else {
                usedMock = demo;
                statusText = "INCONCLUSIVE";
                probeOk = false;
                raw = { simulated: usedMock, note: "probeOnce missing; treat as INCONCLUSIVE" };
              }
            } catch (e) {
              statusText = "INCONCLUSIVE";
              probeOk = false;
              raw = { error: e?.message || String(e) };
            }

            await addTraceA(store, {
              intentId,
              targetId: it0.targetId || "tg_demo",
              type: "DISPUTE_EVIDENCE_PROBE_RESULT",
              amount: "0.00",
              meta: {
                probeKey,
                actionKey,
                evidenceId: evId || "",
                evidenceTs: evTs || 0,
                actor: evActor || "buyer",
                pausedAtMs: pausedAt || 0,
                statusText,
                probeOk,
                httpStatus,
                state: stateUpper,
                usedMock,
                aiGate: {
                  passed: true,
                  minConf: gate.minConf,
                  confidence: gate.confidence,
                  supportsSeller: gate.supportsSeller,
                  demoMockUsed,
                },
                raw,
              },
            });

            // ✅ ALSO EMIT PROBE_* for UI timeline (isolated from payout gating)
            {
              const curSliceIndex = n(it0.sliceIndex, 0);
              /** @type {TraceFilter} */
              const disputeProbeFilter = (/** @type {any} */ t) =>
                sameSlice(t, curSliceIndex) && !!t?.meta?.disputeProbe && String(t?.meta?.probeKey || "") === probeKey;

              const commonMeta = {
                sliceIndex: curSliceIndex,
                disputeProbe: true,
                stage: "DISPUTE_EVIDENCE",
                probeKey,
                evidenceId: evId || "",
                statusText,
                probeOk,
                httpStatus,
                idempotencyKey: actionKey,
              };

              if (!hasTrace(store, intentId, "PROBE_ATTEMPT", disputeProbeFilter)) {
                await addTraceA(store, { intentId, targetId: it0.targetId || "tg_demo", type: "PROBE_ATTEMPT", amount: "0.00", meta: commonMeta });
              }
              if (!hasTrace(store, intentId, "PROBE_RESULT", disputeProbeFilter)) {
                await addTraceA(store, { intentId, targetId: it0.targetId || "tg_demo", type: "PROBE_RESULT", amount: "0.00", meta: commonMeta });
              }
            }

            if (!probeOk) {
              // fail => refund now
              await addTraceA(store, {
                intentId,
                targetId: it0.targetId || "tg_demo",
                type: "DISPUTE_CLOSED",
                amount: "0.00",
                meta: {
                  action: "REFUND",
                  reason: "EVIDENCE_PROBE_FAILED",
                  probeKey,
                  evidenceId: evId || "",
                  statusText,
                  usedMock,
                  nowMs: now,
                },
              });

              const it1 = {
                ...it0,
                status: "REVOKED",
                disputeResolvedAtMs: now,
                disputeCloseReason: "EVIDENCE_PROBE_FAILED",
                disputeProbeKey: probeKey,
                disputeProbeStatusText: statusText,
              };

              await setStatusA(store, intentId, "REVOKED");
              await saveIntentA(store, it1);

              executeRefundLedger(store, it1, {
                reason: "EVIDENCE_PROBE_FAILED",
                meta: { probeKey, evidenceId: evId || "", statusText, usedMock },
              });

              if (activeSet && activeSet instanceof Set) activeSet.delete(intentId);
              continue;
            }

            // success (ACTIVE) => resume ACTIVE (no refund)
            await addTraceA(store, {
              intentId,
              targetId: it0.targetId || "tg_demo",
              type: "DISPUTE_CLOSED",
              amount: "0.00",
              meta: {
                action: "RESUME",
                reason: "EVIDENCE_PROBE_ACTIVE",
                probeKey,
                evidenceId: evId || "",
                statusText,
                usedMock,
                nowMs: now,
              },
            });

            const it1 = {
              ...it0,
              status: "ACTIVE",
              disputeResolvedAtMs: now,
              disputeCloseReason: "EVIDENCE_PROBE_ACTIVE",
              // clear pause window to avoid timeout path
              sellerEvidenceUntilMs: 0,
              sellerCounterEvidenceOk: false,
              pausedAtMs: 0,
            };

            await setStatusA(store, intentId, "ACTIVE");
            await saveIntentA(store, it1);
            continue;
          }

          // ✅ BACKFILL: if DISPUTE_EVIDENCE_PROBE_RESULT exists but PROBE_* missing, emit PROBE_* without re-probing
          if (isAfterPause && alreadyDispute) {
            const dr = alreadyDispute;
            const curSliceIndex = n(it0.sliceIndex, 0);
            const statusText2 = String(dr?.meta?.statusText || "INCONCLUSIVE");
            const probeOk2 = !!dr?.meta?.probeOk;
            const httpStatus2 = n(dr?.meta?.httpStatus, 0);

            /** @type {TraceFilter} */
            const disputeProbeFilter2 = (/** @type {any} */ t) =>
              sameSlice(t, curSliceIndex) && !!t?.meta?.disputeProbe && String(t?.meta?.probeKey || "") === probeKey;

            const commonMeta2 = {
              sliceIndex: curSliceIndex,
              disputeProbe: true,
              stage: "DISPUTE_EVIDENCE",
              probeKey,
              evidenceId: evId || "",
              statusText: statusText2,
              probeOk: probeOk2,
              httpStatus: httpStatus2,
              idempotencyKey: String(dr?.meta?.actionKey || actionKey || ""),
            };

            if (!hasTrace(store, intentId, "PROBE_ATTEMPT", disputeProbeFilter2)) {
              await addTraceA(store, { intentId, targetId: it0.targetId || "tg_demo", type: "PROBE_ATTEMPT", amount: "0.00", meta: commonMeta2 });
            }
            if (!hasTrace(store, intentId, "PROBE_RESULT", disputeProbeFilter2)) {
              await addTraceA(store, { intentId, targetId: it0.targetId || "tg_demo", type: "PROBE_RESULT", amount: "0.00", meta: commonMeta2 });
            }
          }
        }

        // timeout path (seller never counters) => refund
        // ✅ 保留：如果窗口到期还没解决（也没 refund），并且 sellerOk=false，则自动 refund
        if (until > 0 && now >= until && !sellerOk) {
          await addTraceA(store, {
            intentId,
            targetId: it0.targetId || "tg_demo",
            type: "DISPUTE_TIMEOUT_REFUND",
            amount: "0.00",
            meta: { sellerEvidenceUntilMs: until, nowMs: now },
          });

          const it1 = {
            ...it0,
            status: "REVOKED",
            disputeResolvedAtMs: now,
            disputeCloseReason: "NO_COUNTER_EVIDENCE",
          };

          await setStatusA(store, intentId, "REVOKED");
          await saveIntentA(store, it1);

          executeRefundLedger(store, it1, {
            reason: "NO_COUNTER_EVIDENCE",
            meta: { sellerEvidenceUntilMs: until },
          });

          if (activeSet && activeSet instanceof Set) activeSet.delete(intentId);
          continue;
        }

        continue;
      }

      // ✅ REVOKED: finalize refund if needed then stop
      if ((it0.status || "") === "REVOKED") {
        if (!(it0?.refund?.status === "EXECUTED") && !hasTrace(store, intentId, "REFUND_REMAINING")) {
          executeRefundLedger(store, it0, { reason: "REVOKED", meta: { from: "STATUS_REVOKED" } });
        }
        if (activeSet && activeSet instanceof Set) activeSet.delete(intentId);
        continue;
      }

      // Ensure plan persisted in intent (ACTIVE)
      const contractDays = normalizeContractDays(it0.contractDays || it0.durationDays || process.env.DEFAULT_CONTRACT_DAYS || 90);

      let plan = it0.slicePlan;
      if (!Array.isArray(plan) || plan.length === 0) {
        plan = buildSlicePlan(intentId, contractDays);
        const next = {
          ...it0,
          contractDays,
          durationDays: contractDays,
          slicePlan: plan,
          sliceIndex: 0,
          carryFeesUSDC: s(it0.carryFeesUSDC || "0"),
          delayDebt: !!it0.delayDebt,
          carryRentUSDC: s(it0.carryRentUSDC || "0"),
          cooldownLeft: n(it0.cooldownLeft || 0, 0),
          firstProbeFeeUSDC: s(it0.firstProbeFeeUSDC || "0"),
          anchorFeeUSDC: s(it0.anchorFeeUSDC || "0"),
          releasedUSDC: s(it0.releasedUSDC || "0"),
          refundedUSDC: s(it0.refundedUSDC || "0"),
          feeSpentUSDC: s(it0.feeSpentUSDC || "0"),
          // probe retry state (per slice)
          probeAttemptSliceIndex: -1,
          probeAttemptCount: 0,
          probeNextAttemptAtMs: 0,
          // paid fee cache (per slice)
          probePaidFeeSliceIndex: -1,
          probePaidFeeUSDC: "0.000000",
        };

        if (!next.startAtMs) {
          next.startAtMs = now;
          const fast = (process.env.DEMO_FAST_START || "").trim() === "1";
          if (fast && demo) {
            const firstSliceMs = plan[0].days * dm;
            const win = settlementWindowMs();
            next.startAtMs = Math.max(0, now + win - firstSliceMs);
          }
        }

        next.nextDueAtMs = next.startAtMs + plan[0].days * dm;
        await saveIntentA(store, next);
      }

      // Reload after save
      const b2 = store.getIntentBundle(intentId);
      let it = b2?.intent || it0;

      const sliceIndex = n(it.sliceIndex, 0);
      const planArr = it.slicePlan || plan || [];
      const slice = planArr[sliceIndex];

      // ✅ end of plan -> mark FINISHED (awaited)
      if (!slice) {
        const planLen = Array.isArray(planArr) ? planArr.length : 0;
        if (!hasTrace(store, intentId, "STREAM_FINISHED")) {
          await addTraceA(store, {
            intentId,
            type: "STREAM_FINISHED",
            amount: "0.00",
            meta: { contractDays, sliceIndex, planLen, reason: "END_OF_SLICE_PLAN" },
          });
        }
        await setStatusA(store, intentId, "FINISHED");
        await saveIntentA(store, { ...it, status: "FINISHED", finishedAtMs: now, nextDueAtMs: 0 });
        if (activeSet && activeSet instanceof Set) activeSet.delete(intentId);
        continue;
      }

      const dueAtMs = n(it.nextDueAtMs, 0);
      if (dueAtMs <= 0) continue;

      // Probe Window: only operate in last 24h of the slice
      const windowStartMs = dueAtMs - settlementWindowMs();
      if (now < windowStartMs) continue;

      const isDue = now >= dueAtMs;
      const idemKey = `slice:${intentId}:${sliceIndex}`;
      const delayDebt = !!it.delayDebt;
      const cooldownLeft = n(it.cooldownLeft, 0);
      const carryRent = n(it.carryRentUSDC, 0);
      const probeFeeNow = getProbeFeeUSDCFromEnv(); // quoted baseline
      const gasFeeNow = getGasFeeUSDC();

      // ✅ anchorFee baseline persist once
      if (n(it.anchorFeeUSDC, 0) <= 0) {
        await saveIntentA(store, { ...it, anchorFeeUSDC: toFixed6(gasFeeNow) });
        const b2a = store.getIntentBundle(intentId);
        it = b2a?.intent || it;
      }

      const firstProbeFee = getFirstProbeFeeUSDC(it, probeFeeNow);
      const cap = probeFeeCapUSDC(firstProbeFee);
      const estFee = probeFeeNow + gasFeeNow;
      const anchorFee = getAnchorFeeUSDC(it, gasFeeNow);
      const spikeTh = costSpikeThresholdUSDC(firstProbeFee, anchorFee);

      const isSliceA = sliceIndex % 3 === 0;
      const shouldDelay = isSliceA && !delayDebt && cooldownLeft === 0 && estFee > spikeTh;

      if (shouldDelay) {
        const totalRent = n(it.totalRentUSDC || it.budget || "0.30", 0.30);
        const grossThis = (totalRent * slice.days) / contractDays;

        if (
          !hasTrace(
            store,
            intentId,
            "GAS_WATCH",
            (/** @type {any} */ t) => sameSlice(t, sliceIndex) && String(t.meta?.event || "") === "DELAY_MERGE"
          )
        ) {
          await addTraceA(store, {
            intentId,
            targetId: it.targetId || "tg_demo",
            type: "GAS_WATCH",
            amount: toFixed6(grossThis),
            meta: {
              event: "DELAY_MERGE",
              sliceIndex,
              sliceDays: slice.days,
              kind: slice.kind,
              isSliceA: true,
              estFee: toFixed6(estFee),
              cap: toFixed6(cap),
              anchorFee: toFixed6(anchorFee),
              spikeTh: toFixed6(spikeTh),
              firstProbeFee: toFixed6(firstProbeFee),
              reason: "FEE_CAP_VIOLATION_DELAY_TO_NEXT_SLICE",
              idempotencyKey: idemKey,
            },
          });
        }

        const nextIndex = sliceIndex + 1;
        const nextSlice = planArr[nextIndex];
        const nextDue = nextSlice ? dueAtMs + nextSlice.days * dm : dueAtMs;

        await saveIntentA(store, {
          ...it,
          sliceIndex: nextIndex,
          nextDueAtMs: nextDue,
          delayDebt: true,
          carryRentUSDC: toFixed6(carryRent + grossThis),
          cooldownLeft: 1,
        });
        continue;
      }

      // 1) SLICE_OPEN once
      if (!hasTrace(store, intentId, "SLICE_OPEN", (/** @type {any} */ t) => sameSlice(t, sliceIndex))) {
        await addTraceA(store, {
          intentId,
          targetId: it.targetId || "tg_demo",
          type: "SLICE_OPEN",
          amount: toFixed6((n(it.totalRentUSDC || it.budget || "0.30") * slice.days) / contractDays),
          meta: { sliceIndex, sliceDays: slice.days, kind: slice.kind, idempotencyKey: idemKey },
        });
      }

      // helper: ensure pause has a real timeout window (otherwise PAUSED_DISPUTE never refunds)
      const pausePatchIfMissingWindow = () => {
        const until0 = n(it.sellerEvidenceUntilMs, 0);
        if (until0 > 0) return {};
        return {
          sellerEvidenceUntilMs: now + disputeWindowMs(),
          sellerCounterEvidenceOk: false,
          pausedAtMs: now,
        };
      };

      // ==========================
      // 2) PROBE: "one slice -> one SUCCESS probe"
      // ==========================
      const existingProbeResult = hasTrace(
        store,
        intentId,
        "PROBE_RESULT",
        (/** @type {any} */ t) => sameSlice(t, sliceIndex) && !t?.meta?.disputeProbe
      );

      if (!existingProbeResult) {
        // throttle retry per slice
        const prevSliceForAttempt = n(it.probeAttemptSliceIndex, -1);
        let attemptCount = n(it.probeAttemptCount, 0);
        let nextAttemptAtMs = n(it.probeNextAttemptAtMs, 0);
        if (prevSliceForAttempt !== sliceIndex) {
          attemptCount = 0;
          nextAttemptAtMs = 0;
        }
        if (!(nextAttemptAtMs > 0 && now < nextAttemptAtMs)) {
          const quotedProbeFee = probeFeeNow;

          // fee spike reject = hard pause
          if (!delayDebt && quotedProbeFee > cap) {
            if (!hasTrace(store, intentId, "PROBE_PRICE_SPIKE_REJECTED", (/** @type {any} */ t) => sameSlice(t, sliceIndex))) {
              await addTraceA(store, {
                intentId,
                targetId: it.targetId || "tg_demo",
                type: "PROBE_PRICE_SPIKE_REJECTED",
                amount: toFixed6(quotedProbeFee),
                meta: {
                  sliceIndex,
                  sliceDays: slice.days,
                  firstProbeFee: toFixed6(firstProbeFee),
                  cap: toFixed6(cap),
                  idempotencyKey: idemKey,
                },
              });
            }
            await pauseSettlement(store, intentId, {
              reason: "PROBE_PRICE_SPIKE_REJECTED",
              sliceIndex,
              idemKey,
              patch: pausePatchIfMissingWindow(),
            });
            continue;
          }

          // do a probe attempt
          let statusText = "INCONCLUSIVE";
          let probeOk = false;
          let httpStatus = 0;
          let stateUpper = "";

          // ✅ NEW: demo 强制探针计划（核心修复）
          const forceDemoPlan = demo && shouldForceDemoProbePlan();
          const plannedStatus = forceDemoPlan ? demoPlannedProbeStatus(sliceIndex) : "";
          let demoRawStatusText = ""; // 记录“真实 probeOnce 返回分类”（如果有），便于你 debug

          // paid fee (only once per slice, cached)
          let paidProbeFeeUSDC = 0;
          let raw = null;
          let x402Still402 = false;
          let x402Reused = false;

          try {
            // ✅ DEMO 强制：如果计划不是 ACTIVE（例如 slice1=INCONCLUSIVE），默认跳过 probeOnce，避免不稳定 & 不必要支付
            if (forceDemoPlan && plannedStatus && plannedStatus !== "ACTIVE") {
              statusText = plannedStatus;
              probeOk = statusText === "ACTIVE";
              httpStatus = statusText === "REVOKED" ? 403 : 425;
              stateUpper = statusText;
              raw = {
                simulated: true,
                demoForced: true,
                demoPlannedStatus: plannedStatus,
                note: "DEMO_FORCE_PROBE_PLAN (skipped probeOnce for non-ACTIVE planned status)",
              };
              paidProbeFeeUSDC = 0;
              demoRawStatusText = "SIMULATED";
            } else if (typeof probeOnce === "function") {
              const pr = await probeOnce(it, {
                intentId,
                targetId: it.targetId || "tg_demo",
                sliceIndex,
                actionKey: idemKey, // IMPORTANT: stable key for x402 caching / idempotency
              });
              raw = pr;

              httpStatus = n(pr?.status ?? pr?.data?.status, 0);
              stateUpper = String(pr?.state || "").toUpperCase();

              // surface x402 hints (optional)
              const r0 = Array.isArray(pr?.x402Refs) ? pr.x402Refs[0] : null;
              x402Still402 = !!r0?.still402;
              x402Reused = !!r0?.reused;

              // paid fee returned by probeOnce (first payment) or 0 (cache retries)
              const paidNow = n(pr?.paidUSDC, 0);
              if (paidNow > 0) {
                paidProbeFeeUSDC = paidNow;

                // cache on intent
                it = { ...it, probePaidFeeSliceIndex: sliceIndex, probePaidFeeUSDC: toFixed6(paidNow) };
                await saveIntentA(store, it);

                // buyer-funded feeSpent
                it = await bumpFeeSpentUSDC(store, it, paidNow);
              } else {
                // fallback to cached paid fee if retry
                paidProbeFeeUSDC = getPaidProbeFeeUSDC(store, it, intentId, sliceIndex);
              }

              // classification
              if (stateUpper === "REVOKED" || httpStatus === 403 || httpStatus === 410) statusText = "REVOKED";
              else if (stateUpper === "ACTIVE" || httpStatus === 200 || pr?.ok === true) statusText = "ACTIVE";
              else statusText = "INCONCLUSIVE";

              probeOk = statusText === "ACTIVE";
              demoRawStatusText = statusText;

              // ✅ 强制计划覆盖（即使 probeOnce 返回别的，也按计划走，保证台上稳定）
              if (forceDemoPlan && plannedStatus) {
                statusText = plannedStatus;
                probeOk = statusText === "ACTIVE";
                // 如果 probeOnce 没给 httpStatus/stateUpper，就补齐一个能读懂的值
                if (!httpStatus) httpStatus = statusText === "ACTIVE" ? 200 : statusText === "REVOKED" ? 403 : 425;
                if (!stateUpper) stateUpper = statusText;
              }
            } else if (demo) {
              // ✅ DEMO fallback: deterministic probe when no probeOnce
              const planOut = demoProbePlan(sliceIndex);
              statusText = planOut;
              probeOk = planOut === "ACTIVE";
              httpStatus = planOut === "ACTIVE" ? 200 : 425;
              stateUpper = planOut;
              raw = {
                simulated: true,
                demoProbePlan: planOut,
                note: "probeOnce missing; using DEMO deterministic probe plan",
              };
              paidProbeFeeUSDC = 0;
              demoRawStatusText = "SIMULATED";
            }
          } catch (e) {
            raw = { error: e?.message || String(e) };

            // ✅ DEMO 强制计划下：即便 probeOnce 抛错，也按计划继续（否则你台上又会“看天吃饭”）
            if (forceDemoPlan && plannedStatus) {
              statusText = plannedStatus;
              probeOk = statusText === "ACTIVE";
              httpStatus = statusText === "ACTIVE" ? 200 : statusText === "REVOKED" ? 403 : 425;
              stateUpper = statusText;
              paidProbeFeeUSDC = 0;
              demoRawStatusText = "ERROR_FORCED";
            } else {
              statusText = "INCONCLUSIVE";
              probeOk = false;
              paidProbeFeeUSDC = getPaidProbeFeeUSDC(store, it, intentId, sliceIndex);
              demoRawStatusText = "ERROR";
            }
          }

          // write attempt trace (can be multiple)
          await addTraceA(store, {
            intentId,
            targetId: it.targetId || "tg_demo",
            type: "PROBE_ATTEMPT",
            amount: toFixed6(paidProbeFeeUSDC),
            meta: {
              sliceIndex,
              sliceDays: slice.days,
              attemptNo: attemptCount + 1, // ✅ 1-based
              statusText,
              probeOk,
              httpStatus,
              state: stateUpper,
              x402Still402,
              x402Reused,
              quotedProbeFeeUSDC: toFixed6(quotedProbeFee),
              paidProbeFeeUSDC: toFixed6(paidProbeFeeUSDC),
              delayDebt,
              firstProbeFee: toFixed6(firstProbeFee),
              cap: toFixed6(cap),
              anchorFee: toFixed6(anchorFee),
              spikeTh: toFixed6(spikeTh),
              estFee: toFixed6(estFee),
              capIgnored: delayDebt ? true : false,
              idempotencyKey: idemKey,
              // ✅ demo 计划信息（关键：你一眼能看到这片是被脚本强制出来的）
              demoForced: !!(forceDemoPlan && plannedStatus),
              demoPlannedStatus: plannedStatus || "",
              demoRawStatusText: demoRawStatusText || "",
              raw, // debug/audit
            },
          });

          // persist retry throttle state
          const nextAttemptAt = now + minAttemptMs();
          it = {
            ...it,
            probeAttemptSliceIndex: sliceIndex,
            probeAttemptCount: attemptCount + 1,
            probeNextAttemptAtMs: statusText === "INCONCLUSIVE" ? nextAttemptAt : 0,
          };
          await saveIntentA(store, it);

          // terminal handling
          if (statusText === "REVOKED") {
            // PROBE_RESULT once (terminal)
            if (!hasTrace(store, intentId, "PROBE_RESULT", (/** @type {any} */ t) => sameSlice(t, sliceIndex) && !t?.meta?.disputeProbe)) {
              const paidFee = getPaidProbeFeeUSDC(store, it, intentId, sliceIndex);
              await addTraceA(store, {
                intentId,
                targetId: it.targetId || "tg_demo",
                type: "PROBE_RESULT",
                amount: toFixed6(paidFee),
                meta: {
                  sliceIndex,
                  sliceDays: slice.days,
                  probeOk: false,
                  statusText: "REVOKED",
                  paidProbeFeeUSDC: toFixed6(paidFee),
                  quotedProbeFeeUSDC: toFixed6(quotedProbeFee),
                  idempotencyKey: idemKey,
                  // ✅ demo info
                  demoForced: !!(forceDemoPlan && plannedStatus),
                  demoPlannedStatus: plannedStatus || "",
                  demoRawStatusText: demoRawStatusText || "",
                  raw,
                },
              });
            }

            if (!hasTrace(store, intentId, "STOPPED_BY_REVOKE", (/** @type {any} */ t) => sameSlice(t, sliceIndex))) {
              await addTraceA(store, {
                intentId,
                targetId: it.targetId || "tg_demo",
                type: "STOPPED_BY_REVOKE",
                amount: "0.00",
                meta: {
                  sliceIndex,
                  sliceDays: slice.days,
                  idempotencyKey: idemKey,
                  reasonCode: raw?.raw?.data?.reasonCode || raw?.data?.reasonCode || "REVOKED",
                  verifier: raw?.raw?.data?.domain || raw?.data?.domain || "verifier-gateway",
                },
              });
            }

            await pauseSettlement(store, intentId, { reason: "REVOKED", sliceIndex, idemKey });
            await setStatusA(store, intentId, "REVOKED");
            await saveIntentA(store, { ...it, status: "REVOKED" });

            executeRefundLedger(store, { ...it, status: "REVOKED" }, { reason: "REVOKED", meta: { sliceIndex } });

            if (activeSet && activeSet instanceof Set) activeSet.delete(intentId);
            continue;
          }

          if (statusText === "ACTIVE") {
            // record firstProbeFee baseline on first successful probe
            if (probeOk && n(it.firstProbeFeeUSDC, 0) <= 0) {
              await saveIntentA(store, { ...it, firstProbeFeeUSDC: toFixed6(quotedProbeFee) });
              const b2b = store.getIntentBundle(intentId);
              it = b2b?.intent || it;
            }

            // ✅ PROBE_RESULT once (success = the "one probe")
            if (!hasTrace(store, intentId, "PROBE_RESULT", (/** @type {any} */ t) => sameSlice(t, sliceIndex) && !t?.meta?.disputeProbe)) {
              const paidFee = getPaidProbeFeeUSDC(store, it, intentId, sliceIndex);
              await addTraceA(store, {
                intentId,
                targetId: it.targetId || "tg_demo",
                type: "PROBE_RESULT",
                amount: toFixed6(paidFee),
                meta: {
                  sliceIndex,
                  sliceDays: slice.days,
                  probeOk: true,
                  statusText: "ACTIVE",
                  quotedProbeFeeUSDC: toFixed6(quotedProbeFee),
                  paidProbeFeeUSDC: toFixed6(paidFee),
                  delayDebt,
                  firstProbeFee: toFixed6(firstProbeFee),
                  cap: toFixed6(cap),
                  anchorFee: toFixed6(anchorFee),
                  spikeTh: toFixed6(spikeTh),
                  estFee: toFixed6(estFee),
                  capIgnored: delayDebt ? true : false,
                  idempotencyKey: idemKey,
                  // ✅ demo info
                  demoForced: !!(forceDemoPlan && plannedStatus),
                  demoPlannedStatus: plannedStatus || "",
                  demoRawStatusText: demoRawStatusText || "",
                  raw,
                },
              });
            }
          }

          // ✅ DEMO: make INCONCLUSIVE terminal on the planned slice -> pause immediately (so demo never “stuck retrying”)
          if (demo && statusText === "INCONCLUSIVE") {
            if (!hasTrace(store, intentId, "PROBE_RESULT", (/** @type {any} */ t) => sameSlice(t, sliceIndex) && !t?.meta?.disputeProbe)) {
              await addTraceA(store, {
                intentId,
                targetId: it.targetId || "tg_demo",
                type: "PROBE_RESULT",
                amount: "0.00",
                meta: {
                  sliceIndex,
                  sliceDays: slice.days,
                  probeOk: false,
                  statusText: "INCONCLUSIVE",
                  quotedProbeFeeUSDC: toFixed6(quotedProbeFee),
                  paidProbeFeeUSDC: "0.000000",
                  idempotencyKey: idemKey,
                  // ✅ demo info
                  demoForced: !!(forceDemoPlan && plannedStatus),
                  demoPlannedStatus: plannedStatus || "",
                  demoRawStatusText: demoRawStatusText || "",
                  raw,
                  simulated: true,
                },
              });
            }

            await pauseSettlement(store, intentId, {
              reason: "PROBE_INCONCLUSIVE",
              sliceIndex,
              idemKey,
              patch: pausePatchIfMissingWindow(),
              meta: { statusText: "INCONCLUSIVE", simulated: true, demoForced: !!(forceDemoPlan && plannedStatus), demoPlannedStatus: plannedStatus || "" },
            });
            continue;
          }

          // INCONCLUSIVE (prod): do NOT pause; will retry (throttled)
        }
      }

      // 4) GAS_WATCH baseline once per slice
      if (!hasTrace(store, intentId, "GAS_WATCH", (/** @type {any} */ t) => sameSlice(t, sliceIndex) && !t.meta?.event)) {
        await addTraceA(store, {
          intentId,
          targetId: it.targetId || "tg_demo",
          type: "GAS_WATCH",
          amount: toFixed6(gasFeeNow),
          meta: { sliceIndex, baseline: "FIXED", idempotencyKey: idemKey },
        });
        // buyer-funded feeSpent (gas)
        it = await bumpFeeSpentUSDC(store, it, gasFeeNow);
      }

      if (!isDue) continue;

      // HARD GATE: payout requires PROBE_RESULT === ACTIVE for this slice (the "one successful probe")
      const probeRes = getLastTrace(
        store,
        intentId,
        "PROBE_RESULT",
        (/** @type {any} */ t) => sameSlice(t, sliceIndex) && !t?.meta?.disputeProbe
      );

      const lastStatus = String(probeRes?.meta?.statusText || "").toUpperCase();
      const lastOk = !!probeRes?.meta?.probeOk;

      if (!(probeRes && lastOk && lastStatus === "ACTIVE")) {
        await pauseSettlement(store, intentId, {
          reason: "NO_ACTIVE_PROBE_FOR_PAYOUT",
          sliceIndex,
          idemKey,
          meta: { lastStatus, lastOk },
          patch: pausePatchIfMissingWindow(),
        });
        continue;
      }

      // 5) SLICE_PAYOUT once per slice
      if (hasTrace(store, intentId, "SLICE_PAYOUT", (/** @type {any} */ t) => sameSlice(t, sliceIndex))) {
        const nextIndex = sliceIndex + 1;
        const nextSlice = planArr[nextIndex];
        const nextDue = nextSlice ? dueAtMs + nextSlice.days * dm : dueAtMs;
        await saveIntentA(store, {
          ...it,
          sliceIndex: nextIndex,
          nextDueAtMs: nextDue,
          cooldownLeft: Math.max(0, cooldownLeft - 1),
          delayDebt: false,
          carryRentUSDC: "0.000000",
          // reset probe retry state for next slice
          probeAttemptSliceIndex: -1,
          probeAttemptCount: 0,
          probeNextAttemptAtMs: 0,
        });
        continue;
      }

      const totalRent = n(it.totalRentUSDC || it.budget || "0.30", 0.30);
      const grossThis = (totalRent * slice.days) / contractDays;
      const grossCombined = grossThis + (delayDebt ? carryRent : 0);

      // ✅ fee math uses actual paid probe fee for this slice
      const paidProbeFee = n(probeRes?.meta?.paidProbeFeeUSDC, 0) || n(probeRes?.amount, 0) || getPaidProbeFeeUSDC(store, it, intentId, sliceIndex);
      const probeFee = paidProbeFee;
      const gasFee = gasFeeNow;
      const carryFees = n(it.carryFeesUSDC || "0", 0);
      const fees = probeFee + gasFee + carryFees;
      const net = Math.max(0, grossCombined - fees);
      const nextCarryFees = Math.max(0, fees - grossCombined);

      const sellerAddress = getSellerAddress(it);
      if (!sellerAddress) {
        await addTraceA(store, {
          intentId,
          type: "SLICE_PAYOUT_SKIPPED",
          amount: "0.00",
          meta: {
            reason: "MISSING_SELLER_ADDRESS",
            sliceIndex,
            grossThis: toFixed6(grossThis),
            carryRent: toFixed6(delayDebt ? carryRent : 0),
            grossCombined: toFixed6(grossCombined),
            fees: toFixed6(fees),
            delayDebt,
          },
        });
        await saveIntentA(store, { ...it, nextDueAtMs: now + dm });
        continue;
      }

      if (
        delayDebt &&
        !hasTrace(
          store,
          intentId,
          "GAS_WATCH",
          (/** @type {any} */ t) => sameSlice(t, sliceIndex) && String(t.meta?.event || "") === "FORCED_EXEC_AFTER_DELAY"
        )
      ) {
        await addTraceA(store, {
          intentId,
          targetId: it.targetId || "tg_demo",
          type: "GAS_WATCH",
          amount: toFixed6(grossCombined),
          meta: {
            sliceIndex,
            sliceDays: slice.days,
            kind: slice.kind,
            carryRentBefore: toFixed6(carryRent),
            capIgnored: true,
            idempotencyKey: idemKey,
            event: "FORCED_EXEC_AFTER_DELAY",
          },
        });
      }

      let payRes = { txHash: "", explorerUrl: "", state: "SKIPPED_ZERO" };
      if (net > 0) {
        payRes = await treasury.pay(sellerAddress, toFixed6(net), {
          purpose: "PAYOUT",
          refPrefix: "payout_",
          refId: `${idemKey}:payout`,
        });
      }

      await addTraceA(store, {
        intentId,
        targetId: it.targetId || "tg_demo",
        type: "SLICE_PAYOUT",
        amount: toFixed6(net),
        txHash: payRes?.txHash || "",
        meta: {
          sliceIndex,
          sliceDays: slice.days,
          kind: slice.kind,
          grossThis: toFixed6(grossThis),
          carryRentBefore: toFixed6(delayDebt ? carryRent : 0),
          grossCombined: toFixed6(grossCombined),
          probeFee: toFixed6(probeFee),
          gasFee: toFixed6(gasFee),
          carryFeesBefore: toFixed6(carryFees),
          carryFeesAfter: toFixed6(nextCarryFees),
          feesTotal: toFixed6(fees),
          to: sellerAddress,
          txHash: payRes?.txHash || "",
          explorerUrl: payRes?.explorerUrl || "",
          state: payRes?.state || "",
          delayDebt,
          forcedExec: delayDebt ? true : false,
          cooldownLeftBefore: cooldownLeft,
          idempotencyKey: idemKey,
        },
        proof: {
          intentId,
          sliceIndex,
          grossCombined: toFixed6(grossCombined),
          feesTotal: toFixed6(fees),
          net: toFixed6(net),
          txHash: payRes?.txHash || "",
          explorerUrl: payRes?.explorerUrl || "",
        },
      });

      const nextIndex = sliceIndex + 1;
      const nextSlice = planArr[nextIndex];
      const nextDue = nextSlice ? dueAtMs + nextSlice.days * dm : dueAtMs;

      await saveIntentA(store, {
        ...it,
        sliceIndex: nextIndex,
        nextDueAtMs: nextDue,
        releasedUSDC: toFixed6(n(it.releasedUSDC, 0) + net),
        carryFeesUSDC: toFixed6(nextCarryFees),
        delayDebt: false,
        carryRentUSDC: "0.000000",
        cooldownLeft: Math.max(0, cooldownLeft - 1),
        // reset probe retry state for next slice
        probeAttemptSliceIndex: -1,
        probeAttemptCount: 0,
        probeNextAttemptAtMs: 0,
      });
    }
  } finally {
    globalThis[TICK_LOCK_KEY] = false;
  }
}
