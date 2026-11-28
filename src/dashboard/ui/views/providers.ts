/** Providers & security: provider cards and kill switches, posture, alerts, egress. */
import type {
  Alert,
  AlertsResponse,
  EgressRow,
  PostureCheck,
  ProviderInfo,
  ProvidersResponse,
  RecheckResponse,
  SwitchesResponse,
} from "../../types.ts";
import { api, seg } from "../api.ts";
import { busy, empty, errText, kv, statusIcon } from "../components.ts";
import { ctx } from "../ctx.ts";
import { h, type Kid, put } from "../dom.ts";
import { ago, fmtInt, when } from "../format.ts";
import { arr, isPaused, providerName, setServer, state, str } from "../state.ts";
import { fill, latest, loadFailed } from "./common.ts";

const LATER: ReadonlyArray<readonly [string, string, string]> = [
  ["Anthropic API", "0.2", "API key · daily spend cap required · native tools and parameters"],
  ["OpenAI API", "0.2", "API key · daily spend cap required · store: false set in code"],
  ["Google Gemini API", "0.2", "API key · daily spend cap required"],
  ["OpenRouter", "0.2", "API key · spend cap · many models behind one key"],
  ["Bedrock · Vertex · Azure", "0.3", "Short-lived cloud credentials · region required"],
  ["Ollama · vLLM · local servers", "0.3", "No key needed · private addresses only with your opt-in"],
];

/** Providers whose sign-out is a sapi command (Claude's sign-in lives in the claude CLI). */
const SIGN_OUT = new Map<string, string>([["chatgpt-sub", "Run: sapi logout chatgpt"]]);

/** When each provider was last re-checked from here. */
const checkedAt = new Map<string, number>();

/* ---------- writes ---------- */

async function setSwitch(scope: "global" | "provider", target: string, paused: boolean): Promise<void> {
  const res = await api<SwitchesResponse>("POST", "/api/switches", { scope, target, paused });
  if (res?.switches) state.switches = res.switches;
  fillProviders();
  void loadProviders();
}

/* ---------- builders ---------- */

function pausedHere(p: ProviderInfo): boolean {
  return isPaused(str(p.id), p.paused === true);
}

export function providerCard(p: ProviderInfo): HTMLElement {
  const id = str(p.id);
  const inUse = p.inUse !== false;
  const paused = pausedHere(p);
  const global = state.switches?.global === true;
  const err = errText();
  const sw = h(
    "button",
    {
      type: "button",
      class: "switch",
      role: "switch",
      "aria-checked": String(!paused),
      disabled: global || !inUse,
      title: global ? "Resume everything first" : null,
    },
    h("span", { class: "track" }),
    "Accepting requests",
  );
  sw.addEventListener("click", () => void busy(sw, err, () => setSwitch("provider", id, !paused)));
  const fresh = Date.now() - (checkedAt.get(id) ?? 0) < 60_000;
  const recheck = h("button", { type: "button", class: "linkbtn" }, fresh ? "Checked just now ✓" : "Re-check");
  recheck.addEventListener("click", () => {
    void busy(recheck, err, async () => {
      const res = await api<RecheckResponse>("POST", `/api/providers/${seg(id)}/recheck`, {});
      const list = arr<ProviderInfo>(state.providers?.providers);
      const i = list.findIndex((x) => x.id === id);
      if (res?.provider && i >= 0) list[i] = res.provider;
      checkedAt.set(id, Date.now());
      fillProviders();
    });
  });
  const signOut = SIGN_OUT.get(id);
  const signBtn = signOut ? h("button", { type: "button", class: "linkbtn" }, "Sign out") : null;
  signBtn?.addEventListener("click", () => {
    signBtn.textContent = signOut ?? "";
  });

  let badge: Kid;
  if (!inUse) badge = h("span", { class: "health" }, statusIcon("info"), "Not set up");
  else if (paused) badge = h("span", { class: "health" }, statusIcon("warning"), "Paused");
  else if (!p.ready) badge = h("span", { class: "health" }, statusIcon("serious"), str(p.health) || "Not ready");
  else badge = h("span", { class: "health" }, statusIcon("good"), str(p.health) || "Connected");

  const details = arr<unknown>(p.details)
    .filter((d): d is [unknown, unknown] => Array.isArray(d) && d.length >= 2)
    .map(([k, v]) => [str(k), str(v)] as const);
  const models = arr<{ alias?: unknown; model?: unknown }>(p.models)
    .filter((m) => m && typeof m === "object")
    .map((m) => `${str(m.alias)} → ${str(m.model)}`);
  if (models.length && !details.some(([k]) => k === "Models")) details.push(["Models", models.join(" · ")]);

  return h(
    "div",
    { class: inUse ? "card pcard" : "card pcard unused" },
    h("div", { class: "lim-head" }, h("h3", null, str(p.name) || providerName(id)), badge),
    details.length ? kv(details) : null,
    !inUse
      ? h(
          "div",
          { class: "pnote" },
          statusIcon("info"),
          h("span", null, "No model alias in [models] routes here, so sapi doesn't use it."),
        )
      : null,
    inUse && paused
      ? h(
          "div",
          { class: "pnote" },
          statusIcon("warning"),
          h("span", null, global ? "Everything is paused. " : "Paused. ", "New requests get 503 provider_paused."),
        )
      : null,
    h(
      "div",
      { class: "pactions" },
      inUse ? sw : null,
      inUse ? h("span", { class: "muted inflight" }, `${fmtInt(paused ? 0 : p.inFlight)} in flight`) : null,
      h("span", { class: "end" }, recheck, signBtn),
      err,
    ),
  );
}

