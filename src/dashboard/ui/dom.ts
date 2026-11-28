/**
 * The only way the dashboard builds DOM (ARI-42 INJ-3). Every string from the API goes in as a
 * text node, never as markup. The helpers refuse what could turn data into code or a request:
 *
 * - tags outside a fixed allowlist (no script, iframe, img, a, form, object, …);
 * - `on…` attributes unless the value is a function (it becomes a listener);
 * - URL-carrying attributes (anything ending in `href` or `action`, anything starting with `src`)
 *   and namespaced or odd attribute names;
 * - `style` unless it is a string, applied through the CSSOM (`style.cssText`), and never with
 *   `url(`, `expression(`, `@import` or quotes in it.
 *
 * Nothing here touches `document` until a helper is called, so tests can install a fake one.
 */

export type Kid = Node | string | number | boolean | null | undefined | readonly Kid[];
export type Handler = (ev: any) => void;
export type AttrValue = string | number | boolean | null | undefined | Handler;
export type Attrs = Record<string, AttrValue>;

const SVG_NS = "http://www.w3.org/2000/svg";

/** Every tag the dashboard creates. Builders that need another one must add it here, on purpose. */
const HTML_TAGS: ReadonlySet<string> = new Set([
  "div",
  "span",
  "b",
  "i",
  "small",
  "code",
  "pre",
  "p",
  "h2",
  "h3",
  "h4",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "button",
  "input",
  "label",
  "select",
  "option",
]);
const SVG_TAGS: ReadonlySet<string> = new Set(["svg", "g", "path", "line", "rect", "circle", "text"]);

const NAME_RE = /^[a-zA-Z][a-zA-Z0-9-]*$/;
const BAD_STYLE_RE = /url\s*\(|expression\s*\(|@import|["'\\<>]/i;

/** Why an attribute name is refused, or null when it may be set. */
function refusedName(name: string): string | null {
  if (!NAME_RE.test(name)) return "not a plain attribute name";
  const k = name.toLowerCase();
  if (k.startsWith("src") || k.endsWith("href") || k.endsWith("action")) return "URL-carrying attribute";
  return null;
}

function setStyle(el: Element, v: AttrValue): void {
  if (typeof v !== "string") throw new TypeError("style must be a string of fixed CSS");
  if (BAD_STYLE_RE.test(v)) throw new TypeError("style may not contain url(), expression(), @import or quotes");
  (el as HTMLElement | SVGElement).style.cssText = v;
}

function setAttrs(el: Element, attrs: Attrs | null | undefined): void {
  if (!attrs) return;
  for (const name of Object.keys(attrs)) {
    const v = attrs[name];
    const k = name.toLowerCase();
    if (k.startsWith("on")) {
      if (typeof v !== "function") throw new TypeError(`refused "${name}": event handlers must be functions`);
      el.addEventListener(k.slice(2), v);
      continue;
    }
    if (typeof v === "function") throw new TypeError(`refused "${name}": only on… attributes take functions`);
    const why = refusedName(name);
    if (why) throw new TypeError(`refused attribute "${name}": ${why}`);
    if (v === null || v === undefined || v === false) continue;
    if (k === "style") {
      setStyle(el, v);
      continue;
    }
    el.setAttribute(name, v === true ? "" : String(v));
  }
}

/** Append children: nodes as they are, strings and numbers as text nodes, arrays flattened. */
export function add(el: Node, kids: readonly Kid[]): void {
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false || kid === true) continue;
    if (Array.isArray(kid)) {
      add(el, kid);
      continue;
    }
    if (typeof kid === "string" || typeof kid === "number") {
      el.appendChild(document.createTextNode(String(kid)));
      continue;
    }
    if (typeof kid === "object" && typeof (kid as Node).nodeType === "number") {
      el.appendChild(kid as Node);
      continue;
    }
    el.appendChild(document.createTextNode(String(kid)));
  }
}

/** Replace an element's children (the native replaceChildren would print arrays and null). */
export function put<E extends Node & ParentNode>(el: E, ...kids: Kid[]): E {
  el.replaceChildren();
  add(el, kids);
  return el;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...kids: Kid[]
): HTMLElementTagNameMap[K] {
  if (!HTML_TAGS.has(tag)) throw new TypeError(`refused tag <${tag}>`);
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  add(el, kids);
  return el;
}

export function sv<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...kids: Kid[]
): SVGElementTagNameMap[K] {
  if (!SVG_TAGS.has(tag)) throw new TypeError(`refused SVG tag <${tag}>`);
  const el = document.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
  setAttrs(el, attrs);
  add(el, kids);
  return el;
}

/** An element by id, or an error naming it (the static page always has these). */
export function byId(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el;
}
