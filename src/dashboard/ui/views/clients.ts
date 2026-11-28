/** The Clients tab: keys, budgets, add / rotate / disable, and the one-time key modal. */
import type { Budget, ClientResponse, ClientRow, ClientsResponse, KeyResponse, SdkSeen } from "../../types.ts";
import { api, query, seg } from "../api.ts";
import { busy, clientCell, empty, errText, filterRow, miniMeter, statusIcon } from "../components.ts";
import { ctx } from "../ctx.ts";
import { h, type Kid, put } from "../dom.ts";
import { ago, compact, fmtInt, md, num, numOrNull } from "../format.ts";
import { arr, orderClients, rememberClients, setServer, state, str } from "../state.ts";
import { fill, latest, loadFailed, tz } from "./common.ts";

/** Same rules as src/auth.ts and src/config.ts. */
const CLIENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Keys are sk-sapi- plus base64url; anything shell-safe is shown, so a format change can't lose a key. */
const KEY_RE = /^[A-Za-z0-9_.~-]{8,256}$/;

/* ---------- cells shared with the Overview ---------- */

export function sdkLabel(sdk: SdkSeen | null | undefined): string {
  if (!sdk || typeof sdk !== "object") return "not seen yet";
  const lang = [str(sdk.lang), str(sdk.version)].filter(Boolean).join(" ");
  return lang || str(sdk.userAgent) || "not seen yet";
}

export function lastSeen(c: ClientRow): string {
  return numOrNull(c.lastSeenAt) === null ? "never" : ago(c.lastSeenAt);
}

export function budgetCell(c: ClientRow): HTMLElement {
  const b: Budget = c.budget && typeof c.budget === "object" ? c.budget : {};
  const rpd = numOrNull(b.requestsPerDay);
  const tpd = numOrNull(b.tokensPerDay);
  const rpm = numOrNull(b.rpm);
  const conc = numOrNull(b.maxConcurrency);
  const today = { requests: num(c.today?.requests), tokens: num(c.today?.tokens) };
  const extra = [rpm ? `${fmtInt(rpm)}/min` : null, conc ? `${fmtInt(conc)} at once` : null]
    .filter(Boolean)
    .join(" · ");
  const more = (lead: boolean) => (extra ? h("span", { class: "muted" }, lead ? ` · ${extra}` : extra) : null);
  if (rpd)
    return h(
      "span",
      null,
      miniMeter(today.requests / rpd),
      `${fmtInt(today.requests)} / ${fmtInt(rpd)} today`,
      more(true),
    );
  if (tpd)
    return h(
      "span",
      null,
      miniMeter(today.tokens / tpd),
      `${compact(today.tokens)} / ${compact(tpd)} tokens today`,
      more(true),
    );
  if (extra) return h("span", null, more(false));
  return h("span", { class: "muted" }, "No budget");
}

function expired(c: ClientRow): boolean {
  const e = numOrNull(c.expiresAt);
  return e !== null && e <= Date.now();
}

function statusOf(c: ClientRow): HTMLElement {
  if (c.disabled) return h("span", { class: "st muted" }, "Disabled");
  if (expired(c)) return h("span", { class: "st" }, statusIcon("warning"), "Expired");
  if (arr<string>(state.switches?.clients).includes(str(c.name)))
    return h(
      "span",
      { class: "st", title: "Paused with the kill switch. Run sapi resume --client to resume." },
      statusIcon("warning"),
      "Paused",
    );
  const e = numOrNull(c.expiresAt);
  return h(
    "span",
    { class: "st" },
    statusIcon("good"),
    "Active",
    e ? h("span", { class: "muted" }, ` · until ${md(e)}`) : null,
  );
}

/* ---------- writes ---------- */

function replaceClient(row: ClientRow | undefined): void {
  if (!row || typeof row.id !== "string") return;
  rememberClients([row]);
  const list = state.clients ?? [];
  const i = list.findIndex((c) => c.id === row.id);
  if (i >= 0) list[i] = row;
  else list.push(row);
  state.clients = list;
}

const clientPath = (c: ClientRow, action: string) => `/api/clients/${seg(str(c.name))}/${action}`;

type BudgetFields = {
  requestsPerDay: HTMLInputElement;
  tokensPerDay: HTMLInputElement;
  rpm: HTMLInputElement;
  maxConcurrency: HTMLInputElement;
};
const LIMITS: Record<keyof BudgetFields, { label: string; max: number }> = {
  requestsPerDay: { label: "Requests / day", max: 1e12 },
  tokensPerDay: { label: "Tokens / day", max: 1e15 },
  rpm: { label: "Requests / min", max: 10_000 },
  maxConcurrency: { label: "Max at once", max: 64 },
};

