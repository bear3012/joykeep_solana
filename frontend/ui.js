// @ts-check

/**
 * @typedef {Object} Trace
 * @property {string=} type
 * @property {number|string=} ts
 * @property {string|number=} amount
 * @property {string=} txHash
 * @property {{txHash?: string, explorerUrl?: string, statusText?: string, reason?: string, fileUrl?: string, sha256?: string, receiptId?: string}=} meta
 */

/**
 * ✅ FIX: intent 里运行时会带 targetId/price/sku/region，你原 typedef 没写导致 TS2339
 * @typedef {Object} Bundle
 * @property {string=} status
 * @property {{
 *   status?: string,
 *   id?: string,
 *   intentId?: string,
 *   sellerEvidenceUntilMs?: number,
 *   targetId?: string,
 *   price?: string|number,
 *   sku?: string,
 *   region?: string
 * }=} intent
 * @property {Trace[]=} traces
 */

/**
 * LIVE status (real Circle config) - served by /api/setup/status
 * @typedef {Object} SetupStatusLive
 * @property {{ apiKeyPresent?: boolean, apiKeyPrefix?: string, entityPublicKeyOk?: boolean, w3sBaseUrl?: string }=} circle
 * @property {{ envEntitySecretPresent?: boolean }=} entity
 * @property {{ treasuryWalletIdPresent?: boolean, usdcTokenIdPresent?: boolean, treasuryBlockchain?: string, treasuryWalletId?: string, treasuryTreasuryAddress?: string, treasuryAddress?: string, address?: string, usdcBalance?: string|number, balance?: string|number }=} treasury
 */

/**
 * SANDBOX status (demo-only) - served by /api/setup-sandbox/status
 * @typedef {Object} SetupStatusSandbox
 * @property {{ envEntitySecretPresent?: boolean, envEntitySecretLen?: number, entitySecretHint?: string }=} entity
 * @property {{
 *   latestFilePresent?: boolean,
 *   latestFileName?: string,
 *   lastSavedAt?: number,
 *   serverDir?: string,
 *   downloaded?: boolean,
 *   downloadCount?: number,
 *   downloadMode?: "once"|"repeat",
 *   storage?: "fs"|"memory"|"none"
 * }=} recovery
 * @property {boolean=} sandbox
 * @property {string=} profile
 */

/** @param {string} sel @returns {Element|null} */
const $ = (sel) => /** @type {Element|null} */ (document.querySelector(sel));

/** @param {string} sel @returns {HTMLElement} */
function must(sel) {
  const el = $(sel);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing element: ${sel}`);
  return el;
}

/** @param {Element|null} el */
function hideEl(el) {
  if (el instanceof HTMLElement) el.style.display = "none";
}

/** @param {unknown} e @returns {string} */
function errorToString(e) {
  if (e instanceof Error) return e.message;
  try {
    return typeof e === "string" ? e : JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** @param {string} url @returns {Promise<any>} */
async function apiGet(url) {
  const r = await fetch(url, { method: "GET" });
  const t = await r.text();
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}\n${t}`);
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}

/** @param {string} url @param {any} body @returns {Promise<any>} */
async function apiPost(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`POST ${url} -> ${r.status}\n${t}`);
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}

/**
 * POST JSON but DON'T throw on non-2xx (so we can show proper UI messages).
 * @param {string} url
 * @param {any} body
 */
async function apiPostSafe(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const t = await r.text();
  /** @type {any} */
  let data = null;
  try {
    data = JSON.parse(t);
  } catch {
    data = { raw: t };
  }
  return { ok: r.ok, status: r.status, data, text: t };
}

/**
 * Normalize intentId coming from UI/DOM/copy-paste.
 * - trim
 * - strip surrounding quotes
 * - remove zero-width chars
 * @param {unknown} v
 * @returns {string}
 */
function normalizeIntentId(v) {
  let s = String(v ?? "");
  s = s.replace(/^"|"$/g, "");
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, "");
  return s.trim();
}

/** @param {string} id */
function isValidIntentId(id) {
  return /^i_[a-zA-Z0-9_-]{6,}$/.test(String(id || ""));
}

/** @param {string} msg */
function toast(msg) {
  const el = must("#toast");
  el.textContent = msg;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 1400);
}

/** @param {any} obj */
function pretty(obj) {
  try {
    return JSON.stringify(obj, null, 2);
  } catch {
    return String(obj);
  }
}

/** @param {any} ts */
function fmtTs(ts) {
  try {
    const d = new Date(Number(ts || Date.now()));
    return d.toLocaleTimeString();
  } catch {
    return "";
  }
}

/** @param {string} s @param {number=} n */
function short(s, n = 10) {
  const x = String(s || "");
  if (x.length <= n) return x;
  const half = Math.max(4, Math.floor(n / 2));
  return `${x.slice(0, half)}…${x.slice(-4)}`;
}

/** @param {string} text */
async function copyToClipboard(text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand("copy");
    } finally {
      ta.remove();
    }
  }
}

/**
 * @param {string} text
 * @param {"ok"|"warn"|"bad"} state
 * @param {string=} tooltip
 */
function setConfigPill(text, state, tooltip) {
  const pill = $("#pillCircle");
  const dot = $("#dotSetup");
  const label = $("#pillCircleText");

  if (dot) {
    dot.classList.toggle("ok", state === "ok");
    dot.classList.toggle("warn", state === "warn");
    dot.classList.toggle("bad", state === "bad");
  }
  if (pill) {
    pill.classList.toggle("is-ok", state === "ok");
    pill.classList.toggle("is-warn", state === "warn");
    pill.classList.toggle("is-bad", state === "bad");
    if (tooltip && pill instanceof HTMLElement) pill.title = tooltip;
  }
  if (label) label.textContent = text || "Config: …";
}

// -------------------- Demo constants (UI only) --------------------
const DEMO_SKU = "seat";
const DEMO_REGION = "SG";
const DEMO_DAYS = 30;
const DEMO_BUDGET_PER_DAY = 0.3;
const DEMO_TOTAL_RENT = (DEMO_DAYS * DEMO_BUDGET_PER_DAY).toFixed(2);
const DEMO_DISPUTE_WINDOW_SEC = 90;

// -------------------- State --------------------
let currentIntentId = "";
/** @type {Bundle|null} */
let lastBundle = null;

/** @type {number} */
let autoTimer = 0;

/** @type {number} */
let autoIntervalMs = 1000;

let consoleCollapsed = false;
let setupOkAll = false;
let sandboxOk = false;
let intentActivated = false;
let lastEntitySecret = "";

// -------------------- Slime controller --------------------
const SLIME = {
  SMILE: "./assets/JOY_SMILE.png",
  DIZZY: "./assets/JOY_DIZZY.png",
  CRY: "./assets/JOY_CRY.png",
  SLEEP: "./assets/JOY_SLEEP.png",
  HYPE: "./assets/JOY_HYPE.png",
};

