// server/routes/setup.js (ESM)
// Minimal Circle "made easy" setup endpoints:
//
// - GET  /api/setup/status
// - POST /api/setup/entity/generate          (returns entitySecret once)
// - POST /api/setup/entity/ciphertext        (optional helper; real mode only)
// - POST /api/setup/entity/register          (real: registers + downloads recovery ONE-TIME)
//                                            (demo: generates a DEMO recovery file + saves it)
// - GET  /api/setup/entity/recovery          (downloads latest saved recovery file from server disk)
// - GET  /api/setup/pretext
//
// Notes:
// - Secrets never persist in browser.
// - In DEMO mode, setup flow is isolated from real Circle API key registration state.
//   This is for judge demo: you can re-run Generate/Register endlessly without Circle 409.

import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const router = express.Router();
router.use(express.json({ limit: "1mb" }));

/** DEMO mode: isolate Setup UI from real Circle registration state */
const SETUP_DEMO_MODE = String(process.env.SETUP_DEMO_MODE || "").trim() === "1";

/** @param {unknown} e */
function errorToString(e) {
  if (e instanceof Error) return e.message;
  try {
    return typeof e === "string" ? e : JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** @param {string} dir */
function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

/** @param {string} file */
function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const t = fs.readFileSync(file, "utf8");
    return t ? JSON.parse(t) : null;
  } catch {
    return null;
  }
}

/** @param {string} file @param {any} obj */
function writeJson(file, obj) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
}

/** @param {string} file */
function deleteFile(file) {
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {}
}

/** @param {unknown} v */
function normalizeHex32(v) {
  const s = String(v || "").trim().replace(/^"|"$/g, "");
  const hex = s.startsWith("0x") ? s.slice(2) : s;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return "";
  return hex.toLowerCase();
}

function getBase() {
  const raw = (process.env.CIRCLE_W3S_BASE_URL || "https://api.circle.com/v1/w3s")
    .trim()
    .replace(/^"|"$/g, "");
  return raw.replace(/\/+$/, "");
}

function getApiKey() {
  return (process.env.CIRCLE_API_KEY || "").trim().replace(/^"|"$/g, "");
}

function getEntitySecretFromEnv() {
  const v = (process.env.CIRCLE_ENTITY_SECRET || "").trim() || (process.env.ENTITY_SECRET || "").trim();
  return normalizeHex32(v);
}

// where we keep "pending" secret for operator flow (server-side local store)
const DATA_DIR =
  (process.env.SETUP_DATA_DIR || "").toString().trim() || path.join(process.cwd(), "server", "data");

const PENDING_FILE = path.join(DATA_DIR, "setup_pending_entity_secret.json");
const RECOVERY_DIR = path.join(DATA_DIR, "recovery");

ensureDir(DATA_DIR);
ensureDir(RECOVERY_DIR);

/**
 * Ask Circle whether entity is already registered (publicKey endpoint).
 * @param {string} apiKey
 */
async function checkEntityPublicKey(apiKey) {
  let ok = false;
  let err = "";
  if (!apiKey) return { ok: false, err: "Missing apiKey" };

  try {
    const base = getBase();
    const resp = await fetch(`${base}/config/entity/publicKey`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "X-Request-Id": crypto.randomUUID(),
      },
    });
    ok = resp.ok;
    if (!resp.ok) err = `HTTP ${resp.status}`;
  } catch (e) {
    err = errorToString(e);
  }
  return { ok, err };
}

/**
 * Resolve entitySecret from body/env/pending
 * @param {any} body
 */
function resolveEntitySecret(body) {
  const fromBody = normalizeHex32(body?.entitySecret);
  const fromEnv = getEntitySecretFromEnv();
  const pending = readJson(PENDING_FILE);
  const fromPending = normalizeHex32(pending?.entitySecret);
  return fromBody || fromEnv || fromPending || "";
}

/**
 * Load Circle dev-controlled wallets SDK dynamically.
 * @returns {Promise<any>}
 */
async function loadCircleSdk() {
  try {
    return await import("@circle-fin/developer-controlled-wallets");
  } catch (e) {
    const err = errorToString(e);
    const msg =
      err && /Cannot find package|not found|ERR_MODULE_NOT_FOUND/i.test(err)
        ? "Circle SDK not installed. Please run: npm i @circle-fin/developer-controlled-wallets --save"
        : `Failed to load Circle SDK: ${err}`;
    const out = new Error(msg);
    // @ts-ignore
    out.detail = err;
    throw out;
  }
}

