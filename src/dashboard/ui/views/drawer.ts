/** The request drawer: timeline, error help, route, usage, ignored params and fingerprint. */
import type { RequestRow } from "../../types.ts";
import { kv, statusCell } from "../components.ts";
import { h, type Kid } from "../dom.ts";
import { errorInfo, FAST_REJECT } from "../errors.ts";
import { clamp, fmtInt, hms, ms, num, numOrNull, usd } from "../format.ts";
import { arr, clientOf, providerName, str } from "../state.ts";

export type Part = readonly [string, number];

/** Timeline segments from queueMs, ttftMs, totalMs and overheadMs. Empty when nothing was timed. */
export function timelineParts(r: RequestRow): Part[] {
  const total = numOrNull(r.totalMs);
  if (total === null || total < 0) return [];
  const q = numOrNull(r.queueMs);
  const ttft = numOrNull(r.ttftMs);
  const over = numOrNull(r.overheadMs);
  const pos = (v: number) => Math.max(0, v);
  const claude = r.provider === "claude-sub";
  if (r.status !== "ok" && ttft === null && (r.status === "rejected" || FAST_REJECT.has(str(r.errorKind))))
    return [["Rejected before queueing", total]];
  const queue = q === null ? 0 : clamp(q, 0, total);
  const parts: Part[] = [];
  if (q !== null) parts.push(["Queued", queue]);
  if (ttft === null) {
    const label = r.status === "aborted" ? "Stopped after" : r.status === "ok" ? "Running" : "Failed after";
    parts.push([label, pos(total - queue)]);
    return parts;
  }
  const first = clamp(ttft, queue, total);
  const toFirst = first - queue;
  const model = claude ? "Model → first token" : "Upstream → first token";
  if (over !== null && over > 0 && over <= toFirst)
    parts.push([claude ? "CLI overhead" : "sapi overhead", over], [model, toFirst - over]);
  else parts.push([model, toFirst]);
  const tail =
    r.status === "ok" ? "Streaming" : r.status === "aborted" ? "Streaming, then stopped" : "Streaming, then failed";
  parts.push([tail, pos(total - first)]);
  return parts;
}

const ENTRY = new Map<string, string>([
  ["chat", "/v1/chat/completions"],
  ["responses", "/v1/responses"],
  ["messages", "/v1/messages"],
  ["models", "/v1/models"],
]);
const ROUTE = new Map<string, string>([
  ["claude-sub", "Claude · claude -p (stream-json)"],
  ["chatgpt-sub", "ChatGPT · Responses API"],
]);

const dash = (v: unknown): string => str(v) || "—";

function timeline(r: RequestRow): Kid[] {
  const parts = timelineParts(r);
  if (!parts.length) return [h("h4", null, "Timeline"), h("div", { class: "muted" }, "No timing recorded.")];
  const total = parts.reduce((s, p) => s + p[1], 0) || 1;
  const barW = Math.min(440, num(globalThis.innerWidth, 480) - 40);
  const shade = (i: number) => Math.min(4, i + 1);
  const bar = h(
    "div",
    { class: "segbar", role: "img", "aria-label": parts.map((p) => `${p[0]} ${ms(p[1])}`).join(", ") },
    parts.map((p, i) => {
      const frac = p[1] / total;
      const label = ms(p[1]);
      const fits = frac * barW >= label.length * 6.4 + 14;
      const k = shade(i);
      return h(
        "div",
        {
          style: `flex:${Math.max(frac, 0.006).toFixed(4)} 1 0;background:var(--o${k});color:var(--o${k}-ink)`,
          title: `${p[0]}: ${label}`,
        },
        fits ? label : null,
      );
    }),
  );
  const legend = h(
    "div",
    { class: "seglegend" },
    parts.map((p, i) => [
      h("span", { class: "sw", style: `background:var(--o${shade(i)})` }),
      h("span", null, p[0]),
      h("span", { class: "num" }, ms(p[1])),
    ]),
  );
  return [h("h4", null, `Timeline · ${ms(r.totalMs)}`), bar, legend];
}

function errorSection(r: RequestRow): Kid {
  if (r.status === "ok" && !r.errorKind) return null;
  const info = errorInfo(r.errorKind);
  const code = Math.round(num(r.httpStatus));
  return h(
    "div",
    null,
    h("h4", null, "Error"),
    kv([
      ["Kind", str(r.errorKind) || str(r.status, "error")],
      ["HTTP", code ? String(code) : "—"],
      info ? ["What happened", info.message] : null,
    ]),
    info ? h("div", { class: "hint" }, `Fix: ${info.fix}`) : null,
  );
}

const tokens = (v: unknown) => (numOrNull(v) ? fmtInt(v) : "—");

/** The drawer's content for one request. */
export function drawerContent(r: RequestRow, onClose: () => void): Kid[] {
  const c = clientOf(r.clientId);
  const clientName = (c && str(c.name)) || dash(r.clientId);
  const stream = r.stream === true ? "streamed" : r.stream === false ? "not streamed" : null;
  const sub = [hms(num(r.at)), clientName, dash(r.door), stream].filter(Boolean).join(" · ");
  const door = str(r.door);
  const provider = str(r.provider);
  const ignored = arr<unknown>(r.ignoredParams)
    .map((p) => str(p))
    .filter(Boolean);
  const claude = provider === "claude-sub";
  return [
    h(
      "div",
      { class: "dh" },
      h("h2", null, dash(r.id)),
      h("button", { type: "button", class: "x", "aria-label": "Close", onclick: onClose }, "×"),
    ),
    h("div", { class: "muted dsub" }, sub),
    h("div", { class: "dstatus" }, statusCell(r)),
    timeline(r),
    errorSection(r),
    h("h4", null, "Model and route"),
    kv([
      ["Model requested", dash(r.modelAlias)],
      ["Model used", dash(r.modelId)],
      ["Route", ROUTE.get(provider) ?? providerName(provider)],
      ["Entry point", ENTRY.get(door) ?? dash(door)],
    ]),
    h("h4", null, "Usage"),
    kv([
      ["Tokens in / out", numOrNull(r.inputTokens) ? `${fmtInt(r.inputTokens)} / ${fmtInt(r.outputTokens)}` : "—"],
      ["Cache read", tokens(r.cacheReadTokens)],
      ["Cache write", tokens(r.cacheWriteTokens)],
      ["API-equivalent value", numOrNull(r.apiEquivUsd) ? usd(r.apiEquivUsd) : "—"],
      numOrNull(r.overheadMs) !== null ? [claude ? "CLI overhead" : "sapi overhead", ms(r.overheadMs)] : null,
    ]),
    h("h4", null, "Ignored parameters"),
    ignored.length
      ? h(
          "div",
          null,
          h(
            "div",
            { class: "flags" },
            ignored.map((p) => h("span", { class: "flag mono" }, p)),
          ),
          h(
            "div",
            { class: "foot-note" },
            "Accepted but not applied, and sent back in the x-sapi-ignored-params header.",
          ),
        )
      : h("div", { class: "muted" }, "None"),
    h("h4", null, "Client fingerprint"),
    kv([
      ["Client", clientName],
      ["Key", c && str(c.keyPrefix) ? `${str(c.keyPrefix)}…` : "—"],
      ["SDK language", dash(r.sdkLang)],
      ["SDK version", dash(r.sdkVersion)],
      ["User agent", dash(r.userAgent)],
    ]),
    h("div", { class: "foot-note end" }, "The prompt and reply are not stored."),
  ];
}
