/** The Overview tab: limit cards, KPI tiles, requests by client, errors, clients, live requests. */
import type { ClientRow, LimitCard, LimitWindowView, OverviewResponse, RequestRow } from "../../types.ts";
import { api, query } from "../api.ts";
import { bucketsOf, bucketText, bucketValue, drawColumns, drawSpark, seriesClients, seriesTable } from "../charts.ts";
import { clientCell, deltaEl, empty, filterRow, sevFill, statusIcon, tile, tipRow, withTip } from "../components.ts";
import { ctx } from "../ctx.ts";
import { h, put } from "../dom.ts";
import { errorInfo } from "../errors.ts";
import { clamp, compact, dur, fmtInt, MIN, ms, num, numOrNull, pct, pctOf, relDelta, usd, when } from "../format.ts";
import {
  arr,
  clientColor,
  clientOf,
  filtersActive,
  isPaused,
  matchesFilters,
  orderClients,
  providerName,
  RANGE_META,
  rememberClients,
  setServer,
  state,
  str,
} from "../state.ts";
import { budgetCell, lastSeen, sdkLabel } from "./clients.ts";
import { fill, latest, loadFailed, tz } from "./common.ts";
import { requestTable } from "./requests.ts";

/* ---------- loading ---------- */

const nextLoad = latest();
let loadedKey = "";

const overviewQuery = () => query({ range: state.range, client: state.client, provider: state.provider, tz: tz() });

/** The overview data for the current filters, or null while it's loading. */
function current(): OverviewResponse | null {
  return state.overview && loadedKey === overviewQuery() ? state.overview : null;
}

const directoryKey = () => [...state.directory.keys()].sort().join("\n");

export async function loadOverview(): Promise<void> {
  const isCurrent = nextLoad();
  const key = overviewQuery();
  try {
    const res = await api<OverviewResponse>("GET", `/api/overview${key}`);
    if (!isCurrent()) return;
    const before = directoryKey();
    state.overview = res;
    loadedKey = key;
    setServer(res.server);
    if (res.switches && typeof res.switches === "object") state.switches = res.switches;
    state.alertCount = num(res.alertCount);
    rememberClients(res.clients);
    ctx.headerChanged();
    if (directoryKey() !== before) document.getElementById("filters")?.replaceWith(filterRow());
    fillOverview();
  } catch (e) {
    if (isCurrent() && !current()) {
      loadFailed("kpis", e);
      if (!state.overview) loadFailed("limits", e);
    }
  }
}

let aggTimer: ReturnType<typeof setTimeout> | null = null;

/** Refresh the aggregates soon after live traffic; at most once every 2 s. */
export function scheduleOverviewRefresh(): void {
  if (aggTimer) return;
  aggTimer = setTimeout(() => {
    aggTimer = null;
    if (state.tab === "overview") void loadOverview();
  }, 2000);
}

/** A live request: show it in the live card if it matches the filters. */
export function addLiveToOverview(r: RequestRow): void {
  const ov = current();
  if (!ov || !matchesFilters(r, false)) return;
  const recent = arr<RequestRow>(ov.recent);
  if (recent.some((x) => x.id === r.id)) return;
  ov.recent = [r, ...recent].slice(0, 8);
  fillLive();
}

/* ---------- limit cards ---------- */