export function postureRows(checks: PostureCheck[]): HTMLElement[] {
  return checks.map((c) =>
    h(
      "div",
      { class: "check-row" },
      statusIcon(c?.status),
      h("span", { class: "lbl" }, str(c?.label)),
      h("span", { class: "det" }, str(c?.detail)),
    ),
  );
}

export function alertRows(alerts: Alert[], dismiss: (a: Alert, btn: HTMLButtonElement) => void): HTMLElement[] {
  return alerts.map((a) => {
    const btn = h("button", { type: "button", class: "linkbtn" }, "Dismiss");
    btn.addEventListener("click", () => dismiss(a, btn));
    const n = Math.round(Number(a.count));
    return h(
      "div",
      { class: "alert-row" },
      statusIcon(a.severity),
      h(
        "div",
        null,
        h("b", null, str(a.title)),
        " · ",
        str(a.text),
        n > 1 ? h("span", { class: "flag times" }, `×${fmtInt(n)}`) : null,
      ),
      btn,
      h("span", { class: "at" }, `${when(a.at)} · ${ago(a.at)}`),
    );
  });
}

export function egressTable(rows: EgressRow[]): HTMLElement {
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
          h("th", null, "Host"),
          h("th", null, "Used by"),
          h("th", null, "Status"),
          h("th", { class: "num" }, "Allowed today"),
          h("th", { class: "num" }, "Blocked today"),
          h("th", null, "Last blocked"),
        ),
      ),
      h(
        "tbody",
        null,
        rows.map((e) =>
          h(
            "tr",
            null,
            h("td", { class: "mono" }, str(e.host)),
            h("td", { class: "muted" }, providerName(e.provider)),
            h(
              "td",
              null,
              e.allowed
                ? h("span", { class: "st" }, statusIcon("good"), "Allowed")
                : h("span", { class: "st" }, statusIcon("serious"), "Blocked · not on the allowlist"),
            ),
            h("td", { class: "num" }, fmtInt(e.allowedToday)),
            h("td", { class: "num" }, fmtInt(e.blockedToday)),
            h("td", { class: "muted" }, e.lastBlockedAt ? `${when(e.lastBlockedAt)} · ${ago(e.lastBlockedAt)}` : "—"),
          ),
        ),
      ),
    ),
  );
}

/* ---------- loading and filling ---------- */

const nextProviders = latest();
const nextAlerts = latest();

export async function loadProviders(): Promise<void> {
  const isCurrent = nextProviders();
  try {
    const res = await api<ProvidersResponse>("GET", "/api/providers");
    if (!isCurrent()) return;
    state.providers = res;
    setServer(res.server);
    if (res.switches && typeof res.switches === "object") state.switches = res.switches;
    ctx.headerChanged();
    fillProviders();
  } catch (e) {
    if (isCurrent() && !state.providers) loadFailed("prov-cards", e);
  }
}

export async function loadAlerts(): Promise<void> {
  const isCurrent = nextAlerts();
  try {
    const res = await api<AlertsResponse>("GET", "/api/alerts");
    if (!isCurrent()) return;
    state.alerts = arr<Alert>(res.alerts);
    state.alertCount = state.alerts.length;
    ctx.headerChanged();
    fillAlerts();
  } catch (e) {
    if (isCurrent() && !state.alerts) loadFailed("alerts-card", e);
  }
}

