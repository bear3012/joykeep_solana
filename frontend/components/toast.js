// @ts-check

/** @type {HTMLElement|null} */
let TOAST_EL = null;

/** @param {HTMLElement} el */
export function bindToast(el) {
  TOAST_EL = el;
}

/** @param {string} msg */
export function toast(msg) {
  if (!TOAST_EL) return;
  TOAST_EL.textContent = msg;
  TOAST_EL.classList.add("show");
  window.setTimeout(() => TOAST_EL && TOAST_EL.classList.remove("show"), 1400);
}
