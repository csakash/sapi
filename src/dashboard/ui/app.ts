/**
 * The dashboard's entry point: sign-in, the header and tabs, the drawer and modal, the live feed
 * and the 30-second fallback refresh. The views live in ./views/.
 */
import type { RequestResponse, RequestRow, SwitchState } from "../types.ts";
import { api, hasSession, onUnauthorized, parseCode, seg, signIn, signOut } from "./api.ts";
import { hideTip } from "./components.ts";
import { ctx } from "./ctx.ts";
import { byId, h, type Kid, put } from "./dom.ts";
import { num, uptime } from "./format.ts";
import { LiveStream } from "./live.ts";
import { isTab, state, str, TABS, type Tab } from "./state.ts";
import { fillKeys, loadClients, renderClients } from "./views/clients.ts";
import { loadDirectory } from "./views/common.ts";
import { drawerContent } from "./views/drawer.ts";
import {
  addLiveToOverview,
  loadOverview,
  redrawOverviewCharts,
  refillLimits,
  renderOverview,
  scheduleOverviewRefresh,
} from "./views/overview.ts";
import { alertsEvent, fillProviders, loadAlerts, loadProviders, renderProviders } from "./views/providers.ts";
import { addLiveToLog, fillReqLog, loadRequests, markFresh, renderRequests } from "./views/requests.ts";
import { signInScreen } from "./views/signin.ts";

const VIEWS: Record<Tab, (v: HTMLElement) => void> = {
  overview: renderOverview,
  requests: renderRequests,
  clients: renderClients,
  providers: renderProviders,
};

/** Each section opens with its name and one plain sentence. */
const TITLES: Record<Tab, readonly [string, string]> = {
  overview: ["Overview", "How your subscriptions and apps are doing."],
  requests: ["Requests", "Every call your apps made through sapi. Prompts and replies are never stored."],
  clients: ["Clients", "Your apps, their keys and their budgets."],
  providers: ["Providers & security", "Your subscriptions, kill switches, safety checks and alerts."],
};

const REFRESH_MS = 30_000;

let signedIn = false;
let lastFocus: HTMLElement | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;

const tabButtons = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(".tabs [data-tab]")];
const modalOpen = (): boolean => !byId("modal").hidden;

/* ---------- header ---------- */

function headerChanged(): void {
  const srv = byId("srv");
  const s = state.server;
  if (s && signedIn) {
    let host = str(s.url);
    try {
      host = new URL(host).host;
    } catch {
      // keep the text as sent
    }
    const up = num(s.now) - num(s.startedAt) + (Date.now() - state.serverSeenAt);
    put(byId("srv-text"), h("span", null, `Running · up ${uptime(up)}`), h("small", { class: "mono" }, host));
    srv.hidden = false;
  }
  const pill = byId("alerts-pill");
  const n = state.alertCount;
  if (n === null || !signedIn) {
    pill.hidden = true;
  } else {
    pill.hidden = false;
    pill.textContent = n ? `${n} alert${n === 1 ? "" : "s"}` : "No alerts";
    pill.classList.toggle("has", n > 0);
  }
}

function setChrome(on: boolean): void {
  byId("tabs").hidden = !on;
  byId("signout").hidden = !on;
  if (!on) {
    byId("srv").hidden = true;
    byId("alerts-pill").hidden = true;
  }
}

/* ---------- views ---------- */

