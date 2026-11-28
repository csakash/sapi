/** Request tables (the Overview's live card and the Requests tab) and the request log. */
import type { RequestRow, RequestsResponse } from "../../types.ts";
import { api, query } from "../api.ts";
import { busy, clientCell, empty, errText, filterRow, statusCell, statusSeg } from "../components.ts";
import { ctx } from "../ctx.ts";
import { h, put } from "../dom.ts";
import { compact, fmtInt, hms, ms, num, numOrNull, usd } from "../format.ts";
import { arr, filtersActive, matchesFilters, providerName, RANGE_META, state, str } from "../state.ts";
import { fill, latest, loadDirectory, loadFailed, tz } from "./common.ts";

export type TableOpts = { full: boolean; onOpen: (r: RequestRow) => void };

function flagsCell(r: RequestRow): HTMLElement {
  const ignored = arr<unknown>(r.ignoredParams)
    .map((p) => str(p))
    .filter(Boolean);
  if (!ignored.length) return h("span", { class: "muted" }, "—");
  return h(
    "span",
    { class: "flag", title: "Accepted but not applied. Open the request for the list." },
    ignored.length === 1 ? `ignored ${ignored[0]}` : `ignored ${ignored.length} params`,
  );
}

const count = (v: unknown) => (numOrNull(v) ? fmtInt(v) : "—");
const dash = (v: unknown) => str(v) || "—";

/** A table of request rows. Clicking (or Enter on) a row calls onOpen. */
export function requestTable(rows: RequestRow[], opts: TableOpts): HTMLElement {
  const head: Array<readonly [string, boolean]> = opts.full
    ? [
        ["Time", false],
        ["ID", false],
        ["Client", false],
        ["Entry", false],
        ["Model", false],
        ["Route", false],
        ["Status", false],
        ["In", true],
        ["Out", true],
        ["Cache read", true],
        ["Queue", true],
        ["TTFT", true],
        ["Total", true],
        ["Overhead", true],
        ["API-eq.", true],
        ["Flags", false],
      ]
    : [
        ["Time", false],
        ["Client", false],
        ["Model", false],
        ["Route", false],
        ["Status", false],
        ["Tokens in → out", true],
        ["TTFT", true],
        ["Total", true],
        ["Flags", false],
      ];
  const body = rows.map((r) => {
    const open = () => opts.onOpen(r);
    const cells = opts.full
      ? [
          h("td", { class: "muted" }, hms(num(r.at))),
          h("td", { class: "mono" }, dash(r.id)),
          h("td", null, clientCell(r.clientId)),
          h("td", { class: "muted" }, dash(r.door)),
          h("td", null, dash(r.modelAlias), r.modelId ? h("span", { class: "muted" }, ` → ${str(r.modelId)}`) : null),
          h("td", null, providerName(r.provider)),
          h("td", null, statusCell(r)),
          h("td", { class: "num" }, count(r.inputTokens)),
          h("td", { class: "num" }, count(r.outputTokens)),
          h("td", { class: "num" }, count(r.cacheReadTokens)),
          h("td", { class: "num" }, ms(r.queueMs)),
          h("td", { class: "num" }, ms(r.ttftMs)),
          h("td", { class: "num" }, ms(r.totalMs)),
          h("td", { class: "num" }, ms(r.overheadMs)),
          h("td", { class: "num" }, numOrNull(r.apiEquivUsd) ? usd(r.apiEquivUsd) : "—"),
          h("td", null, flagsCell(r)),
        ]
      : [
          h("td", { class: "muted" }, hms(num(r.at))),
          h("td", null, clientCell(r.clientId)),
          h("td", null, dash(r.modelAlias)),
          h("td", null, providerName(r.provider)),
          h("td", null, statusCell(r)),
          h(
            "td",
            { class: "num" },
            numOrNull(r.inputTokens) ? `${compact(r.inputTokens)} → ${compact(r.outputTokens)}` : "—",
          ),
          h("td", { class: "num" }, ms(r.ttftMs)),
          h("td", { class: "num" }, ms(r.totalMs)),
          h("td", null, flagsCell(r)),
        ];
    const cls = ["click", state.fresh.has(r.id) ? "new" : "", state.drawerId === r.id ? "sel" : ""];
    return h(
      "tr",
      {
        class: cls.filter(Boolean).join(" "),
        tabindex: 0,
        onclick: open,
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            open();
          }
        },
      },
      cells,
    );
  });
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
          head.map(([t, n]) => h("th", n ? { class: "num" } : null, t)),
        ),
      ),
      h("tbody", null, body),
    ),
  );
}

