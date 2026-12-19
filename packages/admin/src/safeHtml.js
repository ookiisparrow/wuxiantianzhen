/** @type {WeakMap<object, string>} */
const SAFE_HTML_RAW = new WeakMap();
const SAFE_HTML_PROTO = Object.freeze({
  toString() {
    return SAFE_HTML_RAW.get(this) ?? "";
  },
});
/** @type {Record<string, string>} */
const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** @param {unknown} s */
export function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => HTML_ESC[c] ?? c);
}

/**
 * @param {unknown} value
 * @returns {value is import("./safeHtml.d.ts").SafeHtml}
 */
export function isSafeHtml(value) {
  return Boolean(value && typeof value === "object" && SAFE_HTML_RAW.has(value));
}

/**
 * @param {string} raw
 * @returns {import("./safeHtml.d.ts").SafeHtml}
 */
function makeSafeHtml(raw) {
  const token = Object.freeze(Object.create(SAFE_HTML_PROTO));
  SAFE_HTML_RAW.set(token, raw);
  return /** @type {import("./safeHtml.d.ts").SafeHtml} */ (/** @type {unknown} */ (token));
}

/**
 * @param {import("./safeHtml.d.ts").HtmlInterpolant} value
 * @returns {string}
 */
function stringifyInterpolant(value) {
  if (value === null || value === undefined || value === false) return "";
  if (value && typeof value === "object") {
    const raw = SAFE_HTML_RAW.get(value);
    if (typeof raw === "string") return raw;
  }
  if (Array.isArray(value)) {
    let out = "";
    for (let i = 0; i < value.length; i++) out += stringifyInterpolant(value[i]);
    return out;
  }
  return escHtml(value);
}

/**
 * Auto-escaping HTML tagged template literal.
 * Interpolated raw strings/numbers are HTML-escaped; SafeHtml values are preserved;
 * null/undefined/false render as empty strings; arrays are flattened recursively.
 * @param {TemplateStringsArray} strings
 * @param {...import("./safeHtml.d.ts").HtmlInterpolant} values
 * @returns {import("./safeHtml.d.ts").SafeHtml}
 */
export function html(strings, ...values) {
  const errMsg = "html must be invoked as a tagged template literal: html`...`";
  if (!Array.isArray(strings) || !Object.isFrozen(strings)) {
    throw new TypeError(errMsg);
  }
  const rawDesc = Object.getOwnPropertyDescriptor(strings, "raw");
  if (
    !rawDesc ||
    rawDesc.enumerable !== false ||
    rawDesc.writable !== false ||
    rawDesc.configurable !== false ||
    !Object.hasOwn(rawDesc, "value")
  ) {
    throw new TypeError(errMsg);
  }
  const raw = rawDesc.value;
  if (
    raw === strings ||
    !Array.isArray(raw) ||
    !Object.isFrozen(raw) ||
    strings.length < 1 ||
    strings.length !== raw.length ||
    strings.length !== values.length + 1
  ) {
    throw new TypeError(errMsg);
  }
  let out = "";
  for (let i = 0; i < strings.length; i++) {
    const sDesc = Object.getOwnPropertyDescriptor(strings, i);
    const rDesc = Object.getOwnPropertyDescriptor(raw, i);
    if (
      !sDesc ||
      !Object.hasOwn(sDesc, "value") ||
      typeof sDesc.value !== "string" ||
      !rDesc ||
      !Object.hasOwn(rDesc, "value") ||
      typeof rDesc.value !== "string"
    ) {
      throw new TypeError(errMsg);
    }
    out += i === 0 ? sDesc.value : stringifyInterpolant(values[i - 1]) + sDesc.value;
  }
  return makeSafeHtml(out);
}

/**
 * Unwrap a SafeHtml value into its raw HTML string. Rejects unbranded strings at runtime.
 * @param {import("./safeHtml.d.ts").SafeHtml} markup
 * @returns {string}
 */
export function renderSafeHtml(markup) {
  const raw = markup && typeof markup === "object" ? SAFE_HTML_RAW.get(markup) : undefined;
  if (typeof raw !== "string") {
    throw new TypeError("SafeHtml sink requires a SafeHtml value from html`...`");
  }
  return raw;
}

/**
 * Sole sanctioned .innerHTML sink in packages/admin/src.
 * @param {import("./safeHtml.d.ts").InnerHtmlSink | null | undefined} el
 * @param {import("./safeHtml.d.ts").SafeHtml} markup
 */
export function setHtml(el, markup) {
  const content = renderSafeHtml(markup);
  if (!el) return;
  el.innerHTML = content;
}

/**
 * Sole sanctioned .outerHTML sink in packages/admin/src.
 * @param {import("./safeHtml.d.ts").OuterHtmlSink | null | undefined} el
 * @param {import("./safeHtml.d.ts").SafeHtml} markup
 */
export function setOuterHtml(el, markup) {
  const content = renderSafeHtml(markup);
  if (!el) return;
  el.outerHTML = content;
}

/**
 * @template {object} T
 * @template {keyof T} K
 * @param {import("./safeHtml.d.ts").NonDomTarget<T>} target
 * @param {K} key
 * @param {T[K]} value
 */
export function setDictEntry(target, key, value) {
  if (!target || typeof target !== "object") {
    throw new TypeError("setDictEntry requires a non-null object target");
  }
  if ((typeof Node !== "undefined" && target instanceof Node) || (typeof Element !== "undefined" && target instanceof Element)) {
    throw new TypeError("setDictEntry refuses DOM nodes");
  }
  const k = String(key);
  if (k === "__proto__" || k === "constructor" || k === "prototype" || k === "innerHTML" || k === "outerHTML" || k === "srcdoc") {
    throw new TypeError(`setDictEntry refuses dangerous key "${k}"`);
  }
  /** @type {Record<PropertyKey, unknown>} */ (/** @type {unknown} */ (target))[key] = value;
}
