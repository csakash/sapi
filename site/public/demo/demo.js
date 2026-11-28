/* sapi dashboard demo: fake data only. Everything is built from text nodes. */
(() => {
'use strict';

/* ---------- DOM helpers (all data goes in as text nodes) ---------- */
const SVGNS = 'http://www.w3.org/2000/svg';
function add(el, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
}
// The native replaceChildren() would print arrays and null as text, so always go through add().
function put(el, ...kids) { el.replaceChildren(); add(el, kids); return el; }
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  add(el, kids);
  return el;
}
function sv(tag, attrs, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  add(el, kids);
  return el;
}

/* ---------- formatting ---------- */
const MIN = 6e4, HOUR = 36e5, DAY = 864e5;
const DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const pad = n => String(n).padStart(2, '0');
const hm = t => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const hms = t => hm(t) + ':' + pad(new Date(t).getSeconds());
const md = t => { const d = new Date(t); return MON[d.getMonth()] + ' ' + d.getDate(); };
const fmtInt = n => Math.round(n).toLocaleString('en-US');
const compact = n => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M'
  : n >= 1e4 ? Math.round(n / 1e3) + 'K'
  : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : String(Math.round(n));
const pct = (x, d = 0) => (x * 100).toFixed(d) + '%';
const ms = v => v == null ? '—' : v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + ' s' : Math.round(v) + ' ms';
const usd = v => '$' + (v >= 1000 ? fmtInt(v) : v >= 100 ? v.toFixed(0) : v.toFixed(2));
const dur = mins => { mins = Math.max(0, mins); const hh = Math.floor(mins / 60), mm = Math.round(mins % 60); return hh ? `${hh}h ${pad(mm)}m` : `${mm} min`; };
const ago = t => { const s = (Date.now() - t) / 1000; if (s < 60) return Math.max(1, Math.round(s)) + 's ago'; if (s < 3600) return Math.round(s / 60) + 'm ago'; if (s < 86400) return Math.round(s / 3600) + 'h ago'; return Math.round(s / 86400) + 'd ago'; };
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const when = t => sameDay(t, Date.now()) ? hm(t) : DOW[new Date(t).getDay()] + ' ' + hm(t);

/* ---------- deterministic randomness ---------- */
function rnd(a, b, c) {
  let t = (Math.imul(a + 1, 0x9E3779B1) ^ Math.imul(b + 7, 0x85EBCA77) ^ Math.imul(c + 13, 0xC2B2AE3D)) >>> 0;
  t = (t + 0x6D2B79F5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function pickW(arr, wf, r) {
  const tot = arr.reduce((s, x) => s + wf(x), 0);
  let x = r * tot;
  for (const a of arr) { x -= wf(a); if (x <= 0) return a; }
  return arr[arr.length - 1];
}

/* ---------- mock data ---------- */
const T0 = Date.now();
const CLIENTS = [
  { id: 'agent',   name: 'langchain-agent', sdk: 'langchain-openai · openai-python', color: 1, weight: 1.5,  claudeShare: .6,  tok: 1.6, prefix: 'sk-sapi-a91c', created: T0 - 15 * DAY, budget: { reqDay: null, tokDay: null }, active: true,
    headers: [['user-agent', 'langchain-openai · OpenAI/Python 1.x'], ['x-stainless-lang', 'python'], ['x-stainless-runtime', 'CPython 3.12']] },
  { id: 'scripts', name: 'scripts',         sdk: 'openai-python',                   color: 2, weight: 1.1,  claudeShare: .85, tok: .7,  prefix: 'sk-sapi-3f07', created: T0 - 22 * DAY, budget: { reqDay: 500, tokDay: null }, active: true,
    headers: [['user-agent', 'OpenAI/Python 1.x'], ['x-stainless-lang', 'python'], ['x-stainless-runtime', 'CPython 3.13']] },
  { id: 'cursor',  name: 'cursor',          sdk: 'OpenAI-compatible · Cursor',      color: 3, weight: .8,   claudeShare: 1,   tok: 2.2, prefix: 'sk-sapi-c2d4', created: T0 - 9 * DAY,  budget: { reqDay: null, tokDay: null }, active: true,
    headers: [['user-agent', 'Cursor (custom OpenAI base URL)']] },
  { id: 'n8n',     name: 'n8n-workflows',   sdk: 'openai-node',                     color: 4, weight: .9,   claudeShare: .3,  tok: .9,  prefix: 'sk-sapi-77be', created: T0 - 6 * DAY,  budget: { reqDay: null, tokDay: 2000000 }, active: true,
    headers: [['user-agent', 'OpenAI/JS 5.x'], ['x-stainless-lang', 'js'], ['x-stainless-runtime', 'node 22']] },
  { id: 'notes',   name: 'notes-app',       sdk: '@anthropic-ai/sdk · node',        color: 5, weight: .35,  claudeShare: .9,  tok: .5,  prefix: 'sk-sapi-e05a', created: T0 - 2 * DAY,  budget: { reqDay: null, tokDay: null }, active: true,
    headers: [['user-agent', 'Anthropic/JS 0.x'], ['x-stainless-lang', 'js'], ['x-stainless-runtime', 'node 22']] },
];
const byId = id => CLIENTS.find(c => c.id === id);
const ccol = c => `var(--s${c.color})`;

const TOK = { claude: { inp: 3400, out: 620 }, chatgpt: { inp: 2100, out: 480 } };
const PRICE = { claude: { inp: 3, out: 15 }, chatgpt: { inp: 1.25, out: 10 } }; // mock USD per 1M tokens
const MODELS = {
  claude: [['sonnet', 'claude-sonnet-5-5', .68], ['opus', 'claude-opus-5-5', .2], ['haiku', 'claude-haiku-5-5', .12]],
  chatgpt: [['gpt', 'gpt-5', .75], ['gpt-mini', 'gpt-5-mini', .25]],
};

function localMidnight(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function alignEnd(size) {
  if (size >= DAY) return localMidnight(T0) + DAY;
  const mid = localMidnight(T0);
  return mid + (Math.floor((T0 - mid) / size) + 1) * size;
}
const RANGES = {
  '1h':  { n: 12, size: 5 * MIN,  base: 1.2, label: 'last hour',     prev: 'previous hour',    unit: '5 min',   errScale: .15,
           tick: (i, t, n) => (n - 1 - i) % 2 === 0 ? hm(t) : null, span: t => `${hm(t)}–${hm(t + 5 * MIN)}` },
  '24h': { n: 24, size: HOUR,     base: 9,   label: 'last 24 hours', prev: 'previous 24 hours', unit: 'hour',    errScale: 1,
           tick: (i, t, n) => (n - 1 - i) % 4 === 0 ? hm(t) : null, span: t => `${when(t)}–${hm(t + HOUR)}` },
  '7d':  { n: 28, size: 6 * HOUR, base: 46,  label: 'last 7 days',   prev: 'previous 7 days',  unit: '6 hours', errScale: 5.5,
           tick: (i, t) => new Date(t).getHours() === 0 ? DOW[new Date(t).getDay()] : null, span: t => `${DOW[new Date(t).getDay()]} ${hm(t)}–${hm(t + 6 * HOUR)}` },
  '30d': { n: 30, size: DAY,      base: 170, label: 'last 30 days',  prev: 'previous 30 days', unit: 'day',     errScale: 21,
           tick: (i, t, n) => (n - 1 - i) % 5 === 0 ? md(t) : null, span: t => `${DOW[new Date(t).getDay()]}, ${md(t)}` },
};

function activity(t) {
  const d = new Date(t);
  const hr = d.getHours() + d.getMinutes() / 60;
  const x = Math.cos((hr - 15) / 24 * 2 * Math.PI);
  const wk = (d.getDay() === 0 || d.getDay() === 6) ? .6 : 1;
  return wk * (0.12 + 0.88 * Math.max(0, (x + 0.3) / 1.3));
}
function buildSeries(key) {
  const R = RANGES[key], end = alignEnd(R.size), rows = [];
  for (let b = 0; b < R.n; b++) {
    const t = end - (R.n - b) * R.size;
    const act = R.size >= DAY ? ((new Date(t).getDay() % 6 === 0) ? .55 : 1) : activity(t + R.size / 2);
    const frac = b === R.n - 1 ? Math.max(0, Math.min(1, (T0 - t) / R.size)) : 1;
    const row = { t, by: {} };
    CLIENTS.forEach((c, ci) => {
      let n = R.base * c.weight * act * (0.55 + 0.9 * rnd(b, ci, R.n));
      if (c.id === 'n8n' && R.size === HOUR && new Date(t).getHours() % 6 === 0) n *= 2.6;
      n = Math.round(n * frac);
      const cl = Math.round(n * c.claudeShare);
      row.by[c.id] = { claude: cl, chatgpt: n - cl };
    });
    rows.push(row);
  }
  return rows;
}
const SERIES = {};
for (const k in RANGES) SERIES[k] = buildSeries(k);

const ERR_KINDS = [
  { kind: 'client_budget_exceeded',    status: 'warning',  label: 'Warning',  http: 429, base: 7, client: 'n8n', provider: 'claude',
    msg: 'n8n-workflows used up its daily token budget.',
    fix: 'Raise the budget on the Clients tab, or wait until midnight.' },
  { kind: 'provider_window_exhausted', status: 'critical', label: 'Critical', http: 429, base: 3, provider: 'claude',
    msg: 'Claude 5-hour window hit 100%. Calls failed fast until the reset.',
    fix: 'Use model "auto" for this client so it moves to ChatGPT when Claude is full.' },
  { kind: 'upstream_error',            status: 'serious',  label: 'Serious',  http: 502, base: 2, provider: 'claude',
    msg: 'claude exited with code 1 before sending a result.',
    fix: 'Run `sapi doctor`. The CLI stderr for this request is in ~/.sapi/logs.' },
  { kind: 'timeout',                   status: 'serious',  label: 'Serious',  http: 504, base: 1, provider: 'chatgpt',
    msg: 'No first token within 60 s.',
    fix: 'Retry, or raise first_token_timeout_s in the config.' },
  { kind: 'provider_paused',           status: 'warning',  label: 'Warning',  http: 503, base: 0, provider: 'claude',
    msg: 'The provider was paused with the kill switch, so the request was refused.',
    fix: 'Resume it on the Providers & security tab, or run `sapi resume`.' },
];
const PAUSED = { all: false, claude: false, chatgpt: false };
const pausedAt = {};
const isPaused = pid => PAUSED.all || PAUSED[pid];
const errKind = k => ERR_KINDS.find(e => e.kind === k);

function nextDow(dow, hour) {
  const d = new Date(T0); d.setHours(hour, 0, 0, 0);
  let add = (dow - d.getDay() + 7) % 7;
  if (add === 0 && d.getTime() <= T0) add = 7;
  return d.getTime() + add * DAY;
}
const LIMITS = {
  claude: {
    name: 'Claude', plan: 'Max', seed: 3, slope: .0042, // fraction of the window per minute, last 30 min
    health: 'claude CLI found · signed in',
    windows: [
      { label: '5-hour window', used: .62, resetsAt: T0 + 108 * MIN, source: 'reported' },
      { label: 'Weekly · all models', used: .41, resetsAt: nextDow(1, 9), source: 'reported' },
    ],
    tokens: 1.92e6, requests: 412,
    share: [{ id: 'agent', v: .44 }, { id: 'scripts', v: .27 }, { id: 'cursor', v: .18 }, { id: 'n8n', v: .07 }, { id: 'notes', v: .04 }],
  },
  chatgpt: {
    name: 'ChatGPT', plan: 'Plus', seed: 5, slope: .0011,
    health: 'Signed in with ChatGPT · token refreshes in 41 min',
    windows: [
      // Phase 0: the API reports no usage windows, so both are estimated. Plus shares its 5-hour
      // window across all apps; Pro has no 5-hour window at all.
      { label: '5-hour window', used: .18, resetsAt: T0 + 182 * MIN, source: 'estimated' },
      { label: 'Weekly', used: .33, resetsAt: nextDow(2, 14), source: 'estimated' },
    ],
    tokens: 6.4e5, requests: 188,
    share: [{ id: 'n8n', v: .52 }, { id: 'agent', v: .31 }, { id: 'scripts', v: .12 }, { id: 'notes', v: .05 }],
  },
};
function buildSamples(L) {
  const w = L.windows[0], start = w.resetsAt - 300 * MIN;
  const n = Math.max(2, Math.floor((T0 - start) / (5 * MIN)));
  const incs = [];
  for (let i = 0; i < n; i++) incs.push(.25 + rnd(i, L.seed, 11) * activity(start + i * 5 * MIN));
  const k = Math.min(6, n - 1), recent = Math.min(w.used * .6, L.slope * 30);
  const early = incs.slice(0, n - k).reduce((a, b) => a + b, 0) || 1;
  const late = incs.slice(n - k).reduce((a, b) => a + b, 0) || 1;
  const pts = [{ t: start, v: 0 }];
  let v = 0;
  for (let i = 0; i < n; i++) {
    v += i < n - k ? incs[i] / early * (w.used - recent) : incs[i] / late * recent;
    pts.push({ t: start + (i + 1) * 5 * MIN, v });
  }
  pts[pts.length - 1] = { t: T0, v: w.used };
  return pts;
}
for (const k in LIMITS) LIMITS[k].samples = buildSamples(LIMITS[k]);

function projection(L) {
  const w = L.windows[0];
  const t100 = T0 + (1 - w.used) / L.slope * MIN;
  if (t100 < w.resetsAt) return { status: 'warning', t100,
    text: `At the last 30 minutes' pace you'll hit 100% at ${hm(t100)}, ${dur((w.resetsAt - t100) / MIN)} before the window resets.` };
  const atReset = Math.min(1, w.used + L.slope * (w.resetsAt - T0) / MIN);
  return { status: 'good', t100: null, text: `At this pace you'll be at about ${pct(atReset)} when the window resets.` };
}

/* request log */
function makeReq(t, i, force) {
  const r = k => rnd(i, k, 97);
  const pool = CLIENTS.filter(c => c.active);
  let c = pickW(pool, x => x.weight, r(1));
  let provider = r(2) < c.claudeShare ? 'claude' : 'chatgpt';
  if (force) { c = byId(force.client) || c; provider = force.provider; }
  const m = pickW(MODELS[provider], x => x[2], r(3));
  const door = c.id === 'notes' ? 'messages' : (c.id === 'scripts' && r(4) < .25 ? 'responses' : 'chat');
  const stream = c.id === 'n8n' ? r(5) < .2 : r(5) < .85;
  let inTok = Math.round(TOK[provider].inp * (c.tok || 1) * (.3 + 1.4 * r(6)));
  let outTok = Math.round(TOK[provider].out * (.3 + 1.5 * r(7)));
  let cacheRead = Math.round(inTok * (provider === 'claude' ? .55 : .3) * r(8));
  const queueMs = r(9) < .82 ? Math.round(1 + 18 * r(10)) : Math.round(400 + 2600 * r(10));
  const startMs = provider === 'claude' ? Math.round(620 + 520 * r(11)) : 0;
  const firstMs = provider === 'claude' ? Math.round(650 + 1500 * r(12)) : Math.round(300 + 700 * r(12));
  let ttft = queueMs + startMs + firstMs;
  let total = ttft + Math.round(outTok * (provider === 'claude' ? 11 : 8) * (.8 + .4 * r(13)));
  let kind = force ? force.kind : null;
  const e = r(14);
  if (!kind && isPaused(provider)) kind = 'provider_paused';
  if (!kind) {
    if (provider === 'claude' && c.id === 'n8n' && e < .15) kind = 'client_budget_exceeded';
    else if (provider === 'claude' && e < .012) kind = 'provider_window_exhausted';
    else if (e < .025) kind = 'upstream_error';
    else if (provider === 'chatgpt' && e < .035) kind = 'timeout';
  }
  let status = 'ok', http = 200;
  if (kind) {
    status = 'error'; http = errKind(kind).http;
    inTok = outTok = cacheRead = 0; ttft = null;
    if (kind === 'client_budget_exceeded' || kind === 'provider_window_exhausted' || kind === 'provider_paused') total = Math.round(1 + 3 * r(15));
    else if (kind === 'timeout') total = 60000 + queueMs;
    else total = queueMs + startMs + Math.round(400 + 900 * r(15));
  }
  const ignored = [];
  if (c.id === 'agent' || c.id === 'cursor') ignored.push('temperature');
  if (door === 'messages' && provider === 'claude') ignored.push('max_tokens');
  if (c.id === 'n8n' && provider === 'chatgpt') ignored.push('temperature', 'max_tokens');
  const opusMul = m[0] === 'opus' ? 5 : m[0] === 'haiku' ? .33 : 1;
  const usdv = status === 'ok' ? (inTok * PRICE[provider].inp + outTok * PRICE[provider].out) / 1e6 * opusMul : 0;
  const overhead = provider === 'claude' && status === 'ok' ? startMs + Math.round(120 + 200 * r(16)) : null;
  return {
    id: 'req_' + ((i * 7919 + 104729) >>> 0).toString(36).padStart(6, '0'),
    t, client: c.id, provider, door, stream, modelReq: m[0], modelUsed: m[1], status, kind, http,
    inTok, outTok, cacheRead, queueMs, startMs, firstMs, ttft, total, overhead, usd: usdv, ignored,
  };
}
let LOG = [];
{
  let t = T0 - 4000;
  const forced = { 6: { client: 'n8n', provider: 'claude', kind: 'client_budget_exceeded' }, 23: { client: 'agent', provider: 'claude', kind: 'provider_window_exhausted' } };
  for (let i = 1; i <= 90; i++) {
    LOG.push(makeReq(t, i, forced[i]));
    t -= Math.round(15000 + 110000 * rnd(i, 3, 5));
  }
}
let SEQ = 1000;

/* ---------- state ---------- */
const state = {
  tab: ['overview', 'requests', 'clients', 'providers'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview',
  range: '24h', client: 'all', provider: 'all', live: true,
  chartTable: false, reqStatus: 'all', reqSearch: '', editing: null, drawerId: null,
};
let chartHover = false;

const selClients = () => CLIENTS.filter(c => state.client === 'all' || c.id === state.client);
const provs = () => state.provider === 'all' ? ['claude', 'chatgpt'] : [state.provider];
const val = (row, cid) => { const x = row.by[cid]; return x ? provs().reduce((s, p) => s + x[p], 0) : 0; };

function aggregate(key, clients = selClients(), pv = provs()) {
  const out = { req: 0, inp: 0, outp: 0, usd: 0, byProv: { claude: 0, chatgpt: 0 }, byClient: {} };
  for (const c of clients) {
    const bc = { req: 0, inp: 0, outp: 0, claude: 0, chatgpt: 0 };
    for (const r of SERIES[key]) {
      const x = r.by[c.id]; if (!x) continue;
      for (const p of pv) {
        const n = x[p];
        bc.req += n; bc[p] += n;
        bc.inp += n * TOK[p].inp * c.tok; bc.outp += n * TOK[p].out;
        out.usd += n * (TOK[p].inp * c.tok * PRICE[p].inp + TOK[p].out * PRICE[p].out) / 1e6;
      }
    }
    out.byClient[c.id] = bc;
    out.req += bc.req; out.inp += bc.inp; out.outp += bc.outp;
    out.byProv.claude += bc.claude; out.byProv.chatgpt += bc.chatgpt;
  }
  return out;
}
function errorCounts(key) {
  const R = RANGES[key], sel = aggregate(key), all = aggregate(key, CLIENTS, ['claude', 'chatgpt']);
  return ERR_KINDS.map(e => {
    if (!provs().includes(e.provider)) return { ...e, count: 0 };
    if (e.client && state.client !== 'all' && state.client !== e.client) return { ...e, count: 0 };
    const share = e.client ? 1 : (all.byProv[e.provider] ? sel.byProv[e.provider] / all.byProv[e.provider] : 0);
    return { ...e, count: Math.round(e.base * R.errScale * share) };
  });
}
function matchFilters(r, full) {
  if (state.client !== 'all' && r.client !== state.client) return false;
  if (state.provider !== 'all' && r.provider !== state.provider) return false;
  if (!full) return true;
  const R = RANGES[state.range];
  if (r.t < Date.now() - R.n * R.size) return false;
  if (state.reqStatus === 'ok' && r.status !== 'ok') return false;
  if (state.reqStatus === 'error' && r.status !== 'error') return false;
  const q = state.reqSearch.trim().toLowerCase();
  if (q) {
    const hay = [r.id, byId(r.client)?.name, r.modelReq, r.modelUsed, r.kind, r.door, r.provider].join(' ').toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

/* ---------- small components ---------- */
function statusIcon(kind) {
  const c = kind === 'accent' ? 'var(--accent)' : `var(--${kind})`;
  const svg = sv('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  if (kind === 'good') svg.append(sv('circle', { cx: 8, cy: 8, r: 7, style: `fill:${c}` }), sv('path', { d: 'M4.8 8.3l2.1 2.1 4.3-4.4', style: 'fill:none;stroke:#fff', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  else if (kind === 'warning') svg.append(sv('path', { d: 'M8 1.6 15 14H1z', style: `fill:${c}`, 'stroke-linejoin': 'round' }), sv('path', { d: 'M8 6.2v3.6', style: 'stroke:#0b0b0b', 'stroke-width': 1.6, 'stroke-linecap': 'round' }), sv('circle', { cx: 8, cy: 11.8, r: .95, style: 'fill:#0b0b0b' }));
  else if (kind === 'serious') svg.append(sv('rect', { x: 2.6, y: 2.6, width: 10.8, height: 10.8, rx: 2, transform: 'rotate(45 8 8)', style: `fill:${c}` }), sv('path', { d: 'M8 4.9v3.7', style: 'stroke:#fff', 'stroke-width': 1.6, 'stroke-linecap': 'round' }), sv('circle', { cx: 8, cy: 11, r: .95, style: 'fill:#fff' }));
  else svg.append(sv('circle', { cx: 8, cy: 8, r: 7, style: `fill:${c}` }), sv('path', { d: 'M5.5 5.5l5 5M10.5 5.5l-5 5', style: 'stroke:#fff', 'stroke-width': 1.7, 'stroke-linecap': 'round' }));
  return svg;
}
function statusCell(r) {
  if (r.status === 'ok') return h('span', { class: 'st' }, statusIcon('good'), 'OK');
  const e = errKind(r.kind);
  return h('span', { class: 'st', title: e.msg }, statusIcon(e.status), `${r.http} ${r.kind}`);
}
function clientCell(c) { return h('span', { class: 'cname' }, h('span', { class: 'dot', style: `background:${ccol(c)}` }), c.name); }
const sevFill = f => f >= .9 ? 'var(--critical)' : f >= .7 ? 'var(--warning)' : 'var(--accent)';
function miniMeter(f) {
  const fill = sevFill(f);
  return h('span', { class: 'mini', style: `background:color-mix(in srgb, ${fill} 20%, var(--surface))` }, h('i', { style: `width:${Math.min(100, f * 100).toFixed(1)}%;background:${fill}` }));
}

/* ---------- tooltip ---------- */
const tip = document.getElementById('tip');
function placeTip(ev) {
  let x, y;
  if (ev && ev.clientX != null && ev.type !== 'focus') { x = ev.clientX; y = ev.clientY; }
  else { const r = ev.target.getBoundingClientRect(); x = r.left + r.width / 2; y = r.top + 16; }
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let L = x + 14, T = y + 14;
  if (L + tw > innerWidth - 8) L = x - tw - 14;
  if (T + th > innerHeight - 8) T = y - th - 14;
  tip.style.left = Math.max(8, L) + 'px';
  tip.style.top = Math.max(8, T) + 'px';
}
function showTip(ev, content) { tip.replaceChildren(content); tip.classList.add('on'); placeTip(ev); }
function hideTip() { tip.classList.remove('on'); }

/* ---------- filter row ---------- */
function seg(label, key, opts, onChange) {
  return h('div', { class: 'fgroup' }, label ? h('span', { class: 'fl' }, label) : null,
    h('div', { class: 'seg', role: 'group', 'aria-label': label || key },
      opts.map(([v, t]) => h('button', { type: 'button', 'aria-pressed': String(state[key] === v), onclick: () => { state[key] = v; (onChange || render)(); } }, t))));
}
function filterRow() {
  const sel = h('select', { class: 'sel', 'aria-label': 'Client', onchange: e => { state.client = e.target.value; render(); } },
    h('option', { value: 'all' }, 'All clients'),
    CLIENTS.map(c => h('option', { value: c.id, selected: state.client === c.id }, c.name)));
  return h('div', { class: 'filters' },
    seg('Range', 'range', [['1h', '1h'], ['24h', '24h'], ['7d', '7d'], ['30d', '30d']]),
    h('div', { class: 'fgroup' }, h('span', { class: 'fl' }, 'Client'), sel),
    seg('Provider', 'provider', [['all', 'All'], ['claude', 'Claude'], ['chatgpt', 'ChatGPT']]),
    h('button', { type: 'button', class: 'toggle', 'aria-pressed': String(state.live), onclick: () => { state.live = !state.live; render(); } }, h('span', { class: 'd' }), state.live ? 'Live' : 'Paused'),
    h('span', { class: 'note' }, `Showing the ${RANGES[state.range].label}`));
}

/* ---------- limits ---------- */
function limitCard(pid) {
  const L = LIMITS[pid];
  const card = h('div', { class: 'card' },
    h('div', { class: 'lim-head' }, h('h3', null, L.name), h('span', { class: 'plan' }, L.plan),
      isPaused(pid)
        ? h('span', { class: 'health' }, statusIcon('warning'), 'Paused with the kill switch')
        : h('span', { class: 'health' }, statusIcon('good'), L.health)));
  for (const w of L.windows) {
    const fill = sevFill(w.used);
    card.append(h('div', { class: 'win' },
      h('span', { class: 'name' }, w.label),
      h('div', { class: 'meter', role: 'meter', 'aria-label': `${L.name} ${w.label}`, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(w.used * 100), style: `background:color-mix(in srgb, ${fill} 20%, var(--surface))` },
        h('i', { style: `width:${(w.used * 100).toFixed(1)}%;background:${fill}` })),
      h('span', { class: 'val' }, pct(w.used)),
      h('div', { class: 'when' },
        h('span', null, `resets ${when(w.resetsAt)} · in ${dur((w.resetsAt - Date.now()) / MIN)}`),
        h('span', { class: 'src', title: w.source === 'reported' ? 'Read from the provider' : 'Estimated from your token use. Recalibrated on every real limit error.' }, w.source))));
  }
  const p = projection(L);
  card.append(h('div', { class: 'proj' }, statusIcon(p.status), h('span', null, p.text)));
  card.append(h('div', { class: 'spark', id: 'spark-' + pid }));
  card.append(h('div', { class: 'share' }, h('h4', null, 'This 5-hour window, by client'), shareRows(L)));
  return card;
}
function shareRows(L) {
  const mx = Math.max(...L.share.map(s => s.v));
  return L.share.map(s => {
    const c = byId(s.id);
    const track = h('div', { class: 'track', tabindex: 0, 'aria-label': `${c.name}: ${pct(s.v)} of this window` },
      h('div', { class: 'bar', style: `width:${(s.v / mx * 78).toFixed(1)}%;background:${ccol(c)}` }),
      h('span', { class: 'v' }, pct(s.v)));
    const content = () => h('div', null, h('div', { class: 'tt' }, `${L.name} · this 5-hour window`),
      h('div', { class: 'tr' }, h('span', { class: 'key', style: `background:${ccol(c)}` }), h('b', null, pct(s.v)), h('span', null, c.name)),
      h('div', { class: 'tr' }, h('span'), h('b', null, compact(L.tokens * s.v)), h('span', null, 'tokens')),
      h('div', { class: 'tr' }, h('span'), h('b', null, fmtInt(L.requests * s.v)), h('span', null, 'requests')));
    track.addEventListener('pointerenter', e => showTip(e, content()));
    track.addEventListener('pointermove', placeTip);
    track.addEventListener('pointerleave', hideTip);
    track.addEventListener('focus', e => showTip(e, content()));
    track.addEventListener('blur', hideTip);
    return h('div', { class: 'share-row' }, h('span', { class: 'nm' }, h('span', { class: 'dot', style: `background:${ccol(c)}` }), c.name), track);
  });
}
function drawSpark(pid) {
  const box = document.getElementById('spark-' + pid);
  if (!box) return;
  const L = LIMITS[pid], w = L.windows[0], pts = L.samples;
  const W = Math.max(240, box.clientWidth), H = 96, m = { l: 34, r: 6, t: 10, b: 18 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const t0 = w.resetsAt - 300 * MIN, t1 = w.resetsAt;
  const x = t => m.l + (t - t0) / (t1 - t0) * pw, y = v => m.t + ph - v * ph;
  const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `${L.name} 5-hour window: ${pct(w.used)} used, resets ${hm(t1)}. ${projection(L).text}` });
  for (const v of [0, .5, 1]) {
    const yy = Math.round(y(v)) + .5;
    svg.append(sv('line', { x1: m.l, x2: W - m.r, y1: yy, y2: yy, style: `stroke:${v === 0 ? 'var(--axis)' : 'var(--grid)'}`, 'stroke-width': 1 }),
      sv('text', { x: m.l - 6, y: yy + 3.5, 'text-anchor': 'end' }, (v * 100) + '%'));
  }
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  svg.append(sv('path', { d: `${d}L${x(T0).toFixed(1)},${y(0)}L${x(t0)},${y(0)}Z`, style: 'fill:var(--ink-2);opacity:.08' }));
  svg.append(sv('path', { d, style: 'fill:none;stroke:var(--ink-2)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  const p = projection(L);
  const tEnd = p.t100 && p.t100 < t1 ? p.t100 : t1;
  const vEnd = Math.min(1, w.used + L.slope * (tEnd - T0) / MIN);
  const projCol = p.status === 'warning' ? 'var(--warning)' : 'var(--muted)';
  svg.append(sv('line', { x1: x(T0), y1: y(w.used), x2: x(tEnd), y2: y(vEnd), style: `stroke:${projCol}`, 'stroke-width': 2, 'stroke-dasharray': '4 4', 'stroke-linecap': 'round' }));
  if (p.status === 'warning') svg.append(sv('circle', { cx: x(tEnd), cy: y(vEnd), r: 4, style: 'fill:var(--warning);stroke:var(--surface)', 'stroke-width': 2 }));
  svg.append(sv('circle', { cx: x(T0), cy: y(w.used), r: 4, style: 'fill:var(--ink-2);stroke:var(--surface)', 'stroke-width': 2 }));
  svg.append(sv('text', { x: m.l, y: H - 4, 'text-anchor': 'start' }, hm(t0)),
    sv('text', { x: W - m.r, y: H - 4, 'text-anchor': 'end' }, 'resets ' + hm(t1)));
  // Only label "now" when it clears both end labels (about 34px and 70px wide).
  if (x(T0) - m.l > 50 && (W - m.r) - x(T0) > 86) svg.append(sv('text', { x: x(T0), y: H - 4, 'text-anchor': 'middle' }, 'now'));
  box.dataset.w = W;
  const cross = sv('line', { y1: m.t, y2: m.t + ph, style: 'stroke:var(--axis)', 'stroke-width': 1, visibility: 'hidden' });
  const hit = sv('rect', { x: m.l, y: 0, width: pw, height: H, style: 'fill:transparent' });
  hit.addEventListener('pointermove', e => {
    const r = svg.getBoundingClientRect();
    const px = (e.clientX - r.left) * (W / r.width);
    let t = Math.max(t0, Math.min(t1, t0 + (px - m.l) / pw * (t1 - t0)));
    let v, label;
    if (t <= T0) { const near = pts.reduce((a, b) => Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a); t = near.t; v = near.v; label = 'used'; }
    else { v = Math.min(1, w.used + L.slope * (t - T0) / MIN); label = 'projected'; }
    cross.setAttribute('x1', x(t)); cross.setAttribute('x2', x(t)); cross.setAttribute('visibility', 'visible');
    showTip(e, h('div', null, h('div', { class: 'tt' }, hm(t)),
      h('div', { class: 'tr' }, h('span', { class: 'key', style: `background:${label === 'used' ? 'var(--ink-2)' : projCol}` }), h('b', null, pct(v)), h('span', null, label))));
  });
  hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
  svg.append(cross, hit);
  box.replaceChildren(svg);
}

/* ---------- KPI tiles ---------- */
function deltaEl(v, upIsGood, unit) {
  if (v == null) return null;
  const up = v >= 0;
  const cls = upIsGood == null ? 'flat' : (up === upIsGood ? 'good' : 'bad');
  const txt = unit === 'pts' ? `${(Math.abs(v) * 100).toFixed(1)} pts` : `${Math.round(Math.abs(v) * 100)}%`;
  return h('span', { class: 'delta ' + cls }, (up ? '▲ ' : '▼ ') + txt);
}
function tile(label, value, delta, foot) {
  return h('div', { class: 'card tile' }, h('div', { class: 'lbl' }, label), h('div', { class: 'val' }, value), h('div', { class: 'foot' }, delta, h('span', null, foot)));
}
function fillKpis() {
  const el = document.getElementById('kpis'); if (!el) return;
  const key = state.range, A = aggregate(key);
  const errs = errorCounts(key).reduce((s, e) => s + e.count, 0);
  const succ = A.req ? Math.max(0, 1 - errs / A.req) : 1;
  const mixC = A.req ? A.byProv.claude / A.req : 0;
  const ttft = mixC * 2300 + (1 - mixC) * 720;
  const seed = Object.keys(RANGES).indexOf(key) * 31 + (CLIENTS.findIndex(c => c.id === state.client) + 1) * 7 + ['all', 'claude', 'chatgpt'].indexOf(state.provider);
  const d = k => (rnd(seed, k, 3) - .38) * .36;
  const prov = state.provider;
  el.replaceChildren(
    tile('Requests', fmtInt(A.req), deltaEl(d(1), null), `vs ${RANGES[key].prev}`),
    tile('Success rate', A.req ? pct(succ, 1) : '—', deltaEl((rnd(seed, 9, 3) - .5) * .012, true, 'pts'), `${fmtInt(errs)} errors`),
    tile('Tokens in / out', [compact(A.inp), h('small', null, ' / ' + compact(A.outp))], deltaEl(d(2), null), '41% of input from cache'),
    tile('API-equivalent value', usd(A.usd), deltaEl(d(3), null), 'at pay-as-you-go prices'),
    tile('Time to first token', A.req ? ms(ttft) : '—', deltaEl(d(4) * .5, false),
      prov === 'all' ? 'p50 · Claude 2.3 s · ChatGPT 0.7 s' : 'p50'),
    tile('CLI overhead', prov === 'chatgpt' ? '—' : '0.9 s', null, prov === 'chatgpt' ? 'Claude calls only' : 'avg per Claude call'));
}

/* ---------- requests-by-client chart ---------- */
function niceScale(v) {
  const raw = v / 4, p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  let step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  step = Math.max(1, step);
  return { step, max: Math.ceil(v / step) * step };
}
const tickLabel = v => v >= 1e4 ? Math.round(v / 1e3) + 'K' : fmtInt(v);
function topRound(x, y, w, hh, r) {
  r = Math.min(r, hh, w / 2);
  return `M${x},${y + hh}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}V${y + hh}Z`;
}
function fillChart() {
  const card = document.getElementById('chart-card'); if (!card) return;
  const rows = SERIES[state.range], cl = selClients(), R = RANGES[state.range];
  const head = h('div', { class: 'card-head' },
    h('h3', null, 'Requests by client'),
    h('span', { class: 'sub' }, `${R.label} · per ${R.unit}`),
    h('div', { class: 'right' }, h('div', { class: 'seg', role: 'group', 'aria-label': 'View' },
      h('button', { type: 'button', 'aria-pressed': String(!state.chartTable), onclick: () => { state.chartTable = false; fillChart(); } }, 'Chart'),
      h('button', { type: 'button', 'aria-pressed': String(state.chartTable), onclick: () => { state.chartTable = true; fillChart(); } }, 'Table'))));
  const legend = h('div', { class: 'legend' }, CLIENTS.map(c => h('button', {
    type: 'button', class: state.client !== 'all' && state.client !== c.id ? 'dim' : '',
    title: state.client === c.id ? 'Show all clients' : 'Show only ' + c.name,
    onclick: () => { state.client = state.client === c.id ? 'all' : c.id; render(); } },
    h('span', { class: 'sw', style: `background:${ccol(c)}` }), c.name)));
  if (state.chartTable) { card.replaceChildren(head, legend, seriesTable(rows, cl)); return; }
  const box = h('div', { class: 'chart' });
  card.replaceChildren(head, legend, box);
  drawColumns(box, rows, cl);
}
function drawColumns(box, rows, cl) {
  const R = RANGES[state.range];
  const W = Math.max(280, box.clientWidth), H = 240, m = { l: 40, r: 20, t: 16, b: 24 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const totals = rows.map(r => cl.reduce((s, c) => s + val(r, c.id), 0));
  const { max, step } = niceScale(Math.max(4, ...totals));
  const y = v => m.t + ph - (v / max) * ph;
  const band = pw / rows.length, bw = Math.min(24, Math.max(3, band * .64));
  const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `Requests by client, ${R.label}. Use the Table button for every value.` });
  for (let v = 0; v <= max + 1e-9; v += step) {
    const yy = Math.round(y(v)) + .5;
    svg.append(sv('line', { x1: m.l, x2: W - m.r, y1: yy, y2: yy, style: `stroke:${v === 0 ? 'var(--axis)' : 'var(--grid)'}`, 'stroke-width': 1 }),
      sv('text', { x: m.l - 6, y: yy + 3.5, 'text-anchor': 'end' }, tickLabel(v)));
  }
  const cols = [], hits = [];
  rows.forEach((r, i) => {
    const cx = m.l + band * i + band / 2, x = cx - bw / 2;
    const g = sv('g', { class: 'col' });
    const segs = cl.map(c => ({ c, v: val(r, c.id) })).filter(s => s.v > 0);
    let acc = 0;
    segs.forEach((s, si) => {
      const bottom = y(acc); acc += s.v;
      const isTop = si === segs.length - 1;
      const top = y(acc) + (isTop ? 0 : 2); // 2px surface gap above every segment except the top one
      const hh = bottom - top;
      if (hh <= .4) return;
      g.append(sv('path', { d: isTop ? topRound(x, top, bw, hh, 4) : `M${x},${top}h${bw}v${hh}h${-bw}Z`, style: `fill:${ccol(s.c)}` }));
    });
    svg.append(g); cols.push(g);
    const lab = R.tick(i, r.t, rows.length);
    if (lab) svg.append(sv('text', { x: cx, y: H - 6, 'text-anchor': 'middle' }, lab));
    const hit = sv('rect', { x: m.l + band * i, y: m.t, width: band, height: ph, class: 'col-hit', tabindex: 0, 'aria-label': `${R.span(r.t)}: ${fmtInt(totals[i])} requests` });
    const content = () => h('div', null, h('div', { class: 'tt' }, R.span(r.t) + (i === rows.length - 1 ? ' (so far)' : '')),
      cl.map(c => h('div', { class: 'tr' }, h('span', { class: 'key', style: `background:${ccol(c)}` }), h('b', null, fmtInt(val(r, c.id))), h('span', null, c.name))),
      cl.length > 1 ? h('div', { class: 'tr tot' }, h('span'), h('b', null, fmtInt(totals[i])), h('span', null, 'total')) : null);
    const show = e => { chartHover = true; cols.forEach((cg, j) => cg.style.opacity = j === i ? 1 : .45); showTip(e, content()); };
    const hide = () => { chartHover = false; cols.forEach(cg => cg.style.opacity = 1); hideTip(); };
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('pointermove', placeTip);
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('focus', show);
    hit.addEventListener('blur', hide);
    hits.push(hit);
  });
  const peak = totals.indexOf(Math.max(...totals));
  if (totals[peak] > 0) svg.append(sv('text', { x: m.l + band * peak + band / 2, y: y(totals[peak]) - 5, 'text-anchor': 'middle', style: 'fill:var(--ink-2);font-weight:600' }, fmtInt(totals[peak])));
  svg.append(...hits);
  box.replaceChildren(svg);
  box.dataset.w = W;
}
function seriesTable(rows, cl) {
  const R = RANGES[state.range];
  return h('div', { class: 'tbl-wrap' }, h('table', { class: 't' },
    h('thead', null, h('tr', null, h('th', null, R.unit === 'day' ? 'Day' : 'Period'), cl.map(c => h('th', { class: 'num' }, c.name)), h('th', { class: 'num' }, 'Total'))),
    h('tbody', null, rows.slice().reverse().map(r => h('tr', null,
      h('td', null, R.span(r.t)),
      cl.map(c => h('td', { class: 'num' }, fmtInt(val(r, c.id)))),
      h('td', { class: 'num' }, h('b', null, fmtInt(cl.reduce((s, c) => s + val(r, c.id), 0)))))))));
}

/* ---------- errors ---------- */
function fillErrors() {
  const el = document.getElementById('err-card'); if (!el) return;
  const errs = errorCounts(state.range).filter(e => e.count > 0).sort((a, b) => b.count - a.count);
  put(el,
    h('div', { class: 'card-head' }, h('h3', null, 'Errors by kind'), h('span', { class: 'sub' }, RANGES[state.range].label)),
    errs.length ? errs.map(e => h('div', { class: 'err' }, statusIcon(e.status), h('span', { class: 'k', title: e.kind }, e.kind), h('span', { class: 'c' }, fmtInt(e.count)),
      h('div', { class: 'm' }, `${e.label} · ${e.http} · ${e.msg}`))) : h('div', { class: 'empty' }, 'No errors in this range.'),
    h('div', { class: 'foot-note' }, 'Budget and window errors are rejected in milliseconds. No CLI process is started.'));
}

/* ---------- clients (overview) ---------- */
function todayCount(cid) {
  const mid = localMidnight(Date.now());
  return SERIES['24h'].filter(r => r.t >= mid).reduce((s, r) => s + (r.by[cid] ? r.by[cid].claude + r.by[cid].chatgpt : 0), 0);
}
function budgetCell(c) {
  const b = c.budget || {};
  if (b.tokDay && !b.reqDay) {
    return h('span', null, miniMeter(.42), `${compact(b.tokDay * .42)} / ${compact(b.tokDay)} tokens today`);
  }
  if (b.reqDay) {
    const n = todayCount(c.id);
    return h('span', null, miniMeter(n / b.reqDay), `${fmtInt(n)} / ${fmtInt(b.reqDay)} today`);
  }
  return h('span', { class: 'muted' }, 'No budget');
}
function lastSeen(cid) { const r = LOG.find(x => x.client === cid); return r ? ago(r.t) : '—'; }
function clientTtft(c) {
  const cs = state.provider === 'claude' ? 1 : state.provider === 'chatgpt' ? 0 : c.claudeShare;
  return (cs * 2300 + (1 - cs) * 720) * (c.id === 'cursor' ? 1.2 : 1);
}
function fillClientsCard() {
  const el = document.getElementById('clients-card'); if (!el) return;
  const A = aggregate(state.range);
  const list = selClients();
  const rows = list.map(c => {
    const a = A.byClient[c.id] || { req: 0, inp: 0, outp: 0 };
    const share = (LIMITS.claude.share.find(s => s.id === c.id) || { v: 0 }).v;
    const errs = Math.round(a.req * (c.id === 'n8n' ? .03 : .006));
    return h('tr', { class: 'click' + (state.client === c.id ? ' sel' : ''), tabindex: 0, title: state.client === c.id ? 'Show all clients' : 'Filter the dashboard to ' + c.name,
      onclick: () => { state.client = state.client === c.id ? 'all' : c.id; render(); },
      onkeydown: e => { if (e.key === 'Enter') { state.client = state.client === c.id ? 'all' : c.id; render(); } } },
      h('td', null, clientCell(c)),
      h('td', { class: 'muted' }, c.sdk),
      h('td', { class: 'num' }, fmtInt(a.req)),
      h('td', { class: 'num' }, `${compact(a.inp)} / ${compact(a.outp)}`),
      h('td', { class: 'num' }, share ? pct(share) : '—'),
      h('td', { class: 'num' }, fmtInt(errs)),
      h('td', { class: 'num' }, a.req ? ms(clientTtft(c)) : '—'),
      h('td', null, budgetCell(c)),
      h('td', { class: 'muted' }, lastSeen(c.id)));
  });
  el.replaceChildren(
    h('div', { class: 'card-head' }, h('h3', null, 'Clients'), h('span', { class: 'sub' }, `${RANGES[state.range].label} · click a row to filter`),
      h('div', { class: 'right' }, h('button', { type: 'button', class: 'linkbtn', onclick: () => go('clients') }, 'Manage keys and budgets →'))),
    h('div', { class: 'tbl-wrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, h('th', null, 'Client'), h('th', null, 'SDK seen'), h('th', { class: 'num' }, 'Requests'), h('th', { class: 'num' }, 'Tokens in / out'),
        h('th', { class: 'num' }, 'Claude 5h share'), h('th', { class: 'num' }, 'Errors'), h('th', { class: 'num' }, 'TTFT p50'), h('th', null, 'Budget'), h('th', null, 'Last seen'))),
      h('tbody', null, rows))));
}

/* ---------- request tables ---------- */
function flagsCell(r) {
  if (!r.ignored.length) return h('span', { class: 'muted' }, '—');
  return h('span', { class: 'flag', title: 'Accepted but not applied: ' + r.ignored.join(', ') }, r.ignored.length === 1 ? 'ignored ' + r.ignored[0] : `ignored ${r.ignored.length} params`);
}
function reqTable(rows, newId, full) {
  const head = full
    ? ['Time', 'ID', 'Client', 'Entry', 'Model', 'Route', 'Status', ['In', 1], ['Out', 1], ['Cache read', 1], ['Queue', 1], ['TTFT', 1], ['Total', 1], ['Overhead', 1], ['API-eq.', 1], 'Flags']
    : ['Time', 'Client', 'Model', 'Route', 'Status', ['Tokens in → out', 1], ['TTFT', 1], ['Total', 1], 'Flags'];
  const body = rows.map(r => {
    const c = byId(r.client);
    const open = () => openDrawer(r.id);
    const cells = full ? [
      h('td', { class: 'muted' }, hms(r.t)),
      h('td', { class: 'mono' }, r.id),
      h('td', null, clientCell(c)),
      h('td', { class: 'muted' }, r.door),
      h('td', null, r.modelReq, h('span', { class: 'muted' }, ' → ' + r.modelUsed)),
      h('td', null, r.provider === 'claude' ? 'Claude' : 'ChatGPT'),
      h('td', null, statusCell(r)),
      h('td', { class: 'num' }, r.inTok ? fmtInt(r.inTok) : '—'),
      h('td', { class: 'num' }, r.outTok ? fmtInt(r.outTok) : '—'),
      h('td', { class: 'num' }, r.cacheRead ? fmtInt(r.cacheRead) : '—'),
      h('td', { class: 'num' }, ms(r.queueMs)),
      h('td', { class: 'num' }, ms(r.ttft)),
      h('td', { class: 'num' }, ms(r.total)),
      h('td', { class: 'num' }, ms(r.overhead)),
      h('td', { class: 'num' }, r.usd ? usd(r.usd) : '—'),
      h('td', null, flagsCell(r)),
    ] : [
      h('td', { class: 'muted' }, hms(r.t)),
      h('td', null, clientCell(c)),
      h('td', null, r.modelReq),
      h('td', null, r.provider === 'claude' ? 'Claude' : 'ChatGPT'),
      h('td', null, statusCell(r)),
      h('td', { class: 'num' }, r.inTok ? `${compact(r.inTok)} → ${compact(r.outTok)}` : '—'),
      h('td', { class: 'num' }, ms(r.ttft)),
      h('td', { class: 'num' }, ms(r.total)),
      h('td', null, flagsCell(r)),
    ];
    return h('tr', { class: 'click' + (r.id === newId ? ' new' : '') + (r.id === state.drawerId ? ' sel' : ''), tabindex: 0, onclick: open, onkeydown: e => { if (e.key === 'Enter') open(); } }, cells);
  });
  return h('div', { class: 'tbl-wrap' }, h('table', { class: 't' },
    h('thead', null, h('tr', null, head.map(x => Array.isArray(x) ? h('th', { class: 'num' }, x[0]) : h('th', null, x)))),
    h('tbody', null, body)));
}
function fillLive(newId) {
  const el = document.getElementById('live-card'); if (!el) return;
  const rows = LOG.filter(r => matchFilters(r)).slice(0, 8);
  el.replaceChildren(
    h('div', { class: 'card-head' }, h('h3', null, 'Live requests'), h('span', { class: 'sub' }, state.live ? 'new calls appear as they finish' : 'paused'),
      h('div', { class: 'right' }, h('button', { type: 'button', class: 'linkbtn', onclick: () => go('requests') }, 'Open the request log →'))),
    rows.length ? reqTable(rows, newId, false) : h('div', { class: 'empty' }, 'No requests match these filters yet.'));
}

/* ---------- views ---------- */
function renderOverview(v) {
  v.append(
    h('div', { class: 'section-label' }, h('b', null, 'Subscription limits'), 'account-wide, so the filters below don’t change them'),
    h('div', { class: 'grid limits' }, limitCard('claude'), limitCard('chatgpt')),
    filterRow(),
    h('div', { class: 'grid kpis', id: 'kpis' }),
    h('div', { class: 'grid main-row' }, h('div', { class: 'card', id: 'chart-card' }), h('div', { class: 'card', id: 'err-card' })),
    h('div', { class: 'card mt', id: 'clients-card' }),
    h('div', { class: 'card mt', id: 'live-card' }));
  drawSpark('claude'); drawSpark('chatgpt');
  fillKpis(); fillChart(); fillErrors(); fillClientsCard(); fillLive();
}
function renderRequests(v) {
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Search id, client, model, error…', value: state.reqSearch, 'aria-label': 'Search requests',
    oninput: e => { state.reqSearch = e.target.value; fillReqLog(); } });
  v.append(filterRow(),
    h('div', { class: 'filters', style: 'margin-top:0' }, seg('Status', 'reqStatus', [['all', 'All'], ['ok', 'OK'], ['error', 'Errors']]), search),
    h('div', { class: 'card', id: 'req-card' }));
  fillReqLog();
}
let reqShown = 50;
function fillReqLog(newId) {
  const el = document.getElementById('req-card'); if (!el) return;
  const rows = LOG.filter(r => matchFilters(r, true));
  el.replaceChildren(
    h('div', { class: 'card-head' }, h('h3', null, 'Request log'), h('span', { class: 'sub' }, `${fmtInt(rows.length)} shown · newest first · click a row for details · prompts and replies are not stored`)),
    rows.length ? reqTable(rows.slice(0, reqShown), newId, true) : h('div', { class: 'empty' }, 'Nothing matches these filters.'),
    rows.length > reqShown ? h('div', { class: 'more' }, h('button', { type: 'button', class: 'btn', onclick: () => { reqShown += 50; fillReqLog(); } }, 'Load more')) : null);
}
function renderClients(v) {
  v.append(filterRow(), h('div', { class: 'card', id: 'keys-card' }));
  fillKeys();
}
function fillKeys() {
  const el = document.getElementById('keys-card'); if (!el) return;
  const A = aggregate(state.range, CLIENTS);
  const list = selClients();
  const rows = list.map(c => {
    const a = A.byClient[c.id] || { req: 0 };
    let budget;
    if (state.editing === c.id) {
      const rq = h('input', { type: 'number', min: 0, value: c.budget.reqDay ?? '', placeholder: 'none', 'aria-label': 'Requests per day' });
      const wp = h('input', { type: 'number', min: 0, value: c.budget.tokDay ?? '', placeholder: 'none', 'aria-label': 'Tokens per day' });
      const rpm = h('input', { type: 'number', min: 0, value: c.budget.rpm ?? '', placeholder: 'none', 'aria-label': 'Requests per minute' });
      const mc = h('input', { type: 'number', min: 0, value: c.budget.maxConc ?? '', placeholder: 'none', 'aria-label': 'Max at once' });
      budget = h('div', { class: 'budget-edit' },
        h('label', null, 'Requests / day', rq), h('label', null, 'Tokens / day', wp), h('label', null, 'Requests / min', rpm), h('label', null, 'Max at once', mc),
        h('button', { type: 'button', class: 'btn small primary', onclick: () => {
          const n = v => v === '' ? null : Math.max(0, Number(v));
          c.budget = { reqDay: n(rq.value), tokDay: n(wp.value), rpm: n(rpm.value), maxConc: n(mc.value) };
          state.editing = null; fillKeys(); } }, 'Save'),
        h('button', { type: 'button', class: 'btn small', onclick: () => { state.editing = null; fillKeys(); } }, 'Cancel'));
    } else budget = budgetCell(c);
    return h('tr', { class: c.active ? '' : 'off' },
      h('td', null, clientCell(c)),
      h('td', { class: 'mono' }, c.prefix + '…'),
      h('td', { class: 'muted' }, c.sdk),
      h('td', { class: 'muted' }, md(c.created)),
      h('td', { class: 'muted' }, lastSeen(c.id)),
      h('td', { class: 'num' }, fmtInt(a.req)),
      h('td', null, budget),
      h('td', null, c.active ? h('span', { class: 'st' }, statusIcon('good'), 'Active') : h('span', { class: 'st muted' }, 'Disabled')),
      h('td', null, h('span', { style: 'display:inline-flex;gap:10px' },
        h('button', { type: 'button', class: 'linkbtn', onclick: () => { state.editing = c.id; fillKeys(); } }, 'Budget'),
        h('button', { type: 'button', class: 'linkbtn', onclick: () => rotateKey(c) }, 'Rotate key'),
        h('button', { type: 'button', class: 'linkbtn', onclick: () => { c.active = !c.active; fillKeys(); } }, c.active ? 'Disable' : 'Enable'))));
  });
  el.replaceChildren(
    h('div', { class: 'card-head' }, h('h3', null, 'Clients and keys'),
      h('span', { class: 'sub' }, 'One key per app, so each one’s usage, budget and errors stay separate. Only a hash of each key is stored.'),
      h('div', { class: 'right' }, h('button', { type: 'button', class: 'btn primary', disabled: CLIENTS.length >= 8, title: CLIENTS.length >= 8 ? 'The mockup stops at 8 clients' : null, onclick: openAddClient }, '+ Add client'))),
    h('div', { class: 'tbl-wrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, h('th', null, 'Client'), h('th', null, 'Key'), h('th', null, 'SDK seen'), h('th', null, 'Created'), h('th', null, 'Last seen'),
        h('th', { class: 'num' }, `Requests (${state.range})`), h('th', null, 'Budget'), h('th', null, 'Status'), h('th', null, ''))),
      h('tbody', null, rows))),
    h('div', { class: 'foot-note' }, 'Disabled keys get 401 unauthorized. Rotating issues a new key and revokes the old one at once.'));
}

/* ---------- providers & security ---------- */
const ALERTS = [
  { status: 'warning', t: T0 - 14 * MIN, title: 'Request spike', text: 'n8n-workflows sent 3× its usual requests in the last 10 minutes.' },
  { status: 'serious', t: T0 - 38 * MIN, title: 'Blocked egress', text: 'The Claude process tried to reach sentry.io, which is not on the allowlist. The connection was refused.' },
  { status: 'warning', t: T0 - 81 * MIN, title: 'New SDK fingerprint', text: 'The cursor key was used by different software (OpenAI/Python instead of Cursor). If that was not you, rotate the key.' },
  { status: 'warning', t: T0 - 5 * HOUR, title: 'Cross-site requests refused', text: '3 requests from a web page (Origin https://example-site.test) were refused by the Origin check.' },
];
function addAlert(status, title, text) { ALERTS.unshift({ status, t: Date.now(), title, text }); updateAlertsPill(); }
function updateAlertsPill() {
  const p = document.getElementById('alerts-pill'); if (!p) return;
  const n = ALERTS.length;
  p.textContent = n ? `${n} alert${n === 1 ? '' : 's'}` : 'No alerts';
  p.classList.toggle('has', n > 0);
}
document.getElementById('alerts-pill').addEventListener('click', () => go('providers'));

const PROVIDER_INFO = {
  claude: { name: 'Claude subscription', plan: 'Max', inflight: 2, rows: [
    ['Sign-in', 'Managed by the claude CLI. sapi never reads it.'],
    ['Profile', 'Isolated: ~/.local/share/sapi/claude'],
    ['CLI version', 'claude 2.1.x · in the tested range · auto-update off'],
    ['Isolation', 'Sandboxed · scrubbed env · empty working dir · no tools, no MCP'],
    ['Egress', 'Anthropic API and sign-in hosts only, through the proxy'],
    ['Models', 'sonnet → claude-sonnet-5-5 · opus → claude-opus-5-5 · haiku → claude-haiku-5-5'],
  ] },
  chatgpt: { name: 'ChatGPT subscription', plan: 'Plus', inflight: 1, rows: [
    ['Sign-in', 'Sign in with ChatGPT · token refreshes in 41 min'],
    ['Token storage', 'macOS Keychain'],
    ['Data', 'store: false and stream: true on every call'],
    ['Limits', 'Estimated: the API reports no usage windows'],
    ['Egress', 'api.openai.com and auth.openai.com only, through the proxy'],
    ['Models', 'gpt → gpt-5 · gpt-mini → gpt-5-mini'],
  ] },
};
const LATER = [
  ['Anthropic API', '0.2', 'API key · daily spend cap required · native tools and parameters'],
  ['OpenAI API', '0.2', 'API key · daily spend cap required · store: false set in code'],
  ['Google Gemini API', '0.2', 'API key · daily spend cap required'],
  ['OpenRouter', '0.2', 'API key · spend cap · many models behind one key'],
  ['Bedrock · Vertex · Azure', '0.3', 'Short-lived cloud credentials · region required'],
  ['Ollama · vLLM · local servers', '0.3', 'No key needed · private addresses only with your opt-in'],
];
const EGRESS = [
  { host: 'api.anthropic.com', by: 'Claude', allowed: true, ok: 412, blocked: 0 },
  { host: 'Claude sign-in refresh host', by: 'Claude', allowed: true, ok: 2, blocked: 0, note: 'exact host recorded in Phase 0' },
  { host: 'api.openai.com', by: 'ChatGPT', allowed: true, ok: 188, blocked: 0 },
  { host: 'auth.openai.com', by: 'ChatGPT sign-in', allowed: true, ok: 3, blocked: 0 },
  { host: 'sentry.io', by: 'Claude process', allowed: false, ok: 0, blocked: 2 },
];

function providerCard(pid) {
  const P = PROVIDER_INFO[pid], paused = isPaused(pid);
  const sw = h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(!paused),
    disabled: PAUSED.all, title: PAUSED.all ? 'Resume everything first' : null,
    onclick: () => {
      PAUSED[pid] = !PAUSED[pid];
      if (PAUSED[pid]) {
        pausedAt[pid] = Date.now();
        addAlert('warning', 'Kill switch used', `${P.name} paused from the dashboard. ${P.inflight} in-flight request${P.inflight === 1 ? ' was' : 's were'} stopped; new requests get 503 provider_paused.`);
      }
      render();
    } }, h('span', { class: 'track' }), 'Accepting requests');
  const recheck = h('button', { type: 'button', class: 'linkbtn' }, 'Re-check');
  recheck.addEventListener('click', () => { recheck.textContent = 'Checked just now ✓'; });
  const signout = h('button', { type: 'button', class: 'linkbtn' }, 'Sign out');
  signout.addEventListener('click', () => { signout.textContent = `Run: sapi logout ${pid}`; });
  return h('div', { class: 'card pcard' },
    h('div', { class: 'lim-head' }, h('h3', null, P.name), h('span', { class: 'plan' }, P.plan),
      paused ? h('span', { class: 'health' }, statusIcon('warning'), 'Paused') : h('span', { class: 'health' }, statusIcon('good'), 'Connected')),
    h('dl', { class: 'kv' }, P.rows.map(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
    paused ? h('div', { class: 'pnote' }, statusIcon('warning'), h('span', null,
      PAUSED.all ? 'Everything is paused. ' : `Paused at ${hm(pausedAt[pid] || Date.now())}. `,
      'New requests get 503 provider_paused. Clients using model "auto" move to the other provider.')) : null,
    h('div', { class: 'pactions' }, sw,
      h('span', { class: 'muted', style: 'font-size:12px' }, paused ? '0 in flight' : `${P.inflight} in flight`),
      h('span', { style: 'margin-left:auto;display:inline-flex;gap:14px' }, recheck, signout)));
}
function securityChecks() {
  const blocked = EGRESS.reduce((s, e) => s + e.blocked, 0);
  const anyPaused = PAUSED.all || PAUSED.claude || PAUSED.chatgpt;
  const active = CLIENTS.filter(c => c.active);
  const oldest = Math.round((Date.now() - Math.min(...active.map(c => c.created))) / DAY);
  return [
    ['good', 'Network exposure', 'Listening on 127.0.0.1:8787 only · remote access off'],
    ['good', 'Host and Origin checks', 'On · 3 cross-site requests refused today'],
    ['good', 'Client keys', `${active.length} active · stored as hashes · oldest ${oldest} days`],
    ['good', 'Dashboard', 'Loopback only · admin session · CSRF token on every change'],
    [blocked ? 'warning' : 'good', 'Egress allowlist', `${EGRESS.filter(e => e.allowed).length} hosts allowed · ${blocked} blocked attempts today`],
    ['good', 'Secrets', 'macOS Keychain · ChatGPT token and admin token'],
    ['good', 'Claude isolation', 'Sandboxed · scrubbed env · empty working dir · no tools, no MCP'],
    ['good', 'Request log', 'Hash chain verified 10 min ago'],
    ['good', 'Claude CLI', '2.1.x · in the tested range · auto-update off'],
    [anyPaused ? 'warning' : 'good', 'Kill switches', anyPaused ? 'At least one provider is paused' : 'All providers accepting requests'],
    ['good', 'Telemetry', 'None. sapi never phones home.'],
  ];
}
function fillAlerts() {
  const el = document.getElementById('alerts-card'); if (!el) return;
  put(el,
    h('div', { class: 'card-head' }, h('h3', null, 'Alerts'), h('span', { class: 'sub' }, 'abnormal use, newest first'),
      ALERTS.length ? h('div', { class: 'right' }, h('button', { type: 'button', class: 'linkbtn', onclick: () => { ALERTS.length = 0; updateAlertsPill(); fillAlerts(); } }, 'Dismiss all')) : null),
    ALERTS.length ? ALERTS.map(a => h('div', { class: 'alert-row' }, statusIcon(a.status),
      h('div', null, h('b', null, a.title), ' · ', a.text),
      h('button', { type: 'button', class: 'linkbtn', onclick: () => { const i = ALERTS.indexOf(a); if (i >= 0) ALERTS.splice(i, 1); updateAlertsPill(); fillAlerts(); } }, 'Dismiss'),
      h('span', { class: 'at' }, `${when(a.t)} · ${ago(a.t)}`)))
      : h('div', { class: 'empty' }, 'No alerts. They fire on request spikes, blocked egress, refused cross-site requests, new SDK fingerprints, budget halts and kill-switch use.'),
    h('div', { class: 'foot-note' }, 'Can also go to a desktop notification or a webhook, if you turn that on.'));
}
function renderProviders(v) {
  v.append(
    h('div', { class: 'section-label' }, h('b', null, 'Providers'), 'kill switches stop in-flight requests and refuse new ones',
      h('button', { type: 'button', class: 'btn' + (PAUSED.all ? ' primary' : ''), onclick: () => {
        PAUSED.all = !PAUSED.all;
        if (PAUSED.all) addAlert('warning', 'Kill switch used', 'Everything paused from the dashboard. All new requests get 503 provider_paused.');
        render();
      } }, PAUSED.all ? 'Resume everything' : 'Pause everything')),
    h('div', { class: 'grid pgrid' }, providerCard('claude'), providerCard('chatgpt')),
    h('div', { class: 'section-label', style: 'margin-top:18px' }, h('b', null, 'Coming later'), 'direct providers plug into the same adapter interface'),
    h('div', { class: 'grid later-grid' }, LATER.map(([name, ver, desc]) => h('div', { class: 'card later-card' },
      h('div', { class: 'lh' }, h('h3', null, name), h('span', { class: 'ver' }, ver)),
      h('p', null, desc),
      h('button', { type: 'button', class: 'btn small', disabled: true, title: `Planned for ${ver}` }, 'Add provider')))),
    h('div', { class: 'grid main-row' },
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', null, 'Security posture'), h('span', { class: 'sub' }, 'the same checks as sapi doctor, kept live')),
        securityChecks().map(([st, lbl, det]) => h('div', { class: 'check-row' }, statusIcon(st), h('span', { class: 'lbl' }, lbl), h('span', { class: 'det' }, det)))),
      h('div', { class: 'card', id: 'alerts-card' })),
    h('div', { class: 'card mt' },
      h('div', { class: 'card-head' }, h('h3', null, 'Egress allowlist'), h('span', { class: 'sub' }, 'every outbound connection goes through sapi’s proxy · hosts come from provider manifests')),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 't' },
        h('thead', null, h('tr', null, h('th', null, 'Host'), h('th', null, 'Used by'), h('th', null, 'Status'), h('th', { class: 'num' }, 'Allowed today'), h('th', { class: 'num' }, 'Blocked today'))),
        h('tbody', null, EGRESS.map(e => h('tr', null,
          h('td', { class: 'mono' }, e.host, e.note ? h('span', { class: 'muted', style: 'font-family:system-ui;font-size:11.5px' }, ' · ' + e.note) : null),
          h('td', { class: 'muted' }, e.by),
          h('td', null, e.allowed ? h('span', { class: 'st' }, statusIcon('good'), 'Allowed') : h('span', { class: 'st' }, statusIcon('serious'), 'Blocked · not on the allowlist')),
          h('td', { class: 'num' }, fmtInt(e.ok)),
          h('td', { class: 'num' }, fmtInt(e.blocked))))))),
      h('div', { class: 'foot-note' }, 'Private, link-local and cloud-metadata addresses are always refused, even if a hostname resolves to one.')));
  fillAlerts();
}

