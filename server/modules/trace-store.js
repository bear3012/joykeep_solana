// server/modules/trace-store.js
// 作用：Intent + Traces 的“长期记忆”
// 当前版本：内存实现 + 可选 JSONL 持久化
// 对外提供 createTraceStore()

import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";

function normalizeBaseUrl(u) {
  return (u || "").toString().trim().replace(/\/+$/, "");
}

function ensureDir(dir) {
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

function appendJsonl(file, obj) {
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify(obj) + "\n", "utf8");
  } catch (e) {
    console.log("⚠️ [trace-store] appendJsonl failed:", e?.message || e);
  }
}

function readJsonl(file) {
  if (!file) return [];
  try {
    if (!fs.existsSync(file)) return [];
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return [];
    return text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch (e) {
    console.log("⚠️ [trace-store] readJsonl failed:", e?.message || e);
    return [];
  }
}

/**
 * Arc explorer URL builder
 */
function buildArcExplorerUrl(txHash) {
  if (!txHash) return "";
  const baseEnv = process.env.ARC_EXPLORER_BASE || "https://testnet.arcscan.app";
  const base = normalizeBaseUrl(baseEnv);
  if (base.toLowerCase().endsWith("/tx")) return `${base}/${txHash}`;
  return `${base}/tx/${txHash}`;
}

function sha256Hex(buf) {
  try {
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return "";
  }
}

function extFromMime(mime = "") {
  const m = String(mime).toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("pdf")) return "pdf";
  if (m.includes("wav")) return "wav";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("mp4")) return "mp4";
  if (m.includes("json")) return "json";
  if (m.includes("text")) return "txt";
  return "bin";
}

function safeBase64ToBuffer(b64 = "") {
  const s = String(b64 || "").trim();
  if (!s) return Buffer.from([]);
  // accept data URL: data:image/png;base64,xxxx
  const idx = s.indexOf("base64,");
  const raw = idx >= 0 ? s.slice(idx + "base64,".length) : s;
  try {
    return Buffer.from(raw, "base64");
  } catch {
    return Buffer.from([]);
  }
}