function injectSlimeMotionCss() {
  if (document.getElementById("jk-slime-motion")) return;

  const css = `
  .slime-wrap{ will-change: transform; }
  .slime-wrap .slime{ will-change: transform, filter; transform-origin: 50% 70%; }
  .slime-wrap #slimeGlow{ will-change: transform, opacity; }

  @keyframes jk-float{ 0%,100%{transform:translateY(0)} 50%{transform:translateY(-6px)} }
  @keyframes jk-bounce{ 0%,100%{transform:translateY(0) scale(1)} 40%{transform:translateY(-6px) scale(1.02)} 60%{transform:translateY(-2px) scale(1.01)} }
  @keyframes jk-sway{ 0%,100%{transform:rotate(-2deg) translateY(-2px)} 50%{transform:rotate(2deg) translateY(1px)} }
  @keyframes jk-wobble{ 0%,100%{transform:rotate(0deg)} 25%{transform:rotate(-2deg)} 50%{transform:rotate(2deg)} 75%{transform:rotate(-1deg)} }
  @keyframes jk-glow{ 0%,100%{opacity:.68; transform:translate(-50%,-50%) scale(1)} 50%{opacity:.92; transform:translate(-50%,-50%) scale(1.06)} }
  @keyframes jk-shake{ 0%{transform:translateX(0)} 20%{transform:translateX(-4px)} 40%{transform:translateX(4px)} 60%{transform:translateX(-3px)} 80%{transform:translateX(3px)} 100%{transform:translateX(0)} }
  @keyframes jk-pop{ 0%{transform:scale(1)} 35%{transform:scale(1.08)} 70%{transform:scale(0.98)} 100%{transform:scale(1)} }

  .slime-wrap.is-idle .slime{ animation: jk-float 2.6s ease-in-out infinite; filter:saturate(1.0); }
  .slime-wrap.is-loading .slime{ animation: jk-sway .65s ease-in-out infinite; filter:saturate(1.06); }
  .slime-wrap.is-ok .slime{ animation: jk-bounce 1.15s ease-in-out infinite; filter:saturate(1.02); }
  .slime-wrap.is-warning .slime{ animation: jk-wobble 1.2s ease-in-out infinite; filter:saturate(.98) brightness(.98); }

  .slime-wrap.is-idle #slimeGlow{ animation: jk-glow 2.6s ease-in-out infinite; }
  .slime-wrap.is-loading #slimeGlow{ animation: jk-glow 1.1s ease-in-out infinite; opacity:.95; }
  .slime-wrap.is-ok #slimeGlow{ animation: jk-glow 1.35s ease-in-out infinite; opacity:.9; }
  .slime-wrap.is-warning #slimeGlow{ animation: jk-glow 1.6s ease-in-out infinite; opacity:.85; }

  .slime-wrap.fx-pop{ animation: jk-pop .42s cubic-bezier(.2,.9,.2,1) 1; }
  .slime-wrap.fx-shake{ animation: jk-shake .52s ease-in-out 1; }
  `;

  const style = document.createElement("style");
  style.id = "jk-slime-motion";
  style.textContent = css;
  document.head.appendChild(style);
}

function injectChatWrapCss() {
  if (document.getElementById("jk-chat-wrap")) return;

  const css = `
  #chat, #chat * { min-width: 0; }
  #chat { overflow-x: hidden; }
  #chat .msg { max-width: 100%; }
  #chat .msg .txt{
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  #console{
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  `;

  const style = document.createElement("style");
  style.id = "jk-chat-wrap";
  style.textContent = css;
  document.head.appendChild(style);
}

function injectTimelineCss() {
  if (document.getElementById("jk-timeline-css")) return;

  const css = `
  .t-item.is-payout .t-type{ font-weight:800; }
  .t-item.is-dispute .t-type{ font-weight:800; }
  .t-item.is-refund .t-type{ font-weight:800; }
  .t-item.is-evidence .t-type{ font-weight:800; }
  .t-item .t-link{ text-decoration: underline; }
  .t-item .t-kv{ opacity:.78; }
  `;

  const style = document.createElement("style");
  style.id = "jk-timeline-css";
  style.textContent = css;
  document.head.appendChild(style);
}

/** @returns {HTMLElement|null} */
function getSlimeWrap() {
  const img = /** @type {HTMLElement} */ (must("#slimeAvatar"));
  const wrap = img.closest(".slime-wrap");
  return wrap instanceof HTMLElement ? wrap : null;
}

/**
 * @param {HTMLElement} wrap
 * @param {"fx-pop"|"fx-shake"} cls
 * @param {number} ms
 */
function fireSlimeFx(wrap, cls, ms) {
  wrap.classList.remove(cls);
  // eslint-disable-next-line no-unused-expressions
  wrap.offsetWidth;
  wrap.classList.add(cls);
  window.setTimeout(() => wrap.classList.remove(cls), ms);
}

/**
 * @param {"idle"|"loading"|"ok"|"surprise"|"error"|"warning"} mode
 * @param {string} text
 */
function setSlime(mode, text) {
  const img = /** @type {HTMLImageElement} */ (must("#slimeAvatar"));
  const glow = must("#slimeGlow");
  const label = must("#slimeText");
  const wrap = getSlimeWrap();

  label.textContent = text || "";
  if (glow instanceof HTMLElement) glow.style.opacity = "";

  if (wrap) wrap.classList.remove("is-idle", "is-loading", "is-ok", "is-warning", "fx-pop", "fx-shake");

  if (mode === "loading") {
    img.src = SLIME.DIZZY;
    if (wrap) wrap.classList.add("is-loading");
    return;
  }
  if (mode === "surprise") {
    img.src = SLIME.HYPE;
    if (wrap) {
      wrap.classList.add("is-idle");
      fireSlimeFx(wrap, "fx-pop", 420);
    }
    return;
  }
  if (mode === "error") {
    img.src = SLIME.CRY;
    if (wrap) {
      wrap.classList.add("is-warning");
      fireSlimeFx(wrap, "fx-shake", 520);
    }
    return;
  }
  if (mode === "warning") {
    img.src = SLIME.SLEEP;
    if (wrap) wrap.classList.add("is-warning");
    return;
  }
  if (mode === "idle") {
    img.src = SLIME.SLEEP;
    if (wrap) wrap.classList.add("is-idle");
    return;
  }

  img.src = SLIME.SMILE;
  if (wrap) wrap.classList.add("is-ok");
}

/**
 * @param {"none"|"setup"|"active"|"proof"} stage
 */
function setStage(stage) {
  const a = $("#miniSetup");
  const b = $("#miniActive");
  const c = $("#miniProof");

  /** @param {Element|null} el */
  const reset = (el) => {
    if (!el) return;
    el.classList.remove("active");
    el.classList.remove("done");
  };

  reset(a);
  reset(b);
  reset(c);

  if (stage === "setup") {
    if (a) a.classList.add("active");
    return;
  }
  if (stage === "active") {
    if (a) a.classList.add("done");
    if (b) b.classList.add("active");
    return;
  }
  if (stage === "proof") {
    if (a) a.classList.add("done");
    if (b) b.classList.add("done");
    if (c) c.classList.add("active");
    return;
  }
}

/** @returns {Trace[]} */
function getTraces() {
  const b = lastBundle;
  return b && Array.isArray(b.traces) ? b.traces : [];
}

/** @param {string|string[]} types */
function findLastTrace(types) {
  const ts = Array.isArray(types) ? types.map((x) => String(x || "")) : [String(types || "")];
  const traces = getTraces();
  for (let i = traces.length - 1; i >= 0; i--) {
    const t = traces[i];
    if (ts.includes(String(t?.type || ""))) return t;
  }
  return null;
}

function syncStage() {
  const traces = getTraces();
  const hasProof = traces.some((t) => t?.type === "SLICE_PAYOUT");
  const status = String(lastBundle?.status || lastBundle?.intent?.status || "").toUpperCase();

  if (hasProof) return setStage("proof");
  if (intentActivated || status === "ACTIVE" || status === "PAUSED_DISPUTE") return setStage("active");

  if (!setupOkAll && !sandboxOk) return setStage("setup");
  return setStage("none");
}

/** @param {any} status */
function setIntentLamp(status) {
  const lampEl = $("#lampIntent");
  const txt = $("#intentStatusText");
  if (!(lampEl instanceof HTMLElement) || !txt) return;

  txt.textContent = `Status: ${status || "…"}`;
  if (!status) return;

  const st = String(status).toUpperCase();
  if (st === "ACTIVE") {
    lampEl.style.background = "rgba(29,185,84,.9)";
    lampEl.style.boxShadow = "0 0 0 8px rgba(29,185,84,.12)";
  } else if (st === "PAUSED_DISPUTE") {
    lampEl.style.background = "rgba(245,176,0,.9)";
    lampEl.style.boxShadow = "0 0 0 8px rgba(245,176,0,.12)";
  } else if (st === "REVOKED") {
    lampEl.style.background = "rgba(255,77,77,.9)";
    lampEl.style.boxShadow = "0 0 0 8px rgba(255,77,77,.12)";
  } else {
    lampEl.style.background = "rgba(42,157,244,.9)";
    lampEl.style.boxShadow = "0 0 0 8px rgba(42,157,244,.12)";
  }

  syncDisputeButtonUi();
}