/**
 * Best-effort: generate a fresh ciphertext using whatever export exists in SDK.
 * (Different versions may expose different helper names/signatures.)
 *
 * @param {string} apiKey
 * @param {string} entitySecret
 * @returns {Promise<string>}
 */
async function generateCiphertextViaSdk(apiKey, entitySecret) {
  const sdk = await loadCircleSdk();

  /** @type {any[]} */
  const candidates = [
    sdk?.generateEntitySecretCiphertext,
    sdk?.generateEntitySecretCiphertextWithApiKey,
    sdk?.encryptEntitySecret,
    sdk?.encryptEntitySecretCiphertext,
  ].filter(Boolean);

  if (!candidates.length) {
    throw new Error("Circle SDK loaded, but no ciphertext generator export found.");
  }

  /** @type {any} */
  let lastErr = null;

  for (const fn of candidates) {
    if (typeof fn !== "function") continue;

    try {
      const r = await fn({ apiKey, entitySecret });
      const c =
        r?.data?.ciphertext ||
        r?.ciphertext ||
        r?.data?.entitySecretCiphertext ||
        r?.entitySecretCiphertext;
      if (typeof c === "string" && c.trim()) return c.trim();
    } catch (e) {
      lastErr = e;
    }

    try {
      const r = await fn(entitySecret);
      const c =
        r?.data?.ciphertext ||
        r?.ciphertext ||
        r?.data?.entitySecretCiphertext ||
        r?.entitySecretCiphertext;
      if (typeof c === "string" && c.trim()) return c.trim();
      if (typeof r === "string" && r.trim()) return r.trim();
    } catch (e) {
      lastErr = e;
    }
  }

  throw new Error(`Failed to generate ciphertext via SDK. ${errorToString(lastErr)}`);
}

/** Find newest file under RECOVERY_DIR */
function findLatestRecovery() {
  try {
    ensureDir(RECOVERY_DIR);
    let newest = "";
    let newestMtime = 0;

    /** @type {string[]} */
    const files = fs.readdirSync(RECOVERY_DIR).map((f) => path.join(RECOVERY_DIR, f));
    for (const f of files) {
      try {
        const st = fs.statSync(f);
        if (st.isFile() && st.mtimeMs > newestMtime) {
          newestMtime = st.mtimeMs;
          newest = f;
        }
      } catch {}
    }

    return newest
      ? {
          latestFilePresent: true,
          latestFilePath: newest,
          latestFileName: path.basename(newest),
          lastSavedAt: newestMtime,
          serverDir: RECOVERY_DIR,
        }
      : {
          latestFilePresent: false,
          latestFilePath: "",
          latestFileName: "",
          lastSavedAt: 0,
          serverDir: RECOVERY_DIR,
        };
  } catch {
    return {
      latestFilePresent: false,
      latestFilePath: "",
      latestFileName: "",
      lastSavedAt: 0,
      serverDir: RECOVERY_DIR,
    };
  }
}

/** DEMO recovery file generator */
function writeDemoRecoveryFile(entitySecret) {
  ensureDir(RECOVERY_DIR);
  const filename = `demo_recovery_${Date.now()}.dat`;
  const f = path.join(RECOVERY_DIR, filename);
  const payload = [
    "JOYKEEP_DEMO_RECOVERY_FILE",
    `createdAt=${new Date().toISOString()}`,
    `entitySecretHint=${String(entitySecret || "").slice(0, 8)}...`,
    "NOTE: This is demo-only. Not a real Circle recovery file.",
  ].join("\n");
  fs.writeFileSync(f, payload, "utf8");
  return f;
}