function windowRow(card: LimitCard, w: LimitWindowView): HTMLElement {
  const stale = w.stale === true;
  const used = stale ? 0 : clamp(num(w.usedPct), 0, 100);
  const fillColor = sevFill(used / 100);
  const now = Date.now();
  const resetsAt = numOrNull(w.resetsAt);
  let whenText: string;
  if (stale) whenText = `reset · no reading since ${when(w.at)}`;
  else if (resetsAt !== null && resetsAt > now)
    whenText = `resets ${when(resetsAt)} · in ${dur((resetsAt - now) / MIN)}`;
  else if (resetsAt !== null) whenText = `reset ${when(resetsAt)}`;
  else whenText = "reset time not reported";
  const reported = w.source === "reported";
  const label = str(w.label) || str(w.window);
  return h(
    "div",
    { class: "win" },
    h("span", { class: "name" }, label),
    h(
      "div",
      {
        class: "meter",
        role: "meter",
        "aria-label": `${str(card.name)} ${label}`,
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": Math.round(used),
        style: `background:color-mix(in srgb, ${fillColor} 20%, var(--surface))`,
      },
      h("i", { style: `width:${used.toFixed(1)}%;background:${fillColor}` }),
    ),
    h("span", { class: "val" }, stale ? "—" : pctOf(used)),
    h(
      "div",
      { class: "when" },
      h("span", null, whenText),
      h(
        "span",
        {
          class: "src",
          title: reported
            ? "Read from the provider"
            : "Estimated from your token use. Recalibrated on every real limit error.",
        },
        reported ? "reported" : "estimated",
      ),
    ),
  );
}

function shareRows(card: LimitCard): HTMLElement[] {
  const share = arr<LimitCard["share"][number]>(card.share)
    .filter((s) => s && typeof s.clientId === "string")
    .sort((a, b) => num(b.frac) - num(a.frac));
  if (!share.length) return [h("div", { class: "empty small" }, "No traffic through sapi in this window yet.")];
  const mx = Math.max(...share.map((s) => num(s.frac))) || 1;
  return share.map((s) => {
    const c = clientOf(s.clientId);
    const name = (c && str(c.name)) || s.clientId;
    const color = clientColor(c);
    const frac = clamp(num(s.frac), 0, 1);
    const track = h(
      "div",
      { class: "track", tabindex: 0, "aria-label": `${name}: ${pct(frac)} of sapi’s use in this window` },
      h("div", { class: "bar", style: `width:${((frac / mx) * 78).toFixed(1)}%;background:${color}` }),
      h("span", { class: "v" }, pct(frac)),
    );
    withTip(track, () =>
      h(
        "div",
        null,
        h("div", { class: "tt" }, `${str(card.name)} · this 5-hour window`),
        tipRow(color, pct(frac), name),
        tipRow(null, compact(s.tokens), "tokens"),
        tipRow(null, fmtInt(s.requests), "requests"),
      ),
    );
    return h("div", { class: "share-row" }, h("span", { class: "nm" }, clientCell(s.clientId)), track);
  });
}

function health(card: LimitCard): HTMLElement {
  if (isPaused(str(card.provider), card.paused === true))
    return h("span", { class: "health" }, statusIcon("warning"), "Paused with the kill switch");
  if (!card.ready) return h("span", { class: "health" }, statusIcon("serious"), str(card.health) || "Not ready");
  return h("span", { class: "health" }, statusIcon("good"), str(card.health) || "Ready");
}

/** One limit card. Its sparkline box is filled by drawSpark once it's on the page. */
export function limitCard(card: LimitCard): { el: HTMLElement; spark: HTMLElement } {
  const spark = h("div", { class: "spark" });
  const windows = arr<LimitWindowView>(card.windows);
  const proj = card.projection;
  const projKind = proj?.status === "warning" ? "warning" : proj?.status === "good" ? "good" : "info";
  const el = h(
    "div",
    { class: "card" },
    h("div", { class: "lim-head" }, h("h3", null, str(card.name) || providerName(card.provider)), health(card)),
    windows.map((w) => windowRow(card, w)),
    card.note ? h("div", { class: "pnote" }, statusIcon("info"), h("span", null, str(card.note))) : null,
    windows.length && proj && str(proj.text)
      ? h("div", { class: "proj" }, statusIcon(projKind), h("span", null, str(proj.text)))
      : null,
    spark,
    h("div", { class: "share" }, h("h4", null, "This 5-hour window, by client"), shareRows(card)),
  );
  return { el, spark };
}

let drawn: Array<{ spark: HTMLElement; card: LimitCard }> = [];

