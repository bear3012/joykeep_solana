// @ts-check

import { $id } from "./dom.js";
import { apiPost } from "./api.js";
import { state } from "./state.js";
import { toast } from "./toast.js";
import { renderConsole } from "./console.js";
import { renderTimeline } from "./timeline.js";
import { setSlime } from "./slime.js";

/** Update intent pill in topbar */
export function setIntentPill() {
  $id("pillIntent").textContent = state.intentId ? `intent: ${state.intentId}` : "intent: (none)";
}

/** @param {string} status */
export function setIntentLamp(status) {
  const lamp = $id("lampIntent");
  const txt = $id("intentStatusText");
  txt.textContent = `Status: ${status || "…"}`;
  if (!status) return;

  const s = String(status).toUpperCase();
  if (s === "ACTIVE") {
    lamp.style.background = "rgba(29,185,84,.9)";
    lamp.style.boxShadow = "0 0 0 6px rgba(29,185,84,.12)";
  } else if (s === "PAUSED_DISPUTE") {
    lamp.style.background = "rgba(245,176,0,.9)";
    lamp.style.boxShadow = "0 0 0 6px rgba(245,176,0,.12)";
  } else if (s === "REVOKED") {
    lamp.style.background = "rgba(255,77,77,.9)";
    lamp.style.boxShadow = "0 0 0 6px rgba(255,77,77,.12)";
  } else {
    lamp.style.background = "rgba(42,157,244,.9)";
    lamp.style.boxShadow = "0 0 0 6px rgba(42,157,244,.12)";
  }
}

/** @param {any|null} bundle */
export function setMiniPillsFromBundle(bundle) {
  const traces = bundle?.traces || [];
  const hasProbe = Array.isArray(traces) && traces.some((t) => t?.type === "PROBE_RESULT");
  const hasPayout = Array.isArray(traces) && traces.some((t) => t?.type === "SLICE_PAYOUT");

  $id("miniProbe").className = `mini-pill ${hasProbe ? "ok" : "warn"}`;
  $id("miniPayout").className = `mini-pill ${hasPayout ? "ok" : "warn"}`;
}

/** Create intent for quick run */
async function createIntent() {
  setSlime("loading", "Creating demo intent…");
  const r = await apiPost("/api/demo/create_intent", {
    sku: "seat",
    region: "SG",
    budget: "9.00",
    durationDays: 90,
  });

  state.intentId = r?.intentId || state.intentId;
  setIntentPill();

  renderConsole(r);

  if (r?.bundle) {
    state.bundle = r.bundle;
    setIntentLamp(r.bundle?.status || r.bundle?.intent?.status || "");
    renderTimeline(r.bundle?.traces || []);
    setMiniPillsFromBundle(r.bundle);
  }

  setSlime("surprise", "Intent created. Ready to activate.");
  toast("Intent created");
}

/** Activate current intent */
async function activateIntent() {
  if (!state.intentId) {
    toast("Create intent first");
    return;
  }
  setSlime("loading", "Activating intent…");
  const r = await apiPost("/api/demo/activate", { intentId: state.intentId });

  renderConsole(r);

  if (r?.bundle) {
    state.bundle = r.bundle;
    setIntentLamp(r.bundle?.status || r.bundle?.intent?.status || "");
    renderTimeline(r.bundle?.traces || []);
    setMiniPillsFromBundle(r.bundle);
  }

  setSlime("ok", "Streaming started (demo).");
  toast("Activated");
}

/** Refresh bundle */
async function refreshBundle() {
  if (!state.intentId) {
    toast("No intentId");
    return;
  }
  const r = await apiPost("/api/demo/bundle", { intentId: state.intentId });
  state.bundle = r?.bundle || null;

  if (state.bundle) {
    const status = state.bundle?.status || state.bundle?.intent?.status || "";
    setIntentLamp(status);
    renderTimeline(state.bundle?.traces || []);
    renderConsole(state.bundle);
    setMiniPillsFromBundle(state.bundle);

    const traces = state.bundle?.traces || [];
    const hasPayout = Array.isArray(traces) && traces.some((t) => t?.type === "SLICE_PAYOUT");
    const hasProbe = Array.isArray(traces) && traces.some((t) => t?.type === "PROBE_RESULT");

    if (String(status).toUpperCase() === "PAUSED_DISPUTE") {
      setSlime("warning", "Paused for dispute (protective).");
    } else if (hasPayout) {
      setSlime("ok", "Payout observed (txHash in traces).");
    } else if (hasProbe) {
      setSlime("warning", "Probe observed. Await payout.");
    } else {
      setSlime("idle", "Waiting for first probe…");
    }
  }

  toast("Bundle refreshed");
}

/** Copy proof snapshot */
async function copyProof() {
  const b = state.bundle;
  if (!b) {
    toast("No bundle yet");
    return;
  }
  const traces = b?.traces || [];
  const lastTx = [...traces].reverse().find((t) => String(t?.txHash || "").startsWith("0x"));
  const arc = lastTx?.meta?.explorerUrl || "";

  const out = [
    `JoyKeep Proof Snapshot`,
    `intentId: ${state.intentId || "(none)"}`,
    `status: ${b?.status || b?.intent?.status || "UNKNOWN"}`,
    arc ? `ArcScan: ${arc}` : `ArcScan: (none)`,
    `traces: ${traces.length}`,
  ].join("\n");

  await navigator.clipboard.writeText(out);
  toast("Proof copied");
}

/** Toggle auto refresh */
function toggleAuto() {
  const btn = $id("btnAuto");
  if (state.autoTimer) {
    clearInterval(state.autoTimer);
    state.autoTimer = 0;
    btn.textContent = "Auto refresh: OFF";
    toast("Auto refresh OFF");
    return;
  }

  state.autoTimer = window.setInterval(() => {
    refreshBundle().catch(() => {});
  }, 1000);

  btn.textContent = "Auto refresh: ON";
  toast("Auto refresh ON");
}

export function bindQuickProof() {
  // left-card controls
  $id("btnBundle").addEventListener("click", () => refreshBundle().catch(() => {}));
  $id("btnCopyProof").addEventListener("click", () => copyProof().catch(() => {}));
  $id("btnToggleConsole").addEventListener("click", () => {
    state.consoleCollapsed = !state.consoleCollapsed;
    $id("console").style.display = state.consoleCollapsed ? "none" : "block";
    $id("btnToggleConsole").textContent = state.consoleCollapsed ? "Expand" : "Collapse";
  });

  // quick run
  $id("btnCreateIntent").addEventListener("click", () => createIntent().catch(() => {}));
  $id("btnActivate").addEventListener("click", () => activateIntent().catch(() => {}));
  $id("btnAuto").addEventListener("click", () => toggleAuto());
  $id("btnCopyProofQuick").addEventListener("click", () => copyProof().catch(() => {}));
}
