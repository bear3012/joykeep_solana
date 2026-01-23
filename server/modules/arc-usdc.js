// server/modules/arc-usdc.js
import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns";

dns.setDefaultResultOrder("ipv4first"); // ✅ 关键：优先 IPv4，缓解 Windows/企业网 fetch failed

function mustEnv(name) {
  const v = (process.env[name] || "").trim();
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function circleBaseUrl() {
  // ⚠️ 不再按 key 前缀猜（你这个 TEST_API_KEY 实际走 production）
  const explicit = (process.env.CIRCLE_W3S_BASE_URL || "").trim();
  if (!explicit) {
    throw new Error(
      "Missing env: CIRCLE_W3S_BASE_URL (set to https://api.circle.com/v1/w3s or https://api-sandbox.circle.com/v1/w3s)"
    );
  }
  return explicit.replace(/\/+$/, "");
}

export function arcscanTxUrl(txHash) {
  const base = (process.env.ARC_EXPLORER_BASE || "https://testnet.arcscan.app").trim().replace(/\/+$/, "");
  return `${base}/tx/${txHash}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

async function circleFetch(path, { method = "GET", body } = {}) {
  const base = circleBaseUrl();
  const apiKey = mustEnv("CIRCLE_API_KEY"); // Bearer <API_KEY>
  const url = `${base}${path}`;

  const maxAttempts = Number(process.env.CIRCLE_FETCH_MAX_ATTEMPTS || 3);
  const timeoutMs = Number(process.env.CIRCLE_FETCH_TIMEOUT_MS || 20000);

  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const requestId = crypto.randomUUID();
    try {
      const res = await fetchWithTimeout(
        url,
        {
          method,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "X-Request-Id": requestId,
          },
          body: body ? JSON.stringify(body) : undefined,
        },
        timeoutMs
      );

      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }

      if (!res.ok) {
        const err = new Error(
          `Circle API ${method} ${path} failed (attempt ${attempt}/${maxAttempts})\n` +
            `base=${base}\nstatus=${res.status} ${res.statusText}\nrequestId=${requestId}\n` +
            `body=${text}`
        );
        err.status = res.status;
        err.requestId = requestId;

        // 可重试状态码：408/429/5xx
        if (attempt < maxAttempts && isRetryableStatus(res.status)) {
          const backoff = 600 * attempt;
          await sleep(backoff);
          continue;
        }
        throw err;
      }

      return json;
    } catch (e) {
      lastErr = e;

      // 把底层 cause 打出来（DNS/网络/证书/代理 都会在这里）
      console.error(`[circleFetch] fetch error (attempt ${attempt}/${maxAttempts}) url=${url}`);
      console.error(`[circleFetch] message:`, e?.message);
      if (e?.cause) console.error(`[circleFetch] cause:`, e.cause);

      // 只有网络/超时类错误才重试；401/403 等逻辑错误不会走到这里（会在 !res.ok 分支抛）
      if (attempt < maxAttempts) {
        const backoff = 800 * attempt;
        await sleep(backoff);
        continue;
      }
      throw e;
    }
  }

  throw lastErr || new Error("circleFetch failed unexpectedly");
}

/**
 * 每次请求都要生成新的 entitySecretCiphertext：
 * 1) GET /config/entity/publicKey
 * 2) RSA-OAEP(SHA-256) 加密 32-byte entity secret
 * 3) base64 输出
 */
async function makeEntitySecretCiphertext() {
  const entitySecretHex = (process.env.ENTITY_SECRET || process.env.CIRCLE_ENTITY_SECRET || "").trim().replace(/^0x/i, "");
  if (!entitySecretHex) throw new Error("Missing env: ENTITY_SECRET (or CIRCLE_ENTITY_SECRET)");

  const entitySecret = Buffer.from(entitySecretHex, "hex");
  if (entitySecret.length !== 32) {
    throw new Error(`ENTITY_SECRET must be 32 bytes hex (64 chars). got=${entitySecret.length} bytes`);
  }

  const pub = await circleFetch("/config/entity/publicKey");
  const publicKeyPem = pub?.data?.publicKey;
  if (!publicKeyPem) throw new Error(`Circle returned no entity publicKey. Raw=${JSON.stringify(pub)}`);

  const encrypted = crypto.publicEncrypt(
    {
      key: publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    entitySecret
  );

  return encrypted.toString("base64");
}

function assertEvmAddress(addr, name = "address") {
  const a = (addr || "").trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(a)) throw new Error(`Invalid ${name}: ${addr}`);
  return a;
}

/**
 * Arc Testnet 上用 Circle 钱包发 USDC 转账，返回 txHash + ArcScan 链接
 */
export async function sendArcUsdc({ to, amountStr }) {
  const walletId = mustEnv("TREASURY_WALLET_ID");
  const usdcAddress = mustEnv("ARC_USDC_ADDRESS"); // USDC ERC-20 interface address on Arc
  const blockchain = "ARC-TESTNET"; // Arc chain code

  const toAddr = assertEvmAddress(to, "destinationAddress");
  const tokenAddr = assertEvmAddress(usdcAddress, "ARC_USDC_ADDRESS");

  if (!amountStr || Number(amountStr) <= 0) throw new Error(`Invalid amountStr: ${amountStr}`);

  const entitySecretCiphertext = await makeEntitySecretCiphertext();

  const createBody = {
    idempotencyKey: crypto.randomUUID(),
    walletId,
    blockchain,
    destinationAddress: toAddr,
    amounts: [String(amountStr)],
    feeLevel: "MEDIUM",
    tokenAddress: tokenAddr,
    entitySecretCiphertext,
    refId: `joykeep-arc-usdc-${Date.now()}`,
  };

  const created = await circleFetch("/developer/transactions/transfer", { method: "POST", body: createBody });

  // 兼容不同返回形态：data.id 或 data.transaction.id
  const txId = created?.data?.id || created?.data?.transaction?.id;
  if (!txId) throw new Error(`Create transfer did not return txId. Raw=${JSON.stringify(created)}`);

  const deadline = Date.now() + Number(process.env.CIRCLE_TX_POLL_DEADLINE_MS || 180_000); // 默认 3 分钟
  let lastState = "UNKNOWN";
  let txHash = null;

  while (Date.now() < deadline) {
    const got = await circleFetch(`/transactions/${txId}`);
    const tx = got?.data?.transaction || got?.data;
    lastState = tx?.state || lastState;

    // 兼容字段：txHash 可能在 transaction.txHash 或 data.txHash
    txHash = tx?.txHash || got?.data?.txHash || null;

    if (txHash) break;
    if (lastState === "FAILED" || lastState === "CANCELLED") {
      throw new Error(`Transaction ended with state=${lastState}. Raw=${JSON.stringify(tx)}`);
    }
    await sleep(2500);
  }

  if (!txHash) {
    throw new Error(`Timeout waiting for txHash. txId=${txId} lastState=${lastState}`);
  }

  return {
    walletId,
    blockchain,
    to: toAddr,
    amountStr: String(amountStr),
    txId,
    txHash,
    arcscan: arcscanTxUrl(txHash),
    state: lastState,
  };
}
