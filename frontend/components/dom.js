// @ts-check
/**
 * @param {string} id
 * @returns {HTMLElement}
 */
export function $id(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return /** @type {HTMLElement} */ (el);
}