const VIEWS = { overview: renderOverview, requests: renderRequests, clients: renderClients, providers: renderProviders };
const TITLES = {
  overview: ['Overview', 'How your subscriptions and apps are doing.'],
  requests: ['Requests', 'Every call your apps made through sapi. Prompts and replies are never stored.'],
  clients: ['Clients', 'Your apps, their keys and their budgets.'],
  providers: ['Providers & security', 'Your subscriptions, kill switches, safety checks and alerts.'],
};
let signinShown = false;
function renderSignin(v) {
  const input = h('input', { type: 'text', placeholder: 'Paste the code or the whole link', autocomplete: 'off', 'aria-label': 'Sign-in code or link' });
  v.append(h('div', { class: 'card signin' },
    h('h2', null, 'Sign in to the dashboard'),
    h('p', null, 'Run ', h('code', null, 'sapi dashboard'), ' in a terminal to open a signed-in link.'),
    h('p', { class: 'muted' }, 'Each link works once and expires after 5 minutes. If it opened in a different browser, paste the link or its code here:'),
    h('label', { class: 'field' }, h('span', null, 'Code or link'), input),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => { signinShown = false; render(); } }, 'Back to the mockup'),
      h('button', { type: 'button', class: 'btn primary', onclick: () => { signinShown = false; render(); } }, 'Sign in'))));
}
function render() {
  document.getElementById('tabs').hidden = signinShown;
  for (const id of ['alerts-pill', 'show-signin']) document.getElementById(id).hidden = signinShown;
  document.querySelector('.srv').hidden = signinShown;
  document.querySelector('.pill.mock').hidden = signinShown;
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === state.tab)));
  updateAlertsPill();
  if (signinShown) document.getElementById('alerts-pill').hidden = true;
  const v = document.getElementById('view');
  v.replaceChildren();
  hideTip(); chartHover = false;
  if (signinShown) { renderSignin(v); return; }
  const [title, sub] = TITLES[state.tab];
  v.append(h('h1', { class: 'page-title' }, title), h('p', { class: 'page-sub' }, sub));
  VIEWS[state.tab](v);
}
document.getElementById('show-signin').addEventListener('click', () => { signinShown = true; render(); window.scrollTo(0, 0); });
function go(tab) {
  state.tab = tab;
  try { history.replaceState(null, '', '#' + tab); } catch (e) {}
  render();
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => go(b.dataset.tab)));