/** Mark a live row so it flashes once when drawn. */
export function markFresh(id: string): void {
  state.fresh.add(id);
  setTimeout(() => state.fresh.delete(id), 1800);
}

/* ---------- the Requests tab ---------- */

const PAGE = 100;
const nextLoad = latest();
let logKey = "";
let searchTimer: ReturnType<typeof setTimeout> | null = null;

function logQuery(before?: number | null): string {
  return query({
    range: state.range,
    client: state.client,
    provider: state.provider,
    status: state.reqStatus,
    q: state.reqSearch.trim() || null,
    tz: tz(),
    before: before ?? null,
    limit: PAGE,
  });
}

/** Fetch the newest page. A refresh with the same filters keeps rows already paged in. */
export async function loadRequests(): Promise<void> {
  const current = nextLoad();
  const key = logQuery();
  try {
    const res = await api<RequestsResponse>("GET", `/api/requests${key}`);
    if (!current()) return;
    const rows = arr<RequestRow>(res.rows);
    const prev = state.reqLog;
    if (prev && key === logKey && prev.rows.length > rows.length) {
      const top = num(prev.rows[0]?.seq);
      const seen = new Set(prev.rows.map((r) => r.id));
      prev.rows.unshift(...rows.filter((r) => num(r.seq) > top && !seen.has(r.id)));
      prev.total = num(res.total, prev.total);
    } else {
      state.reqLog = { rows, total: num(res.total), next: numOrNull(res.next) };
    }
    logKey = key;
    fillReqLog();
  } catch (e) {
    if (current() && !state.reqLog) loadFailed("req-card", e);
  }
}

async function loadMore(btn: HTMLButtonElement, err: HTMLElement): Promise<void> {
  const log = state.reqLog;
  if (!log || log.next === null) return;
  const ok = await busy(btn, err, async () => {
    const res = await api<RequestsResponse>("GET", `/api/requests${logQuery(log.next)}`);
    const seen = new Set(log.rows.map((r) => r.id));
    log.rows.push(...arr<RequestRow>(res.rows).filter((r) => !seen.has(r.id)));
    log.next = numOrNull(res.next);
    log.total = num(res.total, log.total);
  });
  if (ok) fillReqLog();
}

/** A live request: add it to the log if it matches what's shown. */
export function addLiveToLog(r: RequestRow): void {
  const log = state.reqLog;
  if (!log || logKey !== logQuery() || !matchesFilters(r, true)) return;
  if (log.rows.some((x) => x.id === r.id)) return;
  log.rows.unshift(r);
  log.total += 1;
  fillReqLog();
}

export function fillReqLog(): void {
  fill("req-card", (el) => {
    const log = state.reqLog && logKey === logQuery() ? state.reqLog : null;
    const sub = log
      ? `${fmtInt(log.total)} matching · ${fmtInt(log.rows.length)} shown · newest first · click a row for details · prompts and replies are not stored`
      : "prompts and replies are not stored";
    const head = h("div", { class: "card-head" }, h("h3", null, "Request log"), h("span", { class: "sub" }, sub));
    if (!log) return void put(el, head, empty("Loading…"));
    if (!log.rows.length) {
      const any = filtersActive() || state.reqStatus !== "all" || state.reqSearch.trim() !== "";
      return void put(
        el,
        head,
        empty(
          any
            ? "Nothing matches these filters."
            : `No requests yet in the ${RANGE_META[state.range].label}. Point an SDK at sapi and calls show up here.`,
        ),
      );
    }
    let more: HTMLElement | null = null;
    if (log.next !== null) {
      const err = errText();
      const btn = h("button", { type: "button", class: "btn" }, "Load more");
      btn.addEventListener("click", () => void loadMore(btn, err));
      more = h("div", { class: "more" }, btn, err);
    }
    put(el, head, requestTable(log.rows, { full: true, onOpen: ctx.openDrawer }), more);
  });
}

export function renderRequests(v: HTMLElement): void {
  const search = h("input", {
    class: "search",
    type: "search",
    placeholder: "Search id, client, model, error…",
    maxlength: 100,
    autocomplete: "off",
    "aria-label": "Search requests",
    value: state.reqSearch,
  });
  search.addEventListener("input", () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      state.reqSearch = search.value.slice(0, 100);
      fillReqLog();
      void loadRequests();
    }, 300);
  });
  v.append(
    filterRow(),
    h("div", { class: "filters tight" }, statusSeg(), search),
    h("div", { class: "card", id: "req-card" }),
  );
  fillReqLog();
  void loadRequests();
  if (!state.directory.size)
    void loadDirectory()
      .then(() => {
        document.getElementById("filters")?.replaceWith(filterRow());
        fillReqLog();
      })
      .catch(() => {});
}