function budgetInputs(b: Budget): BudgetFields {
  const input = (k: keyof BudgetFields) =>
    h("input", {
      type: "number",
      min: 1,
      max: LIMITS[k].max,
      step: 1,
      inputmode: "numeric",
      placeholder: "none",
      value: numOrNull(b[k]) ?? "",
      "aria-label": LIMITS[k].label,
    });
  return {
    requestsPerDay: input("requestsPerDay"),
    tokensPerDay: input("tokensPerDay"),
    rpm: input("rpm"),
    maxConcurrency: input("maxConcurrency"),
  };
}

/** A budget from the inputs; empty fields are left out. Throws a message for a bad value. */
export function readBudget(f: Record<keyof BudgetFields, { value: string }>): Budget {
  const out: Budget = {};
  for (const k of Object.keys(LIMITS) as Array<keyof BudgetFields>) {
    const raw = f[k].value.trim();
    if (!raw) continue;
    const v = Number(raw);
    if (!Number.isInteger(v) || v < 1 || v > LIMITS[k].max)
      throw new Error(`${LIMITS[k].label}: a whole number from 1 to ${fmtInt(LIMITS[k].max)}, or empty for none.`);
    out[k] = v;
  }
  return out;
}

function budgetEditor(c: ClientRow): HTMLElement {
  const f = budgetInputs(c.budget ?? {});
  const err = errText();
  const save = h("button", { type: "button", class: "btn small primary" }, "Save");
  save.addEventListener("click", () => {
    let budget: Budget;
    try {
      budget = readBudget(f);
    } catch (e) {
      err.textContent = (e as Error).message;
      return;
    }
    void busy(save, err, async () => {
      const res = await api<ClientResponse>("PUT", clientPath(c, "budget"), { budget });
      replaceClient(res.client);
      state.editing = null;
      fillKeys();
    });
  });
  return h(
    "div",
    { class: "budget-edit" },
    (Object.keys(LIMITS) as Array<keyof BudgetFields>).map((k) => h("label", null, LIMITS[k].label, f[k])),
    save,
    h(
      "button",
      {
        type: "button",
        class: "btn small",
        onclick: () => {
          state.editing = null;
          fillKeys();
        },
      },
      "Cancel",
    ),
    err,
  );
}

function actions(c: ClientRow): HTMLElement {
  const err = errText();
  const toggle = h("button", { type: "button", class: "linkbtn" }, c.disabled ? "Enable" : "Disable");
  toggle.addEventListener("click", () => {
    void busy(toggle, err, async () => {
      const res = await api<ClientResponse>("POST", clientPath(c, c.disabled ? "enable" : "disable"), {});
      replaceClient(res.client);
      fillKeys();
    });
  });
  return h(
    "span",
    { class: "acts" },
    h(
      "button",
      {
        type: "button",
        class: "linkbtn",
        onclick: () => {
          state.editing = c.id;
          fillKeys();
        },
      },
      "Budget",
    ),
    h("button", { type: "button", class: "linkbtn", onclick: () => confirmRotate(c) }, "Rotate key"),
    toggle,
    err,
  );
}

/** The Clients tab's table. */
export function clientsTable(list: ClientRow[]): HTMLElement {
  const rows = orderClients(list).map((c) =>
    h(
      "tr",
      { class: c.disabled || expired(c) ? "off" : null },
      h("td", null, clientCell(c.id)),
      h("td", { class: "mono" }, `${str(c.keyPrefix)}…`),
      h("td", { class: "muted ellip" }, sdkLabel(c.sdk)),
      h("td", { class: "muted" }, numOrNull(c.createdAt) ? md(num(c.createdAt)) : "—"),
      h("td", { class: "muted" }, lastSeen(c)),
      h("td", { class: "num" }, fmtInt(c.requests)),
      h("td", null, state.editing === c.id ? budgetEditor(c) : budgetCell(c)),
      h("td", null, statusOf(c)),
      h("td", null, actions(c)),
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
          h("th", null, "Key"),
          h("th", null, "SDK seen"),
          h("th", null, "Created"),
          h("th", null, "Last seen"),
          h("th", { class: "num" }, `Requests (${state.range})`),
          h("th", null, "Budget"),
          h("th", null, "Status"),
          h("th", null, h("span", { class: "sr" }, "Actions")),
        ),
      ),
      h("tbody", null, rows),
    ),
  );
}

/* ---------- loading ---------- */

const nextLoad = latest();

export async function loadClients(): Promise<void> {
  const current = nextLoad();
  try {
    const res = await api<ClientsResponse>("GET", `/api/clients${query({ range: state.range, tz: tz() })}`);
    if (!current()) return;
    setServer(res.server);
    state.clients = arr<ClientRow>(res.clients);
    rememberClients(state.clients);
    ctx.headerChanged();
    if (!state.editing) fillKeys();
  } catch (e) {
    if (current() && !state.clients) loadFailed("keys-card", e);
  }
}

