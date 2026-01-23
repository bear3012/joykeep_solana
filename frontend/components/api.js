// @ts-check

/**
 * @param {string} url
 * @returns {Promise<any>}
 */
export async function apiGet(url) {
  const r = await fetch(url, { method: "GET" });
  const t = await r.text();
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}\n${t}`);
  try { return JSON.parse(t); } catch { return { raw: t }; }
}

/**
 * @param {string} url
 * @param {any} body
 * @returns {Promise<any>}
 */
export async function apiPost(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`POST ${url} -> ${r.status}\n${t}`);
  try { return JSON.parse(t); } catch { return { raw: t }; }
}

/**
 * @param {any} obj
 * @returns {string}
 */
export function pretty(obj) {
  try { return JSON.stringify(obj, null, 2); } catch { return String(obj); }
}

/**
 * @param {any} ts
 * @returns {string}
 */
export function fmtTs(ts) {
  try {
    const d = new Date(Number(ts || Date.now()));
    return `${d.toLocaleTimeString()}`;
  } catch {
    return "";
  }
}
