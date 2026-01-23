// server/modules/vault.js
// 作用：管理用户的押金（Lock）和退款（Refund）

export async function lock(intentId, amountStr) {
  console.log(`🔒 [Vault] Locking $${amountStr} for Intent ${intentId}...`);
  
  // 模拟区块链等待时间
  await new Promise(r => setTimeout(r, 500));
  
  return {
    id: "0xVault_Lock_Tx_" + Math.floor(Math.random() * 100000),
    status: "LOCKED",
    amount: amountStr
  };
}

export async function refund(intentId) {
  console.log(`💸 [Vault] Refunding full amount for Intent ${intentId}...`);
  return {
    id: "0xVault_Refund_Tx_" + Math.floor(Math.random() * 100000),
    status: "REFUNDED"
  };
}