export function fillKeys(): void {
  fill("keys-card", (el) => {
    const all = state.clients;
    const list = all ? all.filter((c) => state.client === "all" || c.id === state.client) : null;
    const head = h(
      "div",
      { class: "card-head" },
      h("h3", null, "Clients and keys"),
      h(
        "span",
        { class: "sub" },
        "One key per app, so each one’s usage, budget and errors stay separate. Only a hash of each key is stored.",
      ),
      h(
        "div",
        { class: "right" },
        h("button", { type: "button", class: "btn primary", onclick: openAddClient }, "+ Add client"),
      ),
    );
    const foot = h(
      "div",
      { class: "foot-note" },
      "Disabled keys get 401 unauthorized. Rotating issues a new key and revokes the old one at once.",
    );
    if (!list) put(el, head, empty("Loading…"));
    else if (!all?.length) put(el, head, empty("No clients yet. Add one to get a key for your first app."), foot);
    else if (!list.length) put(el, head, empty("Nothing matches these filters."), foot);
    else put(el, head, clientsTable(list), foot);
  });
}

export function renderClients(v: HTMLElement): void {
  v.append(filterRow({ client: true, live: true }), h("div", { class: "card", id: "keys-card" }));
  fillKeys();
  void loadClients();
}

/* ---------- modals ---------- */

async function copy(text: string, btn: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Copied";
  } catch {
    btn.textContent = "Select and copy";
  }
  setTimeout(() => {
    btn.textContent = "Copy";
  }, 1600);
}