function fillPauseAll(): void {
  fill("pause-all", (el) => {
    const global = state.switches?.global === true;
    const err = errText();
    const btn = h(
      "button",
      { type: "button", class: global ? "btn primary" : "btn" },
      global ? "Resume everything" : "Pause everything",
    );
    btn.addEventListener("click", () => void busy(btn, err, () => setSwitch("global", "*", !global)));
    put(el, err, btn);
  });
}

export function fillProviders(): void {
  fillPauseAll();
  const res = state.providers;
  fill("prov-cards", (el) => {
    if (!res) return void put(el, h("div", { class: "card" }, empty("Loading…")));
    const list = arr<ProviderInfo>(res.providers);
    if (!list.length) return void put(el, h("div", { class: "card" }, empty("No providers are configured.")));
    put(
      el,
      list.map((p) => providerCard(p)),
    );
  });
  fill("posture-card", (el) => {
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Security posture"),
      h("span", { class: "sub" }, "the same checks as sapi doctor, kept live"),
    );
    if (!res) return void put(el, head, empty("Loading…"));
    const checks = arr<PostureCheck>(res.posture);
    put(el, head, checks.length ? postureRows(checks) : empty("No checks reported."));
  });
  fill("egress-card", (el) => {
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Egress allowlist"),
      h(
        "span",
        { class: "sub" },
        "every outbound connection goes through sapi’s proxy · hosts come from provider manifests",
      ),
    );
    const foot = h(
      "div",
      { class: "foot-note" },
      "Private, link-local and cloud-metadata addresses are always refused, even if a hostname resolves to one.",
    );
    if (!res) return void put(el, head, empty("Loading…"));
    const rows = arr<EgressRow>(res.egress);
    put(el, head, rows.length ? egressTable(rows) : empty("No outbound connections yet today."), foot);
  });
}

function fillAlerts(): void {
  fill("alerts-card", (el) => {
    const alerts = state.alerts;
    const err = errText();
    const dismiss = (body: { ids: string[] } | { all: true }, btn: HTMLButtonElement) =>
      void busy(btn, err, async () => {
        await api<AlertsResponse | undefined>("POST", "/api/alerts/dismiss", body);
        await loadAlerts();
      });
    const allBtn = h("button", { type: "button", class: "linkbtn" }, "Dismiss all");
    allBtn.addEventListener("click", () => dismiss({ all: true }, allBtn));
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Alerts"),
      h("span", { class: "sub" }, "abnormal use, newest first"),
      alerts?.length ? h("div", { class: "right" }, err, allBtn) : h("div", { class: "right" }, err),
    );
    const foot = h(
      "div",
      { class: "foot-note" },
      "Alerts are shown here and counted in the header. Dismissed ones stay dismissed.",
    );
    if (!alerts) return void put(el, head, empty("Loading…"));
    const sorted = alerts.slice().sort((a, b) => Number(b.at) - Number(a.at));
    put(
      el,
      head,
      sorted.length
        ? alertRows(sorted, (a, btn) => dismiss({ ids: [str(a.id)] }, btn))
        : empty(
            "No alerts. They fire on request spikes, blocked egress, refused cross-site requests, new SDK fingerprints, budget halts and kill-switch use.",
          ),
      foot,
    );
  });
}

export function renderProviders(v: HTMLElement): void {
  v.append(
    h(
      "div",
      { class: "section-label" },
      h("b", null, "Providers"),
      "kill switches stop in-flight requests and refuse new ones",
      h("span", { class: "pause-all", id: "pause-all" }),
    ),
    h("div", { class: "grid pgrid", id: "prov-cards" }),
    h(
      "div",
      { class: "section-label gap" },
      h("b", null, "Coming later"),
      "direct providers plug into the same adapter interface",
    ),
    h(
      "div",
      { class: "grid later-grid" },
      LATER.map(([name, ver, desc]) =>
        h(
          "div",
          { class: "card later-card" },
          h("div", { class: "lh" }, h("h3", null, name), h("span", { class: "ver" }, ver)),
          h("p", null, desc),
          h(
            "button",
            { type: "button", class: "btn small", disabled: true, title: `Planned for ${ver}` },
            "Add provider",
          ),
        ),
      ),
    ),
    h(
      "div",
      { class: "grid main-row" },
      h("div", { class: "card", id: "posture-card" }),
      h("div", { class: "card", id: "alerts-card" }),
    ),
    h("div", { class: "card mt", id: "egress-card" }),
  );
  fillProviders();
  fillAlerts();
  void loadProviders();
  void loadAlerts();
}

/** A live `alerts` event: refresh the list if it's on screen. */
export function alertsEvent(): void {
  if (state.tab === "providers") void loadAlerts();
}
