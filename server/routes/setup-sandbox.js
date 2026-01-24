// @ts-check
/// <reference types="node" />

// server/routes/setup_sandbox.js (ESM)

import express from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const router = express.Router();

// ---- __dirname (ESM)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** @type {"once"|"repeat"} */
const DOWNLOAD_MODE = (process.env.JOYKEEP_SANDBOX_DOWNLOAD_MODE || "").trim() === "repeat" ? "repeat" : "once";
const DEFAULT_PROFILE = (process.env.JOYKEEP_SANDBOX_PROFILE || "demo").trim();

/** temp dir (can override) */
const SANDBOX_DIR =
  (process.env.JOYKEEP_SANDBOX_DIR || "").trim() ||
  path.join(__dirname, "..", "tmp", "setup_sandbox");

/** in-memory state (survives until server restart) */
const STATE = {
  sandbox: true,
  profile: DEFAULT_PROFILE,

  entitySecret: "",
  entitySecretHint: "",
  generatedAt: 0,

  // filesystem storage
  recoveryName: "",
  recoveryPath: "",

  // memory fallback
  recoveryText: "",

  downloaded: false,
  downloadCount: 0,
};

/** @param {unknown} e */
function errorToString(e) {
  if (e instanceof Error) return e.message;
  try {
    return typeof e === "string" ? e : JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function ensureDirSafe() {
  try {
    fs.mkdirSync(SANDBOX_DIR, { recursive: true });
    return true;
  } catch (e) {
    console.log("⚠️ [setup_sandbox] mkdir failed, fallback to memory:", errorToString(e));
    return false;
  }
}

/** @returns {string} */
function newEntitySecretHex() {
  return crypto.randomBytes(32).toString("hex"); // 64 hex chars
}

/** @param {string} filename */
function safeFileName(filename) {
  return filename.replace(/[^\w.\-]+/g, "_");
}

/** @param {string} profile @param {string} secret @param {number} ts */
function buildRecoveryJson(profile, secret, ts) {
  return {
    sandbox: true,
    profile,
    createdAt: ts,
    note: "DEMO SANDBOX recovery file generated on server. Not issued by Circle.",
    entitySecretHint: `${secret.slice(0, 8)}…${secret.slice(-6)}`,
  };
}

function hasFsFile() {
  return !!STATE.recoveryPath && fs.existsSync(STATE.recoveryPath);
}

// ---- GET /api/setup_sandbox/status
router.get("/status", (req, res) => {
  const hasSecret = !!STATE.entitySecret;
  const hasFile = hasFsFile() || !!STATE.recoveryText;

  res.json({
    sandbox: true,
    profile: STATE.profile,
    entity: {
      envEntitySecretPresent: hasSecret,
      envEntitySecretLen: hasSecret ? STATE.entitySecret.length : 0,
      entitySecretHint: STATE.entitySecretHint || "",
    },
    recovery: {
      latestFilePresent: hasFile,
      latestFileName: hasFile ? STATE.recoveryName : "",
      lastSavedAt: STATE.generatedAt || 0,
      serverDir: SANDBOX_DIR,
      downloaded: !!STATE.downloaded,
      downloadCount: Number(STATE.downloadCount || 0),
      downloadMode: DOWNLOAD_MODE,
      storage: hasFsFile() ? "fs" : STATE.recoveryText ? "memory" : "none",
    },
  });
});

// ---- POST /api/setup_sandbox/entity/generate
router.post("/entity/generate", (req, res) => {
  const profile =
    typeof req.body?.profile === "string" && req.body.profile.trim()
      ? req.body.profile.trim()
      : DEFAULT_PROFILE;

  const secret = newEntitySecretHex();
  const ts = Date.now();

  const recoveryObj = buildRecoveryJson(profile, secret, ts);
  const recoveryText = JSON.stringify(recoveryObj, null, 2);

  const recoveryName = safeFileName(`recovery_sandbox_${profile}_${ts}.json`);
  const recoveryPath = path.join(SANDBOX_DIR, recoveryName);

  // try fs write, fallback to memory
  let stored = "memory";
  if (ensureDirSafe()) {
    try {
      fs.writeFileSync(recoveryPath, recoveryText, "utf8");
      stored = "fs";
    } catch (e) {
      console.log("⚠️ [setup_sandbox] writeFile failed, fallback to memory:", errorToString(e));
      stored = "memory";
    }
  }

  STATE.profile = profile;
  STATE.entitySecret = secret;
  STATE.entitySecretHint = recoveryObj.entitySecretHint || "";
  STATE.generatedAt = ts;

  STATE.recoveryName = recoveryName;
  STATE.recoveryPath = stored === "fs" ? recoveryPath : "";
  STATE.recoveryText = stored === "fs" ? "" : recoveryText;

  STATE.downloaded = false;
  STATE.downloadCount = 0;

  res.json({
    sandbox: true,
    profile,
    entitySecret: secret,
    entitySecretHint: STATE.entitySecretHint,
    generatedAt: ts,
    recovery: {
      fileName: recoveryName,
      bytes: Buffer.byteLength(recoveryText, "utf8"),
      stored,
      serverDir: SANDBOX_DIR,
    },
    policy: { downloadMode: DOWNLOAD_MODE },
  });
});

// ---- GET /api/setup_sandbox/recovery/download
router.get("/recovery/download", (req, res) => {
  const hasFile = hasFsFile() || !!STATE.recoveryText;
  if (!hasFile) {
    return res.status(404).json({
      code: "NO_RECOVERY",
      message: "No recovery file prepared yet. Click Generate first.",
    });
  }

  const force = req.query?.force === "1" || req.query?.force === "true";

  if (DOWNLOAD_MODE === "once" && STATE.downloaded && !force) {
    return res.status(409).json({
      code: "ALREADY_DOWNLOADED",
      message: "Recovery already downloaded (download-once lock). Generate again to get a new one.",
    });
  }

  const fileName = safeFileName(STATE.recoveryName || `recovery_sandbox_${Date.now()}.json`);

  const markDownloaded = () => {
    STATE.downloadCount = Number(STATE.downloadCount || 0) + 1;
    if (DOWNLOAD_MODE === "once" && !force) STATE.downloaded = true;
  };

  if (hasFsFile()) {
    const filePath = /** @type {string} */ (STATE.recoveryPath);
    return res.download(filePath, fileName, (err) => {
      if (err) {
        try {
          if (!res.headersSent) res.status(500).json({ code: "DOWNLOAD_FAILED", message: errorToString(err) });
        } catch {}
        return;
      }
      markDownloaded();
    });
  }

  // memory fallback
  try {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename="${fileName}"`);
    res.status(200).send(STATE.recoveryText);
    markDownloaded();
  } catch (e) {
    res.status(500).json({ code: "DOWNLOAD_FAILED", message: errorToString(e) });
  }
});

export default router;
