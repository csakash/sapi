# Phase 4 notes: dashboard, limits, alerts

Date: 2026-11-28. Branch: `phase-4-dashboard`.

## Built

| Area | Files | Tests |
|---|---|---|
| Admin sign-in: `sapi dashboard` makes a one-time code (hash only, 5 minutes, single use) and opens the browser through a 0600 redirect file; the page trades it for an HttpOnly, SameSite=Strict cookie plus a CSRF token; sessions in memory (24 h, 8 h idle, 8 at most); failed sign-ins throttled and recorded | `src/dashboard/admin.ts`, `src/dashboard/cli.ts` | `test/security/dashboard.test.ts`, `test/unit/dashboard-server.test.ts` |
| Admin API: overview, request log and detail, clients (add, rotate, disable, budgets), providers (readiness, re-check), kill switches, alerts and dismissals, the live feed; strict Zod bodies and queries; every change an event with `actor: "dashboard"` | `src/dashboard/api.ts`, `src/dashboard/types.ts`, `src/dashboard/live.ts`, `src/dashboard/index.ts` | `test/security/dashboard.test.ts`, `test/security/auth-everywhere.test.ts` |
| Numbers: KPIs with the previous period, requests by client in local-time buckets, errors by kind, per-client rows, the searchable request log; fixed SQL with named parameters only | `src/dashboard/stats.ts` | `test/unit/dashboard-server.test.ts` |
| Limits: the latest reading of each window, the 30-minute pace projection, sapi's share of the window by client | `src/limits.ts`, `src/dashboard/views.ts` | `test/unit/dashboard-server.test.ts` |
| Providers and posture: readiness, isolation, egress hosts and counts, the hash chain (verified at most every 10 minutes), kill switches | `src/dashboard/views.ts` | `test/security/dashboard.test.ts` |
| Alerts (LOG-2): 12 rules over the hash-chained logs, dismissals as events; `sapi alerts`; refused Host/Origin requests recorded (throttled) | `src/alerts.ts`, `src/server.ts` | `test/unit/alerts.test.ts`, `test/unit/cli.test.ts` |
| The page: the mockup made real, text-only rendering, no inline code, strict CSP; built into `src/dashboard/ui.generated.ts` by `scripts/build-ui.ts` | `src/dashboard/ui/`, `scripts/build-ui.ts` | `test/unit/dashboard-ui.test.ts`, `test/unit/ui-build.test.ts` |
| End-to-end demo with real traffic | `scripts/e2e/dashboard-demo.ts` | — |

## Verified here (macOS 26.2)

- `bun run ci`: all checks (numbers in the change summary). The UI was also run in a real browser
  under the exact CSP against a fake API while it was built: no CSP violations, no script errors,
  no horizontal scroll at 375 px.
- **The dashboard with real traffic** (`bun scripts/e2e/dashboard-demo.ts`: a throwaway gateway
  using sapi's Claude profile and the ChatGPT sign-in; config and request log untouched), opened in
  a browser with the one-time link:
  - three clients through three doors: notes-app (Anthropic SDK, `/v1/messages`, haiku), scripts
    (openai-node chat, gpt), agent (openai-node Responses, `auto` → haiku);
  - a **budget halt**: scripts' fifth call of the day got 429 `client_budget_exceeded`; its budget
    meter read 4 / 4 and the "Budget halt" alert fired;
  - a **kill switch** from the CLI (503 `provider_paused`, "Kill switch used … from the command
    line"), and again from the dashboard's switch: the card showed Paused, a real call got 503,
    the alert said "from the dashboard", and resuming restored it;
  - a **blocked egress** attempt (`CONNECT example.com:443` to the Claude proxy): refused, shown in
    the egress table and as a serious "Blocked egress" alert;
  - a **limit projection** from Claude's reported 5-hour window, read on every call: after five
    minutes of one call a minute the card read "No growth in the last 30 minutes. At this pace
    you'll stay at 0% until the window resets", with the dashed line on the sparkline (the plan's
    real window stayed at 0%; the demo was stopped there, after 5 of its 6 minutes);
  - a client added from the dashboard (key shown once, with connect snippets), then a real call with
    a hostile user agent and SDK headers (`<img src=https://attacker.example/… onerror=…>`, a
    markdown image, `<script>`, `javascript:`): the drawer showed them as plain text; the page had
    no `img`, `a`, `iframe` or `on…` attribute, loaded nothing but its own script from 127.0.0.1,
    made no request to `attacker.example` and logged no console error. The "New SDK fingerprint"
    alert fired when the same key was then used by curl.

## Not verified yet

- **Linux**: the dashboard is platform-neutral, but `sapi dashboard`'s `xdg-open` path and the SSH
  hint haven't run on a real VM.
- **Safari and Firefox**: checked in Chromium only (the redirect file's meta refresh from `file://`
  in particular).
- **A real usage-limit alert and a real request spike**: tested against fakes only. Likewise the
  projection's "you'll hit 100%" warning: the real window stayed at 0%.
- **Long histories**: the queries are indexed and bounded, but haven't met months of data.

## Decisions and changes from the plan

- **No Preact.** The plan said Preact; the page is plain TypeScript with two small DOM helpers that
  only ever create text nodes, so there is no new dependency and nothing that parses HTML.
- **The CSRF token is needed on reads too**, not only on writes. Browsers send 127.0.0.1 cookies
  to every port, so the cookie alone would let another local web server read the dashboard; the
  token lives in localStorage, which is per origin, port included. For the same reason the live
  feed is read with `fetch` (which can send the header) rather than EventSource.
- **The sign-in code never goes on a command line.** `open`/`xdg-open` arguments are visible to
  other users, so the browser opens a 0600 redirect file instead (as Jupyter does), deleted once
  the code is used. A top-level navigation to `/` is the one cross-site request allowed, since the
  page holds no data and the redirect file's request looks cross-site.
- **The cookie is named after the port**, so two sapi instances on one machine (the service and a
  test gateway) don't sign each other out.
- **Alerts are computed from the logs**, not stored: nothing to drift or edit, and a dismissal is
  an event that only hides an alert until it happens again. They show on the dashboard and in
  `sapi alerts`; desktop notifications and webhooks aren't built (a webhook would be a new
  outbound host).
- **No "share of the Claude window" budget yet.** The plan lists it, but the window counts all of
  the user's Claude use, not only sapi's, so a per-client cap would be a guess. The dashboard shows
  sapi's share; budgets stay requests, tokens, rate and concurrency.
- **ChatGPT has no projection**: OpenAI reports no windows, so the card says so instead of
  inventing an estimate.
