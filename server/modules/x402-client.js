// server/modules/x402-client.js
// 作用：x402 协议客户端（demo 版）
// - 提供 x402PostJson：用于“第一次 402 -> 支付 -> 带凭证重试”的通用流程
// - 提供 probeOnce：给 streamer.tick() 用（每切片一次）
// - 会写 X402_PAID trace（带 meta.sliceIndex），方便 streamer 按切片扣探针费
// - 保留 probe / retryWithProof 兼容旧 tools
//
// ✅ PATCH（重要）：
// 1) probeOnce() 返回 { ok:boolean, status:number, state:string }，兼容 streamer.js 判断
// 2) X402 支付调用 treasury.pay 时明确 purpose="X402"
// 3) ✅ 同一 actionKey（同一 slice）只允许付一次：后续 probe 复用 challengeId+paymentProof，避免刷爆日限额
// 4) ✅ store.addTrace 顶层写入 targetId，避免 trace.targetId 变成 tg_demo
//
// ✅ EXTRA PATCH（根据你“只付一次”的真实语义补齐）：
// 5) 如果 actionKey 已付费且带 proof 重试仍返回 402：也不再付款（返回 still402=true，等下一次 tick 再试）
// 6) DEMO_X402 模式下也按 actionKey 幂等：同 slice 只写一次 X402_PAID
//
// ✅ NEW PATCH（你现在缺的关键点）：
// 7) ✅ 跨重启幂等：从 store traces 回捞 X402_PAID（按 actionKey+sliceIndex），重建 PAID_CACHE，避免重启后重复付款/重复刷 trace
// 8) ✅ DEMO 强制切片脚本：保证 “slice0 成功+支付”，“slice1 INCONCLUSIVE -> dispute” 稳定可复现（即便 X402_DEMO_MODE=1）
//
// 环境变量：
// - DEMO_MODE=1
// - DEMO_FORCE_PROBE_PLAN=1 (默认开启；设为 0 关闭强制脚本)
// - DEMO_PROBE_SCRIPT=ACTIVE,INCONCLUSIVE,ACTIVE,... (推荐)
// - 或 DEMO_INCONCLUSIVE_SLICE_INDEX=1 (兼容旧逻辑)

import "dotenv/config";
import crypto from "crypto";
import { pay as treasuryPay } from "./treasury.js";

// 通用：POST JSON
async function postJson(url, body, headers = {}) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body || {}),
  });
  const text = await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: r.status, ok: r.ok, data };
}

// 获取全局 store（由 app.js 注入）
function getStore() {
  const s = globalThis.__JOYKEEP_STORE;
  if (s && typeof s.addTrace === "function") return s;
  return null;
}

function envStr(name, def) {
  const v = (process.env[name] || "").trim();
  return v ? v : def;
}

function toNum(x, def = 0) {
  const n = Number(x);
  return Number.isFinite(n) ? n : def;
}

/**
 * ✅ actionKey 兜底：保证按 slice 稳定可复用
 */
function ensureActionKey({ ctx, intentId, sliceIndex }) {
  const k = String(ctx?.actionKey || "").trim();
  if (k) return k;
  return `slice:${intentId || "NA"}:${Number.isFinite(Number(sliceIndex)) ? sliceIndex : -1}`;
}

// ===============================
// ✅ DEMO 强制切片脚本（保证 slice0 成功+支付，slice1 进 dispute）
// ===============================
function isDemoMode() {
  return (process.env.DEMO_MODE || "").trim() === "1";
}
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
function demoProbePlan(sliceIndex) {
  // 兼容旧逻辑：只指定一个 slice 变 INCONCLUSIVE
  const inconclusiveIdx = toNum(process.env.DEMO_INCONCLUSIVE_SLICE_INDEX, 1);
  if (toNum(sliceIndex, -1) === inconclusiveIdx) return "INCONCLUSIVE";
  return "ACTIVE";
}
function demoPlannedProbeStatus(sliceIndex) {
  const script = parseDemoProbeScript();
  if (script.length > 0) {
    const idx = Math.max(0, Math.min(script.length - 1, toNum(sliceIndex, 0)));
    return script[idx] || "INCONCLUSIVE";
  }
  return demoProbePlan(sliceIndex);
}