/** @param {Trace[]} traces */
function renderTimeline(traces) {
  const el = $("#timeline");
  if (!(el instanceof HTMLElement)) return;
  el.innerHTML = "";

  /** @type {Trace[]} */
  const list0 = Array.isArray(traces) ? traces : [];

  if (list0.length === 0) {
    el.innerHTML = `<div style="font-size:12px;color:rgba(109,80,75,.55);padding:6px 8px">
      No traces yet. Use chat to create an intent, or use Quick Proof Run buttons.
    </div>`;
    return;
  }

  // 稳妥：按 ts 排序（如果 ts 缺失则保持原序）
  /** @type {Trace[]} */
  const list = [...list0].sort((a, b) => {
    const ta = Number(a?.ts ?? 0);
    const tb = Number(b?.ts ?? 0);
    if (!Number.isFinite(ta) || !Number.isFinite(tb) || ta === 0 || tb === 0) return 0;
    return ta - tb;
  });

  for (const t0 of list) {
    /** @type {Trace} */
    const t = t0;

    const type = String(t?.type || "");
    const ts = fmtTs(t?.ts);
    const amount = t?.amount ? `amount=${t.amount}` : "";
    const txHash = t?.txHash || t?.meta?.txHash || "";
    const url = t?.meta?.explorerUrl || "";
    const metaHint = t?.meta?.statusText || t?.meta?.reason || "";
    const fileUrl = String(t?.meta?.fileUrl || "").trim();
    const sha = String(t?.meta?.sha256 || "").trim();
    const receiptId = String(t?.meta?.receiptId || "").trim();

    const linkArc = txHash && url ? `<a class="t-link" href="${url}" target="_blank" rel="noreferrer">ArcScan</a>` : "";
    const linkEvidence = fileUrl
      ? `<a class="t-link" href="${fileUrl}" target="_blank" rel="noreferrer">Evidence</a>`
      : "";

    const extra = sha ? `sha=${short(sha, 16)}` : receiptId ? `receipt=${short(receiptId, 16)}` : "";

    const isPayout = type === "SLICE_PAYOUT";
    const isDispute = type === "PAUSE_SETTLEMENT" || type === "PROBE_INCONCLUSIVE" || type === "DISPUTE_CLOSED";
    const isEvidence = type === "EVIDENCE_SUBMITTED" || type === "EVIDENCE_AI_ANALYSIS";
    const isRefund = type === "REFUND_EXECUTED" || type === "REFUND_LEDGER_RECEIPT" || type === "REFUND_RECEIPT";

    const cls = [
      "t-item",
      isPayout ? "is-payout" : "",
      isDispute ? "is-dispute" : "",
      isEvidence ? "is-evidence" : "",
      isRefund ? "is-refund" : "",
    ]
      .filter(Boolean)
      .join(" ");

    el.insertAdjacentHTML(
      "beforeend",
      `
      <div class="${cls}">
        <div class="t-dot"></div>
        <div class="t-body">
          <div class="t-top">
            <div class="t-type">${type}</div>
            <div class="t-ts">${ts}</div>
          </div>
          <div class="t-meta">
            ${amount ? `<span class="t-kv">${amount}</span>` : ""}
            ${metaHint ? `<span class="t-kv"> · ${metaHint}</span>` : ""}
            ${extra ? `<span class="t-kv"> · ${extra}</span>` : ""}
            ${linkEvidence ? `<span> · ${linkEvidence}</span>` : ""}
            ${linkArc ? `<span> · ${linkArc}</span>` : ""}
          </div>
        </div>
      </div>
    `
    );
  }
}

/** @param {any} obj */
function renderConsole(obj) {
  const el = /** @type {HTMLElement|null} */ ($("#console"));
  if (!(el instanceof HTMLElement)) return;

  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  el.textContent = pretty(obj);

  if (nearBottom) {
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }
}

/** @param {"user"|"joy"|"sys"} who @param {string} txt */
function addMsg(who, txt) {
  const chat = $("#chat");
  if (!(chat instanceof HTMLElement)) return;

  const div = document.createElement("div");
  const klass = who === "user" ? "user" : "joy";
  div.className = `msg ${klass}`;
  const whoLabel = who === "user" ? "You" : who === "sys" ? "System" : "Joy";
  div.innerHTML = `<div class="who">${whoLabel}</div><div class="txt"></div>`;
  const t = div.querySelector(".txt");
  if (t) t.textContent = txt || "";
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

function clearChat() {
  const el = $("#chat");
  if (el instanceof HTMLElement) el.innerHTML = "";
}

function syncIntentSelect() {
  const sel = /** @type {HTMLSelectElement|null} */ ($("#selectIntent"));
  if (!(sel instanceof HTMLSelectElement)) return;
  sel.innerHTML = "";

  const opt0 = document.createElement("option");
  opt0.value = currentIntentId || "";
  opt0.textContent = currentIntentId ? currentIntentId : "(current)";
  sel.appendChild(opt0);
}

/** @param {any} resp @returns {string} */
function extractSecret(resp) {
  const cand =
    resp?.entitySecret ||
    resp?.secret ||
    resp?.entity_secret ||
    resp?.data?.entitySecret ||
    resp?.data?.secret ||
    resp?.entity?.secret ||
    "";
  return typeof cand === "string" ? cand.trim() : "";
}

/** @param {string} secret */
function setEntityLine(secret) {
  const el = $("#vEntitySecret");
  if (!(el instanceof HTMLElement)) return;
  el.textContent = secret ? short(secret, 22) : "—";
}

/** @param {string|null|undefined} h @returns {string} */
function filenameFromDisposition(h) {
  const s = String(h || "");
  const m = s.match(/filename\*=UTF-8''([^;]+)|filename="([^"]+)"|filename=([^;]+)/i);
  const raw = m ? m[1] || m[2] || m[3] || "" : "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * @param {Response} r
 */
async function downloadFromResponse(r) {
  const blob = await r.blob();
  const dispo = r.headers.get("content-disposition") || "";
  const filename = filenameFromDisposition(dispo) || `recovery_${Date.now()}.dat`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  return filename;
}

// -------------------- Intent helpers --------------------
/** @param {any} b @returns {string} */
function extractIntentIdFromBundle(b) {
  const cand = b?.intentId || b?.id || b?.intent?.intentId || b?.intent?.id || b?.intent?.intent_id || "";
  return typeof cand === "string" ? normalizeIntentId(cand) : "";
}

/** @param {string} s @returns {string} */
function extractIntentIdFromText(s) {
  const txt = String(s || "");
  const m =
    txt.match(/intentId\s*[:=]\s*([a-zA-Z0-9_-]{6,})/i) ||
    txt.match(/intent\s+created\s*[:=]?\s*([a-zA-Z0-9_-]{6,})/i) ||
    txt.match(/\b(i_[a-zA-Z0-9_-]{6,})\b/i);
  return m ? normalizeIntentId(m[1]) : "";
}

/**
 * @param {any} resp
 * @param {string} replyText
 * @returns {string}
 */
function extractIntentIdFromResponse(resp, replyText) {
  const cand = resp?.intentId || resp?.id || resp?.data?.intentId || resp?.data?.id || "";
  const direct = typeof cand === "string" ? normalizeIntentId(cand) : "";
  if (direct) return direct;

  const fromBundle = extractIntentIdFromBundle(resp?.bundle);
  if (fromBundle) return fromBundle;

  return extractIntentIdFromText(replyText);
}

/**
 * @returns {string}
 */
function findLatestIntentIdFromChatDom() {
  const chat = $("#chat");
  if (!(chat instanceof HTMLElement)) return "";
  const nodes = /** @type {HTMLElement[]} */ ([...chat.querySelectorAll(".msg.joy .txt")]);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const txt = String(nodes[i]?.textContent || "");
    const id = extractIntentIdFromText(txt);
    if (id) return id;
  }
  return "";
}

