// server/modules/evidence/mm-mock.js
// Demo fallback：无 key / 强制 mock 时返回可控 facts（仍然落盘+hash，保证“证据链”真实）

import crypto from "crypto";

function shortTag(s) {
  return crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 12);
}

export function extractFactsMock({ intentId = "", text = "", url = "", sha256 = "" } = {}) {
  const tag = shortTag(`${intentId}|${sha256}|${url}|${text}`);
  return {
    provider: "mock",
    model: "mock-0",
    latencyMs: 0,
    facts: {
      intentId,
      signals: {
        serviceStatus: "INCONCLUSIVE",
        httpStatus: null,
        reasonHints: ["demo_mock_no_api_key", `tag:${tag}`],
      },
      observations: [
        "Mock extractor used (no GOOGLE_API_KEY/GEMINI_API_KEY or MM_MODE=mock).",
        "Evidence saved & hashed; facts are placeholders for demo stability.",
      ],
      redFlags: [],
      confidence: 0.2,
    },
  };
}
