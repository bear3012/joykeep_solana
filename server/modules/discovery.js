// server/modules/discovery.js
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function normalizeUptime(uptime) {
  return clamp(Number(uptime ?? 0), 0, 1);
}

function priceScore(price, budget) {
  const b = Number(budget ?? 0);
  const p = Number(price ?? 0);
  if (b <= 0) return 0;
  // if price is above budget, still give a small score (for non-strict mode)
  if (p > b) return clamp(0.05 * (b / p), 0, 0.05);
  return clamp(1 - p / b, 0, 1);
}

function toInt(x, def = 0) {
  const n = Number(x);
  if (!Number.isFinite(n)) return def;
  return Math.max(0, Math.floor(n));
}

function firstExistingPath(paths) {
  for (const p of paths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function loadListings({ listingsPath } = {}) {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);

  const candidates = [];
  if (listingsPath) candidates.push(listingsPath);

  // run from repo root: .../lablab
  candidates.push(path.join(process.cwd(), "server", "vendor", "listings.json"));
  // run from server folder: .../lablab/server
  candidates.push(path.join(process.cwd(), "vendor", "listings.json"));
  // relative to this file: server/modules -> server/vendor
  candidates.push(path.join(__dirname, "..", "vendor", "listings.json"));

  const p = firstExistingPath(candidates);
  if (!p) {
    throw new Error(`listings.json not found. Tried:\n- ${candidates.join("\n- ")}`);
  }

  const raw = fs.readFileSync(p, "utf-8");
  const data = JSON.parse(raw);
  const listings = Array.isArray(data) ? data : data.listings || [];
  return listings;
}

/**
 * Discovery: 返回 topK 候选 + 过滤原因 + score breakdown
 */
export function discoverCandidates(input, { listingsPath } = {}) {
  const {
    sku = "seat",
    region,
    durationDays, // 目前不强依赖，先留着
    budgetUSDC,
    topK = 5,
    strictBudget = true,
  } = input || {};

  const listings = loadListings({ listingsPath });

  const weights = {
    uptime: 0.45,
    price: 0.35,
    bond: 0.15,
    verified: 0.05,
  };

  const filteredOut = [];
  const filtered = listings.filter((x) => {
    if (sku && x.sku && x.sku !== sku) {
      filteredOut.push({ seatId: x.seatId, reason: "SKU_MISMATCH" });
      return false;
    }
    if (region && x.region && x.region !== region) {
      filteredOut.push({ seatId: x.seatId, reason: "REGION_MISMATCH" });
      return false;
    }
    if (strictBudget && typeof budgetUSDC === "number") {
      if (Number(x.price ?? 0) > budgetUSDC) {
        filteredOut.push({ seatId: x.seatId, reason: "OVER_BUDGET" });
        return false;
      }
    }
    return true;
  });

  const candidates = filtered.map((x) => {
    const price = Number(x.price ?? 0);
    const uptime = normalizeUptime(x.uptime);
    const bond = clamp(Number(x.sellerBondDays ?? 0) / 3, 0, 1); // 3天保证金=1（demo权重）
    const verified = x.verified ? 1 : 0;

    // ✅ NEW: 协议历史成交次数（方案1：来自 listings.json）
    const tradeCount = toInt(x.tradeCount ?? x.dealCount ?? x.completedDeals ?? 0, 0);

    const sUptime = uptime;
    const sPrice = priceScore(price, Number(budgetUSDC ?? 0));
    const sBond = bond;
    const sVerified = verified;

    const score =
      sUptime * weights.uptime +
      sPrice * weights.price +
      sBond * weights.bond +
      sVerified * weights.verified;

    return {
      targetId: x.targetId || `target_${x.seatId}_${Date.now()}`,
      seatId: x.seatId,
      sku: x.sku || sku,
      supplier: x.supplier,
      region: x.region,
      price: price.toFixed(2),
      uptime,
      verified: !!x.verified,
      sellerBondDays: x.sellerBondDays ?? 0,
      notes: x.notes || "",

      // ✅ NEW: expose to agent/UI
      tradeCount,

      score: Number(score.toFixed(6)),
      scoreBreakdown: {
        uptime: sUptime,
        price: sPrice,
        bond: sBond,
        verified: sVerified,
        // ✅ NEW: 这个不是计分项（暂时），但给 UI/LLM 解释用
        tradeCount,
        weights,
      },
    };
  });

  candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  return {
    input: { sku, region, durationDays, budgetUSDC, strictBudget },
    topK,
    filteredOut: filteredOut.slice(0, 50),
    candidates: candidates.slice(0, topK),
  };
}

/**
 * ✅ NEW: 给 Agent/前端用的多候选列表（直接暴露 discoverCandidates）
 * - 返回结构不变：{ input, topK, filteredOut, candidates }
 */
export async function listCandidates({
  sku = "seat",
  budgetUSDC,
  region = "SG",
  durationDays = 90,
  topK = 3,
  strictBudget = true,
} = {}) {
  return discoverCandidates({
    sku,
    region,
    durationDays,
    budgetUSDC: Number(budgetUSDC ?? 0),
    topK,
    strictBudget,
  });
}

/**
 * ✅ 兼容你现有 create_intent_tool 的调用：discovery.pick(sku, budget, region)
 * 返回一个“单个 quote”（默认取 score 最高的那一个）
 *
 * 改进：
 * - 先 strictBudget=true 选一遍
 * - 若无候选：降级 strictBudget=false，再选一遍（让 demo 不至于直接报错）
 * - 仍无候选：抛出更可读的错误（带过滤原因）
 */
export async function pick(sku, budget, region = "SG") {
  const budgetNum = Number(budget ?? 0);

  const resStrict = discoverCandidates({
    sku: sku || "seat",
    region,
    durationDays: 90,
    budgetUSDC: budgetNum,
    topK: 5,
    strictBudget: true,
  });

  let first = resStrict.candidates?.[0];
  if (first) {
    return {
      targetId: first.targetId,
      seatId: first.seatId,
      sku: first.sku,
      supplier: first.supplier,
      region: first.region,
      price: first.price,

      // ✅ NEW: quote 带上成交次数（给 agent/trace/UI 叙事）
      tradeCount: first.tradeCount ?? 0,

      debug: { strictBudget: true, filteredOut: resStrict.filteredOut },
    };
  }

  // fallback: allow over budget candidates
  const resLoose = discoverCandidates({
    sku: sku || "seat",
    region,
    durationDays: 90,
    budgetUSDC: budgetNum,
    topK: 5,
    strictBudget: false,
  });

  first = resLoose.candidates?.[0];
  if (first) {
    return {
      targetId: first.targetId,
      seatId: first.seatId,
      sku: first.sku,
      supplier: first.supplier,
      region: first.region,
      price: first.price,

      // ✅ NEW
      tradeCount: first.tradeCount ?? 0,

      debug: { strictBudget: false, filteredOut: resLoose.filteredOut },
    };
  }

  const reasons = [...(resStrict.filteredOut || []), ...(resLoose.filteredOut || [])].slice(0, 20);
  throw new Error(
    `No candidates found for pick(). Check listings.json sku/region, or budget too low. Examples: ${JSON.stringify(
      reasons
    )}`
  );
}