/** @returns {string} */
function currentStatusUpper() {
  return String(lastBundle?.status || lastBundle?.intent?.status || "").toUpperCase();
}

/** @returns {boolean} */
function ensureIntentOrToast() {
  const norm = normalizeIntentId(currentIntentId);
  if (norm && norm !== currentIntentId) currentIntentId = norm;

  if (currentIntentId && isValidIntentId(currentIntentId)) return true;

  toast("No valid intent yet");
  addMsg("sys", "No valid intentId yet. Create an intent first (via chat or Create intent button).");
  return false;
}

function syncDisputeButtonUi() {
  const btn = $("#btnDispute");
  if (!(btn instanceof HTMLElement)) return;
  const st = currentStatusUpper();
  if (st === "PAUSED_DISPUTE") {
    btn.textContent = "Close dispute";
    btn.title = "If paused: click to close dispute (confirm refund vs resume).";
  } else {
    btn.textContent = "Dispute";
    btn.title = "Open dispute pause for current intent.";
  }
}

// ===============================
// ✅ LIVE config status (real Circle)
// ===============================
/** @returns {Promise<SetupStatusLive>} */
async function refreshLiveStatus() {
  setSlime("loading", "Checking config…");

  /** @type {SetupStatusLive} */
  const data = await apiGet("/api/setup/status");

  const hasKey = !!data?.circle?.apiKeyPresent;
  const entityOk = !!data?.entity?.envEntitySecretPresent;
  const walletOk = !!data?.treasury?.treasuryWalletIdPresent;
  const tokenOk = !!data?.treasury?.usdcTokenIdPresent;

  setupOkAll = hasKey && entityOk && walletOk && tokenOk;

  const circleOk = hasKey;
  const treasuryOk = walletOk && tokenOk;

  const checks = [
    ["Circle API key", hasKey],
    ["Entity secret", entityOk],
    ["Treasury walletId", walletOk],
    ["USDC tokenId", tokenOk],
  ];
  const okCount = checks.filter((x) => x[1]).length;
  const total = checks.length;

  /** @type {"ok"|"warn"|"bad"} */
  const state = okCount === total ? "ok" : okCount === 0 ? "bad" : "warn";

  const text =
    okCount === total
      ? `Config: OK  C✓ E✓ T✓`
      : `Config: ${okCount}/${total}  C${circleOk ? "✓" : "✕"} E${entityOk ? "✓" : "✕"} T${treasuryOk ? "✓" : "✕"}`;

  const chain = String(data?.treasury?.treasuryBlockchain || "");
  const walletId = String(data?.treasury?.treasuryWalletId || "");
  const addr = String(data?.treasury?.treasuryAddress || data?.treasury?.address || "");
  const balRaw = data?.treasury?.usdcBalance ?? data?.treasury?.balance;

  const tooltipLines = [
    "Click to refresh config status",
    "",
    ...checks.map(([name, ok]) => `${ok ? "✅" : "❌"} ${name}`),
    chain ? `ℹ️ Chain: ${chain}` : "",
    walletId ? `ℹ️ WalletId: ${short(walletId, 14)}` : "",
    addr ? `ℹ️ Treasury addr: ${short(addr, 16)}` : "",
    balRaw != null && balRaw !== "" ? `ℹ️ USDC balance: ${String(balRaw)}` : "",
  ].filter(Boolean);

  setConfigPill(text, state, tooltipLines.join("\n"));

  renderConsole(data);
  syncStage();

  setSlime(setupOkAll ? "idle" : "warning", setupOkAll ? "Config OK. Ready to run demo." : "Config incomplete.");
  return data;
}

/** ✅ PATCH: avoid slime stuck on "Checking config…" when /api/setup/status fails */
async function refreshLiveStatusSafe() {
  try {
    await refreshLiveStatus();
  } catch (e) {
    const msg = errorToString(e);
    renderConsole({ liveStatusError: msg });
    setConfigPill("Config: (unavailable)", "warn", "Live /api/setup/status failed (OK for demo)\n" + msg);
    syncStage();
    setSlime("warning", "Config status unavailable (demo ok).");
  }
}

// ===============================
// ✅ SANDBOX setup (SERVER-BASED / isolated)
// ===============================
const SETUP_PROFILE = "demo";
const SANDBOX_BASE = "/api/setup-sandbox";
const LAST_ENTITY_KEY = "JOYKEEP_LAST_ENTITY_SECRET_v1";

const SETUP_HELP_TEXT = [
  "DEMO Setup (SANDBOX, isolated from your real Circle API key)",
  "Generate = server creates ENTITY_SECRET + stores a temporary recovery file (NO Circle register)",
  "Download recovery = downloads the stored file (download-once lock by default)",
  "",
  "Flow",
  "1) Generate → copy ENTITY_SECRET",
  "2) Download recovery → download from server (once)",
  "3) (Optional) Put ENTITY_SECRET into .env and restart (if you want real Circle later)",
].join("\n");

/** @param {string=} extra */
function setSetupHint(extra) {
  const el = $("#setupNote");
  if (!(el instanceof HTMLElement)) return;
  const x = String(extra || "").trim();
  el.textContent = x ? `${SETUP_HELP_TEXT}\n\n${x}` : SETUP_HELP_TEXT;
}

function saveLastEntitySecret() {
  try {
    if (!lastEntitySecret) return;
    sessionStorage.setItem(LAST_ENTITY_KEY, lastEntitySecret);
  } catch {}
}

function loadLastEntitySecret() {
  try {
    const s = sessionStorage.getItem(LAST_ENTITY_KEY) || "";
    if (typeof s === "string" && s.trim()) lastEntitySecret = s.trim();
  } catch {}
}

/** @returns {Promise<SetupStatusSandbox>} */
async function refreshSandboxStatus() {
  /** @type {SetupStatusSandbox} */
  const st = await apiGet(`${SANDBOX_BASE}/status`);

  const btnReg = $("#btnRegister");
  if (btnReg instanceof HTMLElement) btnReg.textContent = "Download recovery";

  const hasSecret = !!st?.entity?.envEntitySecretPresent;
  const hasFile = !!st?.recovery?.latestFilePresent;
  const downloaded = !!st?.recovery?.downloaded;

  sandboxOk = hasSecret && hasFile;

  const name = String(st?.recovery?.latestFileName || "");
  const mode = /** @type {"once"|"repeat"} */ (st?.recovery?.downloadMode || "once");
  const cnt = Number(st?.recovery?.downloadCount || 0);
  const storage = String(st?.recovery?.storage || "");

  if (!hasSecret) {
    setSetupHint("Sandbox ready. Click “Generate” to create a fresh ENTITY_SECRET + recovery file on server.");
  } else if (hasFile && !downloaded) {
    setSetupHint(`Recovery ready (server:${storage || "?"}): ${name || "(latest)"}\nClick “Download recovery”.`);
  } else if (hasFile && downloaded && mode === "once") {
    setSetupHint("不能重复下载：该 recovery 已下载。\n需要重新 Generate 生成新的一套。");
  } else if (hasFile && downloaded && mode === "repeat") {
    setSetupHint(`Recovery 已下载过（${cnt} 次）。仍允许重复下载（提示模式）。`);
  } else {
    setSetupHint("");
  }

  renderConsole({ sandboxSetup: st });
  syncStage();
  return st;
}

async function setupGenerateSandbox() {
  setSlime("loading", "Generating (sandbox)…");
  try {
    const r = await apiPost(`${SANDBOX_BASE}/entity/generate`, { profile: SETUP_PROFILE });
    const secret = extractSecret(r);
    if (!secret) throw new Error("Sandbox generate returned empty entitySecret");

    lastEntitySecret = secret;
    saveLastEntitySecret();
    setEntityLine(secret);

    toast("Generated (sandbox)");
    setSlime("ok", "Generated.");
    await refreshSandboxStatus();
  } catch (e) {
    const msg = errorToString(e);
    renderConsole({ action: "setupGenerateSandbox", ok: false, error: msg });
    setSlime("error", "Generate failed.");
    toast("Generate failed (see console)");
    setSetupHint(msg);
  }
}

