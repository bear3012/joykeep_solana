// @ts-check

import { $id } from "./dom.js";

const SLIME = {
  SMILE: "./assets/JOY_SMILE.png",
  DIZZY: "./assets/JOY_DIZZY.png",
  HAPPY: "./assets/JOY_HAPPY.png",
  SURPRISE: "./assets/JOY_SURPRISE.png",
  SMUG: "./assets/JOY_SMUG.png",
  CRY: "./assets/JOY_CRY.png",
  ANGRY: "./assets/JOY_ANGRY.png",
  CUTE: "./assets/JOY_CUTE.png",
};

/**
 * @param {"idle"|"loading"|"ok"|"surprise"|"error"|"warning"} mode
 * @param {string} text
 */
export function setSlime(mode, text) {
  const img = /** @type {HTMLImageElement} */ ($id("slimeAvatar"));
  const glow = $id("slimeGlow");
  const label = $id("slimeText");
  label.textContent = text || "";

  img.style.animation = "floaty 3.6s ease-in-out infinite";
  img.style.transform = "";

  if (mode === "loading") {
    img.src = SLIME.DIZZY;
    img.style.animation = "shake .35s ease-in-out infinite";
    glow.style.opacity = "1";
    return;
  }
  if (mode === "ok") {
    img.src = SLIME.HAPPY;
    img.style.animation = "pop .25s ease-out 1";
    glow.style.opacity = "1";
    return;
  }
  if (mode === "surprise") {
    img.src = SLIME.SURPRISE;
    img.style.animation = "pop .22s ease-out 1";
    glow.style.opacity = "1";
    return;
  }
  if (mode === "warning") {
    img.src = SLIME.SMUG;
    glow.style.opacity = "0.95";
    return;
  }
  if (mode === "error") {
    img.src = SLIME.CRY;
    img.style.animation = "shake .25s ease-in-out 2";
    glow.style.opacity = "0.6";
    return;
  }

  img.src = SLIME.SMILE;
  glow.style.opacity = "0.85";
}

export function bindSlime() {
  setSlime("idle", "Joy is idle.");
}