/* ---------- drawer ---------- */
const drawer = document.getElementById('drawer'), overlay = document.getElementById('overlay'), modal = document.getElementById('modal');
function closeAll() {
  drawer.hidden = true; modal.hidden = true; overlay.hidden = true;
  if (state.drawerId) { state.drawerId = null; }
}
overlay.addEventListener('click', closeAll);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeAll(); });

function openDrawer(id) {
  const r = LOG.find(x => x.id === id); if (!r) return;
  const c = byId(r.client);
  state.drawerId = id;
  hideTip();
  let parts;
  if (r.status === 'error' && (r.kind === 'client_budget_exceeded' || r.kind === 'provider_window_exhausted' || r.kind === 'provider_paused')) parts = [['Rejected before queueing', r.total]];
  else if (r.status === 'error') parts = r.provider === 'claude'
    ? [['Queued', r.queueMs], ['CLI start', r.startMs], ['Failed after', r.total - r.queueMs - r.startMs]]
    : [['Queued', r.queueMs], ['Waiting for upstream', r.total - r.queueMs]];
  else parts = r.provider === 'claude'
    ? [['Queued', r.queueMs], ['CLI start', r.startMs], ['Model → first token', r.firstMs], ['Streaming', r.total - r.ttft]]
    : [['Queued', r.queueMs], ['Upstream → first token', r.firstMs], ['Streaming', r.total - r.ttft]];
  const total = parts.reduce((s, p) => s + p[1], 0) || 1;
  const barW = Math.min(440, innerWidth - 40);
  const bar = h('div', { class: 'segbar', role: 'img', 'aria-label': parts.map(p => `${p[0]} ${ms(p[1])}`).join(', ') },
    parts.map((p, i) => {
      const k = Math.min(4, i + 1), frac = p[1] / total, px = frac * barW;
      const label = ms(p[1]);
      const fits = px >= label.length * 6.4 + 14;
      return h('div', { style: `flex:${Math.max(frac, .006)} 1 0;background:var(--o${k});color:var(--o${k}-ink)`, title: `${p[0]}: ${label}` }, fits ? label : null);
    }));
  const legend = h('div', { class: 'seglegend' }, parts.map((p, i) => [h('span', { class: 'sw', style: `background:var(--o${Math.min(4, i + 1)})` }), h('span', null, p[0]), h('span', { class: 'num' }, ms(p[1]))]));
  const e = r.kind ? errKind(r.kind) : null;
  const kv = (pairs) => h('dl', { class: 'kv' }, pairs.filter(Boolean).map(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
  put(drawer,
    h('div', { class: 'dh' }, h('h2', null, r.id), h('button', { type: 'button', class: 'x', 'aria-label': 'Close', onclick: closeAll }, '×')),
    h('div', { class: 'muted', style: 'margin-top:4px' }, `${hms(r.t)} · ${c.name} · ${r.door} · ${r.stream ? 'streamed' : 'not streamed'}`),
    h('div', { style: 'margin-top:10px' }, statusCell(r)),
    h('h4', null, `Timeline · ${ms(r.total)}`), bar, legend,
    e ? h('div', null, h('h4', null, 'Error'), kv([['Kind', e.kind], ['HTTP', String(r.http)], ['What happened', e.msg]]), h('div', { class: 'hint' }, 'Fix: ' + e.fix)) : null,
    h('h4', null, 'Model and route'),
    kv([['Model requested', r.modelReq], ['Model used', r.modelUsed], ['Route', r.provider === 'claude' ? 'Claude · claude -p (stream-json)' : 'ChatGPT · Responses API'], ['Entry point', '/v1/' + (r.door === 'chat' ? 'chat/completions' : r.door)]]),
    h('h4', null, 'Usage'),
    kv([['Tokens in / out', r.inTok ? `${fmtInt(r.inTok)} / ${fmtInt(r.outTok)}` : '—'], ['Cache read', r.cacheRead ? fmtInt(r.cacheRead) : '—'],
      ['API-equivalent value', r.usd ? usd(r.usd) : '—'], r.provider === 'claude' ? ['CLI overhead', ms(r.overhead)] : null]),
    h('h4', null, 'Ignored parameters'),
    r.ignored.length ? h('div', null, h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, r.ignored.map(p => h('span', { class: 'flag mono' }, p))),
      h('div', { class: 'foot-note' }, 'Accepted but not applied, and sent back in the x-sapi-ignored-params header.')) : h('div', { class: 'muted' }, 'None'),
    h('h4', null, 'Client fingerprint'),
    kv([['Client', c.name], ['Key', c.prefix + '…'], ...(c.headers || []).map(([k, v]) => [k, v])]),
    h('div', { class: 'foot-note', style: 'margin-top:16px' }, 'The prompt and reply are not stored. Set log_bodies = true to keep them for 7 days.'));
  drawer.hidden = false; overlay.hidden = false; modal.hidden = true;
  drawer.scrollTop = 0; drawer.focus();
}

/* ---------- keys modal ---------- */
function newKey() {
  const a = new Uint8Array(18);
  (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach((_, i) => a[i] = Math.random() * 256);
  return 'sk-sapi-' + [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
  catch (e) { btn.textContent = 'Select and copy'; }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
}
function snippets(key) {
  return [
    ['Python · OpenAI', `from openai import OpenAI\n\nclient = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="${key}")\nr = client.chat.completions.create(\n    model="sonnet",\n    messages=[{"role": "user", "content": "Hello"}],\n)\nprint(r.choices[0].message.content)`],
    ['Node · OpenAI', `import OpenAI from "openai";\n\nconst client = new OpenAI({ baseURL: "http://127.0.0.1:8787/v1", apiKey: "${key}" });\nconst r = await client.chat.completions.create({\n  model: "sonnet",\n  messages: [{ role: "user", content: "Hello" }],\n});`],
    ['Anthropic SDK', `import Anthropic from "@anthropic-ai/sdk";\n\n// No /v1 here: the SDK adds /v1/messages itself.\nconst client = new Anthropic({ baseURL: "http://127.0.0.1:8787", apiKey: "${key}" });\nconst msg = await client.messages.create({\n  model: "sonnet",\n  max_tokens: 1024,\n  messages: [{ role: "user", content: "Hello" }],\n});`],
    ['LangChain', `from langchain_openai import ChatOpenAI\n\nllm = ChatOpenAI(\n    base_url="http://127.0.0.1:8787/v1",\n    api_key="${key}",\n    model="sonnet",\n)`],
    ['curl', `curl http://127.0.0.1:8787/v1/chat/completions \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"sonnet","messages":[{"role":"user","content":"Hello"}]}'`],
    ['Env vars', `export OPENAI_BASE_URL=http://127.0.0.1:8787/v1\nexport OPENAI_API_KEY=${key}\n\nexport ANTHROPIC_BASE_URL=http://127.0.0.1:8787\nexport ANTHROPIC_API_KEY=${key}`],
  ];
}
function showKey(c, key, rotated) {
  let which = 0;
  const pre = h('pre', { class: 'code' });
  const tabs = h('div', { class: 'seg snip-tabs', role: 'group', 'aria-label': 'Snippet' });
  const snips = snippets(key);
  const copySnip = h('button', { type: 'button', class: 'btn small' }, 'Copy');
  copySnip.addEventListener('click', () => copy(snips[which][1], copySnip));
  const draw = () => {
    tabs.replaceChildren(...snips.map((s, i) => h('button', { type: 'button', 'aria-pressed': String(i === which), onclick: () => { which = i; draw(); } }, s[0])));
    pre.textContent = snips[which][1];
  };
  draw();
  const copyKey = h('button', { type: 'button', class: 'btn small' }, 'Copy');
  copyKey.addEventListener('click', () => copy(key, copyKey));
  modal.replaceChildren(
    h('h2', null, rotated ? `New key for ${c.name}` : `Key for ${c.name}`),
    h('div', { class: 'keybox' }, h('code', null, key), copyKey),
    h('div', { class: 'warnline' }, statusIcon('warning'), h('span', null, rotated ? 'Copy it now. The old key stopped working the moment this one was made, and sapi keeps only a hash, so it can’t show this key again.' : 'Copy it now. sapi keeps only a hash, so it can’t show this key again.')),
    h('p', { style: 'margin-top:16px' }, 'Connect any SDK by pointing it at sapi:'),
    tabs, pre, h('div', { style: 'display:flex;justify-content:flex-end;margin-top:6px' }, copySnip),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => { closeAll(); render(); } }, 'Done')));
  modal.hidden = false; overlay.hidden = false; drawer.hidden = true;
}
function rotateKey(c) {
  const key = newKey();
  c.prefix = key.slice(0, 12);
  showKey(c, key, true);
}
function openAddClient() {
  const name = h('input', { type: 'text', placeholder: 'e.g. obsidian-plugin', autocomplete: 'off', 'aria-label': 'Client name' });
  const rq = h('input', { type: 'number', min: 0, placeholder: 'none' });
  const wp = h('input', { type: 'number', min: 0, placeholder: 'none' });
  const rpm = h('input', { type: 'number', min: 0, placeholder: 'none' });
  const mc = h('input', { type: 'number', min: 0, placeholder: 'none' });
  const err = h('span', { class: 'errtext' });
  const create = () => {
    const n = name.value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(n)) { err.textContent = 'Use 2–32 lowercase letters, digits or dashes.'; name.focus(); return; }
    if (CLIENTS.some(c => c.name === n)) { err.textContent = 'A client with that name already exists.'; name.focus(); return; }
    const key = newKey();
    const c = { id: n, name: n, sdk: 'not seen yet', color: CLIENTS.length + 1, weight: .3, claudeShare: .7, tok: 1, prefix: key.slice(0, 12), created: Date.now(),
      budget: { reqDay: rq.value === '' ? null : Number(rq.value), tokDay: wp.value === '' ? null : Number(wp.value), rpm: rpm.value === '' ? null : Number(rpm.value), maxConc: mc.value === '' ? null : Number(mc.value) }, active: true, headers: [] };
    CLIENTS.push(c);
    showKey(c, key, false);
  };
  name.addEventListener('keydown', e => { if (e.key === 'Enter') create(); });
  modal.replaceChildren(
    h('h2', null, 'Add a client'),
    h('p', null, 'Each app gets its own key, so its usage, budget and errors are tracked on their own.'),
    h('label', { class: 'field' }, h('span', null, 'Name'), name, err),
    h('div', { class: 'row2' },
      h('label', { class: 'field' }, h('span', null, 'Requests per day (optional)'), rq),
      h('label', { class: 'field' }, h('span', null, 'Tokens per day (optional)'), wp)),
    h('div', { class: 'row2' },
      h('label', { class: 'field' }, h('span', null, 'Requests per minute (optional)'), rpm),
      h('label', { class: 'field' }, h('span', null, 'Max at once (optional)'), mc)),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: closeAll }, 'Cancel'), h('button', { type: 'button', class: 'btn primary', onclick: create }, 'Create key')));
  modal.hidden = false; overlay.hidden = false; drawer.hidden = true;
  name.focus();
}

