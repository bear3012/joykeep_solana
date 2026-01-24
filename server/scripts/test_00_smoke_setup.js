// server/scripts/mvp2/test_00_smoke_setup.js
// Purpose: Verify server is up + README/Engineering Rules required setup/status endpoint works.
// No dependency on any legacy test scripts.

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");

async function mustOk(res, label) {
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${label} -> HTTP ${res.status}\n${text}`);
  }
  return res;
}

async function main() {
  console.log("BASE_URL =", BASE);

  // 1) health
  const healthRes = await mustOk(await fetch(`${BASE}/health`), "GET /health");
  const healthText = await healthRes.text();
  console.log("[OK] /health:", healthText.slice(0, 200));

  // 2) setup status (required by doc口径：展示当前模式/钱包/网络/关键配置状态)
  const statusRes = await mustOk(await fetch(`${BASE}/api/setup/status`), "GET /api/setup/status");
  const statusJson = await statusRes.json();
  console.log("[OK] /api/setup/status:\n", JSON.stringify(statusJson, null, 2));

  // 3) minimal assertions (不假设你字段长啥样，但要求“至少是对象且非空”)
  if (!statusJson || typeof statusJson !== "object") {
    throw new Error("Invalid setup status: not an object");
  }
  const keys = Object.keys(statusJson);
  if (keys.length === 0) {
    throw new Error("Invalid setup status: empty object");
  }

  console.log("✅ TEST_00 PASSED");
}

main().catch((e) => {
  console.error("❌ TEST_00 FAILED");
  console.error(e?.stack || e?.message || e);
  process.exit(1);
});
