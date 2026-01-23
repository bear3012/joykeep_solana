// server/modules/evidence/evidence.js
// 证据落盘 + hash + (Gemini|Mock) 抽事实 + trace 记录（隐私最小化）
// 默认支持 JSON 传 dataURL/base64；multipart 以后要加 multer 再扩展

import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";

import { extractFactsGemini, hasGeminiKey } from "./mm-gemini.js";
import { extractFactsMock } from "./mm-mock.js";

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function mimeToExt(mime = "") {
  const m = String(mime).toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  if (m.includes("text")) return "txt";
  return "bin";
}

function parseDataUrl(s) {
  const m = String(s || "").match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  return { mime: m[1], base64: m[2] };
}

// 轻度脱敏：避免把 token/email 直接进 trace
export function redactText(input) {
  let t = String(input || "");
  t = t.replace(/[A-Za-z0-9_\-]{24,}/g, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`);
  t = t.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, () => "***@***");
  return t;
}

function pickMode() {
  const forced = (process.env.MM_MODE || "").trim().toLowerCase();
  if (forced === "mock") return "mock";
  if (forced === "real") return "real";
  return hasGeminiKey() ? "real" : "mock";
}

function stableIdemKey({ intentId, source, sha256Hex, url, textRedacted, mime, size }) {
  const raw = `${intentId}|${source}|${sha256Hex}|${url}|${textRedacted}|${mime}|${size}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function saveEvidenceToDisk({
  dataDir,
  intentId,
  source = "BUYER",
  imageDataUrl = "",
  imageBase64 = "",
  imageMime = "",
  evidenceText = "",
  evidenceUrl = "",
} = {}) {
  if (!dataDir) throw new Error("saveEvidenceToDisk: missing dataDir");
  if (!intentId) throw new Error("saveEvidenceToDisk: missing intentId");

  const evidenceId = "ev_" + crypto.randomUUID();
  const baseDir = path.join(dataDir, "evidence", intentId);
  ensureDir(baseDir);

  const url = String(evidenceUrl || "").trim();
  const textRedacted = redactText(evidenceText);

  // 支持 dataURL
  let b64 = String(imageDataUrl || "").trim();
  let mime = "";
  const du = parseDataUrl(b64);
  if (du) {
    mime = du.mime;
    b64 = du.base64;
  } else {
    b64 = String(imageBase64 || "").trim();
    mime = String(imageMime || "").trim();
  }

  let buf = null;

  if (b64) {
    buf = Buffer.from(b64, "base64");
    mime = mime || "application/octet-stream";
  } else if (textRedacted) {
    buf = Buffer.from(textRedacted, "utf8");
    mime = "text/plain";
  } else {
    // 只有 URL 的情况允许（不产生文件）
    buf = null;
    mime = "";
  }

  let sha256Hex = "";
  let size = 0;
  let storageRelPath = "";

  if (buf) {
    sha256Hex = sha256(buf);
    size = buf.length;
    const ext = mimeToExt(mime);
    const filename = `${evidenceId}.${ext}`;
    const abs = path.join(baseDir, filename);
    fs.writeFileSync(abs, buf);
    storageRelPath = path.relative(dataDir, abs).replace(/\\/g, "/");
  }

  return {
    evidenceId,
    intentId,
    createdAt: Date.now(),
    source,
    sha256: sha256Hex,
    mime,
    size,
    storageRelPath,
    url,
    textRedacted,
  };
}

// 端到端：保存 →（可选）store.addEvidence → 多模态抽 facts → 写 trace
export async function handleEvidence({ store, dataDir, intentId, source = "BUYER", body = {} } = {}) {
  const evidenceText = body.evidenceText || body.text || body.note || "";
  const evidenceUrl = body.evidenceUrl || body.url || "";

  const imageDataUrl = body.imageDataUrl || body.evidenceImageDataUrl || "";
  const imageBase64 = body.imageBase64 || body.evidenceImageBase64 || "";
  const imageMime = body.imageMime || body.evidenceImageMime || "";

  const ev = saveEvidenceToDisk({
    dataDir,
    intentId,
    source,
    imageDataUrl,
    imageBase64,
    imageMime,
    evidenceText,
    evidenceUrl,
  });

  const mode = pickMode();
  const idemKey = stableIdemKey({
    intentId,
    source,
    sha256Hex: ev.sha256,
    url: ev.url,
    textRedacted: ev.textRedacted,
    mime: ev.mime,
    size: ev.size,
  });

  // ✅ 幂等：同一份证据（idemKey 相同）不重复写 trace
  if (store && typeof store.getTraces === "function") {
    const ts = store.getTraces(intentId) || [];
    const hit = ts.find((t) => t?.type === "DISPUTE_EVIDENCE_FACTS" && t?.meta?.idemKey === idemKey);
    if (hit) {
      return { ok: true, evidence: ev, mm: { provider: "cached", model: "cached", latencyMs: 0, facts: hit.meta?.facts }, idemKey, cached: true };
    }
  }

  // ✅ 记录 evidence 索引（不塞大内容）
  if (store && typeof store.addEvidence === "function") {
    store.addEvidence({ ...ev, mode, idemKey });
  }

  // 组装给 Gemini 的图片（base64 + mime）
  let imgB64 = "";
  let imgMime = "";

  const du = parseDataUrl(imageDataUrl);
  if (du) {
    imgB64 = du.base64;
    imgMime = du.mime;
  } else if (imageBase64) {
    imgB64 = String(imageBase64);
    imgMime = String(imageMime || "");
  }

  let mm;
  if (mode === "real") {
    mm = await extractFactsGemini({
      intentId,
      text: ev.textRedacted,
      url: ev.url,
      imageBase64: imgB64,
      imageMime: imgMime,
    });
  } else {
    mm = extractFactsMock({
      intentId,
      text: ev.textRedacted,
      url: ev.url,
      sha256: ev.sha256,
    });
  }

  // ✅ facts trace：只放“可复核事实摘要”，不放原图/原文
  if (store && typeof store.addTrace === "function") {
    store.addTrace({
      intentId,
      type: "DISPUTE_EVIDENCE_FACTS",
      amount: "0.00",
      meta: {
        idemKey,
        evidenceId: ev.evidenceId,
        sha256: ev.sha256,
        mime: ev.mime,
        size: ev.size,
        storageRelPath: ev.storageRelPath,
        source,
        mode,
        mm: { provider: mm.provider, model: mm.model, latencyMs: mm.latencyMs },
        facts: mm.facts,
      },
    });
  }

  return { ok: true, evidence: ev, mm, idemKey, cached: false };
}
