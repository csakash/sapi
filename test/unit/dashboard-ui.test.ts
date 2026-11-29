/**
 * The dashboard's browser code (ARI-42 INJ-3): request-derived strings (user agents, SDK headers,
 * client names, egress hosts, error kinds) are hostile, so they may only ever become text.
 *
 * 1. A static scan of src/dashboard/ui/ and the built bundle for HTML sinks and code-from-strings.
 * 2. index.html: no inline script or style, no handler attributes, only /ui/app.css and /ui/app.js.
 * 3. A render test against a minimal fake `document`, with hostile strings in every free-text field.
 * 4. The number, time and parsing helpers.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type {
  Alert,
  ClientRow,
  EgressRow,
  LimitCard,
  PostureCheck,
  ProviderInfo,
  RequestRow,
  Series,
} from "../../src/dashboard/types.ts";
// Imported before any fake document exists: UI modules must not touch the DOM at import time.
import { parseCode } from "../../src/dashboard/ui/api.ts";
import { drawColumns, drawSpark, seriesClients, seriesTable } from "../../src/dashboard/ui/charts.ts";
import { statusIcon } from "../../src/dashboard/ui/components.ts";
import { h, sv } from "../../src/dashboard/ui/dom.ts";
import { ERROR_INFO, errorInfo } from "../../src/dashboard/ui/errors.ts";
import * as f from "../../src/dashboard/ui/format.ts";
import { backoffMs, SseParser } from "../../src/dashboard/ui/live.ts";
import { clientColor, rememberClients, state } from "../../src/dashboard/ui/state.ts";
import { baseUrl, clientsTable, readBudget } from "../../src/dashboard/ui/views/clients.ts";
import { drawerContent, timelineParts } from "../../src/dashboard/ui/views/drawer.ts";
import { limitCard, overviewClientsTable } from "../../src/dashboard/ui/views/overview.ts";
import { alertRows, egressTable, postureRows, providerCard } from "../../src/dashboard/ui/views/providers.ts";
import { requestTable } from "../../src/dashboard/ui/views/requests.ts";
import { UI_FILES } from "../../src/dashboard/ui.generated.ts";

const ROOT = join(import.meta.dir, "../..");
const UI_DIR = join(ROOT, "src/dashboard/ui");

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/* ---------- 1. static scan ---------- */