/** sapi's base URL for snippets: scheme and host:port only, from server info or this page. */
export function baseUrl(raw: unknown, fallback: string): string {
  try {
    const u = new URL(str(raw));
    if ((u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password)
      return `${u.protocol}//${u.host}`;
  } catch {
    // fall through
  }
  return fallback;
}

/** Connect snippets. The key, URL and alias are all checked first, so nothing odd lands in a shell line. */
export function snippets(key: string, base: string, model: string): Array<readonly [string, string]> {
  return [
    [
      "Python · OpenAI",
      `from openai import OpenAI\n\nclient = OpenAI(base_url="${base}/v1", api_key="${key}")\nr = client.chat.completions.create(\n    model="${model}",\n    messages=[{"role": "user", "content": "Hello"}],\n)\nprint(r.choices[0].message.content)`,
    ],
    [
      "Node · OpenAI",
      `import OpenAI from "openai";\n\nconst client = new OpenAI({ baseURL: "${base}/v1", apiKey: "${key}" });\nconst r = await client.chat.completions.create({\n  model: "${model}",\n  messages: [{ role: "user", content: "Hello" }],\n});`,
    ],
    [
      "Anthropic SDK",
      `import Anthropic from "@anthropic-ai/sdk";\n\n// No /v1 here: the SDK adds /v1/messages itself.\nconst client = new Anthropic({ baseURL: "${base}", apiKey: "${key}" });\nconst msg = await client.messages.create({\n  model: "${model}",\n  max_tokens: 1024,\n  messages: [{ role: "user", content: "Hello" }],\n});`,
    ],
    [
      "LangChain",
      `from langchain_openai import ChatOpenAI\n\nllm = ChatOpenAI(\n    base_url="${base}/v1",\n    api_key="${key}",\n    model="${model}",\n)`,
    ],
    [
      "curl",
      `curl ${base}/v1/chat/completions \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello"}]}'`,
    ],
    [
      "Env vars",
      `export OPENAI_BASE_URL=${base}/v1\nexport OPENAI_API_KEY=${key}\n\nexport ANTHROPIC_BASE_URL=${base}\nexport ANTHROPIC_API_KEY=${key}`,
    ],
  ];
}

function showKey(c: ClientRow, key: string, rotated: boolean): void {
  const name = str(c.name);
  if (!KEY_RE.test(key)) {
    ctx.openModal("Client key", [
      h("h2", null, "Key not shown"),
      h("p", null, "sapi sent a key the dashboard couldn't read. Rotate the key again, or use `sapi clients rotate`."),
      h(
        "div",
        { class: "actions" },
        h("button", { type: "button", class: "btn primary", onclick: ctx.closeAll }, "Close"),
      ),
    ]);
    return;
  }
  const base = baseUrl(state.server?.url, location.origin);
  const model = arr<unknown>(state.server?.models).find((m): m is string => typeof m === "string" && ALIAS_RE.test(m));
  const snips = snippets(key, base, model ?? "your-model-alias");
  let which = 0;
  const pre = h("pre", { class: "code" });
  const tabs = h("div", { class: "seg snip-tabs", role: "group", "aria-label": "Snippet" });
  const copySnip = h("button", { type: "button", class: "btn small" }, "Copy");
  copySnip.addEventListener("click", () => void copy(snips[which]![1], copySnip));
  const draw = () => {
    put(
      tabs,
      snips.map((s, i) =>
        h(
          "button",
          {
            type: "button",
            "aria-pressed": String(i === which),
            onclick: () => {
              which = i;
              draw();
            },
          },
          s[0],
        ),
      ),
    );
    pre.textContent = snips[which]![1];
  };
  draw();
  const copyKey = h("button", { type: "button", class: "btn small" }, "Copy");
  copyKey.addEventListener("click", () => void copy(key, copyKey));
  const done = h(
    "button",
    {
      type: "button",
      class: "btn primary",
      onclick: () => {
        ctx.closeAll();
        void loadClients();
      },
    },
    "Done",
  );
  ctx.openModal(
    "Client key",
    [
      h("h2", null, rotated ? `New key for ${name}` : `Key for ${name}`),
      h("div", { class: "keybox" }, h("code", null, key), copyKey),
      h(
        "div",
        { class: "warnline" },
        statusIcon("warning"),
        h(
          "span",
          null,
          rotated
            ? "Copy it now. The old key stopped working the moment this one was made, and sapi keeps only a hash, so it can’t show this key again."
            : "Copy it now. sapi keeps only a hash, so it can’t show this key again.",
        ),
      ),
      h("p", { class: "lead" }, "Connect any SDK by pointing it at sapi:"),
      tabs,
      pre,
      h("div", { class: "snip-copy" }, copySnip),
      h("div", { class: "actions" }, done),
    ],
    done,
  );
}

function confirmRotate(c: ClientRow): void {
  const err = errText();
  const go = h("button", { type: "button", class: "btn primary" }, "Rotate key");
  go.addEventListener("click", () => {
    void busy(go, err, async () => {
      const res = await api<KeyResponse>("POST", clientPath(c, "rotate"), {});
      replaceClient(res.client);
      showKey(res.client ?? c, str(res.key), true);
    });
  });
  ctx.openModal(
    "Rotate key",
    [
      h("h2", null, `Rotate the key for ${str(c.name)}?`),
      h("p", null, "The current key stops working at once. Update the app with the new key straight after."),
      h(
        "div",
        { class: "actions" },
        err,
        h("button", { type: "button", class: "btn", onclick: ctx.closeAll }, "Cancel"),
        go,
      ),
    ],
    go,
  );
}

function openAddClient(): void {
  const name = h("input", {
    type: "text",
    placeholder: "e.g. obsidian-plugin",
    autocomplete: "off",
    spellcheck: "false",
    maxlength: 48,
    "aria-label": "Client name",
  });
  const f = budgetInputs({});
  const nameErr = h("span", { class: "errtext", "aria-live": "polite" });
  const err = errText();
  const create = h("button", { type: "button", class: "btn primary" }, "Create key");
  const submit = () => {
    const n = name.value.trim().toLowerCase();
    nameErr.textContent = "";
    err.textContent = "";
    if (!CLIENT_NAME_RE.test(n)) {
      nameErr.textContent =
        "Use up to 48 lowercase letters, digits, dashes or underscores, starting with a letter or digit.";
      name.focus();
      return;
    }
    if (n.startsWith("sapi-")) {
      nameErr.textContent = "Names starting with sapi- are reserved for sapi itself.";
      name.focus();
      return;
    }
    let budget: Budget;
    try {
      budget = readBudget(f);
    } catch (e) {
      err.textContent = (e as Error).message;
      return;
    }
    const body: { name: string; budget?: Budget } = { name: n };
    if (Object.keys(budget).length) body.budget = budget;
    void busy(create, err, async () => {
      const res = await api<KeyResponse>("POST", "/api/clients", body);
      replaceClient(res.client);
      showKey(res.client, str(res.key), false);
    });
  };
  create.addEventListener("click", submit);
  name.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") submit();
  });
  const field = (label: string, input: HTMLInputElement, extra?: Kid) =>
    h("label", { class: "field" }, h("span", null, label), input, extra);
  ctx.openModal(
    "Add a client",
    [
      h("h2", null, "Add a client"),
      h("p", null, "Each app gets its own key, so its usage, budget and errors are tracked on their own."),
      field("Name", name, nameErr),
      h(
        "div",
        { class: "row2" },
        field("Requests per day (optional)", f.requestsPerDay),
        field("Tokens per day (optional)", f.tokensPerDay),
        field("Requests per minute (optional)", f.rpm),
        field("Max at once (optional)", f.maxConcurrency),
      ),
      h(
        "div",
        { class: "actions" },
        err,
        h("button", { type: "button", class: "btn", onclick: ctx.closeAll }, "Cancel"),
        create,
      ),
    ],
    name,
  );
}