async function setupDownloadRecoverySandbox() {
  setSlime("loading", "Downloading recovery (sandbox)…");
  try {
    const r = await fetch(`${SANDBOX_BASE}/recovery/download`, { method: "GET" });

    if (!r.ok) {
      const t = await r.text();
      let j = null;
      try {
        j = JSON.parse(t);
      } catch {}

      const code = j?.code || "";
      const msg = j?.message || t || `HTTP ${r.status}`;

      if (r.status === 409 || String(code).toUpperCase().includes("DOWNLOADED")) {
        setSlime("warning", "Already downloaded.");
        toast("不能重复下载");
        setSetupHint("不能重复下载：该 recovery 已下载。请重新 Generate 生成新的一套。");
        renderConsole({ action: "setupDownloadRecoverySandbox", ok: false, status: r.status, error: msg, code });
        await refreshSandboxStatus().catch(() => {});
        return;
      }

      throw new Error(msg);
    }

    const filename = await downloadFromResponse(r);

    renderConsole({ action: "setupDownloadRecoverySandbox", ok: true, downloaded: filename, sandbox: true });
    setSlime("ok", "Recovery downloaded.");
    toast("Recovery downloaded");
    await refreshSandboxStatus();
  } catch (e) {
    const msg = errorToString(e);
    renderConsole({ action: "setupDownloadRecoverySandbox", ok: false, error: msg });
    setSlime("error", "Download failed.");
    toast("Download failed (see console)");
    setSetupHint(msg);
  }
}

async function copyEntity() {
  if (!lastEntitySecret) return toast("No entity yet");
  await copyToClipboard(lastEntitySecret);
  toast("Entity copied");
}

// -------------------- Auto refresh control --------------------
/**
 * 强制开启/关闭 auto refresh（不再依赖 toggle 的内部状态）
 * @param {boolean} enable
 * @param {number=} intervalMs
 */
function setAutoEnabled(enable, intervalMs) {
  const btn = $("#btnAuto");
  if (!(btn instanceof HTMLElement)) return;

  if (typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs > 50) {
    autoIntervalMs = Math.floor(intervalMs);
  }

  if (!enable) {
    if (autoTimer) clearInterval(autoTimer);
    autoTimer = 0;
    btn.textContent = "Auto refresh: OFF";
    return;
  }

  if (autoTimer) clearInterval(autoTimer);

  autoTimer = window.setInterval(() => {
    refreshBundle().catch(() => {});
  }, autoIntervalMs);

  btn.textContent = "Auto refresh: ON";
}

// -------------------- Demo / bundle --------------------

/**
 * ✅ 关键兜底：保证“正常聊天”之前一定有一个 server store 里存在的 intent
 * - 这样 Confirmed A/B/C 后 auto-activate 绝不会出现 “Intent not found”
 * @returns {Promise<string>}
 */
async function ensureDemoIntentForChat() {
  const norm = normalizeIntentId(currentIntentId);
  if (norm && isValidIntentId(norm)) {
    currentIntentId = norm;
    return norm;
  }

  setSlime("loading", "Preparing intent…");

  const r = await apiPost("/api/demo/create_intent", {
    sku: DEMO_SKU,
    region: DEMO_REGION,
    budget: String(DEMO_BUDGET_PER_DAY),
    durationDays: DEMO_DAYS,
    totalRentUSDC: DEMO_TOTAL_RENT,
  });

  const id = normalizeIntentId(r?.intentId || extractIntentIdFromBundle(r?.bundle) || "");
  if (!id) throw new Error("create_intent returned empty intentId");

  currentIntentId = id;
  intentActivated = false;
  syncIntentSelect();

  addMsg("sys", `Auto-created intent for chat: ${id}`);

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;
    setIntentLamp(b?.status || b?.intent?.status);
    renderTimeline(b?.traces || []);
  }

  syncStage();
  syncDisputeButtonUi();

  return id;
}

async function createIntent() {
  setSlime("loading", "Creating demo intent…");

  const r = await apiPost("/api/demo/create_intent", {
    sku: DEMO_SKU,
    region: DEMO_REGION,
    budget: String(DEMO_BUDGET_PER_DAY),
    durationDays: DEMO_DAYS,
    totalRentUSDC: DEMO_TOTAL_RENT,
  });

  const id1 = normalizeIntentId(r?.intentId || "");
  const id2 = extractIntentIdFromBundle(r?.bundle);
  currentIntentId = id1 || id2 || normalizeIntentId(currentIntentId) || "";

  intentActivated = false;
  syncIntentSelect();

  addMsg("joy", `Intent created: ${currentIntentId}`);
  renderConsole(r);

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;
    setIntentLamp(b?.status || b?.intent?.status);
    renderTimeline(b?.traces || []);
  }

  syncStage();
  setSlime("surprise", "Intent created. Ready to activate.");
  toast("Intent created");
  syncDisputeButtonUi();
}

async function activateIntent() {
  if (!ensureIntentOrToast()) return;

  const intentId = normalizeIntentId(currentIntentId);
  currentIntentId = intentId;

  if (!isValidIntentId(intentId)) {
    toast("Invalid intentId");
    addMsg("sys", `Invalid intentId: "${intentId}"`);
    setSlime("warning", "Invalid intentId.");
    return;
  }

  setSlime("loading", "Activating intent…");

  // ✅ 先尝试直接 activate（不做会失败的 preflight return）
  let act = await apiPostSafe("/api/demo/activate", { intentId });

  if (!act.ok) {
    const err = act.data?.error || act.data?.message || act.text || `HTTP ${act.status}`;

    // ✅ 核心兜底：intent 在 server 不存在（重启/丢 store/ID 不一致）=> 自动重建 intent 并重试一次
    if (act.status === 404 || /intent not found/i.test(String(err))) {
      addMsg("sys", "Intent not found on server. Recreating a fresh demo intent and activating…");
      toast("Intent missing → rebuilding…");

      try {
        const newId = await ensureDemoIntentForChat();
        act = await apiPostSafe("/api/demo/activate", { intentId: newId });
      } catch (e) {
        const msg = errorToString(e);
        renderConsole({ action: "activateIntent.rebuild", ok: false, error: msg });
        setSlime("error", "Rebuild failed.");
        toast("Rebuild failed");
        addMsg("sys", `Rebuild failed: ${msg}`);
        return;
      }
    }
  }

  if (!act.ok) {
    const err = act.data?.error || act.data?.message || act.text || `HTTP ${act.status}`;
    renderConsole({
      action: "activateIntent",
      ok: false,
      status: act.status,
      intentId: currentIntentId,
      error: err,
      data: act.data,
    });

    toast(`Activate failed (${act.status})`);
    addMsg("sys", `Activate failed: ${String(err)}`);

    // 常见：没选 A/B/C
    if (/no confirmed candidate/i.test(String(err))) {
      setSlime("warning", "Pick A/B/C first.");
    } else {
      setSlime("warning", "Activate blocked (see console).");
    }
    return;
  }

  /** @type {any} */
  const r = act.data;

  intentActivated = true;
  renderConsole(r);

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;
    setIntentLamp(b?.status || b?.intent?.status);
    renderTimeline(b?.traces || []);
  }

  syncStage();

  // ✅ 关键：演示时必须“动起来”
  // 1) 自动打开 auto refresh（更快）
  setAutoEnabled(true, 800);

  // 2) 立即 + 延迟强制拉取几次（配合 server 的 demo script：~1.2s payout, ~2.6s dispute）
  refreshBundle().catch(() => {});
  window.setTimeout(() => refreshBundle().catch(() => {}), 1300);
  window.setTimeout(() => refreshBundle().catch(() => {}), 2800);

  // 3) 5s 后把 auto 刷新回到 1s（不那么吵）
  window.setTimeout(() => {
    if (autoTimer) setAutoEnabled(true, 1000);
  }, 5000);

  addMsg(
    "joy",
    [
      "Activated. Streamer heartbeat started. Watch probes & payouts in Timeline.",
      "DEMO script: slice #1 payout ~1s → slice #2 inconclusive → PAUSED_DISPUTE.",
      "Then upload evidence to trigger refund receipt (Scheme A).",
    ].join("\n")
  );

  setSlime("ok", "Streaming started.");
  toast("Activated");
  syncDisputeButtonUi();
}

