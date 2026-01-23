// @ts-check

/** @type {string} */
let _intentId = "";

/** @type {any|null} */
let _bundle = null;

/** @type {number} */
let _autoTimer = 0;

/** @type {boolean} */
let _consoleCollapsed = false;

export const state = {
  get intentId() { return _intentId; },
  set intentId(v) { _intentId = String(v || ""); },

  get bundle() { return _bundle; },
  set bundle(v) { _bundle = v; },

  get autoTimer() { return _autoTimer; },
  set autoTimer(v) { _autoTimer = Number(v || 0); },

  get consoleCollapsed() { return _consoleCollapsed; },
  set consoleCollapsed(v) { _consoleCollapsed = !!v; },
};