/* ---------- live simulation ---------- */
function tick() {
  if (!state.live || document.hidden) return;
  const req = makeReq(Date.now(), SEQ++);
  LOG.unshift(req);
  if (LOG.length > 600) LOG.pop();
  for (const k in SERIES) {
    const last = SERIES[k][SERIES[k].length - 1];
    const x = last.by[req.client] || (last.by[req.client] = { claude: 0, chatgpt: 0 });
    x[req.provider] += 1;
  }
  const c = byId(req.client);
  if (c && c.sdk === 'not seen yet') c.sdk = 'openai-python';
  if (state.tab === 'overview') {
    fillKpis();
    if (!chartHover && !state.chartTable) fillChart();
    fillClientsCard();
    if (matchFilters(req)) fillLive(req.id);
  } else if (state.tab === 'requests') {
    if (matchFilters(req, true)) fillReqLog(req.id);
  } else if (state.tab === 'clients' && !state.editing) {
    fillKeys();
  }
}
setInterval(tick, 2600);

// Redraw the SVG charts whenever their box width changes (window resize, pane resize, late layout).
let rz;
function redrawCharts() {
  if (state.tab !== 'overview') return;
  for (const pid of ['claude', 'chatgpt']) {
    const b = document.getElementById('spark-' + pid);
    if (b && Number(b.dataset.w) !== Math.max(240, b.clientWidth)) drawSpark(pid);
  }
  const cb = document.querySelector('#chart-card .chart');
  if (cb && !chartHover && Number(cb.dataset.w) !== Math.max(280, cb.clientWidth)) fillChart();
}
const schedule = () => { clearTimeout(rz); rz = setTimeout(redrawCharts, 100); };
if ('ResizeObserver' in window) new ResizeObserver(schedule).observe(document.getElementById('view'));
window.addEventListener('resize', schedule);

render();
})();
