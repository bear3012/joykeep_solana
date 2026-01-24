// server/get_circle_info.js
// 修正版：连接到 Circle Sandbox (测试网)
import dotenv from 'dotenv';
dotenv.config();

const API_KEY = process.env.CIRCLE_API_KEY;

if (!API_KEY || API_KEY.includes("xxxx")) {
  console.error("❌ 错误: 请先在 .env 文件里配置真实的 CIRCLE_API_KEY！");
  process.exit(1);
}

async function fetchInfo() {
  console.log("🔍 正在连接 Circle Sandbox (测试网)...");

  // 注意：这里改成了 api-sandbox.circle.com
  const baseUrl = 'https://api-sandbox.circle.com'; 

  const options = {
    method: 'GET',
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${API_KEY}`
    }
  };

  try {
    // 1. 获取钱包
    const walletRes = await fetch(`${baseUrl}/v1/w3s/developer/wallets?pageSize=10`, options);
    
    if (!walletRes.ok) {
        const errText = await walletRes.text();
        throw new Error(`API 请求失败: ${walletRes.status} ${errText}`);
    }

    const walletData = await walletRes.json();

    if (!walletData.data || !walletData.data.wallets || walletData.data.wallets.length === 0) {
      console.log("⚠️  你的账户下还没有钱包。");
      console.log("   请去 Circle Console (Sandbox) -> Programmable Wallets 创建一个 Wallet Set。");
      return;
    }

    const myWallet = walletData.data.wallets[0];
    console.log("\n✅ 找到钱包 (USER_WALLET_ID):");
    console.log(`👉 ${myWallet.id}`);
    console.log(`   (区块链: ${myWallet.blockchain})`);

    // 2. 获取余额
    console.log("\n🔍 正在查询 USDC Token ID...");
    const balanceRes = await fetch(`${baseUrl}/v1/w3s/developer/wallets/${myWallet.id}/balances`, options);
    const balanceData = await balanceRes.json();

    const usdc = balanceData.data.tokenBalances.find(t => t.token.symbol === "USDC");

    if (usdc) {
      console.log("✅ 找到 USDC (USDC_TOKEN_ID):");
      console.log(`👉 ${usdc.token.id}`);
      console.log(`   (余额: ${usdc.amount})`);
      console.log("\n🎉 请把这两个 ID 填入 .env 文件！");
    } else {
      console.log("⚠️  在这个钱包里没找到 USDC。");
      console.log(`   请去 Sandbox Faucet 给地址 ${myWallet.address} 领一点水！`);
    }

  } catch (err) {
    console.error("❌ 出错:", err.message);
  }
}

fetchInfo();