function fillLimits(): void {
  fill("limits", (el) => {
    const ov = state.overview;
    if (!ov) return void put(el, h("div", { class: "card" }, empty("Loading…")));
    const cards = arr<LimitCard>(ov.limits);
    if (!cards.length) {
      drawn = [];
      return void put(
        el,
        h("div", { class: "card" }, empty("No subscription is set up yet. Run `sapi setup` in a terminal.")),
      );
    }
    const built = cards.map((card) => ({ card, ...limitCard(card) }));
    put(
      el,
      built.map((b) => b.el),
    );
    drawn = built.map(({ spark, card }) => ({ spark, card }));
    for (const d of drawn) drawSpark(d.spark, d.card);
  });
}

/* ---------- KPI tiles ---------- */

function fillKpis(): void {
  fill("kpis", (el) => {
    const ov = current();
    if (!ov) return void put(el, tile("Requests", "—", null, "loading…"));
    const k = ov.kpis;
    const p = k.prev ?? { requests: 0, errors: 0, successRate: null, tokens: 0, apiEquivUsd: 0, ttftP50Ms: null };
    const prevLabel = `vs ${RANGE_META[state.range].prev}`;
    const req = num(k.requests);
    const succ = numOrNull(k.successRate);
    const prevSucc = numOrNull(p.successRate);
    const tokens = num(k.inputTokens) + num(k.outputTokens);
    const byProv = k.ttftP50ByProvider && typeof k.ttftP50ByProvider === "object" ? k.ttftP50ByProvider : {};
    const ttftParts = Object.keys(byProv)
      .filter((id) => numOrNull(byProv[id]) !== null)
      .map((id) => `${providerName(id)} ${ms(byProv[id])}`);
    const cacheShare = numOrNull(k.cacheShare);
    const overhead = numOrNull(k.overheadAvgMs);
    put(
      el,
      tile("Requests", fmtInt(req), deltaEl(relDelta(req, p.requests), null), prevLabel),
      tile(
        "Success rate",
        req && succ !== null ? pct(succ, 1) : "—",
        succ !== null && prevSucc !== null ? deltaEl(succ - prevSucc, true, "pts") : null,
        `${fmtInt(k.errors)} error${num(k.errors) === 1 ? "" : "s"}`,
      ),
      tile(
        "Tokens in / out",
        [compact(k.inputTokens), h("small", null, ` / ${compact(k.outputTokens)}`)],
        deltaEl(relDelta(tokens, p.tokens), null),
        cacheShare !== null ? `${pct(cacheShare)} of input from cache` : "no cache reads",
      ),
      tile(
        "API-equivalent value",
        usd(k.apiEquivUsd),
        deltaEl(relDelta(k.apiEquivUsd, p.apiEquivUsd), null),
        "at pay-as-you-go prices",
      ),
      tile(
        "Time to first token",
        ms(k.ttftP50Ms),
        deltaEl(relDelta(k.ttftP50Ms, p.ttftP50Ms), false),
        state.provider === "all" && ttftParts.length > 1 ? `p50 · ${ttftParts.join(" · ")}` : "p50",
      ),
      tile(
        "CLI overhead",
        ms(overhead),
        null,
        overhead === null && state.provider === "chatgpt-sub" ? "Claude calls only" : "avg per Claude call",
      ),
    );
  });
}

/* ---------- requests by client ---------- */