// -------------------- Dispute demo (seed intent) --------------------
/** @returns {Promise<void>} */
async function seedDisputeDemoIntent() {
  setSlime("loading", "Seeding dispute intent…");
  try {
    const r = await apiPost("/api/demo/dispute_intent_seed", {
      sku: DEMO_SKU,
      region: DEMO_REGION,
      budget: String(DEMO_BUDGET_PER_DAY),
      durationDays: DEMO_DAYS,
      totalRentUSDC: DEMO_TOTAL_RENT,
      evidenceWindowSec: DEMO_DISPUTE_WINDOW_SEC,
    });

    const intentId = normalizeIntentId(r?.intentId || r?.data?.intentId || "");
    if (!intentId) throw new Error("dispute_intent_seed returned empty intentId");

    currentIntentId = intentId;
    intentActivated = false;
    syncIntentSelect();

    addMsg("sys", `Dispute demo intent seeded: ${currentIntentId}`);
    toast("Dispute demo seeded");

    if (r?.bundle) {
      /** @type {Bundle} */
      const b = r.bundle;
      lastBundle = b;
      setIntentLamp(b?.status || b?.intent?.status);
      renderTimeline(b?.traces || []);
      renderConsole(r);
      syncStage();
      setSlime("warning", "Paused for dispute. Upload evidence.");
      syncDisputeButtonUi();

      // 让你一键演示更稳
      setAutoEnabled(true, 1000);
      return;
    }

    await refreshBundle();
    setSlime("warning", "Paused for dispute. Upload evidence.");
    syncDisputeButtonUi();
    setAutoEnabled(true, 1000);
  } catch (e) {
    const msg = errorToString(e);
    renderConsole({ action: "seedDisputeDemoIntent", ok: false, error: msg });
    setSlime("error", "Dispute demo failed.");
    toast("Dispute demo failed (see console)");
    addMsg("sys", `Dispute demo failed: ${msg}`);
  }
}

async function refreshBundle() {
  // ✅ PATCH: if auto refresh is running and intent is missing, stop auto to avoid toast spam
  if (!ensureIntentOrToast()) {
    if (autoTimer) setAutoEnabled(false);
    return;
  }

  const intentId = normalizeIntentId(currentIntentId);
  currentIntentId = intentId;

  const r0 = await apiPostSafe("/api/demo/bundle", { intentId });
  if (!r0.ok) {
    const err = r0.data?.error || r0.data?.message || r0.text || `HTTP ${r0.status}`;
    renderConsole({ action: "refreshBundle", ok: false, status: r0.status, intentId, error: err, data: r0.data });

    if (r0.status === 404) {
      toast("Bundle not found (server restarted?)");
      addMsg("sys", "Bundle not found. Create a new intent and try again.");
      setSlime("warning", "No such intent on server.");
      if (autoTimer) setAutoEnabled(false);
      return;
    }

    toast("Bundle refresh failed");
    setSlime("error", "Bundle refresh failed.");
    return;
  }

  /** @type {any} */
  const r = r0.data;

  /** @type {Bundle|null} */
  const b = r?.bundle || null;
  lastBundle = b;

  if (b) {
    const status = b?.status || b?.intent?.status || "";
    setIntentLamp(status);

    /** @type {Trace[]} */
    const traces = Array.isArray(b?.traces) ? b.traces : [];
    renderTimeline(traces);
    renderConsole(b);

    if (String(status).toUpperCase() === "ACTIVE") intentActivated = true;
    syncStage();

    const hasPayout = traces.some((t) => t?.type === "SLICE_PAYOUT");
    const hasRefund =
      traces.some((t) => t?.type === "REFUND_EXECUTED") ||
      traces.some((t) => t?.type === "REFUND_LEDGER_RECEIPT") ||
      traces.some((t) => t?.type === "REFUND_RECEIPT");

    const st = String(status).toUpperCase();

    if (st === "REVOKED" || hasRefund) {
      const tr = findLastTrace(["REFUND_EXECUTED", "REFUND_LEDGER_RECEIPT", "REFUND_RECEIPT"]);
      const rid = String(tr?.meta?.receiptId || "");
      setSlime("ok", rid ? `Refunded (receipt ${short(rid, 16)})` : "Refunded (Scheme A).");
    } else if (st === "PAUSED_DISPUTE") {
      setSlime("warning", "Paused for dispute.");
    } else if (hasPayout) {
      setSlime("ok", "Proof observed (payout).");
    } else if (st === "ACTIVE") {
      setSlime("warning", "Active. Await proof…");
    } else {
      setSlime("idle", "Waiting…");
    }
  }

  // toast("Bundle refreshed"); // ✅ 刷太频繁会吵，改为不 toast
  syncDisputeButtonUi();
}

async function copyProof() {
  if (!lastBundle) return toast("No bundle yet");

  /** @type {Trace[]} */
  const traces = Array.isArray(lastBundle?.traces) ? lastBundle.traces : [];

  const payout = [...traces].reverse().find((t) => t?.type === "SLICE_PAYOUT");
  const dispute = [...traces].reverse().find((t) => t?.type === "PAUSE_SETTLEMENT" || t?.type === "PROBE_INCONCLUSIVE");
  const refund = [...traces]
    .reverse()
    .find((t) => t?.type === "REFUND_EXECUTED" || t?.type === "REFUND_LEDGER_RECEIPT" || t?.type === "REFUND_RECEIPT");

  const lastTx = [...traces].reverse().find((t) => String(t?.txHash || "").startsWith("0x"));
  const arc = lastTx?.meta?.explorerUrl || "";

  const lastEvidence = [...traces].reverse().find((t) => t?.type === "EVIDENCE_SUBMITTED");
  const evUrl = lastEvidence?.meta?.fileUrl || "";
  const evSha = lastEvidence?.meta?.sha256 || "";

  const receiptId = String(refund?.meta?.receiptId || "");
  const status = String(lastBundle?.status || lastBundle?.intent?.status || "UNKNOWN");

  const out = [
    `JoyKeep Proof Snapshot`,
    `intentId: ${currentIntentId || "(none)"}`,
    `status: ${status}`,
    payout ? `payout: ${String(payout?.amount || "")} @ ${fmtTs(payout?.ts)}` : `payout: (none)`,
    dispute ? `dispute: ${String(dispute?.type || "")} @ ${fmtTs(dispute?.ts)}` : `dispute: (none)`,
    receiptId ? `refund receiptId: ${receiptId}` : `refund receiptId: (none)`,
    arc ? `ArcScan: ${arc}` : `ArcScan: (none)`,
    evUrl ? `Evidence: ${evUrl}` : `Evidence: (none)`,
    evSha ? `Evidence sha256: ${evSha}` : ``,
    `traces: ${traces.length}`,
  ]
    .filter(Boolean)
    .join("\n");

  await copyToClipboard(out);
  toast("Proof copied");
}

function toggleAuto() {
  if (autoTimer) {
    setAutoEnabled(false);
    toast("Auto refresh OFF");
    return;
  }
  setAutoEnabled(true, 1000);
  toast("Auto refresh ON");
}

// -------------------- Console collapse --------------------
function toggleConsole() {
  consoleCollapsed = !consoleCollapsed;
  const panel = $("#panelConsole");
  const btn = $("#btnToggleConsole");
  if (!(panel instanceof HTMLElement) || !(btn instanceof HTMLElement)) return;

  if (consoleCollapsed) {
    panel.classList.add("is-collapsed");
    btn.textContent = "Expand";
    toast("Console collapsed");
  } else {
    panel.classList.remove("is-collapsed");
    btn.textContent = "Collapse";
    const pre = /** @type {HTMLElement|null} */ ($("#console"));
    if (pre instanceof HTMLElement) requestAnimationFrame(() => (pre.scrollTop = pre.scrollHeight));
    toast("Console expanded");
  }
}

