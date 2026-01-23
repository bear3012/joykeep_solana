// server/modules/circle-client.js
// Circle Developer-Controlled Wallets minimal client for W3S (ESM).
// Exports:
//   - named: circleClient
//   - named: createTransaction
//   - default: circleClient
//
// This file is designed to match treasury.js usage:
//   import { circleClient } from "./circle-client.js";
//   circleClient.createTransaction({...})
//
// Uses Circle endpoints:
//   - GET  /v1/w3s/config/entity/publicKey
//   - POST /v1/w3s/developer/transactions/transfer
//
// Requires env:
//   - CIRCLE_API_KEY (required)
//   - CIRCLE_W3S_BASE_URL (optional, default https://api.circle.com/v1/w3s)
//   - CIRCLE_ENTITY_SECRET or ENTITY_SECRET (required) -> 32-byte hex string (64 hex chars)

import "dotenv/config";
import crypto from "node:crypto";

function mustEnv(name) {
  const v = (process.env[name] || "").trim().replace(/^"|"$/g, "");
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function getBase() {
  const raw = (process.env.CIRCLE_W3S_BASE_URL || "https://api.circle.com/v1/w3s").trim().replace(/^"|"$/g, "");
  return raw.replace(/\/+$/, "");
}

function getApiKey() {
  return mustEnv("CIRCLE_API_KEY");
}

function getEntitySecretHex() {
  const v =
    (process.env.CIRCLE_ENTITY_SECRET || "").trim() ||
    (process.env.ENTITY_SECRET || "").trim(); // allow both names
  if (!v) throw new Error("Missing env: CIRCLE_ENTITY_SECRET (or ENTITY_SECRET)");
  const hex = v.startsWith("0x") ? v.slice(2) : v;

  // 32 bytes = 64 hex chars
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("CIRCLE_ENTITY_SECRET must be 32-byte hex (64 hex chars)");
  }
  return hex.toLowerCase();
}

async function httpJson(method, url, body) {
  const apiKey = getApiKey();
  const resp = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "X-Request-Id": crypto.randomUUID(),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await resp.text().catch(() => "");
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  if (!resp.ok) {
    const msg = json?.message || json?.error || text || `HTTP ${resp.status}`;
    throw new Error(`[circle-client] ${method} ${url} failed: ${resp.status} ${msg}`);
  }
  return json;
}

async function getEntityPublicKey() {
  const base = getBase();
  const url = `${base}/config/entity/publicKey`;
  const json = await httpJson("GET", url);
  const pk = json?.data?.publicKey;
  if (!pk) throw new Error("[circle-client] Missing data.publicKey from /config/entity/publicKey");
  return pk;
}

// Encrypt entity secret (32-byte) with Circle entity public key.
// OAEP adds randomness => ciphertext unique per request (meets Circle requirement).
async function buildEntitySecretCiphertext() {
  const publicKey = await getEntityPublicKey();
  const entitySecretHex = getEntitySecretHex();
  const plaintext = Buffer.from(entitySecretHex, "hex");

  const ciphertext = crypto.publicEncrypt(
    {
      key: publicKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    plaintext
  );

  return ciphertext.toString("base64");
}

/**
 * Create a developer-controlled transfer transaction.
 * Expected params (matches your treasury.js call shape):
 * {
 *   walletId, tokenId, amounts: ["0.01"], destinationAddress,
 *   fee: { type: "level", config: { feeLevel: "HIGH" } },
 *   refId
 * }
 */
export async function createTransaction(params = {}) {
  const base = getBase();
  const url = `${base}/developer/transactions/transfer`;

    const {
    walletId,
    tokenId,
    amounts,
    destinationAddress,
    fee,
    refId,
    idempotencyKey,
  } = params;


  if (!walletId) throw new Error("[circle-client] createTransaction missing walletId");
  if (!tokenId) throw new Error("[circle-client] createTransaction missing tokenId");
  if (!destinationAddress) throw new Error("[circle-client] createTransaction missing destinationAddress");

  const amts = Array.isArray(amounts) && amounts.length ? amounts : [String(params.amount || "0.01")];

  // feeLevel mapping from your treasury.js call
  const feeLevel =
    fee?.config?.feeLevel ||
    fee?.feeLevel ||
    "HIGH";

  const entitySecretCiphertext = await buildEntitySecretCiphertext();

  const body = {
    idempotencyKey: idempotencyKey || crypto.randomUUID(),
    walletId,
    tokenId,
    amounts: amts.map(String),
    destinationAddress,
    feeLevel, // LOW | MEDIUM | HIGH
    refId: refId || `ref_${Date.now()}`,
    // important: required by Circle
    entitySecretCiphertext,
    // optional but helpful: if you want to be explicit
    blockchain: (process.env.TREASURY_BLOCKCHAIN || "ARC-TESTNET").trim(),
  };

  // Circle returns: { data: { id, state } }
  return await httpJson("POST", url, body);
}

export const circleClient = {
  createTransaction,
};

export default circleClient;
