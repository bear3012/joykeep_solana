// server/vendor/verifier-gateway.js
import express from "express";
import crypto from "crypto";

function clampPriceStrToMax(priceStr, max) {
  const n = Number(priceStr);
  const v = Number.isFinite(n) ? n : 0.01;
  return String(Math.min(v, max));
}

export function createVerifierGateway() {
  const app = express();
  app.use(express.json());

  // 记录 challenge -> paymentProof(txHash)
  const paidChallenges = new Map();

  // ===============================
  // ✅ Runtime controls (demo-safe)
  // - Enable with VERIFIER_ADMIN=1
  // - Optional token: VERIFIER_ADMIN_TOKEN
  // ===============================
  const ENABLE_ADMIN = (process.env.VERIFIER_ADMIN || "").trim() === "1";
  const ADMIN_TOKEN = String(process.env.VERIFIER_ADMIN_TOKEN || "").trim();

  /** @type {{ revokeAfter: (number|null), denySet: Set<string> }} */
  const runtime = {
    revokeAfter: null,
    denySet: new Set(),
  };

  function adminAuthed(req) {
    if (!ENABLE_ADMIN) return false;
    if (!ADMIN_TOKEN) return true; // no token required (local demo)
    const t = String(req.headers["x-admin-token"] || "").trim();
    return t === ADMIN_TOKEN;
  }

  // POST /verifier-admin/set
  // body: { revokeAfterSlice?: number|null, denyTargetIds?: string[] }
  if (ENABLE_ADMIN) {
    app.post("/verifier-admin/set", (req, res) => {
      if (!adminAuthed(req)) return res.status(401).json({ ok: false, error: "unauthorized" });

      const body = req.body || {};
      const ras = body.revokeAfterSlice;

      if (ras === null || ras === "null") runtime.revokeAfter = null;
      else if (ras !== undefined) {
        const n = Number(ras);
        runtime.revokeAfter = Number.isFinite(n) ? n : runtime.revokeAfter;
      }

      const deny = body.denyTargetIds;
      if (Array.isArray(deny)) {
        runtime.denySet = new Set(
          deny.map((x) => String(x || "").trim()).filter(Boolean)
        );
      }

      return res.json({
        ok: true,
        runtime: {
          revokeAfter: runtime.revokeAfter,
          denyTargetIds: Array.from(runtime.denySet),
        },
      });
    });

    // POST /verifier-admin/clear
    app.post("/verifier-admin/clear", (req, res) => {
      if (!adminAuthed(req)) return res.status(401).json({ ok: false, error: "unauthorized" });
      runtime.revokeAfter = null;
      runtime.denySet = new Set();
      return res.json({ ok: true, runtime: { revokeAfter: null, denyTargetIds: [] } });
    });
  }

  // 第一次：返回 402；第二次（带 proof）：返回 200 + 验证结果（demo）
  app.post("/verify-access", (req, res) => {
    const body = req.body || {};

    // ✅ 兼容新旧字段：至少需要 intentId + targetId
    const intentId = body.intentId;
    const targetId = body.targetId;

    if (!intentId || !targetId) {
      return res.status(400).json({ ok: false, error: "missing fields: intentId/targetId required" });
    }

    // 兼容字段（旧版可能传 buyerId/evidence，新版 streamer/x402 只传 sliceIndex）
    const buyerId = body.buyerId || body.userId || "demo_buyer";
    const evidence = body.evidence || { type: "DEMO", sliceIndex: body.sliceIndex ?? -1 };

    const challengeIdFromHeader = req.headers["x-challenge-id"];
    const paymentProof = req.headers["x-payment-proof"]; // Circle txHash / proof

    // ✅ 没带 header：发起 402 挑战（第一次）
    if (!challengeIdFromHeader || !paymentProof) {
      const challengeId = "ch_" + crypto.randomUUID();

      // ✅ 关键：price 从 env 读，并强制 ≤0.1（避免 TREASURY_REJECT 单笔>0.1）
      const rawPrice = process.env.X402_DEMO_PRICE || "0.02";
      const price = clampPriceStrToMax(rawPrice, 0.1);

      return res.status(402).json({
        price,
        address: process.env.TREASURY_WALLET_ADDRESS || process.env.DEMO_TREASURY_ADDRESS || "0xDemoTreasuryAddress",
        challengeId,
        domain: "verifier-gateway",
        message: "Payment Required",
      });
    }

    // ✅ 带了 header：视为“已付费”，登记 challenge -> proof
    const old = paidChallenges.get(challengeIdFromHeader);
    if (old && old !== paymentProof) {
      return res.status(400).json({
        ok: false,
        error: "payment proof mismatch for the same challengeId",
      });
    }
    paidChallenges.set(challengeIdFromHeader, paymentProof);

    // ===============================
    // ✅ REVOKED controls
    // Priority: runtime override > env
    // ===============================
    const sliceIndex = Number(body.sliceIndex ?? -1);

    const denyCsv = (process.env.VERIFIER_DENY_TARGET_IDS || "").trim();
    const denySetEnv = new Set(
      denyCsv
        ? denyCsv
            .split(",")
            .map((s) => String(s || "").trim())
            .filter(Boolean)
        : []
    );

    const revokeAfterEnv = Number(process.env.VERIFIER_REVOKE_AFTER_SLICE ?? NaN);

    const effectiveDenySet = runtime.denySet.size > 0 ? runtime.denySet : denySetEnv;
    const effectiveRevokeAfter =
      runtime.revokeAfter !== null ? runtime.revokeAfter : (Number.isFinite(revokeAfterEnv) ? revokeAfterEnv : null);

    const shouldRevokeByTarget = effectiveDenySet.size > 0 && effectiveDenySet.has(String(targetId));
    const shouldRevokeBySlice = effectiveRevokeAfter !== null && sliceIndex >= effectiveRevokeAfter;

    if (shouldRevokeByTarget || shouldRevokeBySlice) {
      return res.status(403).json({
        ok: false,
        state: "REVOKED",
        reasonCode: shouldRevokeByTarget ? "DENYLIST_TARGET" : "REVOKE_AFTER_SLICE",
        domain: "verifier-gateway",
        challengeId: challengeIdFromHeader,
        meta: {
          paymentProof,
          targetId,
          intentId,
          sliceIndex,
          revokeAfter: effectiveRevokeAfter,
          denyCount: effectiveDenySet.size,
          runtimeOverride: runtime.denySet.size > 0 || runtime.revokeAfter !== null,
        },
      });
    }

    // 返回验证结果（demo VERIFIED -> 对外当作 ACTIVE）
    const entitlementCheckHash = crypto
      .createHash("sha256")
      .update(JSON.stringify({ intentId, targetId, buyerId, evidence }))
      .digest("hex");

    const signature = crypto.createHmac("sha256", "demo_attestor_secret").update(entitlementCheckHash).digest("hex");

    return res.json({
      ok: true,
      state: "ACTIVE",
      entitlementCheckHash,
      signature,
      domain: "verifier-gateway",
      challengeId: challengeIdFromHeader,
      meta: { paymentProof },
    });
  });

  return app;
}
