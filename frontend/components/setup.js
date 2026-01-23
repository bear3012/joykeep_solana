// @ts-check

import { $id } from "./dom.js";
import { apiGet, apiPost } from "./api.js";
import { toast } from "./toast.js";
import { setSlime } from "./slime.js";
import { state } from "./state.js";
import { renderConsole } from "./console.js";
import { setIntentPill, setMiniPillsFromBundle } from "./quickproof.js";

/**
 * @returns {{ refreshStatus: () => Promise<any> }}
 */
export function bindSetup() {
  /** @returns {Promise<any>} */
  async function refreshStatus() {
    setSlime("loading", "Checking Circle config…");
    const data = await apiGet("/api/setup/status");

    // top pills
    $id("pillCircle").textContent = data?.circle?.apiKeyPresent ? `Setup: ${data.circle.apiKeyPrefix}` : "Setup: missing";
    setIntentPill();

    $id("vApiKey").textContent = data?.circle?.apiKeyPresent ? `OK (${data.circle.apiKeyPrefix})` : "Missing";
    $id("vEntity").textContent = data?.entity?.envEntitySecretPresent ? `OK (len=${data.entity.envEntitySecretLen})` : "Missing";
    $id("vWallet").textContent = data?.treasury?.treasuryWalletIdPresent ? "OK" : "Missing";
    $id("vToken").textContent = data?.treasury?.usdcTokenIdPresent ? "OK" : "Missing";
    $id("vChain").textContent = String(data?.treasury?.treasuryBlockchain || "—");

    const okAll =
      !!data?.circle?.apiKeyPresent &&
      !!data?.circle?.entityPublicKeyOk &&
      !!data?.entity?.envEntitySecretPresent &&
      !!data?.treasury?.treasuryWalletIdPresent &&
      !!data?.treasury?.usdcTokenIdPresent;

    // mini setup pill
    const miniSetup = $id("miniSetup");
    miniSetup.className = `mini-pill ${okAll ? "ok" : "bad"}`;

    // probe/payout come from bundle (if exists)
    setMiniPillsFromBundle(state.bundle);

    if (okAll) {
      setSlime("ok", "Setup ready. You can start demo.");
      $id("setupNote").textContent = "✅ Ready for demo.";
      toast("Setup OK");
    } else {
      setSlime("warning", "Setup incomplete. Use One-Click Setup.");
      $id("setupNote").textContent = "⚠️ Missing config. Generate secret / register to get recovery file.";
      toast("Setup needs attention");
    }

    renderConsole(data);
    return data;
  }

  async function generateSecret() {
    setSlime("surprise", "Generating entity secret…");
    const r = await apiPost("/api/setup/entity/generate", {});
    renderConsole(r);
    $id("setupNote").textContent = "Generated secret. Copy it to .env then Register to download recovery.";
    toast("Generated secret");
  }

  async function registerAndDownload() {
    setSlime("loading", "Registering ciphertext & downloading recovery…");
    const r = await fetch("/api/setup/entity/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    if (!r.ok) {
      const t = await r.text().catch(() => "");
      setSlime("error", "Register failed.");
      throw new Error(`register failed: ${r.status}\n${t}`);
    }

    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      const j = await r.json();
      renderConsole(j);
      if (j?.downloadUrl) window.open(j.downloadUrl, "_blank");
    } else {
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "circle_recovery_file.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }

    setSlime("ok", "Recovery file downloaded.");
    toast("Downloaded recovery file");
  }

  async function copyPretext() {
    const r = await apiGet("/api/setup/pretext");
    const text = typeof r?.text === "string" ? r.text : JSON.stringify(r, null, 2);
    await navigator.clipboard.writeText(text);
    $id("setupNote").textContent = "Pretext copied. Paste into docs or share to user.";
    renderConsole(r);
    toast("Pretext copied");
  }

  // bindings
  $id("btnRefreshStatus").addEventListener("click", () => refreshStatus().catch((e) => toast(String(e?.message || e))));
  $id("btnGenSecret").addEventListener("click", () => generateSecret().catch((e) => toast(String(e?.message || e))));
  $id("btnRegister").addEventListener("click", () => registerAndDownload().catch((e) => toast(String(e?.message || e))));
  $id("btnPretext").addEventListener("click", () => copyPretext().catch((e) => toast(String(e?.message || e))));

  return { refreshStatus };
}
