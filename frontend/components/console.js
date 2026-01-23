// @ts-check

import { $id } from "./dom.js";
import { pretty } from "./api.js";

/** @param {any} obj */
export function renderConsole(obj) {
  $id("console").textContent = pretty(obj);
}

export function bindConsole() {
  // no-op
}
