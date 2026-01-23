// server/modules/treasury-trace.js
import crypto from "crypto";
import { sendArcUsdc } from "./arc-usdc.js";

/**
 * Arc USDC settlement with trace proofs.
 * - Uses the proven Arc path: /developer/transactions/transfer + tokenAddress (ARC_USDC_ADDRESS)
 * - Writes traces with txHash + explorerUrl (ArcScan)
 *
 * Required: traceStore from createTraceStore()
 */
export async function treasuryPayWithTrace({
  traceStore,
  intentId,
  targetId = "tg_demo",
  to,
  amountStr,
}) {
  if (!traceStore) throw new Error("treasuryPayWithTrace: missing traceStore");
  if (!intentId) throw new Error("treasuryPayWithTrace: missing intentId");
  if (!to) throw new Error("treasuryPayWithTrace: missing to");
  if (!amountStr) throw new Error("treasuryPayWithTrace: missing amountStr");

  // Stepper status
  try {
    traceStore.setStatus(intentId, "TX_SUBMITTED");
  } catch {}

  // Trace: requested
  traceStore.addTrace({
    intentId,
    targetId,
    type: "SETTLE_REQUESTED",
    status: "TRACE_CONFIRMED",
    amount: String(amountStr),
    meta: {
      to,
      amount: String(amountStr),
      step: "REQUESTED",
      requestId: "rq_" + crypto.randomUUID(),
      blockchain: "ARC-TESTNET",
      explorerUrl: "", // UI can render disabled link until confirmed
    },
  });

  // ✅ Execute Arc USDC settlement using the already working module
  // sendArcUsdc returns: { txId, txHash, arcscan, state, ... }
  const r = await sendArcUsdc({ to, amountStr: String(amountStr) });

  // Normalize for UI / proof panel
  const res = {
    circleId: r.txId,                 // Circle transaction id
    txHash: r.txHash,                 // onchain hash
    explorerUrl: r.arcscan,           // ★ clickable ArcScan URL
    state: r.state || "UNKNOWN",
    to: r.to,
    amount: r.amountStr,
    blockchain: r.blockchain || "ARC",
    walletId: r.walletId,
  };

  // Trace: created + proof
  traceStore.addTrace({
    intentId,
    targetId,
    type: "ONCHAIN_CONFIRMED",
    status: "TRACE_CONFIRMED",
    txHash: res.txHash,
    amount: res.amount,
    meta: {
      step: "CONFIRMED",
      txHash: res.txHash,
      explorerUrl: res.explorerUrl, // ★ front-end render as <a href=...>
      circleId: res.circleId,
      state: res.state,
      blockchain: "ARC-TESTNET",
      to: res.to,
      amount: res.amount,
      walletId: res.walletId,
    },
  });

  try {
    traceStore.setStatus(intentId, "ONCHAIN_CONFIRMED");
  } catch {}

  return res;
}

/**
 * Dispute pause helper (for the “red blinking lamp”).
 * - Sets intent status to PAUSED_DISPUTE
 * - Adds a trace for UI
 */
export function pauseDisputeWithTrace({ traceStore, intentId, targetId = "tg_demo", reason = "DISPUTE" }) {
  if (!traceStore) throw new Error("pauseDisputeWithTrace: missing traceStore");
  if (!intentId) throw new Error("pauseDisputeWithTrace: missing intentId");

  if (typeof traceStore.pauseForDispute === "function") {
    return traceStore.pauseForDispute(intentId, { reason, meta: { targetId } });
  }

  traceStore.setStatus(intentId, "PAUSED_DISPUTE");
  return traceStore.addTrace({
    intentId,
    targetId,
    type: "PAUSE_SETTLEMENT",
    status: "TRACE_CONFIRMED",
    meta: { reason, intentStatus: "PAUSED_DISPUTE" },
  });
}