// -------------------- Evidence (real submit) --------------------
/**
 * @param {File} f
 * @returns {Promise<string>} dataURL
 */
function readFileAsDataUrl(f) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onerror = () => reject(new Error("FileReader failed"));
    fr.onload = () => resolve(String(fr.result || ""));
    fr.readAsDataURL(f);
  });
}

/**
 * @param {File} f
 * @param {{ analyze?: boolean, note?: string }} opts
 */
async function submitEvidenceFile(f, opts = {}) {
  if (!ensureIntentOrToast()) return;

  setSlime("loading", "Uploading evidence…");

  const dataUrl = await readFileAsDataUrl(f);
  const mime = String(f.type || "application/octet-stream");
  const kind = mime.startsWith("image/") ? "screenshot" : "file";

  const note = String(opts.note || "").trim();

  const r = await apiPost("/api/evidence/submit", {
    intentId: currentIntentId,
    kind,
    mime,
    filename: f.name,
    dataBase64: dataUrl,
    note: note || "uploaded via UI",
    actor: "buyer",
    analyze: opts.analyze === true,
  });

  renderConsole(r);

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;
    const status = b?.status || b?.intent?.status || "";
    setIntentLamp(status);
    renderTimeline(b?.traces || []);
    syncStage();
  }

  const ev = r?.evidence;
  const sha = String(ev?.sha256 || "");
  const bytes = Number(ev?.bytes || 0);
  const fileUrl = ev?.fileRel ? `/evidence/${String(ev.fileRel).split("/").pop()}` : "";

  addMsg(
    "joy",
    `Evidence submitted.\nsha256=${sha ? short(sha, 18) : "?"} · bytes=${bytes || "?"}${fileUrl ? ` · ${fileUrl}` : ""}`
  );

  if (r?.analysis) {
    const a = r.analysis;
    if (a?.ok && a?.text) {
      addMsg("joy", `AI analysis:\n${String(a.text).slice(0, 900)}`);
    } else if (a?.skipped) {
      addMsg("sys", "AI analysis skipped (no Gemini API key).");
    } else if (a?.error) {
      addMsg("sys", `AI analysis error: ${String(a.error)}`);
    }
  }

  // ✅ 新增：如果后端启用了 “evidence -> auto refund”，这里直接展示 receipt
  if (r?.refund) {
    const rid = String(r?.refund?.receiptId || r?.refund?.id || "");
    addMsg("joy", rid ? `Refund executed (Scheme A). receiptId=${rid}` : "Refund executed (Scheme A). Receipt recorded.");
    toast("Refund executed");
    setSlime("ok", "Refund recorded.");
    // 立刻刷新，确保 timeline 出现 refund trace
    refreshBundle().catch(() => {});
  } else {
    toast("Evidence uploaded");
    setSlime("ok", "Evidence recorded.");
  }

  syncDisputeButtonUi();
}

function openEvidencePicker() {
  const inp = /** @type {HTMLInputElement|null} */ ($("#fileEvidence"));
  if (!(inp instanceof HTMLInputElement)) return;
  inp.value = "";
  inp.click();
}

/** @returns {Promise<void>} */
async function onEvidenceSelected() {
  const inp = /** @type {HTMLInputElement|null} */ ($("#fileEvidence"));
  const f = inp instanceof HTMLInputElement && inp.files ? inp.files[0] : null;
  if (!f) return;

  addMsg("sys", `Evidence selected: ${f.name} (${Math.round(f.size / 1024)} KB)`);
  try {
    await submitEvidenceFile(f, { analyze: false });
  } catch (e) {
    const msg = errorToString(e);
    renderConsole({ action: "submitEvidenceFile", ok: false, error: msg });
    setSlime("error", "Evidence upload failed.");
    toast("Evidence upload failed");
    addMsg("sys", `Evidence upload failed: ${msg}`);
  }
}

// -------------------- Dispute actions (real) --------------------
/** @param {string} reason */
async function openDispute(reason) {
  if (!ensureIntentOrToast()) return;
  setSlime("loading", "Opening dispute…");

  const r = await apiPost("/api/dispute/open", {
    intentId: currentIntentId,
    reason: reason || "CHAT_DISPUTE",
    windowMs: DEMO_DISPUTE_WINDOW_SEC * 1000,
  });

  renderConsole(r);

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;
    const status = b?.status || b?.intent?.status || "";
    setIntentLamp(status);
    renderTimeline(b?.traces || []);
    syncStage();
  }

  const untilMs = Number(lastBundle?.intent?.sellerEvidenceUntilMs || 0) || Date.now() + DEMO_DISPUTE_WINDOW_SEC * 1000;

  addMsg("joy", `Paused settlement (PAUSED_DISPUTE) until ${new Date(untilMs).toLocaleTimeString()}. Please submit evidence.`);
  toast("Dispute opened");
  setSlime("warning", "Paused for dispute.");
  syncDisputeButtonUi();

  // 开 dispute 时也建议开 auto
  setAutoEnabled(true, 1000);
}

/** @param {string} reason */
async function closeDisputeRefund(reason) {
  if (!ensureIntentOrToast()) return;
  setSlime("loading", "Closing dispute + refund…");

  const r = await apiPost("/api/dispute/close", {
    intentId: currentIntentId,
    action: "REFUND",
    reason: reason || "CHAT_REFUND",
    note: "Refund remaining (Scheme A ledger receipt).",
  });

  renderConsole(r);

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;
    const status = b?.status || b?.intent?.status || "";
    setIntentLamp(status);
    renderTimeline(b?.traces || []);
    syncStage();
  }

  const rid = String(r?.refund?.receiptId || "");
  addMsg(
    "joy",
    rid
      ? `Refund executed (Scheme A). receiptId=${rid}`
      : "Refund executed (Scheme A ledger receipt). Trace recorded for audit."
  );
  toast("Refund executed");
  setSlime("ok", "Refund recorded.");
  syncDisputeButtonUi();
}

/** @param {string} reason */
async function closeDisputeResume(reason) {
  if (!ensureIntentOrToast()) return;
  setSlime("loading", "Resuming…");

  const r = await apiPost("/api/dispute/close", {
    intentId: currentIntentId,
    action: "RESUME",
    reason: reason || "CHAT_RESUME",
    note: "Resume settlement after dispute.",
  });

  renderConsole(r);

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;
    const status = b?.status || b?.intent?.status || "";
    setIntentLamp(status);
    renderTimeline(b?.traces || []);
    syncStage();
  }

  addMsg("joy", "Dispute closed. Settlement resumed (ACTIVE).");
  toast("Resumed");
  setSlime("warning", "Active. Await proof…");
  syncDisputeButtonUi();
}

async function disputeButtonAction() {
  if (!ensureIntentOrToast()) return;

  const st = currentStatusUpper();
  if (st === "PAUSED_DISPUTE") {
    const doRefund = window.confirm("Close dispute now?\nOK = Refund remaining\nCancel = Resume settlement");
    if (doRefund) return closeDisputeRefund("UI_CLOSE_REFUND");
    return closeDisputeResume("UI_CLOSE_RESUME");
  }

  return openDispute("UI_DISPUTE_OPEN");
}

// ✅ Auto activate after picking A/B/C (demo shortcut)
const AUTO_ACTIVATE_AFTER_PICK = true;

/** @param {string} message @returns {""|"A"|"B"|"C"} */
function parseChoiceABCClient(message) {
  const s = String(message || "").trim().toUpperCase();
  if (s === "A" || s === "B" || s === "C") return s;
  if (s.includes("CHOOSE A") || s.includes("PICK A") || s.includes("I CHOOSE A") || s.includes("选A")) return "A";
  if (s.includes("CHOOSE B") || s.includes("PICK B") || s.includes("I CHOOSE B") || s.includes("选B")) return "B";
  if (s.includes("CHOOSE C") || s.includes("PICK C") || s.includes("I CHOOSE C") || s.includes("选C")) return "C";
  return "";
}

