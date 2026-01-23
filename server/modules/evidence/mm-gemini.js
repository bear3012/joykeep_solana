// server/modules/evidence/mm-gemini.js
// 真实多模态：Gemini 图文理解（Node SDK）
// - 有 GOOGLE_API_KEY 或 GEMINI_API_KEY => real
// - 输出严格 JSON（facts），用于 trace 审计（不判案）

import { GoogleGenerativeAI } from "@google/generative-ai";
import { fetch as undiciFetch } from "undici";

// 兼容 Node < 18：如果没全局 fetch，就用 undici
if (!globalThis.fetch) globalThis.fetch = undiciFetch;

function pickApiKey() {
  return (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || "").trim();
}

export function hasGeminiKey() {
  return !!pickApiKey();
}

function safeJsonParse(s) {
  const t = String(s || "").trim();
  try {
    return JSON.parse(t);
  } catch {
    // 尝试提取最后一个 JSON 对象
    const m = t.match(/\{[\s\S]*\}$/);
    if (m) return JSON.parse(m[0]);
    throw new Error(`Gemini output is not JSON: ${t.slice(0, 240)}`);
  }
}

export async function extractFactsGemini({ intentId = "", text = "", url = "", imageBase64 = "", imageMime = "" } = {}) {
  const apiKey = pickApiKey();
  if (!apiKey) throw new Error("Missing GOOGLE_API_KEY / GEMINI_API_KEY");

  // 默认用更稳的 flash；你也可以在 .env 覆盖
  const modelName = (process.env.GEMINI_MODEL || "gemini-1.5-flash").trim();

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: modelName,
    generationConfig: {
      temperature: 0.2,
      // 新版通常支持 responseMimeType 强制 JSON；不支持也不会崩（只是可能输出非 JSON，我们有 fallback parse）
      responseMimeType: "application/json",
    },
  });

  // ✅ 我们不判案，只抽“可复核事实”
  const prompt = [
    "You are an evidence summarizer for a dispute system. DO NOT adjudicate.",
    "Return STRICT JSON only (no markdown).",
    "",
    "Schema:",
    "{",
    '  "intentId": string,',
    '  "signals": {',
    '    "serviceStatus": "ACTIVE"|"REVOKED"|"INCONCLUSIVE"|"UNKNOWN",',
    '    "httpStatus": number|null,',
    '    "reasonHints": string[]',
    "  },",
    '  "observations": string[],',
    '  "redFlags": string[],',
    '  "confidence": number',
    "}",
    "",
    `intentId=${intentId}`,
    url ? `evidenceUrl=${url}` : "",
    text ? `evidenceText=${text}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const parts = [];

  // 图片可选（多模态）
  if (imageBase64 && imageMime) {
    parts.push({
      inlineData: {
        data: imageBase64,
        mimeType: imageMime,
      },
    });
  }

  // 文本必带（至少带 prompt）
  parts.push({ text: prompt });

  const t0 = Date.now();
  const resp = await model.generateContent(parts);
  const latencyMs = Date.now() - t0;

  const outText = resp?.response?.text?.() ?? "";
  const facts = safeJsonParse(outText);

  return {
    provider: "gemini",
    model: modelName,
    latencyMs,
    facts,
  };
}
