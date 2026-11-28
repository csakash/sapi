/**
 * The two SVG charts: a limit card's 5-hour sparkline with its projection, and requests by client
 * as stacked columns. Every coordinate is a number computed here; data strings only ever reach
 * text nodes (and the chart's aria-label).
 */
import type { LimitCard, Series } from "../types.ts";
import { hideTip, placeTip, showTip, tipRow } from "./components.ts";
import { h, sv } from "./dom.ts";
import { bucketUnit, clamp, DAY, dow, fmtInt, HOUR, hm, MIN, md, num, numOrNull, pctOf, when } from "./format.ts";
import { arr, clientColor, clientOf, orderClients, state, str } from "./state.ts";

const f1 = (v: number) => v.toFixed(1);

/* ---------- sparkline ---------- */

type Pt = { t: number; v: number };

export function samplesOf(card: LimitCard): Pt[] {
  return arr<{ t: unknown; v: unknown }>(card.samples)
    .map((p) => ({ t: num(p?.t, Number.NaN), v: num(p?.v, Number.NaN) }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
    .sort((a, b) => a.t - b.t);
}

/** Draw (or redraw) a limit card's sparkline into `box`. Hidden when there's nothing to draw. */
export function drawSpark(box: HTMLElement, card: LimitCard, now = Date.now()): void {
  const t0 = numOrNull(card.windowStart);
  const t1 = numOrNull(card.windowEnd);
  const pts = samplesOf(card);
  if (t0 === null || t1 === null || t1 <= t0 || pts.length === 0) {
    box.replaceChildren();
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const W = Math.max(240, num(box.clientWidth));
  const H = 96;
  const m = { l: 34, r: 6, t: 10, b: 18 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const x = (t: number) => m.l + ((clamp(t, t0, t1) - t0) / (t1 - t0)) * pw;
  const y = (v: number) => m.t + ph - (clamp(v, 0, 100) / 100) * ph;
  const last = pts[pts.length - 1]!;
  const first = pts[0]!;
  const cur = clamp(last.v, 0, 100);
  const proj = card.projection;
  const projText = proj && typeof proj.text === "string" ? proj.text : "";
  const svg = sv("svg", {
    viewBox: `0 0 ${W} ${H}`,
    width: W,
    height: H,
    role: "img",
    "aria-label": `${str(card.name)} 5-hour window: ${pctOf(cur)} used, resets ${hm(t1)}. ${projText}`,
  });
  for (const v of [0, 50, 100]) {
    const yy = Math.round(y(v)) + 0.5;
    svg.append(
      sv("line", {
        x1: m.l,
        x2: W - m.r,
        y1: yy,
        y2: yy,
        style: `stroke:${v === 0 ? "var(--axis)" : "var(--grid)"}`,
        "stroke-width": 1,
      }),
      sv("text", { x: m.l - 6, y: yy + 3.5, "text-anchor": "end" }, `${v}%`),
    );
  }
  const d = pts.map((p, i) => `${i ? "L" : "M"}${f1(x(p.t))},${f1(y(p.v))}`).join("");
  svg.append(
    sv("path", { d: `${d}L${f1(x(last.t))},${f1(y(0))}L${f1(x(first.t))},${f1(y(0))}Z`, class: "spark-area" }),
    sv("path", {
      d,
      style: "fill:none;stroke:var(--ink-2)",
      "stroke-width": 2,
      "stroke-linejoin": "round",
      "stroke-linecap": "round",
    }),
  );

  // The dashed projection: from the latest reading at the last 30 minutes' slope.
  let projAt: ((t: number) => number) | null = null;
  let projCol = "var(--muted)";
  if (proj && proj.status !== "unknown") {
    const slope = num(proj.slopePctPerMin);
    const t100 = numOrNull(proj.t100);
    const tEnd = t100 !== null && t100 > last.t && t100 < t1 ? t100 : t1;
    projAt = (t: number) => clamp(cur + (slope * (t - last.t)) / MIN, 0, 100);
    projCol = proj.status === "warning" ? "var(--warning)" : "var(--muted)";
    if (tEnd > last.t) {
      svg.append(
        sv("line", {
          x1: f1(x(last.t)),
          y1: f1(y(cur)),
          x2: f1(x(tEnd)),
          y2: f1(y(projAt(tEnd))),
          style: `stroke:${projCol}`,
          "stroke-width": 2,
          "stroke-dasharray": "4 4",
          "stroke-linecap": "round",
        }),
      );
      if (proj.status === "warning")
        svg.append(
          sv("circle", {
            cx: f1(x(tEnd)),
            cy: f1(y(projAt(tEnd))),
            r: 4,
            style: "fill:var(--warning);stroke:var(--surface)",
            "stroke-width": 2,
          }),
        );
    }
  }
  svg.append(
    sv("circle", {
      cx: f1(x(last.t)),
      cy: f1(y(cur)),
      r: 4,
      style: "fill:var(--ink-2);stroke:var(--surface)",
      "stroke-width": 2,
    }),
    sv("text", { x: m.l, y: H - 4, "text-anchor": "start" }, hm(t0)),
    sv("text", { x: W - m.r, y: H - 4, "text-anchor": "end" }, `resets ${hm(t1)}`),
  );
  const xNow = x(now);
  // Only label "now" when it clears both end labels (about 34px and 70px wide).
  if (xNow - m.l > 50 && W - m.r - xNow > 86)
    svg.append(sv("text", { x: f1(xNow), y: H - 4, "text-anchor": "middle" }, "now"));

  const cross = sv("line", {
    y1: m.t,
    y2: m.t + ph,
    style: "stroke:var(--axis)",
    "stroke-width": 1,
    visibility: "hidden",
  });
  const hit = sv("rect", { x: m.l, y: 0, width: pw, height: H, class: "hit" });
  hit.addEventListener("pointermove", (e: PointerEvent) => {
    const r = svg.getBoundingClientRect();
    const px = (e.clientX - r.left) * (W / (r.width || W));
    let t = clamp(t0 + ((px - m.l) / pw) * (t1 - t0), t0, t1);
    let v: number;
    let label: string;
    let col: string;
    if (t <= last.t || !projAt) {
      const near = pts.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
      t = near.t;
      v = near.v;
      label = "used";
      col = "var(--ink-2)";
    } else {
      v = projAt(t);
      label = "projected";
      col = projCol;
    }
    cross.setAttribute("x1", f1(x(t)));
    cross.setAttribute("x2", f1(x(t)));
    cross.setAttribute("visibility", "visible");
    showTip(e, h("div", null, h("div", { class: "tt" }, hm(t)), tipRow(col, pctOf(v), label)));
  });
  hit.addEventListener("pointerleave", () => {
    cross.setAttribute("visibility", "hidden");
    hideTip();
  });
  svg.append(cross, hit);
  box.dataset.w = String(W);
  box.replaceChildren(svg);
}

/* ---------- requests by client ---------- */

export type SeriesClient = { id: string; name: string; color: string };

type Bucket = Series["buckets"][number];

export function bucketValue(b: Bucket | undefined, id: string): number {
  const by = b?.byClient;
  if (!by || typeof by !== "object" || !Object.hasOwn(by, id)) return 0;
  return Math.max(0, num(by[id]));
}

export function bucketsOf(series: Series | null | undefined): Bucket[] {
  return arr<Bucket>(series?.buckets).filter(
    (b) => b && typeof b === "object" && Number.isFinite(num(b.t, Number.NaN)),
  );
}

/** The clients to draw, in the fixed colour order: those with requests, or just the filtered one. */
export function seriesClients(series: Series | null | undefined, only: string): SeriesClient[] {
  const ids = new Set<string>();
  if (only !== "all") ids.add(only);
  else
    for (const b of bucketsOf(series))
      for (const id of Object.keys(b.byClient ?? {})) if (bucketValue(b, id) > 0) ids.add(id);
  const rows = [...ids].map((id) => {
    const c = clientOf(id);
    return { id, name: (c && str(c.name)) || id, color: c?.color, createdAt: c?.createdAt };
  });
  return orderClients(rows).map((r) => ({ id: r.id, name: r.name, color: clientColor(r) }));
}

export type BucketText = {
  unit: string;
  tick: (i: number, t: number, n: number) => string | null;
  span: (t: number) => string;
};

/** Axis ticks and tooltip titles for a bucket size. */
export function bucketText(sizeIn: unknown): BucketText {
  const size = Math.max(MIN, num(sizeIn, HOUR));
  const unit = bucketUnit(size);
  const every = (base: number, n: number) => Math.max(base, Math.ceil(n / 8));
  if (size >= DAY)
    return {
      unit,
      tick: (i, t, n) => ((n - 1 - i) % every(5, n) === 0 ? md(t) : null),
      span: (t) => `${dow(t)}, ${md(t)}`,
    };
  if (size >= 2 * HOUR)
    return {
      unit,
      tick: (_i, t) => {
        const d = new Date(t);
        return d.getHours() === 0 && d.getMinutes() === 0 ? dow(t) : null;
      },
      span: (t) => `${dow(t)} ${hm(t)}–${hm(t + size)}`,
    };
  if (size >= HOUR)
    return {
      unit,
      tick: (i, t, n) => ((n - 1 - i) % every(4, n) === 0 ? hm(t) : null),
      span: (t) => `${when(t)}–${hm(t + size)}`,
    };
  return {
    unit,
    tick: (i, t, n) => ((n - 1 - i) % every(2, n) === 0 ? hm(t) : null),
    span: (t) => `${hm(t)}–${hm(t + size)}`,
  };
}

export function niceScale(v: number): { step: number; max: number } {
  const raw = Math.max(1, v) / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  const step = Math.max(1, (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p);
  return { step, max: Math.ceil(v / step) * step };
}

const tickLabel = (v: number) => (v >= 1e4 ? `${Math.round(v / 1e3)}K` : fmtInt(v));

function topRound(x: number, y: number, w: number, hh: number, rIn: number): string {
  const r = Math.min(rIn, hh, w / 2);
  return `M${f1(x)},${f1(y + hh)}V${f1(y + r)}A${f1(r)},${f1(r)} 0 0 1 ${f1(x + r)},${f1(y)}H${f1(x + w - r)}A${f1(r)},${f1(r)} 0 0 1 ${f1(x + w)},${f1(y + r)}V${f1(y + hh)}Z`;
}

export function drawColumns(box: HTMLElement, series: Series, cl: SeriesClient[], rangeLabel: string): void {
  const rows = bucketsOf(series);
  const bt = bucketText(series.size);
  const W = Math.max(280, num(box.clientWidth));
  const H = 240;
  const m = { l: 40, r: 20, t: 16, b: 24 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const totals = rows.map((r) => cl.reduce((s, c) => s + bucketValue(r, c.id), 0));
  const { max, step } = niceScale(Math.max(4, ...totals));
  const y = (v: number) => m.t + ph - (v / max) * ph;
  const band = pw / Math.max(1, rows.length);
  const bw = Math.min(24, Math.max(3, band * 0.64));
  const svg = sv("svg", {
    viewBox: `0 0 ${W} ${H}`,
    width: W,
    height: H,
    role: "img",
    "aria-label": `Requests by client, ${rangeLabel}. Use the Table button for every value.`,
  });
  for (let v = 0; v <= max + 1e-9; v += step) {
    const yy = Math.round(y(v)) + 0.5;
    svg.append(
      sv("line", {
        x1: m.l,
        x2: W - m.r,
        y1: yy,
        y2: yy,
        style: `stroke:${v === 0 ? "var(--axis)" : "var(--grid)"}`,
        "stroke-width": 1,
      }),
      sv("text", { x: m.l - 6, y: yy + 3.5, "text-anchor": "end" }, tickLabel(v)),
    );
  }
  const cols: SVGGElement[] = [];
  const hits: SVGRectElement[] = [];
  rows.forEach((r, i) => {
    const t = num(r.t);
    const cx = m.l + band * i + band / 2;
    const x = cx - bw / 2;
    const g = sv("g", { class: "col" });
    const segs = cl.map((c) => ({ c, v: bucketValue(r, c.id) })).filter((s) => s.v > 0);
    let acc = 0;
    segs.forEach((s, si) => {
      const bottom = y(acc);
      acc += s.v;
      const isTop = si === segs.length - 1;
      const top = y(acc) + (isTop ? 0 : 2); // a 2px surface gap above every segment but the top one
      const hh = bottom - top;
      if (hh <= 0.4) return;
      g.append(
        sv("path", {
          d: isTop ? topRound(x, top, bw, hh, 4) : `M${f1(x)},${f1(top)}h${f1(bw)}v${f1(hh)}h${f1(-bw)}Z`,
          style: `fill:${s.c.color}`,
        }),
      );
    });
    svg.append(g);
    cols.push(g);
    const lab = bt.tick(i, t, rows.length);
    if (lab) svg.append(sv("text", { x: f1(cx), y: H - 6, "text-anchor": "middle" }, lab));
    const isLast = i === rows.length - 1;
    const hit = sv("rect", {
      x: f1(m.l + band * i),
      y: m.t,
      width: f1(band),
      height: ph,
      class: "col-hit",
      tabindex: 0,
      "aria-label": `${bt.span(t)}${isLast ? " (so far)" : ""}: ${fmtInt(totals[i])} requests`,
    });
    const content = () =>
      h(
        "div",
        null,
        h("div", { class: "tt" }, bt.span(t) + (isLast ? " (so far)" : "")),
        cl.map((c) => tipRow(c.color, fmtInt(bucketValue(r, c.id)), c.name)),
        cl.length > 1 ? tipRow(null, fmtInt(totals[i]), "total", "tot") : null,
      );
    const show = (e: Event) => {
      state.chartHover = true;
      cols.forEach((cg, j) => {
        cg.style.opacity = j === i ? "1" : "0.45";
      });
      showTip(e, content());
    };
    const hide = () => {
      state.chartHover = false;
      for (const cg of cols) cg.style.opacity = "1";
      hideTip();
    };
    hit.addEventListener("pointerenter", show);
    hit.addEventListener("pointermove", placeTip);
    hit.addEventListener("pointerleave", hide);
    hit.addEventListener("focus", show);
    hit.addEventListener("blur", hide);
    hits.push(hit);
  });
  const peakV = Math.max(0, ...totals);
  const peak = totals.indexOf(peakV);
  if (peak >= 0 && peakV > 0)
    svg.append(
      sv(
        "text",
        { x: f1(m.l + band * peak + band / 2), y: f1(y(peakV) - 5), "text-anchor": "middle", class: "peak" },
        fmtInt(peakV),
      ),
    );
  svg.append(...hits);
  box.dataset.w = String(W);
  box.replaceChildren(svg);
}

export function seriesTable(series: Series, cl: SeriesClient[]): HTMLElement {
  const bt = bucketText(series.size);
  const rows = bucketsOf(series).slice().reverse();
  return h(
    "div",
    { class: "tbl-wrap" },
    h(
      "table",
      { class: "t" },
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          h("th", null, bt.unit === "day" ? "Day" : "Period"),
          cl.map((c) => h("th", { class: "num" }, c.name)),
          h("th", { class: "num" }, "Total"),
        ),
      ),
      h(
        "tbody",
        null,
        rows.map((r) =>
          h(
            "tr",
            null,
            h("td", null, bt.span(num(r.t))),
            cl.map((c) => h("td", { class: "num" }, fmtInt(bucketValue(r, c.id)))),
            h("td", { class: "num" }, h("b", null, fmtInt(cl.reduce((s, c) => s + bucketValue(r, c.id), 0)))),
          ),
        ),
      ),
    ),
  );
}
