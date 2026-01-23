// @ts-check

import { $id } from "./dom.js";
import { apiPost, pretty } from "./api.js";
import { state } from "./state.js";
import { renderConsole } from "./console.js";
import { renderTimeline } from "./timeline.js";
import { setIntentLamp } from "./quickproof.js";
import { setSlime } from "./slime.js";

/** @param {"user"|"joy"} who @param {string} txt */
export function addMsg(who, txt) {
  const chat = $id("chat");
  const div = document.createElement("div");
  div.className = `msg ${who === "user" ? "user" : "joy"}`;
  div.innerHTML = `<div class="who">${who === "user" ? "You" : "Joy"}</div><div class="txt"></div>`;
  const t = div.querySelector(".txt");
  if (t) t.textContent = txt || "";
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

export function clearChat() {
  $id("chat").innerHTML = "";
}

/** @returns {Promise<void>} */
export async function sendChat() {
  const input = /** @type {HTMLInputElement} */ ($id("inputMessage"));
  const msg = String(input.value || "").trim();
  if (!msg) return;

  addMsg("user", msg);
  input.value = "";

  setSlime("loading", "Joy is thinking…");

  const r = await apiPost("/api/chat", {
    message: msg,
    intentId: state.intentId || "",
  });

  const reply = typeof r?.reply === "string" ? r.reply : pretty(r?.reply);
  addMsg("joy", reply);

  if (r?.bundle) {
    state.bundle = r.bundle;
    const status = r.bundle?.status || r.bundle?.intent?.status || "";
    setIntentLamp(status);
    renderTimeline(r.bundle?.traces || []);
    renderConsole(r.bundle);
  } else {
    renderConsole(r);
  }

  setSlime("idle", "Joy is idle.");
}

export function bindChat() {
  // Send button
  $id("btnSend").addEventListener("click", () => {
    sendChat().catch(() => {});
  });

  // Enter to send
  $id("inputMessage").addEventListener("keydown", /** @param {KeyboardEvent} e */ (e) => {
    if (e.key === "Enter") sendChat().catch(() => {});
  });

  // Clear
  $id("btnClearChat").addEventListener("click", () => clearChat());
}
