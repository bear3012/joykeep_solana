// @ts-check

import { $id } from "./dom.js";
import { fmtTs } from "./api.js";

/**
 * @param {any[]} traces
 */
export function renderTimeline(traces) {
  const el = $id("timeline");
  el.innerHTML = "";

  if (!Array.isArray(traces) || traces.length === 0) {
    el.innerHTML = `<div class="note">No traces yet. Click Create intent → Activate.</div>`;
    return;
  }

  for (const t of traces) {
    const type = String(t?.type || "");
    const ts = fmtTs(t?.ts);
    const amount = t?.amount ? `amount=${t.amount}` : "";
    const txHash = t?.txHash || t?.meta?.txHash || "";
    const url = t?.meta?.explorerUrl || "";
    const metaHint = t?.meta?.statusText || t?.meta?.reason || "";

    const link = txHash && url
      ? `<a class="t-link" href="${url}" target="_blank" rel="noreferrer">ArcScan</a>`
      : "";

    const line = `
      <div class="t-item">
        <div class="t-dot"></div>
        <div class="t-body">
          <div class="t-top">
            <div class="t-type">${type}</div>
            <div class="t-ts">${ts}</div>
          </div>
          <div class="t-meta">
            ${amount ? `<span>${amount}</span>` : ""}
            ${metaHint ? `<span> · ${metaHint}</span>` : ""}
            ${link ? `<span> · ${link}</span>` : ""}
          </div>
        </div>
      </div>
    `;
    el.insertAdjacentHTML("beforeend", line);
  }
}

export function bindTimeline() {
  // no-op (render called by other modules)
}