// ===============================
// ✅ Paid proof cache (in-memory)
// key: actionKey
// val: { challengeId, paymentProof, txHash, explorerUrl, circleId, refId, gasFeeUSDC, paidUSDC, atMs }
// ===============================
const PAID_CACHE = new Map();

function getCachedPaid(actionKey) {
  if (!actionKey) return null;
  const v = PAID_CACHE.get(String(actionKey));
  if (v && v.challengeId && v.paymentProof) return v;
  return null;
}

function setCachedPaid(actionKey, v) {
  if (!actionKey) return;
  PAID_CACHE.set(String(actionKey), { ...(v || {}), atMs: Date.now() });
}

// ===============================
// ✅ NEW: warm cache from store traces (跨重启幂等)
// ===============================
function n0(v, def = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}
function sameSliceIndex(a, b) {
  return n0(a, -999999) === n0(b, -999999);
}
function getActionKeyFromTrace(t) {
  const k = t?.meta?.actionKey;
  return String(k || "").trim();
}

/**
 * 从 store.getTraces(intentId) 里找“同 actionKey + sliceIndex”的 X402_PAID（最后一条）
 * @param {any} store
 * @param {string} intentId
 * @param {string} actionKey
 * @param {number} sliceIndex
 */
function findPaidTraceInStore(store, intentId, actionKey, sliceIndex) {
  try {
    if (!store || typeof store.getTraces !== "function") return null;
    if (!intentId || !actionKey) return null;

    const list = store.getTraces(intentId) || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      if (!t || t.type !== "X402_PAID") continue;
      if (!sameSliceIndex(t?.meta?.sliceIndex, sliceIndex)) continue;
      if (getActionKeyFromTrace(t) !== String(actionKey)) continue;
      return t;
    }
  } catch {}
  return null;
}

/**
 * 把 traces 里的 proof 回灌到 PAID_CACHE（只要拿得到 challengeId+paymentProof）
 * @param {any} store
 * @param {string} intentId
 * @param {string} actionKey
 * @param {number} sliceIndex
 */
function warmPaidCacheFromStore(store, intentId, actionKey, sliceIndex) {
  if (!store || !intentId || !actionKey) return null;

  const cached = getCachedPaid(actionKey);
  if (cached) return cached;

  const t = findPaidTraceInStore(store, intentId, actionKey, sliceIndex);
  const ch = String(t?.meta?.challengeId || "").trim();
  const pf = String(t?.meta?.paymentProof || "").trim();
  if (!ch || !pf) return null;

  const v = {
    challengeId: ch,
    paymentProof: pf,
    txHash: String(t?.txHash || t?.meta?.txHash || "").trim(),
    explorerUrl: String(t?.meta?.explorerUrl || "").trim(),
    circleId: String(t?.meta?.circleId || "").trim(),
    refId: String(t?.meta?.refId || "").trim(),
    gasFeeUSDC: toNum(t?.meta?.gasFeeUSDC, 0),
    paidUSDC: toNum(t?.meta?.paidUSDC, toNum(t?.amount, 0)),
  };

  setCachedPaid(actionKey, v);
  return v;
}

/**
 * 默认支付函数：用 treasury.pay 付给 verifier 地址（demo）
 * - refId 用 actionKey + challengeId 做幂等（避免重启重复付款）
 * - paymentProof 优先用 txHash（更像“可验证凭证”）；拿不到就用 refId
 *
 * ✅ 关键修复：purpose="X402"
 */
async function defaultPayFn({ challengeId, price, address, domain, actionKey }) {
  const refId = `X402:${actionKey || "NA"}:${challengeId || crypto.randomUUID()}`;

  const p = await treasuryPay(address, String(price), {
    purpose: "X402",
    refPrefix: "x402_",
    refId,
  });

  const paymentProof = p?.txHash && String(p.txHash).startsWith("0x") ? p.txHash : p?.refId || refId;

  return {
    paymentProof,
    txHash: p?.txHash || "",
    explorerUrl: p?.explorerUrl || "",
    circleId: p?.circleId || "",
    refId: p?.refId || refId,
    gasFeeUSDC: toNum(p?.gasFeeUSDC, 0),
  };
}

