/** Small shared pieces: icons, status and client cells, tooltip, filter controls, tiles. */
import type { Range, RequestRow } from "../types.ts";
import { ApiFailure } from "./api.ts";
import { ctx } from "./ctx.ts";
import { h, type Kid, sv } from "./dom.ts";
import { errorInfo } from "./errors.ts";
import { clamp, num, widthPct } from "./format.ts";
import {
  clientColor,
  clientOf,
  orderClients,
  PROVIDER_FILTERS,
  RANGE_META,
  RANGES,
  type StatusFilter,
  state,
  str,
} from "./state.ts";

/* ---------- icons ---------- */

export type IconKind = "good" | "warning" | "serious" | "critical" | "accent" | "info";
const ICON_KINDS: ReadonlySet<string> = new Set(["good", "warning", "serious", "critical", "accent", "info"]);
const ICON_FILL: Record<IconKind, string> = {
  good: "var(--good)",
  warning: "var(--warning)",
  serious: "var(--serious)",
  critical: "var(--critical)",
  accent: "var(--accent)",
  info: "var(--muted)",
};

/** A status icon. The kind may come from the API, so anything unknown is drawn as "info". */
export function statusIcon(kind: unknown): SVGSVGElement {
  const k: IconKind = typeof kind === "string" && ICON_KINDS.has(kind) ? (kind as IconKind) : "info";
  const fill = `fill:${ICON_FILL[k]}`;
  const svg = sv("svg", { width: 14, height: 14, viewBox: "0 0 16 16", "aria-hidden": "true", class: "icon" });
  if (k === "good") {
    svg.append(
      sv("circle", { cx: 8, cy: 8, r: 7, style: fill }),
      sv("path", {
        d: "M4.8 8.3l2.1 2.1 4.3-4.4",
        style: "fill:none;stroke:#fff",
        "stroke-width": 1.8,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
  } else if (k === "warning") {
    svg.append(
      sv("path", { d: "M8 1.6 15 14H1z", style: fill, "stroke-linejoin": "round" }),
      sv("path", { d: "M8 6.2v3.6", style: "stroke:#0b0b0b", "stroke-width": 1.6, "stroke-linecap": "round" }),
      sv("circle", { cx: 8, cy: 11.8, r: 0.95, style: "fill:#0b0b0b" }),
    );
  } else if (k === "serious") {
    svg.append(
      sv("rect", { x: 2.6, y: 2.6, width: 10.8, height: 10.8, rx: 2, transform: "rotate(45 8 8)", style: fill }),
      sv("path", { d: "M8 4.9v3.7", style: "stroke:#fff", "stroke-width": 1.6, "stroke-linecap": "round" }),
      sv("circle", { cx: 8, cy: 11, r: 0.95, style: "fill:#fff" }),
    );
  } else if (k === "info") {
    svg.append(
      sv("circle", { cx: 8, cy: 8, r: 7, style: fill }),
      sv("path", { d: "M8 7.3v4", style: "stroke:#fff", "stroke-width": 1.7, "stroke-linecap": "round" }),
      sv("circle", { cx: 8, cy: 4.9, r: 0.95, style: "fill:#fff" }),
    );
  } else {
    svg.append(
      sv("circle", { cx: 8, cy: 8, r: 7, style: fill }),
      sv("path", {
        d: "M5.5 5.5l5 5M10.5 5.5l-5 5",
        style: "stroke:#fff",
        "stroke-width": 1.7,
        "stroke-linecap": "round",
      }),
    );
  }
  return svg;
}

/* ---------- cells ---------- */

export function statusCell(r: RequestRow): HTMLElement {
  if (r.status === "ok") return h("span", { class: "st" }, statusIcon("good"), "OK");
  const info = errorInfo(r.errorKind);
  const icon = info?.severity ?? (r.status === "aborted" ? "warning" : "serious");
  const code = Math.round(num(r.httpStatus));
  const what = str(r.errorKind) || str(r.status, "error");
  return h("span", { class: "st", title: info?.message ?? null }, statusIcon(icon), code ? `${code} ${what}` : what);
}

/** A client's colour dot and name; an id the dashboard doesn't know is shown as the id. */
export function clientCell(id: unknown): HTMLElement {
  const c = clientOf(id);
  const name = c ? str(c.name) || str(id) : str(id, "—");
  return h("span", { class: "cname" }, h("span", { class: "dot", style: `background:${clientColor(c)}` }), name);
}

/** Fill colour for a meter at fraction f (0–1). */
export function sevFill(f: unknown): string {
  const x = num(f);
  return x >= 0.9 ? "var(--critical)" : x >= 0.7 ? "var(--warning)" : "var(--accent)";
}

export function miniMeter(f: unknown): HTMLElement {
  const fill = sevFill(f);
  return h(
    "span",
    { class: "mini", style: `background:color-mix(in srgb, ${fill} 20%, var(--surface))` },
    h("i", { style: `width:${widthPct(f)};background:${fill}` }),
  );
}

export function kv(pairs: ReadonlyArray<readonly [string, Kid] | null | false>): HTMLElement {
  return h(
    "dl",
    { class: "kv" },
    pairs
      .filter((p): p is readonly [string, Kid] => Array.isArray(p))
      .map(([k, v]) => [h("dt", null, k), h("dd", null, v)]),
  );
}

export const empty = (...kids: Kid[]): HTMLElement => h("div", { class: "empty" }, ...kids);

export const errText = (): HTMLElement => h("span", { class: "errtext", "aria-live": "polite" });

export function messageOf(e: unknown): string {
  if (e instanceof ApiFailure) return e.message;
  return "Something went wrong. Try again.";
}

/** Run a write: the button is disabled while it runs, and a failure's message lands in errEl. */
export async function busy(
  btn: HTMLButtonElement | null,
  errEl: HTMLElement | null,
  fn: () => Promise<void>,
): Promise<boolean> {
  if (btn) btn.disabled = true;
  if (errEl) errEl.textContent = "";
  try {
    await fn();
    return true;
  } catch (e) {
    if (errEl) errEl.textContent = messageOf(e);
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---------- tooltip ---------- */

const tipEl = (): HTMLElement | null => document.getElementById("tip");

export function placeTip(ev: Event): void {
  const tip = tipEl();
  if (!tip) return;
  const pe = ev as PointerEvent;
  let x: number;
  let y: number;
  if (ev.type !== "focus" && typeof pe.clientX === "number") {
    x = pe.clientX;
    y = pe.clientY;
  } else {
    const r = (ev.target as Element).getBoundingClientRect();
    x = r.left + r.width / 2;
    y = r.top + 16;
  }
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let left = x + 14;
  let top = y + 14;
  if (left + tw > window.innerWidth - 8) left = x - tw - 14;
  if (top + th > window.innerHeight - 8) top = y - th - 14;
  tip.style.left = `${Math.round(Math.max(8, left))}px`;
  tip.style.top = `${Math.round(Math.max(8, top))}px`;
}

export function showTip(ev: Event, content: Node): void {
  const tip = tipEl();
  if (!tip) return;
  tip.replaceChildren(content);
  tip.classList.add("on");
  placeTip(ev);
}

export function hideTip(): void {
  tipEl()?.classList.remove("on");
}

/** Hover and keyboard-focus tooltip for an element. */
export function withTip(el: Element, content: () => Node, onShow?: () => void, onHide?: () => void): void {
  const show = (e: Event) => {
    onShow?.();
    showTip(e, content());
  };
  const hide = () => {
    onHide?.();
    hideTip();
  };
  el.addEventListener("pointerenter", show);
  el.addEventListener("pointermove", placeTip);
  el.addEventListener("pointerleave", hide);
  el.addEventListener("focus", show);
  el.addEventListener("blur", hide);
}

/** One tooltip row: colour key, bold value, label. */
export function tipRow(color: string | null, value: Kid, label: Kid, extraClass = ""): HTMLElement {
  return h(
    "div",
    { class: `tr${extraClass ? ` ${extraClass}` : ""}` },
    color ? h("span", { class: "key", style: `background:${color}` }) : h("span"),
    h("b", null, value),
    h("span", null, label),
  );
}

/* ---------- filter row ---------- */

export function seg<V extends string>(
  label: string | null,
  aria: string,
  opts: ReadonlyArray<readonly [V, string]>,
  current: string,
  pick: (v: V) => void,
): HTMLElement {
  return h(
    "div",
    { class: "fgroup" },
    label ? h("span", { class: "fl" }, label) : null,
    h(
      "div",
      { class: "seg", role: "group", "aria-label": aria },
      opts.map(([v, t]) =>
        h("button", { type: "button", "aria-pressed": String(current === v), onclick: () => pick(v) }, t),
      ),
    ),
  );
}

/** Client picker. Option values are list positions, so no client id ends up in an attribute. */
export function clientSelect(): HTMLSelectElement {
  const ids = orderClients([...state.directory.values()]).map((c) => c.id);
  if (state.client !== "all" && !ids.includes(state.client)) ids.push(state.client);
  return h(
    "select",
    {
      class: "sel",
      "aria-label": "Client",
      onchange: (e: Event) => {
        const v = (e.target as HTMLSelectElement).value;
        state.client = v === "all" ? "all" : (ids[Number(v)] ?? "all");
        ctx.render();
      },
    },
    h("option", { value: "all" }, "All clients"),
    ids.map((id, i) => {
      const c = clientOf(id);
      return h("option", { value: String(i), selected: state.client === id }, (c && str(c.name)) || id);
    }),
  );
}

export type FilterOpts = { provider?: boolean; client?: boolean; live?: boolean };

export function filterRow(opts: FilterOpts = { provider: true, client: true, live: true }): HTMLElement {
  return h(
    "div",
    { class: "filters", id: "filters" },
    seg<Range>(
      "Range",
      "Range",
      RANGES.map((r) => [r, r] as const),
      state.range,
      (v) => {
        state.range = v;
        ctx.render();
      },
    ),
    opts.client ? h("div", { class: "fgroup" }, h("span", { class: "fl" }, "Client"), clientSelect()) : null,
    opts.provider
      ? seg("Provider", "Provider", PROVIDER_FILTERS, state.provider, (v) => {
          state.provider = v;
          ctx.render();
        })
      : null,
    opts.live
      ? h(
          "button",
          {
            type: "button",
            class: "toggle",
            "aria-pressed": String(state.live),
            onclick: () => {
              state.live = !state.live;
              ctx.liveChanged();
              ctx.render();
            },
          },
          h("span", { class: "d" }),
          state.live ? "Live" : "Paused",
        )
      : null,
    h("span", { class: "note" }, `Showing the ${RANGE_META[state.range].label}`),
  );
}

export function statusSeg(): HTMLElement {
  const opts: ReadonlyArray<readonly [StatusFilter, string]> = [
    ["all", "All"],
    ["ok", "OK"],
    ["error", "Errors"],
  ];
  return seg("Status", "Status", opts, state.reqStatus, (v) => {
    state.reqStatus = v;
    ctx.render();
  });
}

/* ---------- KPI tiles ---------- */

/** ▲/▼ change. `v` is a relative change (0.12) or, with unit "pts", a difference of fractions. */
export function deltaEl(v: number | null, upIsGood: boolean | null, unit?: "pts"): HTMLElement | null {
  if (v === null || !Number.isFinite(v)) return null;
  const up = v >= 0;
  const cls = upIsGood === null ? "flat" : up === upIsGood ? "good" : "bad";
  const a = Math.abs(v);
  const txt = unit === "pts" ? `${(a * 100).toFixed(1)} pts` : `${Math.round(clamp(a, 0, 99.99) * 100)}%`;
  return h("span", { class: `delta ${cls}` }, `${up ? "▲" : "▼"} ${txt}`);
}

export function tile(label: string, value: Kid, delta: HTMLElement | null, foot: Kid): HTMLElement {
  return h(
    "div",
    { class: "card tile" },
    h("div", { class: "lbl" }, label),
    h("div", { class: "val" }, value),
    h("div", { class: "foot" }, delta, h("span", null, foot)),
  );
}
