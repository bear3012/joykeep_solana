// @ts-check

import { $id } from "./dom.js";
import { toast } from "./toast.js";
import { setSlime } from "./slime.js";
import { addMsg } from "./chat.js";

/** Open file picker */
function openPicker() {
  const inp = /** @type {HTMLInputElement} */ ($id("fileEvidence"));
  inp.click();
}

/** Handle file selected */
function onSelected() {
  const inp = /** @type {HTMLInputElement} */ ($id("fileEvidence"));
  const f = inp.files && inp.files[0];
  if (!f) return;

  addMsg("user", `Dispute screenshot selected: ${f.name}`);
  setSlime("surprise", "Evidence received (Tier A wiring next).");
  toast("Evidence selected");
}

export function bindEvidence() {
  $id("btnCamera").addEventListener("click", () => openPicker());
  $id("btnDispute").addEventListener("click", () => openPicker());
  $id("fileEvidence").addEventListener("change", () => onSelected());
}
