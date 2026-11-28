# The dashboard

```bash
sapi dashboard
```

This opens the dashboard in your browser, already signed in. The link it prints works once, for
five minutes. On a machine reached over SSH it prints the link and the port-forward command instead:

```bash
ssh -N -L 8787:127.0.0.1:8787 you@vm
```

Run that on your laptop, then open the link there.

## What it shows

| Tab | What's on it |
|---|---|
| Overview | Subscription limits first (Claude's 5-hour and weekly windows, the projection, sapi's share by client), then requests, success rate, tokens, API-equivalent value, time to first token and CLI overhead for the chosen range, client and provider; requests by client; errors by kind; clients; live requests |
| Requests | The request log (metadata only: no prompts or replies are stored), searchable, with a drawer per request: timeline, usage, ignored parameters, SDK fingerprint, the error and its fix |
| Clients | Keys (prefix only), budgets, rotate, disable, add, and connect snippets for a new key |
| Providers & security | Each provider with its kill switch and readiness, security posture checks, alerts, and the egress allowlist with blocked attempts |

The limit projection is a straight line through the last 30 minutes of window readings; Claude
reports the windows on every call. OpenAI reports none, so ChatGPT shows only whether a usage limit
paused it.

## Alerts

Also listed by `sapi alerts`. Every rule runs over the hash-chained logs, and a dismissal is
recorded as an event. An alert comes back if it happens again.

| Alert | Fires when | Severity |
|---|---|---|
| Blocked egress | a provider process tried a host that isn't on its allowlist | serious |
| Kill switch used | anything was paused, from the CLI or the dashboard | warning |
| Budget halt | a client hit its daily request or token budget | warning |
| Rate limit reached | a client was refused 10 times in an hour by its rate limit or concurrency cap | warning |
| Usage limit reached | Claude or ChatGPT reported its plan limit | warning |
| Requests with bad keys | 5 or more calls with a missing or invalid key in an hour | warning |
| Cross-site requests refused | a web page, or a request with a foreign Host header, was refused | warning |
| Failed dashboard sign-in | a sign-in used a wrong or expired code | serious |
| Request spike | a client sent 30+ requests in 10 minutes, 3× its usual rate | warning |
| New SDK fingerprint | a key was used by different software than usual (often a leaked key) | warning |
| Unsafe Claude start stopped | a Claude process came up with tools or MCP servers and was stopped | critical |
| Log tampering detected | the request or event log's hash chain is broken | critical |

## Security (ARI-42 MCP-3, INJ-3)

- **Loopback only**, behind the same Host and Origin checks as the API. A client key can never
  call the dashboard or `/api/*`.
- **Sign-in.** `sapi dashboard` stores only the SHA-256 of a 256-bit one-time code, which is used
  once and expires after five minutes. The browser is pointed at a private redirect file (0600,
  deleted once the code is used), so the code never appears on a command line, where other users
  of the machine could read it.
- **Session.** An HttpOnly, SameSite=Strict cookie plus a CSRF token on every `/api` call. Browsers
  send 127.0.0.1 cookies to every port, so a page served by another program on this machine could
  receive the cookie. It can't read the token, which localStorage keeps per origin, port included.
  Sessions are held in memory: they last up to 24 hours (8 idle), and a restart ends them.
- **No injected scripts.** The page is static and served with
  `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'`. It
  has no inline script and loads nothing from elsewhere. Request-derived text (user agents, SDK
  headers, blocked hosts) is put on the page as plain text, never as HTML.
- **Changes are logged.** Adding, rotating, disabling or re-budgeting a key, and every kill switch,
  is an event with `actor: "dashboard"`, in the same hash-chained log as the CLI's changes.