/** @param {string} reply @returns {boolean} */
function isConfirmedReply(reply) {
  const s = String(reply || "").trim();
  return /^Confirmed\s+[ABC]\b/i.test(s);
}

/**
 * @param {string} msg
 * @returns {"activate"|"dispute"|"refund"|"resume"|null}
 */
function detectChatAction(msg) {
  const t = String(msg || "").trim().toLowerCase();
  if (!t) return null;

  if (t.includes("refund")) return "refund";

  if (t.includes("dispute") || t.includes("pause settlement") || (t.includes("pause") && t.includes("settlement"))) {
    return "dispute";
  }

  if (t.includes("activate") || (t.includes("start") && t.includes("settlement"))) {
    return "activate";
  }

  if (t.includes("resume") || (t.includes("continue") && t.includes("settlement"))) {
    return "resume";
  }

  return null;
}

async function sendChat() {
  const input = /** @type {HTMLInputElement|null} */ ($("#inputMessage"));
  if (!(input instanceof HTMLInputElement)) return;

  const msg = (input.value || "").trim();
  if (!msg) return;

  const choice = parseChoiceABCClient(msg);

  addMsg("user", msg);
  input.value = "";

  const act = detectChatAction(msg);
  if (act) {
    try {
      if (act !== "activate" && !ensureIntentOrToast()) {
        setSlime("warning", "Create an intent first.");
        return;
      }

      if (act === "activate") {
        if (!ensureIntentOrToast()) {
          setSlime("warning", "No intent yet.");
          return;
        }
        await activateIntent();
        return;
      }

      if (act === "dispute") {
        await openDispute("CHAT_DISPUTE");
        return;
      }

      if (act === "refund") {
        await closeDisputeRefund("CHAT_REFUND");
        return;
      }

      if (act === "resume") {
        await closeDisputeResume("CHAT_RESUME");
        return;
      }
    } catch (e) {
      onErr(e);
      return;
    }
  }

  setSlime("loading", "Joy is thinking…");

  // ✅ 兜底：正常聊天前，保证有一个 server store 里存在的 intent
  let reqIntentId = normalizeIntentId(
    currentIntentId || extractIntentIdFromBundle(lastBundle) || findLatestIntentIdFromChatDom() || ""
  );

  if (!isValidIntentId(reqIntentId)) {
    try {
      reqIntentId = await ensureDemoIntentForChat();
    } catch (e) {
      onErr(e);
      return;
    }
  } else {
    currentIntentId = reqIntentId;
    syncIntentSelect();
  }

  const r = await apiPost("/api/chat", {
    message: msg,
    intentId: reqIntentId,
  });

  const reply = typeof r?.reply === "string" ? r.reply : pretty(r?.reply);
  addMsg("joy", reply);

  const newId = normalizeIntentId(extractIntentIdFromResponse(r, reply));
  if (newId && newId !== currentIntentId) {
    currentIntentId = newId;
    intentActivated = false;
    syncIntentSelect();
    addMsg("sys", `Current intent set: ${currentIntentId}`);
  }

  if (r?.bundle) {
    /** @type {Bundle} */
    const b = r.bundle;
    lastBundle = b;

    const status = b?.status || b?.intent?.status || "";
    setIntentLamp(status);
    renderTimeline(b?.traces || []);
    renderConsole(b);
    syncStage();
    syncDisputeButtonUi();
  } else {
    renderConsole(r);
  }

  if (
    AUTO_ACTIVATE_AFTER_PICK &&
    choice &&
    isConfirmedReply(reply) &&
    currentIntentId &&
    currentStatusUpper() !== "ACTIVE" &&
    currentStatusUpper() !== "PAUSED_DISPUTE"
  ) {
    try {
      addMsg("sys", `Auto activating after choice ${choice}…`);
      await activateIntent();
      return;
    } catch (e) {
      onErr(e);
      return;
    }
  }

  setSlime("idle", "Joy is idle.");
}

/** @param {KeyboardEvent} e */
function onChatKeydown(e) {
  if (e.key === "Enter") sendChat().catch(onErr);
}

// Bindings
function bindEvents() {
  const pill = $("#pillCircle");
  if (pill) pill.addEventListener("click", () => refreshLiveStatusSafe().catch(() => {}));

  const setupRefresh = $("#btnSetupRefresh");
  if (setupRefresh)
    setupRefresh.addEventListener("click", () => {
      refreshSandboxStatus().catch(onErr);
      refreshLiveStatusSafe().catch(() => {});
    });

  must("#btnBundle").addEventListener("click", () => refreshBundle().catch(onErr));
  must("#btnCopyProof").addEventListener("click", () => copyProof().catch(onErr));

  must("#btnToggleConsole").addEventListener("click", () => toggleConsole());

  must("#btnClearChat").addEventListener("click", () => clearChat());
  must("#btnSend").addEventListener("click", () => sendChat().catch(onErr));

  const input = /** @type {HTMLInputElement} */ (must("#inputMessage"));
  input.addEventListener("keydown", onChatKeydown);

  must("#btnCamera").addEventListener("click", () => openEvidencePicker());
  must("#btnDispute").addEventListener("click", () => disputeButtonAction().catch(onErr));

  const file = /** @type {HTMLInputElement} */ (must("#fileEvidence"));
  file.addEventListener("change", () => onEvidenceSelected().catch(onErr));

  must("#btnSetupAll").addEventListener("click", () => setupGenerateSandbox().catch(onErr));
  must("#btnRegister").addEventListener("click", () => setupDownloadRecoverySandbox().catch(onErr));
  must("#btnCopyEntity").addEventListener("click", () => copyEntity().catch(onErr));

  must("#btnCreateIntent").addEventListener("click", () => createIntent().catch(onErr));
  must("#btnActivate").addEventListener("click", () => activateIntent().catch(onErr));
  must("#btnAuto").addEventListener("click", () => toggleAuto());

  must("#btnCopyProofQuick").addEventListener("click", () => seedDisputeDemoIntent().catch(onErr));
}

/** @param {unknown} e */
function onErr(e) {
  const msg = errorToString(e);
  setSlime("error", "Action failed. See console output.");
  renderConsole({ error: msg });
  toast("Error (see console)");
  setSetupHint(`Error: ${msg}`);
}

async function init() {
  injectSlimeMotionCss();
  injectChatWrapCss();
  injectTimelineCss();
  loadLastEntitySecret();

  const s2 = $("#miniActive");
  const s3 = $("#miniProof");
  if (s2) s2.classList.add("step-probe");
  if (s3) s3.classList.add("step-payout");

  bindEvents();

  const btnQuick = $("#btnCopyProofQuick");
  if (btnQuick instanceof HTMLElement) {
    btnQuick.textContent = "Dispute demo";
    btnQuick.title =
      "Seed a demo intent in PAUSED_DISPUTE (no on-chain). Upload screenshot evidence to trigger verdict/refund flow.";
  }

  const btnReg = $("#btnRegister");
  if (btnReg instanceof HTMLElement) btnReg.textContent = "Download recovery";

  const sc = $("#setupChecks");
  hideEl(sc);

  const pub = $("#vEntityPubKey");
  if (pub) hideEl(pub.closest(".action-row"));

  syncIntentSelect();
  setStage("none");
  setSlime("idle", "Joy is idle.");
  renderTimeline([]);
  renderConsole({ ok: true, note: "UI loaded" });

  setEntityLine(lastEntitySecret || "");
  setSetupHint("");

  syncDisputeButtonUi();

  refreshSandboxStatus().catch(() => {});

  // ✅ PATCH: safe wrapper to avoid stuck slime on failure
  refreshLiveStatusSafe().catch(() => {});
}

init().catch(onErr);