function fillChart(): void {
  fill("chart-card", (el) => {
    const ov = current();
    const R = RANGE_META[state.range];
    const bt = bucketText(ov?.series?.size);
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Requests by client"),
      h("span", { class: "sub" }, `${R.label} · per ${bt.unit}`),
      h(
        "div",
        { class: "right" },
        h(
          "div",
          { class: "seg", role: "group", "aria-label": "View" },
          h(
            "button",
            {
              type: "button",
              "aria-pressed": String(!state.chartTable),
              onclick: () => {
                state.chartTable = false;
                fillChart();
              },
            },
            "Chart",
          ),
          h(
            "button",
            {
              type: "button",
              "aria-pressed": String(state.chartTable),
              onclick: () => {
                state.chartTable = true;
                fillChart();
              },
            },
            "Table",
          ),
        ),
      ),
    );
    if (!ov) return void put(el, head, empty("Loading…"));
    const all = orderClients([...state.directory.values()]);
    const legend = h(
      "div",
      { class: "legend" },
      all.map((c) =>
        h(
          "button",
          {
            type: "button",
            class: state.client !== "all" && state.client !== c.id ? "dim" : null,
            "aria-pressed": String(state.client === c.id),
            onclick: () => {
              state.client = state.client === c.id ? "all" : c.id;
              ctx.render();
            },
          },
          h("span", { class: "sw", style: `background:${clientColor(c)}` }),
          str(c.name) || c.id,
        ),
      ),
    );
    const cl = seriesClients(ov.series, state.client);
    const buckets = bucketsOf(ov.series);
    const total = buckets.reduce((s, b) => s + cl.reduce((t, c) => t + bucketValue(b, c.id), 0), 0);
    if (!state.directory.size)
      return void put(el, head, empty("No clients yet. Add one on the Clients tab to get a key."));
    if (!buckets.length || total === 0)
      return void put(
        el,
        head,
        legend,
        empty(`No requests in the ${R.label}${filtersActive() ? " for these filters" : ""}.`),
      );
    if (state.chartTable) return void put(el, head, legend, seriesTable(ov.series, cl));
    const box = h("div", { class: "chart" });
    put(el, head, legend, box);
    drawColumns(box, ov.series, cl, R.label);
  });
}

/* ---------- errors ---------- */

function fillErrors(): void {
  fill("err-card", (el) => {
    const ov = current();
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Errors by kind"),
      h("span", { class: "sub" }, RANGE_META[state.range].label),
    );
    if (!ov) return void put(el, head, empty("Loading…"));
    const errs = arr<OverviewResponse["errors"][number]>(ov.errors)
      .filter((e) => e && num(e.count) > 0)
      .sort((a, b) => num(b.count) - num(a.count));
    put(
      el,
      head,
      errs.length
        ? errs.map((e) => {
            const info = errorInfo(e.kind);
            const kind = str(e.kind, "unknown");
            const code = Math.round(num(e.http));
            return h(
              "div",
              { class: "err" },
              statusIcon(info?.severity ?? "info"),
              h("span", { class: "k" }, kind),
              h("span", { class: "c" }, fmtInt(e.count)),
              info
                ? h("div", { class: "m" }, `${info.label} · ${code} · ${info.message}`)
                : h("div", { class: "m" }, code ? String(code) : ""),
            );
          })
        : empty("No errors in this range."),
      h(
        "div",
        { class: "foot-note" },
        "Budget and window errors are refused in milliseconds. No CLI process is started.",
      ),
    );
  });
}

/* ---------- clients ---------- */

/** The Overview's clients table. Clicking a row filters the dashboard to that client. */
export function overviewClientsTable(list: ClientRow[]): HTMLElement {
  const pick = (c: ClientRow) => {
    state.client = state.client === c.id ? "all" : c.id;
    ctx.render();
  };
  const rows = orderClients(list).map((c) =>
    h(
      "tr",
      {
        class: ["click", state.client === c.id ? "sel" : "", c.disabled ? "off" : ""].filter(Boolean).join(" "),
        tabindex: 0,
        title: state.client === c.id ? "Show all clients" : "Filter the dashboard to this client",
        onclick: () => pick(c),
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            pick(c);
          }
        },
      },
      h("td", null, clientCell(c.id)),
      h("td", { class: "muted ellip" }, sdkLabel(c.sdk)),
      h("td", { class: "num" }, fmtInt(c.requests)),
      h("td", { class: "num" }, `${compact(c.inputTokens)} / ${compact(c.outputTokens)}`),
      h("td", { class: "num" }, numOrNull(c.claudeWindowShare) ? pct(c.claudeWindowShare) : "—"),
      h("td", { class: "num" }, fmtInt(c.errors)),
      h("td", { class: "num" }, ms(c.ttftP50Ms)),
      h("td", null, budgetCell(c)),
      h("td", { class: "muted" }, lastSeen(c)),
    ),
  );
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
          h("th", null, "Client"),
          h("th", null, "SDK seen"),
          h("th", { class: "num" }, "Requests"),
          h("th", { class: "num" }, "Tokens in / out"),
          h("th", { class: "num" }, "Claude 5h share"),
          h("th", { class: "num" }, "Errors"),
          h("th", { class: "num" }, "TTFT p50"),
          h("th", null, "Budget"),
          h("th", null, "Last seen"),
        ),
      ),
      h("tbody", null, rows),
    ),
  );
}

