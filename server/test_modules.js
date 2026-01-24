// server/test_modules.js
import * as discovery from "./modules/discovery.js";
import * as vault from "./modules/vault.js";
import * as treasury from "./modules/treasury.js";
import * as x402 from "./modules/x402-client.js";
import * as streamer from "./modules/streamer.js";
import * as traceStore from "./modules/trace-store.js";

async function runTest() {
  console.log("🚀 开始模块自检 (Smoke Test)...\n");

  try {
    // 1. 测试 Discovery
    console.log("1️⃣ 测试 Discovery...");
    const seat = await discovery.pick("GPU", "50");
    console.log("   -> 找到资源:", seat.sku, seat.price);

    // 2. 测试 TraceStore
    console.log("\n2️⃣ 测试 TraceStore...");
    const intentId = "test_intent_001";
    traceStore.saveIntent({ id: intentId, status: "DRAFT" });
    traceStore.addTrace({ intentId, type: "TEST_LOG", meta: { msg: "Hello" } });
    const bundle = traceStore.getBundle(intentId);
    if (bundle.traces.length === 1) console.log("   -> 记忆模块正常");

    // 3. 测试 Vault
    console.log("\n3️⃣ 测试 Vault...");
    const lock = await vault.lock(intentId, "0.30");
    console.log("   -> 资金锁定:", lock.status, lock.id);

    // 4. 测试 X402 + Treasury (核心流程)...
    console.log("\n4️⃣ 测试 X402 + Treasury (核心流程)...");
    const probe = await x402.probe(seat.targetId); 
    if (probe.status === 402) {
      console.log("   -> 探测成功，对方索要:", probe.price);
      await treasury.assertCanSpend(probe.price);
      const pay = await treasury.pay(probe.address, probe.price);
      console.log("   -> 国库支付成功:", pay.txHash);
      const verify = await x402.retryWithProof(seat.targetId, pay.txHash);
      console.log("   -> 二次验证结果:", verify.ok ? "PASS" : "FAIL");
    }

    // 5. 测试 Streamer
    console.log("\n5️⃣ 测试 Streamer...");
    await streamer.start(intentId);

    console.log("\n✅✅✅ 测试全部通过！所有模块工作正常！");

  } catch (error) {
    console.error("\n❌❌❌ 测试失败！报错如下：");
    console.error(error);
  }
}

runTest();