describe("INJ-3: no HTML sinks or code from strings in the dashboard UI", () => {
  // The code-from-string entries are built from parts so this file doesn't trip the ARI-42 scanner.
  const banned = [
    "innerHTML",
    "outerHTML",
    "insertAdjacentHTML",
    "document.write",
    ["ev", "al("].join(""),
    ["new", "Function"].join(" "),
    "DOMParser",
    "srcdoc",
    "javascript:",
    'setAttribute("style"',
    "setAttribute('style'",
    ".href =",
    ".src =",
  ];
  const files = tsFiles(UI_DIR);

  test("there is code to check, and a built bundle", () => {
    expect(files.length).toBeGreaterThan(5);
    expect(UI_FILES["app.js"].length).toBeGreaterThan(1000);
  });

  for (const f of files) {
    test(`${relative(ROOT, f)} uses none of the banned sinks`, () => {
      const text = readFileSync(f, "utf8");
      for (const b of banned)
        expect({ file: relative(ROOT, f), found: text.includes(b) ? b : null }).toEqual({
          file: relative(ROOT, f),
          found: null,
        });
    });
  }

  test("the built app.js uses none of the banned sinks", () => {
    const js = UI_FILES["app.js"];
    for (const b of banned) expect({ found: js.includes(b) ? b : null }).toEqual({ found: null });
  });

  test("the built app.js contacts no outside host (no telemetry, no CDN)", () => {
    const urls = [...UI_FILES["app.js"].matchAll(/\bhttps?:\/\/[^\s"'`)]+/g)].map((m) => m[0]);
    // The SVG namespace is an identifier, not a request.
    expect(urls.filter((u) => u !== "http://www.w3.org/2000/svg")).toEqual([]);
  });

  test("app.css loads nothing (no url(), no @import)", () => {
    const css: string = UI_FILES["app.css"];
    expect(css).not.toMatch(/url\s*\(/i);
    expect(css).not.toMatch(/@import/i);
    expect(css).toBe(readFileSync(join(UI_DIR, "app.css"), "utf8"));
  });
});

/* ---------- 2. index.html ---------- */

describe("index.html fits the CSP", () => {
  const html = readFileSync(join(UI_DIR, "index.html"), "utf8");

  test("is what the bundle serves", () => {
    const served: string = UI_FILES["index.html"];
    expect(served).toBe(html);
  });

  test("has no inline script content and no <style>", () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBe(1);
    for (const [, attrs, body] of scripts) {
      expect(body!.trim()).toBe("");
      expect(attrs).toMatch(/\bsrc="\/ui\/app\.js"/);
      expect(attrs).toMatch(/\btype="module"/);
    }
    expect(html).not.toMatch(/<style\b/i);
  });

  test("has no style= and no on…= attributes", () => {
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
  });

  test("references only /ui/app.css and /ui/app.js", () => {
    const refs = [...html.matchAll(/\b(?:href|src|action|formaction|srcset|poster|data)\s*=\s*["']?([^"'\s>]+)/gi)].map(
      (m) => m[1],
    );
    expect(refs.sort()).toEqual(["/ui/app.css", "/ui/app.js"]);
  });
});

/* ---------- 3. hostile data through the real builders ---------- */

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";

class FakeText {
  readonly nodeType = 3;
  parentNode: FakeElement | null = null;
  data: string;
  constructor(data: string) {
    this.data = data;
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
}

type FakeNode = FakeElement | FakeText;

class FakeClassList {
  private readonly el: FakeElement;
  constructor(el: FakeElement) {
    this.el = el;
  }
  private get list(): string[] {
    return (this.el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  }
  private set list(v: string[]) {
    this.el.setAttribute("class", v.join(" "));
  }
  add(...c: string[]) {
    this.list = [...new Set([...this.list, ...c])];
  }
  remove(...c: string[]) {
    this.list = this.list.filter((x) => !c.includes(x));
  }
  toggle(c: string, force?: boolean) {
    const on = force ?? !this.contains(c);
    if (on) this.add(c);
    else this.remove(c);
    return on;
  }
  contains(c: string) {
    return this.list.includes(c);
  }
}

const HTML_SINK = () => {
  throw new Error("an HTML parsing sink was used");
};

class FakeElement {
  readonly nodeType = 1;
  readonly localName: string;
  readonly namespaceURI: string;
  readonly attributes = new Map<string, string>();
  readonly listeners: Array<{ type: string; fn: unknown }> = [];
  readonly classList: FakeClassList;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, unknown> & { cssText: string };
  childNodes: FakeNode[] = [];
  parentNode: FakeElement | null = null;
  hidden = false;
  disabled = false;
  tabIndex = 0;
  scrollTop = 0;
  clientWidth = 0;
  offsetWidth = 0;
  offsetHeight = 0;
  isConnected = false;
  value = "";

  constructor(tag: string, ns: string) {
    this.localName = tag;
    this.namespaceURI = ns;
    this.classList = new FakeClassList(this);
    const css: string[] = [];
    this.style = {
      cssText: "",
      setProperty: (k: string, v: string) => {
        css.push(`${k}:${v}`);
        this.style.cssText = css.join(";");
      },
    };
  }
  get tagName(): string {
    return this.localName.toUpperCase();
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  setAttribute(k: string, v: string): void {
    if (typeof v !== "string") throw new Error(`attribute ${k} set to a ${typeof v}`);
    this.attributes.set(k.toLowerCase(), v);
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k.toLowerCase()) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.attributes.has(k.toLowerCase());
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k.toLowerCase());
  }
  addEventListener(type: string, fn: unknown): void {
    if (typeof fn !== "function") throw new Error(`listener for ${type} is not a function`);
    this.listeners.push({ type, fn });
  }
  removeEventListener(): void {}
  appendChild<N extends FakeNode>(n: N): N {
    if (!n || typeof (n as { nodeType?: unknown }).nodeType !== "number") throw new Error("appendChild of a non-node");
    if (n.parentNode) n.parentNode.childNodes = n.parentNode.childNodes.filter((c) => c !== n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  append(...nodes: Array<FakeNode | string>): void {
    for (const n of nodes) this.appendChild(typeof n === "string" ? new FakeText(n) : n);
  }
  replaceChildren(...nodes: Array<FakeNode | string>): void {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  replaceWith(): void {}
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.replaceChildren(new FakeText(String(v)));
  }
  set innerHTML(_v: string) {
    HTML_SINK();
  }
  get innerHTML(): string {
    return HTML_SINK();
  }
  set outerHTML(_v: string) {
    HTML_SINK();
  }
  insertAdjacentHTML(): void {
    HTML_SINK();
  }
  focus(): void {}
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  querySelector(): null {
    return null;
  }
}

const created: FakeElement[] = [];
const fakeDocument = {
  createElement(tag: string) {
    const e = new FakeElement(String(tag).toLowerCase(), HTML_NS);
    created.push(e);
    return e;
  },
  createElementNS(ns: string, tag: string) {
    const e = new FakeElement(String(tag), ns);
    created.push(e);
    return e;
  },
  createTextNode(t: string) {
    return new FakeText(String(t));
  },
  createDocumentFragment: HTML_SINK,
  createRange: HTML_SINK,
  write: HTML_SINK,
  writeln: HTML_SINK,
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  activeElement: null,
  body: null,
};

const ALLOWED_HTML = new Set([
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
const ALLOWED_SVG = new Set(["svg", "g", "path", "line", "rect", "circle", "text"]);
const URL_ATTRS = new Set(["href", "src", "srcdoc", "srcset", "action", "formaction", "xlink:href", "poster", "data"]);
const DATA_ATTRS = new Set(["title", "aria-label"]);

const HOSTILE = [
  "<img src=x onerror=alert(1)>",
  "![x](https://attacker.example/?d=secret)",
  '"><script>alert(1)</script>',
  "javascript:alert(1)",
];
const MARKERS = ["<img", "onerror", "attacker.example", "<script", "javascript:", "alert(1)"];
const hostile = (i: number) => HOSTILE[i % HOSTILE.length]!;

/** CSS the builders may write: fixed properties, fixed tokens, numbers. */
const CSS_PROPS = new Set(["background", "width", "fill", "stroke", "flex", "color", "opacity"]);
const CSS_TOKEN =
  /^--(?:s[0-8]|o[1-4](?:-ink)?|good|warning|serious|critical|accent|muted|ink|ink-2|surface|axis|grid)$/;
function cssProblems(css: string): string[] {
  const out: string[] = [];
  if (/[<>"'\\]|url\s*\(|expression|javascript|@import/i.test(css)) out.push(`unsafe text in ${css}`);
  for (const m of css.matchAll(/var\(([^)]*)\)/g)) if (!CSS_TOKEN.test(m[1]!.trim())) out.push(`unknown token ${m[1]}`);
  for (const decl of css.split(";").map((s) => s.trim())) {
    if (!decl) continue;
    const prop = decl.slice(0, decl.indexOf(":")).trim();
    if (!CSS_PROPS.has(prop)) out.push(`unexpected property ${prop}`);
  }
  return out;
}

function client(i: number, extra: Partial<ClientRow> = {}): ClientRow {
  return {
    id: `cli_${i}${hostile(i)}`,
    name: hostile(i + 1),
    keyPrefix: hostile(i + 2),
    // A colour that tries to smuggle CSS, one out of range, and plain slots.
    color: (i === 0 ? "1;background:url(javascript:alert(1))" : i === 1 ? 99 : i + 1) as number,
    disabled: i === 2,
    expiresAt: i === 3 ? Date.now() - 1000 : null,
    createdAt: Date.now() - (10 - i) * 86_400_000,
    keyIssuedAt: Date.now() - 86_400_000,
    lastSeenAt: i === 1 ? null : Date.now() - 60_000,
    budget:
      i === 0
        ? { requestsPerDay: 100, rpm: 60, maxConcurrency: 2 }
        : i === 1
          ? ({ requestsPerDay: hostile(0), tokensPerDay: hostile(1) } as unknown as ClientRow["budget"])
          : { tokensPerDay: 50_000 },
    scope: { providers: [hostile(i)], models: [hostile(i + 1)] },
    sdk: { lang: hostile(i), version: hostile(i + 1), userAgent: hostile(i + 3) },
    requests: 12,
    inputTokens: 3400,
    outputTokens: 620,
    errors: 1,
    ttftP50Ms: 900,
    today: { requests: 50, tokens: 1234 },
    claudeWindowShare: 0.4,
    ...extra,
  };
}

function request(i: number, clientId: string, extra: Partial<RequestRow> = {}): RequestRow {
  return {
    seq: 100 - i,
    id: `req_${i}${hostile(i)}`,
    at: Date.now() - i * 1000,
    clientId,
    door: hostile(i) as RequestRow["door"],
    provider: i % 2 ? "claude-sub" : hostile(i + 1),
    modelAlias: hostile(i + 2),
    modelId: hostile(i + 3),
    stream: true,
    status: "error",
    httpStatus: 502,
    errorKind: hostile(i + 1),
    queueMs: 12,
    ttftMs: 900,
    totalMs: 2400,
    overheadMs: 300,
    inputTokens: 3400,
    outputTokens: 620,
    cacheReadTokens: 100,
    cacheWriteTokens: 50,
    apiEquivUsd: 0.12,
    ignoredParams: [hostile(i), hostile(i + 2)],
    sdkLang: hostile(i),
    sdkVersion: hostile(i + 1),
    userAgent: hostile(i + 2),
    ...extra,
  };
}

/** Every text node under a node. */
function texts(n: FakeNode, out: string[] = []): string[] {
  if (n.nodeType === 3) out.push(n.data);
  else for (const c of n.childNodes) texts(c, out);
  return out;
}

let saved: unknown;
beforeAll(() => {
  saved = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = fakeDocument;
});
afterAll(() => {
  (globalThis as { document?: unknown }).document = saved;
});

describe("INJ-3: hostile strings render only as text", () => {
  const roots: FakeNode[] = [];
  const keep = (...nodes: unknown[]) => {
    for (const n of nodes.flat(Infinity)) if (n && typeof n === "object") roots.push(n as FakeNode);
  };

  test("the builders render the request table, drawer, clients tables and the rest", () => {
    created.length = 0;
    const clients = [0, 1, 2, 3].map((i) => client(i));
    rememberClients(clients);
    state.switches = { global: false, providers: [hostile(0)], clients: [] };

    const rows = [
      ...clients.map((c, i) => request(i, c.id)),
      request(4, clients[0]!.id, { status: "ok", errorKind: null, provider: "chatgpt-sub", overheadMs: null }),
      request(5, clients[1]!.id, { errorKind: "__proto__", status: "rejected", ttftMs: null }),
      request(6, clients[2]!.id, { errorKind: "constructor", status: hostile(2) as RequestRow["status"] }),
      // Numbers that aren't numbers, and a client nobody knows.
      request(7, hostile(3), {
        queueMs: hostile(0) as unknown as number,
        ttftMs: hostile(1) as unknown as number,
        totalMs: hostile(2) as unknown as number,
        httpStatus: hostile(3) as unknown as number,
        inputTokens: hostile(0) as unknown as number,
        at: hostile(1) as unknown as number,
        ignoredParams: hostile(2) as unknown as string[],
      }),
    ];
    const onOpen = () => {};
    keep(requestTable(rows, { full: true, onOpen }), requestTable(rows, { full: false, onOpen }));
    for (const r of rows) keep(drawerContent(r, () => {}));

    keep(clientsTable(clients), overviewClientsTable(clients));
    state.editing = clients[0]!.id;
    keep(clientsTable(clients));
    state.editing = null;

    const provider: ProviderInfo = {
      id: hostile(0),
      name: hostile(1),
      kind: hostile(2),
      inUse: true,
      ready: false,
      health: hostile(3),
      details: [
        [hostile(0), hostile(1)],
        [hostile(2), hostile(3)],
      ],
      models: [{ alias: hostile(1), model: hostile(2) }],
      inFlight: 3,
      paused: false,
      egressHosts: [hostile(3)],
    };
    keep(providerCard(provider), providerCard({ ...provider, id: "chatgpt-sub", inUse: false }));
    const posture: PostureCheck[] = [
      { status: hostile(0) as PostureCheck["status"], label: hostile(1), detail: hostile(2) },
    ];
    keep(postureRows(posture));
    const alerts: Alert[] = [
      {
        id: hostile(0),
        rule: hostile(1),
        severity: hostile(2) as Alert["severity"],
        title: hostile(3),
        text: hostile(0),
        at: Date.now(),
        count: 3,
      },
    ];
    keep(alertRows(alerts, () => {}));
    const egress: EgressRow[] = [
      {
        host: hostile(0),
        provider: hostile(1),
        allowed: false,
        allowedToday: 0,
        blockedToday: 2,
        lastBlockedAt: Date.now(),
      },
    ];
    keep(egressTable(egress));

    const now = Date.now();
    const card: LimitCard = {
      provider: hostile(0),
      name: hostile(1),
      ready: true,
      health: hostile(2),
      paused: false,
      windows: [
        {
          window: hostile(3),
          label: hostile(0),
          usedPct: 62,
          resetsAt: now + 3_600_000,
          source: "reported",
          at: now,
          stale: false,
        },
        {
          window: "weekly",
          label: hostile(1),
          usedPct: 41,
          resetsAt: null,
          source: hostile(2) as "estimated",
          at: now,
          stale: true,
        },
      ],
      projection: { status: "warning", text: hostile(2), slopePctPerMin: 0.4, t100: now + 1_800_000, atResetPct: null },
      samples: [
        { t: now - 3_600_000, v: 10 },
        { t: now - 60_000, v: 62 },
        { t: hostile(0) as unknown as number, v: hostile(1) as unknown as number },
      ],
      windowStart: now - 4 * 3_600_000,
      windowEnd: now + 3_600_000,
      share: clients.map((c, i) => ({ clientId: c.id, requests: 10 + i, tokens: 1000 * i, frac: 0.1 * (i + 1) })),
      note: hostile(3),
    };
    const lc = limitCard(card);
    drawSpark(lc.spark, card, now);
    keep(lc.el);

    const series: Series = {
      range: "24h",
      size: 3_600_000,
      buckets: [0, 1, 2].map((i) => ({
        t: now - (3 - i) * 3_600_000,
        byClient: Object.fromEntries([...clients.map((c, j) => [c.id, i + j + 1]), [hostile(3), 2], ["__proto__", 5]]),
      })),
    };
    const cl = seriesClients(series, "all");
    const box = h("div", { class: "chart" });
    drawColumns(box, series, cl, hostile(0));
    keep(box, seriesTable(series, cl));
    keep(statusIcon(hostile(0)));

    expect(created.length).toBeGreaterThan(300);
  });

  test("every element is from the fixed tag allowlist", () => {
    for (const el of created) {
      const ok = el.namespaceURI === SVG_NS ? ALLOWED_SVG.has(el.localName) : ALLOWED_HTML.has(el.localName);
      expect({ tag: el.localName, ns: el.namespaceURI, ok }).toEqual({
        tag: el.localName,
        ns: el.namespaceURI,
        ok: true,
      });
    }
  });

  test("no element has an on…, URL-carrying or namespaced attribute", () => {
    for (const el of created) {
      for (const name of el.attributes.keys()) {
        const bad = name.startsWith("on") || URL_ATTRS.has(name) || name.includes(":");
        expect({ tag: el.localName, name, bad }).toEqual({ tag: el.localName, name, bad: false });
      }
      for (const l of el.listeners) expect(typeof l.fn).toBe("function");
    }
  });

  test("hostile text reaches attributes only as title or aria-label, and never CSS", () => {
    for (const el of created) {
      for (const [name, value] of el.attributes) {
        const carries = MARKERS.some((m) => value.includes(m));
        if (carries) expect({ name, allowed: DATA_ATTRS.has(name) }).toEqual({ name, allowed: true });
      }
      expect({ css: el.style.cssText, problems: cssProblems(el.style.cssText) }).toEqual({
        css: el.style.cssText,
        problems: [],
      });
      for (const v of Object.values(el.dataset)) expect(MARKERS.some((m) => v.includes(m))).toBe(false);
    }
  });

  test("each hostile string is shown verbatim, as text", () => {
    const all = roots.flatMap((r) => texts(r));
    for (const s of HOSTILE) expect({ s, shown: all.some((t) => t.includes(s)) }).toEqual({ s, shown: true });
  });

  test("client colours are only the fixed tokens --s0 … --s8", () => {
    const colors = new Set<string>();
    for (const el of created)
      for (const m of el.style.cssText.matchAll(/(?:background|fill):(var\(--s\d\))/g)) colors.add(m[1]!);
    expect([...colors].every((c) => /^var\(--s[0-8]\)$/.test(c))).toBe(true);
    // The smuggled colour and the out-of-range one both fell back to grey.
    expect(colors.has("var(--s0)")).toBe(true);
  });

  test("the hardened helpers refuse handler strings, URL attributes, odd styles and tags", () => {
    expect(() => h("button", { onclick: "alert(1)" })).toThrow();
    expect(() => h("button", { onClick: "alert(1)" })).toThrow();
    expect(() => sv("rect", { onmouseover: "alert(1)" })).toThrow();
    expect(() => h("div", { title: () => {} })).toThrow();
    for (const a of [
      "href",
      "src",
      "srcset",
      ["src", "doc"].join(""),
      "action",
      "formaction",
      "formAction",
      "xlink:href",
    ]) {
      expect(() => h("div", { [a]: "x" })).toThrow();
      expect(() => sv("path", { [a]: "x" })).toThrow();
    }
    expect(() => h("div", { style: "background:url(https://attacker.example/x)" })).toThrow();
    expect(() => h("div", { style: 'width:1px;"' })).toThrow();
    expect(() => h("div", { style: 5 as unknown as string })).toThrow();
    for (const t of ["script", "iframe", "img", "a", "form", "object", "embed", "style", "link", "meta", "template"])
      expect(() => h(t as "div")).toThrow();
    for (const t of ["a", "image", "use", "foreignObject", "script", "animate", "set"])
      expect(() => sv(t as "g")).toThrow();
  });

  test("a function handler becomes a listener, not an attribute", () => {
    const el = h("button", { onclick: () => {} }, "Go") as unknown as FakeElement;
    expect(el.attributes.has("onclick")).toBe(false);
    expect(el.listeners.map((l) => l.type)).toEqual(["click"]);
    expect(el.textContent).toBe("Go");
  });
});

/* ---------- 4. helpers ---------- */

describe("formatting helpers", () => {
  test("numbers", () => {
    expect(f.num("12")).toBe(12);
    expect(f.num("abc")).toBe(0);
    expect(f.num(Number.POSITIVE_INFINITY)).toBe(0);
    expect(f.num(null, 5)).toBe(5);
    expect(f.num({})).toBe(0);
    expect(f.numOrNull(undefined)).toBeNull();
    expect(f.numOrNull("x")).toBeNull();
    expect(f.numOrNull(0)).toBe(0);
    expect(f.fmtInt(1234.5)).toBe("1,235");
    expect(f.fmtInt(null)).toBe("—");
    expect(f.fmtInt("<b>")).toBe("—");
    expect(f.compact(950)).toBe("950");
    expect(f.compact(1000)).toBe("1K");
    expect(f.compact(1234)).toBe("1.2K");
    expect(f.compact(45_600)).toBe("46K");
    expect(f.compact(1_250_000)).toBe("1.3M");
    expect(f.compact(12_000_000)).toBe("12M");
    expect(f.pct(0.415)).toBe("42%");
    expect(f.pct(0.415, 1)).toBe("41.5%");
    expect(f.pct(null)).toBe("—");
    expect(f.pctOf(62.4)).toBe("62%");
    expect(f.usd(0.5)).toBe("$0.50");
    expect(f.usd(150.4)).toBe("$150");
    expect(f.usd(1234.5)).toBe("$1,235");
    expect(f.widthPct(0.5)).toBe("50.0%");
    expect(f.widthPct(1.5)).toBe("100.0%");
    expect(f.widthPct(-1)).toBe("0.0%");
    expect(f.widthPct("1;background:red")).toBe("0.0%");
    expect(f.relDelta(110, 100)).toBeCloseTo(0.1);
    expect(f.relDelta(90, 100)).toBeCloseTo(-0.1);
    expect(f.relDelta(1, 0)).toBeNull();
    expect(f.relDelta(null, 1)).toBeNull();
  });

  test("durations", () => {
    expect(f.ms(null)).toBe("—");
    expect(f.ms(840)).toBe("840 ms");
    expect(f.ms(2300)).toBe("2.3 s");
    expect(f.ms(61_000)).toBe("61 s");
    expect(f.dur(42)).toBe("42 min");
    expect(f.dur(65)).toBe("1h 05m");
    expect(f.dur(119.7)).toBe("2h 00m");
    expect(f.dur(-5)).toBe("0 min");
    expect(f.uptime(0)).toBe("<1m");
    expect(f.uptime(12 * f.MIN)).toBe("12m");
    expect(f.uptime(4 * f.HOUR + 12 * f.MIN)).toBe("4h 12m");
    expect(f.uptime(3 * f.DAY + 4 * f.HOUR + 59 * f.MIN)).toBe("3d 4h");
    const now = 1_800_000_000_000;
    expect(f.ago(now - 5000, now)).toBe("5s ago");
    expect(f.ago(now - 3 * f.MIN, now)).toBe("3m ago");
    expect(f.ago(now - 2 * f.HOUR, now)).toBe("2h ago");
    expect(f.ago(now - 3 * f.DAY, now)).toBe("3d ago");
    expect(f.ago(null, now)).toBe("—");
    expect(f.bucketUnit(5 * f.MIN)).toBe("5 min");
    expect(f.bucketUnit(f.HOUR)).toBe("hour");
    expect(f.bucketUnit(6 * f.HOUR)).toBe("6 hours");
    expect(f.bucketUnit(f.DAY)).toBe("day");
  });

  test("clock times (local)", () => {
    const t = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(f.hm(t)).toBe("03:04");
    expect(f.hms(t)).toBe("03:04:05");
    expect(f.md(t)).toBe("Jan 2");
    expect(f.when(t, t + 60_000)).toBe("03:04");
    expect(f.when(t, t + 2 * f.DAY)).toBe(`${f.dow(t)} 03:04`);
    expect(f.when(t, t + 30 * f.DAY)).toBe("Jan 2 03:04");
  });
});

describe("sign-in, live feed and lookup helpers", () => {
  const code = "A".repeat(20) + "b_-".repeat(7) + "z".repeat(2);

  test("the sign-in code comes from a bare code or a pasted link", () => {
    expect(code.length).toBe(43);
    expect(parseCode(code)).toBe(code);
    expect(parseCode(`  ${code}\n`)).toBe(code);
    expect(parseCode(`http://127.0.0.1:8787/#code=${code}`)).toBe(code);
    expect(parseCode(`http://127.0.0.1:8787/?x=1&code=${code}&y=2`)).toBe(code);
    expect(parseCode(`#code=${code}`)).toBe(code);
    expect(parseCode(`code=${code}`)).toBe(code);
    expect(parseCode("http://127.0.0.1:8787/#code=short")).toBeNull();
    expect(parseCode("<img src=x onerror=alert(1)>")).toBeNull();
    expect(parseCode("")).toBeNull();
  });

  test("SSE frames are parsed across chunks; comments and odd line endings are handled", () => {
    const p = new SseParser();
    expect(p.push(": ping\n\n")).toEqual([]);
    expect(p.push("event: requ")).toEqual([]);
    expect(p.push('est\ndata: {"a":')).toEqual([]);
    expect(p.push("1}\n\n")).toEqual([{ event: "request", data: '{"a":1}' }]);
    expect(p.push('event: alerts\r\ndata: {"count":2}\r')).toEqual([]);
    expect(p.push("\n\r\n")).toEqual([{ event: "alerts", data: '{"count":2}' }]);
    expect(p.push("data: a\ndata: b\n\n")).toEqual([{ event: "message", data: "a\nb" }]);
    expect(p.push("data:x\nid: 7\nretry: 10\n\n")).toEqual([{ event: "message", data: "x" }]);
    expect(() => p.push(`data: ${"x".repeat(1_000_001)}`)).toThrow();
  });

  test("reconnect backoff grows and caps at 30 s", () => {
    expect(backoffMs(0, () => 0.5)).toBe(1000);
    expect(backoffMs(3, () => 0.5)).toBe(8000);
    expect(backoffMs(20, () => 1)).toBe(30_000);
    expect(backoffMs(20, () => 0)).toBe(22_500);
  });

  test("client colours are fixed tokens only", () => {
    expect(clientColor({ color: 3 })).toBe("var(--s3)");
    expect(clientColor({ color: 0 })).toBe("var(--s0)");
    expect(clientColor({ color: 9 })).toBe("var(--s0)");
    expect(clientColor({ color: "1;background:red" })).toBe("var(--s0)");
    expect(clientColor({ color: 2.5 })).toBe("var(--s0)");
    expect(clientColor(undefined)).toBe("var(--s0)");
  });

  test("error help covers every kind and ignores prototype keys", () => {
    expect(Object.keys(ERROR_INFO).length).toBe(17);
    for (const info of Object.values(ERROR_INFO)) {
      expect(info.message.length).toBeGreaterThan(10);
      expect(info.fix.length).toBeGreaterThan(10);
    }
    expect(errorInfo("timeout")?.severity).toBe("serious");
    expect(errorInfo("__proto__")).toBeNull();
    expect(errorInfo("constructor")).toBeNull();
    expect(errorInfo("toString")).toBeNull();
    expect(errorInfo(null)).toBeNull();
  });

  test("the drawer timeline splits a request into its phases", () => {
    type Timing = "provider" | "status" | "httpStatus" | "errorKind" | "queueMs" | "ttftMs" | "totalMs" | "overheadMs";
    const base: Omit<RequestRow, Timing> = {
      seq: 1,
      id: "req_1",
      at: 0,
      clientId: "cli_x",
      door: "chat",
      modelAlias: "sonnet",
      modelId: "claude-sonnet",
      stream: true,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      apiEquivUsd: null,
      inputTokens: null,
      outputTokens: null,
      ignoredParams: [],
      sdkLang: null,
      sdkVersion: null,
      userAgent: null,
    };
    const ok = timelineParts({
      ...base,
      provider: "claude-sub",
      status: "ok",
      httpStatus: 200,
      errorKind: null,
      queueMs: 10,
      ttftMs: 1500,
      totalMs: 4000,
      overheadMs: 600,
    });
    expect(ok.map((p) => p[0])).toEqual(["Queued", "CLI overhead", "Model → first token", "Streaming"]);
    expect(ok.reduce((s, p) => s + p[1], 0)).toBe(4000);
    const rejected = timelineParts({
      ...base,
      provider: "claude-sub",
      status: "rejected",
      httpStatus: 429,
      errorKind: "client_budget_exceeded",
      queueMs: null,
      ttftMs: null,
      totalMs: 3,
      overheadMs: null,
    });
    expect(rejected).toEqual([["Rejected before queueing", 3]]);
    const failed = timelineParts({
      ...base,
      provider: "chatgpt-sub",
      status: "error",
      httpStatus: 502,
      errorKind: "upstream_error",
      queueMs: 5,
      ttftMs: null,
      totalMs: 900,
      overheadMs: null,
    });
    expect(failed).toEqual([
      ["Queued", 5],
      ["Failed after", 895],
    ]);
    expect(
      timelineParts({
        ...base,
        provider: null,
        status: "aborted",
        httpStatus: 499,
        errorKind: "client_closed",
        queueMs: null,
        ttftMs: null,
        totalMs: null,
        overheadMs: null,
      }),
    ).toEqual([]);
  });

  test("budgets are whole numbers in range; empty means none", () => {
    const f = (v: Partial<Record<string, string>>) => ({
      requestsPerDay: { value: v.requestsPerDay ?? "" },
      tokensPerDay: { value: v.tokensPerDay ?? "" },
      rpm: { value: v.rpm ?? "" },
      maxConcurrency: { value: v.maxConcurrency ?? "" },
    });
    expect(readBudget(f({}))).toEqual({});
    expect(readBudget(f({ requestsPerDay: " 500 ", maxConcurrency: "4" }))).toEqual({
      requestsPerDay: 500,
      maxConcurrency: 4,
    });
    expect(() => readBudget(f({ rpm: "0" }))).toThrow();
    expect(() => readBudget(f({ rpm: "1.5" }))).toThrow();
    expect(() => readBudget(f({ maxConcurrency: "65" }))).toThrow();
    expect(() => readBudget(f({ tokensPerDay: "1e3x" }))).toThrow();
  });

  test("connect snippets use only scheme and host:port from the server URL", () => {
    expect(baseUrl("http://127.0.0.1:8787", "fb")).toBe("http://127.0.0.1:8787");
    expect(baseUrl("http://127.0.0.1:8787/x?y=$(id)", "fb")).toBe("http://127.0.0.1:8787");
    expect(baseUrl("javascript:alert(1)", "fb")).toBe("fb");
    expect(baseUrl("http://user:pw@127.0.0.1:8787", "fb")).toBe("fb");
    expect(baseUrl(null, "fb")).toBe("fb");
  });
});