function fillClientsCard(): void {
  fill("clients-card", (el) => {
    const ov = current();
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Clients"),
      h("span", { class: "sub" }, `${RANGE_META[state.range].label} · click a row to filter`),
      h(
        "div",
        { class: "right" },
        h(
          "button",
          { type: "button", class: "linkbtn", onclick: () => ctx.go("clients") },
          "Manage keys and budgets →",
        ),
      ),
    );
    if (!ov) return void put(el, head, empty("Loading…"));
    const list = arr<ClientRow>(ov.clients).filter((c) => state.client === "all" || c.id === state.client);
    if (!list.length && !state.directory.size)
      return void put(
        el,
        head,
        empty(
          "No clients yet. ",
          h("button", { type: "button", class: "linkbtn", onclick: () => ctx.go("clients") }, "Add one"),
          " to get a key for your first app.",
        ),
      );
    if (!list.length) return void put(el, head, empty("Nothing matches these filters."));
    put(el, head, overviewClientsTable(list));
  });
}

/* ---------- live requests ---------- */

function fillLive(): void {
  fill("live-card", (el) => {
    const ov = current();
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Live requests"),
      h("span", { class: "sub" }, state.live ? "new calls appear as they finish" : "paused"),
      h(
        "div",
        { class: "right" },
        h("button", { type: "button", class: "linkbtn", onclick: () => ctx.go("requests") }, "Open the request log →"),
      ),
    );
    if (!ov) return void put(el, head, empty("Loading…"));
    const rows = arr<RequestRow>(ov.recent).slice(0, 8);
    if (!rows.length)
      return void put(
        el,
        head,
        empty(
          filtersActive()
            ? "Nothing matches these filters."
            : "No requests yet. Point an SDK at sapi and calls show up here.",
        ),
      );
    put(el, head, requestTable(rows, { full: false, onOpen: ctx.openDrawer }));
  });
}

/* ---------- the view ---------- */

export function fillOverview(): void {
  fillLimits();
  fillKpis();
  if (!state.chartHover) fillChart();
  fillErrors();
  fillClientsCard();
  fillLive();
}

/** Limit cards only (kill-switch changes). */
export const refillLimits = fillLimits;

export function renderOverview(v: HTMLElement): void {
  v.append(
    h(
      "div",
      { class: "section-label" },
      h("b", null, "Subscription limits"),
      "account-wide, so the filters below don’t change them",
    ),
    h("div", { class: "grid limits", id: "limits" }),
    filterRow(),
    h("div", { class: "grid kpis", id: "kpis" }),
    h(
      "div",
      { class: "grid main-row" },
      h("div", { class: "card", id: "chart-card" }),
      h("div", { class: "card", id: "err-card" }),
    ),
    h("div", { class: "card mt", id: "clients-card" }),
    h("div", { class: "card mt", id: "live-card" }),
  );
  fillOverview();
  void loadOverview();
}

/** Redraw the SVG charts when their boxes change width. */
export function redrawOverviewCharts(): void {
  for (const d of drawn) {
    if (d.spark.isConnected && Number(d.spark.dataset.w) !== Math.max(240, d.spark.clientWidth))
      drawSpark(d.spark, d.card);
  }
  const box = document.querySelector<HTMLElement>("#chart-card .chart");
  const ov = current();
  if (box && ov && !state.chartHover && Number(box.dataset.w) !== Math.max(280, box.clientWidth)) fillChart();
}