function render(): void {
  if (!signedIn) return;
  for (const b of tabButtons()) {
    const on = b.dataset.tab === state.tab;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  headerChanged();
  hideTip();
  state.chartHover = false;
  const v = byId("view");
  const [title, sub] = TITLES[state.tab];
  v.replaceChildren(h("h2", { class: "page-title" }, title), h("p", { class: "page-sub" }, sub));
  VIEWS[state.tab](v);
}

function go(tab: Tab): void {
  state.tab = tab;
  state.editing = null;
  try {
    history.replaceState(null, "", `#${tab}`);
  } catch {
    // history can be locked down; the tab still changes
  }
  render();
  window.scrollTo(0, 0);
}

function refreshCurrent(): void {
  if (!signedIn) return;
  if (state.tab === "overview") void loadOverview();
  else if (state.tab === "requests") void loadRequests();
  else if (state.tab === "clients") {
    if (!state.editing && !modalOpen()) void loadClients();
  } else {
    void loadProviders();
    void loadAlerts();
  }
}

/* ---------- drawer and modal ---------- */

function remember(): void {
  const a = document.activeElement;
  if (a instanceof HTMLElement && a !== document.body) lastFocus = a;
}

function closeAll(): void {
  const drawer = byId("drawer");
  const modal = byId("modal");
  const wasOpen = !drawer.hidden || !modal.hidden;
  drawer.hidden = true;
  modal.hidden = true;
  byId("overlay").hidden = true;
  // Drop the content too: a modal may hold a one-time key.
  put(modal);
  put(drawer);
  state.drawerId = null;
  if (wasOpen && lastFocus?.isConnected) lastFocus.focus();
  lastFocus = null;
}

function openDrawer(r: RequestRow): void {
  const id = str(r.id);
  if (!id) return;
  hideTip();
  if (byId("drawer").hidden && byId("modal").hidden) remember();
  state.drawerId = id;
  const drawer = byId("drawer");
  put(drawer, drawerContent(r, closeAll));
  byId("modal").hidden = true;
  drawer.hidden = false;
  byId("overlay").hidden = false;
  drawer.scrollTop = 0;
  drawer.focus();
  // The stored row is the latest version; fetch it in case this one came from an older list.
  void api<RequestResponse>("GET", `/api/requests/${seg(id)}`)
    .then((res) => {
      if (res?.row && state.drawerId === id && !drawer.hidden) put(drawer, drawerContent(res.row, closeAll));
    })
    .catch(() => {});
}

function openModal(label: string, kids: Kid[], focus?: HTMLElement): void {
  hideTip();
  if (byId("drawer").hidden && byId("modal").hidden) remember();
  const modal = byId("modal");
  modal.setAttribute("aria-label", label);
  put(modal, kids);
  byId("drawer").hidden = true;
  modal.hidden = false;
  byId("overlay").hidden = false;
  (focus ?? modal).focus();
}

/* ---------- live feed ---------- */

let clientsTimer: ReturnType<typeof setTimeout> | null = null;
let directoryTimer: ReturnType<typeof setTimeout> | null = null;

function soon(timer: ReturnType<typeof setTimeout> | null, fn: () => void): ReturnType<typeof setTimeout> {
  return timer ?? setTimeout(fn, 2000);
}

function onLiveRequest(r: RequestRow): void {
  if (!r || typeof r !== "object" || typeof r.id !== "string") return;
  markFresh(r.id);
  if (typeof r.clientId === "string" && !state.directory.has(r.clientId) && state.tab === "requests") {
    directoryTimer = soon(directoryTimer, () => {
      directoryTimer = null;
      void loadDirectory()
        .then(fillReqLog)
        .catch(() => {});
    });
  }
  if (state.tab === "overview") {
    addLiveToOverview(r);
    scheduleOverviewRefresh();
  } else if (state.tab === "requests") {
    addLiveToLog(r);
  } else if (state.tab === "clients") {
    clientsTimer = soon(clientsTimer, () => {
      clientsTimer = null;
      if (state.tab === "clients" && !state.editing && !modalOpen()) void loadClients();
    });
  }
}

function onLiveEvent(event: string, data: unknown): void {
  if (!signedIn) return;
  if (event === "request") onLiveRequest(data as RequestRow);
  else if (event === "switches") {
    if (!data || typeof data !== "object") return;
    state.switches = data as SwitchState;
    if (state.tab === "overview") refillLimits();
    else if (state.tab === "providers") fillProviders();
    else if (state.tab === "clients" && !state.editing) fillKeys();
  } else if (event === "alerts") {
    const n = num((data as { count?: unknown } | null)?.count, Number.NaN);
    if (!Number.isFinite(n) || n < 0) return;
    state.alertCount = Math.round(n);
    headerChanged();
    alertsEvent();
  }
}

const live = new LiveStream({
  onEvent: onLiveEvent,
  onUnauthorized: () => {
    if (signedIn) showSignIn("Your session ended. Run `sapi dashboard` for a new link.");
  },
  onState: (connected) => {
    const srv = byId("srv");
    srv.classList.toggle("down", !connected);
    srv.title = connected ? "" : "The live feed dropped. Reconnecting…";
  },
});

function syncLive(): void {
  if (signedIn && state.live && !document.hidden) live.start();
  else {
    live.stop();
    byId("srv").classList.remove("down");
    byId("srv").title = "";
  }
}

/* ---------- sign-in ---------- */

function resetData(): void {
  state.overview = null;
  state.reqLog = null;
  state.clients = null;
  state.providers = null;
  state.alerts = null;
  state.alertCount = null;
  state.switches = null;
  state.server = null;
  state.directory.clear();
  state.editing = null;
}

function showSignIn(message?: string): void {
  signedIn = false;
  live.stop();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  closeAll();
  resetData();
  setChrome(false);
  const screen = signInScreen(async (code) => {
    await signIn(code);
    startApp();
  }, message);
  put(byId("view"), screen);
  screen.querySelector("input")?.focus();
}

function startApp(): void {
  signedIn = true;
  setChrome(true);
  render();
  syncLive();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    headerChanged();
    if (state.live && !document.hidden) refreshCurrent();
  }, REFRESH_MS);
  if (state.tab !== "overview" && state.tab !== "providers") void loadAlerts();
}