export function createTraceStore({ dataDir } = {}) {
  const intents = new Map(); // intentId -> intent
  const traces = new Map(); // intentId -> Trace[]

  // ✅ Evidence index (metadata only; raw files stored under data/evidence/)
  const evidenceById = new Map(); // evidenceId -> record
  const evidenceByIntent = new Map(); // intentId -> evidenceId[]

  const dir = (dataDir || process.env.TRACE_DATA_DIR || "").toString().trim();
  const useDisk = !!dir;

  const intentsFile = useDisk ? path.join(dir, "intents.jsonl") : "";
  const tracesFile = useDisk ? path.join(dir, "traces.jsonl") : "";
  const evidenceFile = useDisk ? path.join(dir, "evidence.jsonl") : "";

  const evidenceDir = useDisk ? path.join(dir, "evidence") : "";

  if (useDisk) {
    ensureDir(dir);
    ensureDir(evidenceDir);

    // 1) load intents
    const intentRows = readJsonl(intentsFile);
    for (const row of intentRows) {
      const intentId = row?.intentId || row?.id;
      if (!intentId) continue;
      intents.set(intentId, { ...row, intentId });
      if (!traces.has(intentId)) traces.set(intentId, []);
    }

    // 2) load traces
    const traceRows = readJsonl(tracesFile);
    for (const row of traceRows) {
      const intentId = row?.intentId;
      if (!intentId) continue;
      const list = traces.get(intentId) || [];
      list.push(row);
      traces.set(intentId, list);
      if (!intents.has(intentId)) {
        intents.set(intentId, { intentId, status: "UNKNOWN", createdAt: row?.ts || Date.now() });
      }
    }

    // 3) load evidence ✅（你原来这里缩进错位，我在这里修正）
    const evRows = readJsonl(evidenceFile);
    for (const row of evRows) {
      const evidenceId = row?.evidenceId;
      const intentId = row?.intentId;
      if (!evidenceId || !intentId) continue;

      evidenceById.set(evidenceId, row);

      const list = evidenceByIntent.get(intentId) || [];
      list.push(evidenceId);
      evidenceByIntent.set(intentId, list);

      if (!traces.has(intentId)) traces.set(intentId, []);
      if (!intents.has(intentId)) {
        intents.set(intentId, { intentId, status: "UNKNOWN", createdAt: row?.createdAt || Date.now() });
      }
    }

    console.log(
      `💾 [trace-store] loaded intents=${intents.size} traces=${traceRows.length} evidence=${evRows.length} from ${dir}`
    );
  }

  function createIntent({ sku, region, priceLimit }) {
    const intentId = "i_" + crypto.randomUUID();
    const intent = {
      intentId,
      sku,
      region,
      priceLimit,
      createdAt: Date.now(),
      status: "DRAFT",
    };
    intents.set(intentId, intent);
    if (!traces.has(intentId)) traces.set(intentId, []);
    if (useDisk) appendJsonl(intentsFile, intent);
    return intent;
  }

  function setStatus(intentId, status) {
    const intent = intents.get(intentId);
    if (!intent) throw new Error(`setStatus: intent not found ${intentId}`);
    intent.status = status;
    intents.set(intentId, intent);

    // ✅ persist status changes too
    if (useDisk) appendJsonl(intentsFile, intent);

    return { ok: true };
  }

  /**
   * Convenience: enter dispute pause state + emit a PAUSE_SETTLEMENT trace.
   * 支持 patch: 把 dispute timers 等字段持久化到 intent
   */
  function pauseForDispute(intentId, { reason = "DISPUTE", meta = {}, trigger = "SYSTEM", patch = {} } = {}) {
    const intent = intents.get(intentId);
    if (!intent) throw new Error(`pauseForDispute: intent not found ${intentId}`);

    const statusBefore = intent.status || "UNKNOWN";
    setStatus(intentId, "PAUSED_DISPUTE");
    const statusAfter = "PAUSED_DISPUTE";

    // ✅ allow caller to store stage timers / fields
    if (patch && typeof patch === "object" && Object.keys(patch).length) {
      updateIntent(intentId, patch);
    }

    return addTrace({
      intentId,
      type: "PAUSE_SETTLEMENT",
      status: "TRACE_CONFIRMED",
      meta: { ...meta, reason, trigger, intentStatus: statusAfter },
      proof: {
        intentId,
        statusBefore,
        statusAfter,
        protectiveAction: "PAUSED_DISPUTE",
        reason,
        trigger,
      },
    });
  }

  function addTrace(trace) {
    if (!trace || !trace.intentId) throw new Error("addTrace: missing intentId");

    const list = traces.get(trace.intentId) || [];

    const rawMeta = trace.meta || {};
    const txHash = trace.txHash || rawMeta.txHash || "";
    const explorerUrl = rawMeta.explorerUrl || (txHash ? buildArcExplorerUrl(txHash) : "");

    const meta = {
      ...rawMeta,
      txHash: txHash || rawMeta.txHash || "",
      explorerUrl: explorerUrl || rawMeta.explorerUrl || "",
      blockchain: rawMeta.blockchain || (txHash ? "ARC-TESTNET" : rawMeta.blockchain),
    };

    const audit = trace.audit || null;
    const proof = trace.proof || null;
    if (proof && !meta.proof) meta.proof = proof;

    const t = {
      traceId: trace.traceId || "t_" + crypto.randomUUID(),
      ts: trace.ts || Date.now(),
      status: trace.status || "TRACE_CONFIRMED",
      txHash,
      meta,
      intentId: trace.intentId,
      targetId: trace.targetId || "tg_demo",
      type: trace.type,
      amount: trace.amount || "0.00",
      audit,
      proof,
    };

    list.push(t);
    traces.set(trace.intentId, list);
    if (useDisk) appendJsonl(tracesFile, t);
    return t;
  }

  function getTraces(intentId) {
    return traces.get(intentId) || [];
  }

  // ===============================
  // ✅ Evidence APIs (new)
  // ===============================

  /**
   * addEvidence:
   * - 支持 text/url/file(base64)
   * - file 会写到 dataDir/evidence/ 下
   * - 元数据写 evidence.jsonl
   */
  function addEvidence({
    intentId,
    kind = "unknown",
    mime = "",
    filename = "",
    dataBase64 = "",
    text = "",
    url = "",
    note = "",
    actor = "buyer",
    meta = {},
  } = {}) {
    if (!intentId) throw new Error("addEvidence: missing intentId");

    const evidenceId = "e_" + crypto.randomUUID();
    const createdAt = Date.now();

    let fileRel = "";
    let bytes = 0;
    let sha256 = "";

    const buf = safeBase64ToBuffer(dataBase64);
    if (buf && buf.length > 0) {
      bytes = buf.length;
      sha256 = sha256Hex(buf);

      const ext = filename
        ? String(filename).split(".").pop()?.toLowerCase() || extFromMime(mime)
        : extFromMime(mime);

      const safeExt = (ext || "bin").replace(/[^a-z0-9]/g, "");
      const outName = `${evidenceId}.${safeExt || "bin"}`;

      if (useDisk) {
        ensureDir(evidenceDir);
        const abs = path.join(evidenceDir, outName);
        try {
          fs.writeFileSync(abs, buf);
          fileRel = `evidence/${outName}`;
        } catch (e) {
          console.log("⚠️ [trace-store] write evidence file failed:", e?.message || e);
        }
      }
    }

    const rec = {
      evidenceId,
      intentId,
      createdAt,
      kind: String(kind || "unknown"),
      mime: String(mime || ""),
      filename: String(filename || ""),
      fileRel, // e.g. evidence/e_xxx.png
      bytes,
      sha256,
      text: String(text || ""),
      url: String(url || ""),
      note: String(note || ""),
      actor: String(actor || "buyer"),
      meta: meta && typeof meta === "object" ? meta : {},
    };

    evidenceById.set(evidenceId, rec);
    const list = evidenceByIntent.get(intentId) || [];
    list.push(evidenceId);
    evidenceByIntent.set(intentId, list);

    if (!traces.has(intentId)) traces.set(intentId, []);
    if (!intents.has(intentId)) {
      intents.set(intentId, { intentId, status: "UNKNOWN", createdAt });
    }

    if (useDisk) appendJsonl(evidenceFile, rec);
    return rec;
  }

  function listEvidence(intentId) {
    const ids = evidenceByIntent.get(intentId) || [];
    const out = [];
    for (const id of ids) {
      const r = evidenceById.get(id);
      if (r) out.push(r);
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return out;
  }

  function getEvidence(evidenceId) {
    return evidenceById.get(evidenceId) || null;
  }

  function getIntentBundle(intentId) {
    const intent = intents.get(intentId);
    if (!intent) return null;
    return {
      intent,
      status: intent.status || "UNKNOWN",
      traces: getTraces(intentId),
      // ✅ non-breaking: front-end 不用也无所谓
      evidence: listEvidence(intentId),
    };
  }

  function saveIntent(intent) {
    const intentId = intent.intentId || intent.id;
    if (!intentId) throw new Error("saveIntent: missing intentId/id");

    const next = { ...intent, intentId };
    intents.set(intentId, next);
    if (!traces.has(intentId)) traces.set(intentId, []);
    if (useDisk) appendJsonl(intentsFile, next);

    return { ok: true };
  }

  function getBundle(intentId) {
    const b = getIntentBundle(intentId);
    if (!b) return null;
    return { intent: b.intent, traces: b.traces, state: b.status };
  }

  function getIntent(intentId) {
    return intents.get(intentId) || null;
  }

  function updateIntent(intentId, patch = {}) {
    const cur = intents.get(intentId);
    if (!cur) throw new Error(`updateIntent: intent not found ${intentId}`);
    const next = { ...cur, ...patch, intentId };
    intents.set(intentId, next);
    if (!traces.has(intentId)) traces.set(intentId, []);
    if (useDisk) appendJsonl(intentsFile, next);
    return next;
  }

  function listIntentsByStatus(status) {
    const st0 = String(status || "").trim();
    const st = st0 === "ACTIV" ? "ACTIVE" : st0;

    const out = [];
    for (const it of intents.values()) {
      const cur = String(it.status || "UNKNOWN").trim();
      if (cur === st) {
        out.push(it);
        continue;
      }

      // Evidence-based match for REVOKED
      if (st === "REVOKED") {
        const list = traces.get(it.intentId) || [];
        const stopped = list.find((t) => t && t.type === "STOPPED_BY_REVOKE");
        if (stopped) {
          out.push(it);
          continue;
        }
        for (let i = list.length - 1; i >= 0; i--) {
          const t = list[i];
          if (!t || t.type !== "PROBE_RESULT") continue;
          const statusText = String(t.meta?.statusText || "").toUpperCase();
          if (statusText === "REVOKED") out.push(it);
          break;
        }
      }
    }
    return out;
  }

  function sumProbeCostForSlice(intentId, sliceIndex) {
    const list = traces.get(intentId) || [];
    let sum = 0;
    for (const t of list) {
      if (t.type !== "X402_PAID") continue;
      if ((t.meta?.sliceIndex ?? -999) !== sliceIndex) continue;
      const a = Number(t.amount || 0);
      if (Number.isFinite(a)) sum += a;
    }
    return sum;
  }

  return {
    createIntent,
    setStatus,
    pauseForDispute,
    addTrace,
    getTraces,
    getIntentBundle,

    // ✅ evidence exports
    addEvidence,
    listEvidence,
    getEvidence,

    getIntent,
    updateIntent,
    listIntentsByStatus,
    sumProbeCostForSlice,

    saveIntent,
    getBundle,
  };
}