/**
 * x402 标准流程（demo）：
 * ✅ 新增：同一 actionKey（同一 slice）若已付过费，则直接复用 proof 重试，不再付款
 */
export async function x402PostJson({ url, body, payFn, traceFn, ctx = {} }) {
  // ✅ actionKey 必须稳定（同 slice）
  const actionKey = ensureActionKey({
    ctx,
    intentId: ctx?.intentId || "",
    sliceIndex: ctx?.sliceIndex ?? -1,
  });

  // ✅ NEW: 先尝试从 store traces 回灌（跨重启幂等）
  const store = ctx?.store || getStore();
  warmPaidCacheFromStore(store, String(ctx?.intentId || ""), actionKey, ctx?.sliceIndex ?? -1);

  // ✅ 0) 如果本 actionKey 已付费，先直接带 proof 尝试（避免每次都走 402->pay）
  if (actionKey) {
    const cached = getCachedPaid(actionKey);
    if (cached?.challengeId && cached?.paymentProof) {
      const direct = await postJson(url, body, {
        "X-Challenge-Id": cached.challengeId,
        "X-Payment-Proof": cached.paymentProof,
      });

      // 只要不是 402，就认为无需再次支付（可能 200 / 403 / 400 都算“已走完验证”）
      if (direct.status !== 402) {
        return {
          first: direct,
          paid: {
            paidUSDC: 0,
            paymentProof: cached.paymentProof,
            txHash: cached.txHash || "",
            explorerUrl: cached.explorerUrl || "",
            circleId: cached.circleId || "",
            refId: cached.refId || "",
            gasFeeUSDC: toNum(cached.gasFeeUSDC, 0),
            reused: true,
            still402: false,
            challengeId: cached.challengeId,
            actionKey,
          },
          second: null,
        };
      }

      // ✅ EXTRA PATCH：如果复用 proof 仍然 402，也不再付款（避免日限额爆炸）
      return {
        first: direct,
        paid: {
          paidUSDC: 0,
          paymentProof: cached.paymentProof,
          txHash: cached.txHash || "",
          explorerUrl: cached.explorerUrl || "",
          circleId: cached.circleId || "",
          refId: cached.refId || "",
          gasFeeUSDC: toNum(cached.gasFeeUSDC, 0),
          reused: true,
          still402: true,
          challengeId: cached.challengeId,
          actionKey,
        },
        second: null,
      };
    }
  }

  // 1) 第一次请求：通常会拿到 402
  const first = await postJson(url, body);

  // 如果不是 402：可能已经 OK / 或被拒绝
  if (first.status !== 402) {
    return { first, paid: { paidUSDC: 0, paymentProof: "", txHash: "", explorerUrl: "", actionKey }, second: null };
  }

  const ch = first.data || {};
  const challengeId = ch.challengeId || `ch_${Date.now()}_${crypto.randomUUID()}`;
  const price = ch.price || "0.01";
  const address = ch.address || "";
  const domain = ch.domain || "verifier-gateway";
  const message = ch.message || "Payment Required";

  // 留痕：POE_PROBE（可选）
  if (traceFn) {
    traceFn({
      type: "POE_PROBE",
      amount: "0.00",
      meta: { ...ctx, store: undefined, actionKey, price: String(price), challengeId, domain, message },
    });
  }

  // ✅ NEW: 支付前再次尝试从 store traces 回灌（防并发/跨模块时序）
  warmPaidCacheFromStore(store, String(ctx?.intentId || ""), actionKey, ctx?.sliceIndex ?? -1);

  // 2) 支付前再次检查 cache（防并发）
  const cached2 = actionKey ? getCachedPaid(actionKey) : null;
  if (cached2?.challengeId && cached2?.paymentProof) {
    const secondReuse = await postJson(url, body, {
      "X-Challenge-Id": cached2.challengeId,
      "X-Payment-Proof": cached2.paymentProof,
    });

    return {
      first,
      paid: {
        paidUSDC: 0,
        paymentProof: cached2.paymentProof,
        txHash: cached2.txHash || "",
        explorerUrl: cached2.explorerUrl || "",
        circleId: cached2.circleId || "",
        refId: cached2.refId || "",
        gasFeeUSDC: toNum(cached2.gasFeeUSDC, 0),
        reused: true,
        still402: secondReuse.status === 402,
        challengeId: cached2.challengeId,
        actionKey,
      },
      second: secondReuse,
    };
  }

  // 3) 真正支付：由外部 payFn 决定怎么付
  let paymentProof = "";
  let txHash = "";
  let explorerUrl = "";
  let circleId = "";
  let refId = "";
  let gasFeeUSDC = 0;

  const fn = payFn || defaultPayFn;
  const payRes = await fn({
    challengeId,
    price: String(price),
    address,
    domain,
    actionKey: actionKey || "",
  });

  paymentProof = payRes?.paymentProof || "";
  txHash = payRes?.txHash || "";
  explorerUrl = payRes?.explorerUrl || "";
  circleId = payRes?.circleId || "";
  refId = payRes?.refId || "";
  gasFeeUSDC = toNum(payRes?.gasFeeUSDC, 0);

  // demo 兜底：如果 payFn 没返回 proof，就用 challengeId 充当 proof
  if (!paymentProof) paymentProof = challengeId;

  // ✅ 写入缓存：同 slice 后续 probe 复用，不再付款
  if (actionKey) {
    setCachedPaid(actionKey, {
      challengeId,
      paymentProof,
      txHash,
      explorerUrl,
      circleId,
      refId,
      gasFeeUSDC,
      paidUSDC: toNum(price, 0),
    });
  }

  // ✅ NEW: 避免重复写 X402_PAID（跨重启/并发）
  // 如果 store 里已经存在同 actionKey+sliceIndex 的 X402_PAID，就不再写 trace
  const existsTrace = findPaidTraceInStore(store, String(ctx?.intentId || ""), actionKey, ctx?.sliceIndex ?? -1);

  // 留痕：X402_PAID（关键：给 streamer 统计探针费用）
  // ✅ meta 里带 challengeId，便于复用
  if (traceFn && !existsTrace) {
    traceFn({
      type: "X402_PAID",
      amount: String(price),
      txHash,
      meta: {
        intentId: ctx?.intentId || "",
        targetId: ctx?.targetId || "",
        sliceIndex: ctx?.sliceIndex ?? -1,
        actionKey: ctx?.actionKey || actionKey || "",
        domain: ctx?.domain || domain || "verifier-gateway",

        challengeId,
        paymentProof: paymentProof || `demo_${Date.now()}`,

        bucket: "API_WALLET",

        // 这些字段不影响旧逻辑，但对审计很有用
        explorerUrl,
        circleId,
        refId,
        gasFeeUSDC,
      },
    });
  }

  // 4) 第二次请求：带 proof 重试
  const second = await postJson(url, body, {
    "X-Challenge-Id": challengeId,
    "X-Payment-Proof": paymentProof,
  });

  return {
    first,
    paid: {
      paidUSDC: toNum(price, 0),
      paymentProof,
      txHash,
      explorerUrl,
      circleId,
      refId,
      gasFeeUSDC,
      challengeId,
      actionKey,
      reused: false,
      still402: second.status === 402,
    },
    second,
  };
}