/* ---------- boot ---------- */

function wire(): void {
  for (const b of tabButtons()) {
    b.addEventListener("click", () => {
      const t = b.dataset.tab;
      if (isTab(t)) go(t);
    });
  }
  byId("tabs").addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const i = TABS.indexOf(state.tab);
    const next = TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length]!;
    go(next);
    tabButtons()
      .find((b) => b.dataset.tab === next)
      ?.focus();
  });
  byId("alerts-pill").addEventListener("click", () => go("providers"));
  byId("signout").addEventListener("click", () => {
    void signOut().then(() => showSignIn());
  });
  byId("overlay").addEventListener("click", closeAll);
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") closeAll();
  });
  document.addEventListener("visibilitychange", () => {
    if (!signedIn) return;
    syncLive();
    if (!document.hidden && state.live) refreshCurrent();
  });
  let rz: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(rz);
    rz = setTimeout(() => {
      if (signedIn && state.tab === "overview") redrawOverviewCharts();
    }, 100);
  };
  if ("ResizeObserver" in window) new ResizeObserver(schedule).observe(byId("view"));
  window.addEventListener("resize", schedule);
}

/**
 * Sign in with a `#code=…` in the address bar, if there is one. The code is taken out of the
 * address bar and history first. "none" when there's no code; on failure the sign-in screen shows.
 */
async function signInFromHash(): Promise<"none" | "ok" | "failed"> {
  const hash = location.hash;
  if (!/[#&]code=/.test(hash)) return "none";
  try {
    history.replaceState(null, "", location.pathname + location.search);
  } catch {
    // can't rewrite history: the code is single-use anyway
  }
  const code = parseCode(hash);
  if (!code) {
    showSignIn("That sign-in link isn't complete. Copy the whole link that `sapi dashboard` prints.");
    return "failed";
  }
  try {
    await signIn(code);
    return "ok";
  } catch (e) {
    showSignIn(e instanceof Error ? e.message : "Sign-in failed. Run `sapi dashboard` again.");
    return "failed";
  }
}

async function boot(): Promise<void> {
  ctx.render = render;
  ctx.go = go;
  ctx.openDrawer = openDrawer;
  ctx.openModal = openModal;
  ctx.closeAll = closeAll;
  ctx.headerChanged = headerChanged;
  ctx.liveChanged = syncLive;
  onUnauthorized(() => {
    if (signedIn) showSignIn("Your session ended. Run `sapi dashboard` for a new link.");
  });
  wire();
  // A new link pasted into this tab changes only the hash, so the page doesn't reload.
  window.addEventListener("hashchange", () => {
    void signInFromHash().then((r) => {
      if (r !== "ok") return;
      live.stop();
      startApp();
    });
  });

  const tab = location.hash.slice(1);
  const r = await signInFromHash();
  if (r === "failed") return;
  if (r === "none" && isTab(tab)) state.tab = tab;
  if (!hasSession()) return showSignIn();
  startApp();
}

void boot();