// ---- GET /api/setup/status
router.get("/status", async (req, res) => {
  try {
    const apiKey = getApiKey();
    const envSecret = getEntitySecretFromEnv();
    const pending = readJson(PENDING_FILE);
    const rec = findLatestRecovery();

    let entityPublicKeyOk = false;
    let entityPublicKeyErr = "";

    if (!SETUP_DEMO_MODE) {
      if (apiKey) {
        const r = await checkEntityPublicKey(apiKey);
        entityPublicKeyOk = r.ok;
        entityPublicKeyErr = r.err;
      }
    } else {
      // DEMO mode: "registered" state controlled by whether server has a saved recovery file
      entityPublicKeyOk = !!rec.latestFilePresent;
      entityPublicKeyErr = "";
    }

    // DEMO mode: allow UI to look "ready" after Generate even without editing .env
    const pendingPresent = !!pending?.entitySecret;
    const envEntitySecretPresent = !!envSecret || (SETUP_DEMO_MODE && pendingPresent);

    res.json({
      ok: true,
      demoMode: SETUP_DEMO_MODE,
      circle: {
        apiKeyPresent: !!apiKey,
        apiKeyPrefix: apiKey ? apiKey.slice(0, 16) : "",
        w3sBaseUrl: getBase(),
        entityPublicKeyOk,
        entityPublicKeyErr,
      },
      entity: {
        envEntitySecretPresent,
        envEntitySecretLen: envSecret ? envSecret.length : 0,
        pendingPresent,
        pendingCreatedAt: pending?.createdAt || 0,
      },
      recovery: {
        latestFilePresent: rec.latestFilePresent,
        latestFileName: rec.latestFileName,
        lastSavedAt: rec.lastSavedAt,
        serverDir: rec.serverDir,
      },
      treasury: {
        treasuryWalletIdPresent: !!String(process.env.TREASURY_WALLET_ID || "").trim(),
        usdcTokenIdPresent: !!String(process.env.USDC_TOKEN_ID || "").trim(),
        treasuryBlockchain: String(process.env.TREASURY_BLOCKCHAIN || "ARC-TESTNET").trim(),
        explorerBase: String(process.env.ARC_EXPLORER_BASE || "https://testnet.arcscan.app").trim(),
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ---- POST /api/setup/entity/generate
router.post("/entity/generate", async (req, res) => {
  try {
    // Always allow generating (even if real entity already registered).
    // In real mode, you can still generate secret but register might 409.
    const entitySecret = crypto.randomBytes(32).toString("hex");
    const pending = { entitySecret, createdAt: Date.now() };
    writeJson(PENDING_FILE, pending);

    res.json({
      ok: true,
      entitySecret,
      displayOnce: true,
      envSnippet: `ENTITY_SECRET=${entitySecret}`,
      note: SETUP_DEMO_MODE
        ? "DEMO MODE: This secret is for demo only."
        : "Save this secret NOW. It will not be shown again unless you re-generate.",
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ---- POST /api/setup/entity/ciphertext (optional helper; real mode only)
router.post("/entity/ciphertext", async (req, res) => {
  try {
    if (SETUP_DEMO_MODE) {
      return res.status(400).json({ ok: false, error: "DEMO MODE: ciphertext endpoint is disabled." });
    }

    const apiKey = getApiKey();
    if (!apiKey) return res.status(400).json({ ok: false, error: "Missing env: CIRCLE_API_KEY" });

    const entitySecret = resolveEntitySecret(req.body || {});
    if (!entitySecret) {
      return res.status(400).json({
        ok: false,
        error:
          "No entitySecret found. Provide {entitySecret} in body OR set ENTITY_SECRET in env OR call /api/setup/entity/generate first.",
      });
    }

    const ciphertext = await generateCiphertextViaSdk(apiKey, entitySecret);
    res.json({
      ok: true,
      ciphertext,
      oneTimeUse: true,
      note: "Ciphertext is one-time-use per API request. Normally SDK rotates it automatically.",
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ---- POST /api/setup/entity/register
// real mode: register with Circle SDK + stream recovery file
// demo mode: generate a DEMO recovery file + save it + stream it
router.post("/entity/register", async (req, res) => {
  try {
    const entitySecret = resolveEntitySecret(req.body || {});
    if (!entitySecret) {
      return res.status(400).json({
        ok: false,
        error:
          "No entitySecret found. Provide {entitySecret} in body OR set ENTITY_SECRET in env OR call /api/setup/entity/generate first.",
      });
    }

    // DEMO MODE: no Circle call, no 409, always succeed
    if (SETUP_DEMO_MODE) {
      const f = writeDemoRecoveryFile(entitySecret);
      deleteFile(PENDING_FILE);

      const filename = path.basename(f);
      res.setHeader("cache-control", "no-store");
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", `attachment; filename="${filename}"`);
      fs.createReadStream(f).pipe(res);
      return;
    }

    // REAL MODE
    const apiKey = getApiKey();
    if (!apiKey) return res.status(400).json({ ok: false, error: "Missing env: CIRCLE_API_KEY" });

    // If already registered, don't do it again (Circle often returns 409).
    const pub = await checkEntityPublicKey(apiKey);
    if (pub.ok) {
      return res.status(409).json({
        ok: false,
        error:
          "Entity already registered for this API key. Cannot register again (Circle will not re-issue recovery file).",
        hint:
          "If you saved recovery file on this server before, you can still click Download recovery to re-download it.",
      });
    }

    const sdk = await loadCircleSdk();
    const registerEntitySecretCiphertext = sdk?.registerEntitySecretCiphertext;
    if (typeof registerEntitySecretCiphertext !== "function") {
      return res.status(500).json({
        ok: false,
        error: "Circle SDK missing registerEntitySecretCiphertext export (unexpected).",
      });
    }

    ensureDir(RECOVERY_DIR);

    let resp;
    try {
      resp = await registerEntitySecretCiphertext({
        apiKey,
        entitySecret,
        recoveryFileDownloadPath: RECOVERY_DIR,
      });
    } catch (e) {
      const msg = errorToString(e);
      /** @type {any} */ const anyE = e;
      const statusFromAxios = anyE?.response?.status;
      const status =
        Number.isFinite(statusFromAxios) ? statusFromAxios : /(^|\s)409(\s|$)/.test(msg) ? 409 : 500;

      if (status === 409) {
        return res.status(409).json({
          ok: false,
          error:
            "Register conflict (409): Entity may already be registered for this API key. You cannot re-register to get another recovery file.",
          detail: msg,
        });
      }
      return res.status(500).json({ ok: false, error: msg });
    }

    // Find latest file under RECOVERY_DIR (SDK should have saved it)
    const rec = findLatestRecovery();
    let newest = rec.latestFilePath;

    // If SDK returned recoveryFile content but no file exists, persist it ourselves.
    if (!newest) {
      const recoveryFile = resp?.data?.recoveryFile;
      if (recoveryFile) {
        newest = path.join(RECOVERY_DIR, `recovery_file_${Date.now()}.dat`);
        fs.writeFileSync(newest, String(recoveryFile), "utf8");
      }
    }

    if (!newest || !fs.existsSync(newest)) {
      return res.status(500).json({
        ok: false,
        error: "Register succeeded but cannot locate recovery file on disk.",
        hint: `Check directory: ${RECOVERY_DIR}`,
      });
    }

    deleteFile(PENDING_FILE);

    const filename = path.basename(newest);
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("content-disposition", `attachment; filename="${filename}"`);
    fs.createReadStream(newest).pipe(res);
  } catch (e) {
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ---- GET /api/setup/entity/recovery
// Download latest recovery saved on this server (works for both demo + real)
router.get("/entity/recovery", async (req, res) => {
  try {
    const rec = findLatestRecovery();
    if (!rec.latestFilePresent || !rec.latestFilePath) {
      return res.status(404).json({
        ok: false,
        error: "No recovery file saved on this server yet. Run Generate/Register first.",
      });
    }

    const filename = path.basename(rec.latestFilePath);
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("content-disposition", `attachment; filename="${filename}"`);
    fs.createReadStream(rec.latestFilePath).pipe(res);
  } catch (e) {
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

// ---- GET /api/setup/pretext
router.get("/pretext", async (req, res) => {
  try {
    const treasuryChain = String(process.env.TREASURY_BLOCKCHAIN || "ARC-TESTNET").trim();
    const explorer = String(process.env.ARC_EXPLORER_BASE || "https://testnet.arcscan.app").trim();

    const text = [
      "# JoyKeep Circle Setup",
      "",
      SETUP_DEMO_MODE
        ? "## DEMO MODE is ON (SETUP_DEMO_MODE=1)\n- Setup card is isolated from real Circle registration state.\n- Recovery file generated here is DEMO ONLY.\n"
        : "## REAL MODE\n- Setup card uses real Circle registration.\n- Register is ONE-TIME per API key.\n",
      "## Steps (UI)",
      "1) Generate (creates entitySecret)",
      "2) Register (creates/saves recovery on server; real mode is one-time)",
      "3) Download recovery (downloads the latest server-saved recovery file)",
      "",
      "## Treasury env (manual)",
      "TREASURY_WALLET_ID=<circle-wallet-id>",
      "USDC_TOKEN_ID=<circle-usdc-token-id>",
      `TREASURY_BLOCKCHAIN=${treasuryChain}`,
      `ARC_EXPLORER_BASE=${explorer}`,
      "",
    ].join("\n");

    res.json({ ok: true, text });
  } catch (e) {
    res.status(500).json({ ok: false, error: errorToString(e) });
  }
});

export default router;