/**
 * ✅ probeOnce：给 streamer.tick() 用（每切片一次）
 */
export async function probeOnce(intent, ctx = {}) {
  const store = getStore();
  const intentId = intent?.intentId || ctx.intentId || "";
  const sliceIndex = ctx.sliceIndex ?? -1;

  // 目标：优先用 intent.targetId，否则给个 demo
  const targetId = intent?.targetId || intent?.seatId || intent?.quote?.targetId || "target_demo";

  // ✅ actionKey：必须稳定，否则无法按 slice 幂等
  const actionKey = ensureActionKey({ ctx, intentId, sliceIndex });

  // ✅ NEW: DEMO 强制脚本优先（解决你“第二片总不进 dispute”的根因）
  // - slice0: ACTIVE（允许走支付/验证）
  // - slice1: INCONCLUSIVE（直接让 streamer pause -> dispute）
  const demo = isDemoMode();
  const forcePlan = demo && shouldForceDemoProbePlan();
  const planned = forcePlan ? demoPlannedProbeStatus(sliceIndex) : "";

  // 如果计划不是 ACTIVE：直接返回（不触发支付、不写 X402_PAID）
  if (forcePlan && planned && planned !== "ACTIVE") {
    const state = planned;
    const ok = state === "ACTIVE";
    const status = ok ? 200 : state === "REVOKED" ? 403 : 206;

    return {
      ok,
      status,
      state,
      paidUSDC: 0,
      x402Refs: [
        {
          domain: "demo-force-probe-plan",
          targetId,
          sliceIndex,
          actionKey,
          reused: true,
          still402: false,
          forced: true,
          demoPlannedStatus: planned,
        },
      ],
      raw: { simulated: true, forced: true, demoPlannedStatus: planned },
    };
  }

  // ✅ NEW: 启动时先从 traces 回灌 cache（跨重启幂等）
  warmPaidCacheFromStore(store, String(intentId || ""), actionKey, sliceIndex);

  // verifier gateway endpoint
  const base = envStr("VERIFIER_GATEWAY_BASE", "http://localhost:3000").replace(/\/+$/, "");
  const verifyUrl = envStr("VERIFIER_VERIFY_URL", `${base}/verify-access`);

  // demo 模式开关（⚠️ 开了就没有链上 txHash 可验证）
  const DEMO_X402 = (process.env.X402_DEMO_MODE || "").trim() === "1";

  const traceFn = store
    ? ({ type, amount, txHash, meta }) =>
        store.addTrace({
          intentId,
          targetId, // ✅ fix：让 trace 顶层 targetId 不再变 tg_demo
          type,
          amount: String(amount ?? "0.00"),
          txHash: txHash || "",
          meta: meta || {},
        })
    : null;

  // =====================
  // ✅ DEMO: 同 actionKey 只写一次 X402_PAID（含跨重启）
  // =====================
  if (DEMO_X402) {
    const fakePrice = envStr("X402_DEMO_PRICE", "0.01");

    // ✅ NEW: demo 也从 traces 回灌（否则重启会再写一次）
    warmPaidCacheFromStore(store, String(intentId || ""), actionKey, sliceIndex);

    const cached = getCachedPaid(actionKey);
    if (cached?.challengeId && cached?.paymentProof) {
      return {
        ok: true,
        status: 200,
        state: "ACTIVE",
        paidUSDC: 0,
        x402Refs: [{ domain: "demo-x402", targetId, sliceIndex, actionKey, reused: true, forced: !!forcePlan, demoPlannedStatus: planned || "" }],
      };
    }

    // ✅ NEW: 如果 traces 里已有对应 X402_PAID，但 cache 没拿到（极端情况：meta 缺字段）
    // 则也不要重复写；直接当作“已付费但 proof 不可用”-> 返回 still402=true 让下一 tick 再试
    const t0 = findPaidTraceInStore(store, String(intentId || ""), actionKey, sliceIndex);
    if (t0) {
      return {
        ok: false,
        status: 206,
        state: "INCONCLUSIVE",
        paidUSDC: 0,
        x402Refs: [{ domain: "demo-x402", targetId, sliceIndex, actionKey, reused: true, still402: true, forced: !!forcePlan, demoPlannedStatus: planned || "" }],
      };
    }

    const challengeId = `demo_ch_${Date.now()}`;
    const paymentProof = `demo_${Date.now()}`;

    // 写一次
    if (traceFn) {
      traceFn({
        type: "X402_PAID",
        amount: String(fakePrice),
        meta: {
          intentId,
          targetId,
          sliceIndex,
          actionKey,
          domain: "demo-x402",
          challengeId,
          paymentProof,
          bucket: "API_WALLET",
        },
      });
    }

    // 缓存，后续复用
    setCachedPaid(actionKey, {
      challengeId,
      paymentProof,
      txHash: "",
      explorerUrl: "",
      circleId: "",
      refId: `demo_ref_${Date.now()}`,
      gasFeeUSDC: 0,
      paidUSDC: toNum(fakePrice, 0),
    });

    return {
      ok: true,
      status: 200,
      state: "ACTIVE",
      paidUSDC: toNum(fakePrice, 0),
      x402Refs: [{ domain: "demo-x402", targetId, sliceIndex, actionKey, reused: false, forced: !!forcePlan, demoPlannedStatus: planned || "" }],
    };
  }

  // 实际请求体（按你 gateway 实现可调整字段）
  const body = { targetId, intentId, sliceIndex };

  const flow = await x402PostJson({
    url: verifyUrl,
    body,
    payFn: defaultPayFn,
    traceFn,
    // ✅ NEW: 传 store 进去，方便 x402PostJson 回灌/查重（不会写入 meta，因为我在 POE_PROBE 里剔除了）
    ctx: { intentId, targetId, sliceIndex, actionKey, store },
  });

  // 判定结果：以 second 为准（如果发生 402 支付）
  const finalResp = flow.second || flow.first;
  const data = finalResp?.data || {};
  const upper = String(data?.status || data?.state || "").toUpperCase();

  let state = "INCONCLUSIVE";
  if (finalResp?.ok && finalResp?.status === 200) state = "ACTIVE";
  if (
    upper.includes("REVOKED") ||
    upper.includes("DENY") ||
    upper.includes("FORBIDDEN") ||
    finalResp?.status === 403 ||
    finalResp?.status === 410
  ) {
    state = "REVOKED";
  }

  // ✅ 强制脚本覆盖真实返回（即便 verifier 返回 ACTIVE，也能把 slice1 拉进 dispute）
  if (forcePlan && planned) state = planned;

  // ✅ 兼容 streamer：给出 ok + HTTP status number
  const ok = state === "ACTIVE";
  const status = ok ? 200 : state === "REVOKED" ? 403 : 206; // 206=INCONCLUSIVE

  return {
    ok,
    status,
    state,
    paidUSDC: ok ? toNum(flow?.paid?.paidUSDC, 0) : 0, // 非 ACTIVE 的情况下避免误记 paid
    x402Refs: [
      {
        domain: data?.domain || "verifier-gateway",
        challengeId: data?.challengeId || flow?.paid?.challengeId || "",
        paymentProof: flow?.paid?.paymentProof || "",
        txHash: flow?.paid?.txHash || "",
        explorerUrl: flow?.paid?.explorerUrl || "",
        reused: !!flow?.paid?.reused,
        still402: !!flow?.paid?.still402,
        actionKey: flow?.paid?.actionKey || actionKey,
        forced: !!forcePlan,
        demoPlannedStatus: planned || "",
      },
    ],
    raw: { httpStatus: finalResp?.status, httpOk: finalResp?.ok, data, forced: !!forcePlan, demoPlannedStatus: planned || "" },
  };
}

// —— 兼容你旧版 tools 的两个方法（如果你还在用）——
export async function probe(targetId) {
  console.log(`📡 [x402] Probing target ${targetId}...`);
  return {
    status: 402,
    error: "Payment Required",
    price: "0.01",
    address: "0xVerifier_Gateway_Wallet",
    challengeId: `ch_${Date.now()}`,
  };
}

export async function retryWithProof(targetId, paymentProof) {
  console.log(`🔄 [x402] Retrying with proof: ${paymentProof}`);
  if (!paymentProof) throw new Error("No payment proof provided!");
  return {
    status: 200,
    ok: true,
    hash: "entitlement_hash_" + Math.random().toString(16).slice(2),
  };
}
