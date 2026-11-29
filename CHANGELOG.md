# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

**AI changes** lists anything that adds a provider or model, or widens what sapi or its child
processes can reach (hosts, files, tools). ARI-42 GOV-3 asks for this even though sapi has no
customers.

## [Unreleased]

### Added
- Phase 0 foundations: repository skeleton, community files, CI with pinned actions, ARI-42 record,
  Claude CLI probe scripts and sanitized stream fixtures.
- Phase 1 secure core: `sapi start`, `sapi login claude`, `sapi status`, `sapi clients`,
  `sapi pause`/`resume`. `POST /v1/chat/completions` (streamed and not), `GET /v1/models`,
  `GET /healthz`. Host and Origin checks, body limits, security headers, scoped client keys stored
  as hashes, per-key rate limits, daily budgets, concurrency caps, fair scheduling, kill switches,
  and a hash-chained request and event log with no bodies.
- Phase 2 setup: `sapi setup` (guided, or `--yes` with a flag for every prompt and `--env-file`
  for a 0600 key file), `sapi doctor` (`--json`, `--offline`), `sapi connect`, `sapi service
  install|uninstall|status`, `sapi start`/`stop` for the background service (launchd agent on
  macOS, systemd user unit with lingering on Linux), `sapi uninstall [--purge]`.
  `scripts/install.sh` verifies the SHA-256 (and the cosign signature when present) and installs
  to `~/.local/bin` without root. `docs/vm-setup.md`.
- Security suite in `test/security/` and contract tests with openai-node, openai-python and
  LangChain. `scripts/e2e/real-claude.ts` runs the same SDKs against a real signed-in subscription.
- Phase 3: the ChatGPT subscription through Sign in with ChatGPT. `sapi login chatgpt` (browser,
  `--ssh` tunnel for VMs, `--export`/`--import` to move a sign-in), `sapi logout chatgpt` (revokes
  at OpenAI); ChatGPT in `setup`, `status`, `doctor` and `uninstall --purge`. A secret store for
  provider sign-ins (Keychain or Secret Service, `systemd-creds`, or a 0600 file; `[secrets]
  backend`). `POST /v1/responses` (OpenAI Responses, stateless) and `POST /v1/messages` (Anthropic
  Messages), with errors in each caller's format. `auto` routing across providers; `[chatgpt]`
  timeouts and concurrency. Contract tests with the Anthropic SDK and openai-node and -python
  Responses.
- Phase 4: the dashboard. `sapi dashboard` opens it with a one-time sign-in link (the session is an
  HttpOnly, SameSite=Strict cookie plus a CSRF token). Overview with each subscription's windows
  and a burn-rate projection, request and token totals, time to first token, requests by client,
  errors by kind and a live feed; the request log with a per-request drawer; clients and keys (add,
  rotate, disable, budgets); providers with kill switches, security posture checks, alerts and the
  egress allowlist. `sapi alerts` lists the same alerts: blocked egress, kill switches, budget halts,
  rate limits, usage limits, bad keys, refused cross-site requests, failed dashboard sign-ins,
  request spikes, new SDK fingerprints, an unsafe Claude start and log tampering. Refused
  Host/Origin requests are now recorded (throttled). `scripts/e2e/dashboard-demo.ts`.
- Phase 5: tool calling and structured JSON output, for all three API formats and both
  subscriptions. Chat Completions takes `tools`, `tool_choice` (including `allowed_tools`),
  `parallel_tool_calls`, `response_format` (`json_object`, `json_schema`), assistant `tool_calls`
  and `tool` messages; Responses takes function `tools`, `tool_choice`, `parallel_tool_calls`,
  `text.format`, `function_call` and `function_call_output` items; Messages takes client `tools`,
  `tool_choice` (`auto`, `any`, `tool`, `none`, `disable_parallel_tool_use`), `output_config.format`,
  `tool_use` and `tool_result` blocks. Streamed and not, in each API's own event shapes. sapi never
  runs a tool: calls go back to the app. Every tool call and JSON answer is checked against the
  app's schema first (an in-tree JSON Schema checker, run in a worker thread with a time limit);
  one that doesn't fit is refused with the new `invalid_output` (HTTP 502, or an error event once a
  stream has started). Checks run as one batch per answer, shared fairly between apps, and are
  dropped when the request is aborted; an answer may hold at most 128 calls, and the tool name
  `StructuredOutput` is reserved (the `claude` CLI's own). ChatGPT uses OpenAI's own
  function calling; Claude imitates it through the CLI's `--json-schema` with fixed envelopes. The
  request log records tool use as counts and checked tool names only, and a thirteenth alert,
  "Invalid model output", fires on refused answers. Contract tests with openai-node and -python,
  LangChain, both Anthropic SDKs and the Vercel AI SDK; security evals in
  `test/security/tools.test.ts`; `scripts/e2e/real-tools.ts` runs the round trips against real
  subscriptions. The examples gained a tool call each.
- `examples/`: one small program per supported SDK (openai-python, openai-node, Anthropic Python
  and TypeScript, LangChain, Vercel AI SDK) and `examples/run.sh` to run them all with a client
  key. Their SDKs are locked like sapi's own: exact versions with hashes, at least 7 days old,
  checked by `test/unit/repo-policy.test.ts`.

### Changed
- The README now leads with SAPI's tagline, "Use your AI Subscription inference in all your AI
  apps", and explains SAPI (Subscription API) for newcomers: what it is and why, a diagram,
  what you need, a step-by-step quick start (including a `sapi` shortcut, since there's no installer
  yet), the models and endpoints, everyday commands, the dashboard, fair use, privacy and status.
- The dashboard has a new look, light theme only: warm paper, white cards and pastel panels, a
  serif for headings and numbers, pill-shaped controls, a side menu with icons on wide screens, a
  title and one plain sentence at the top of each section, and the landing page's painted sky on the
  sign-in screen. Every feature stays; dark mode is gone. Fonts are the system's own, so the
  dashboard still loads nothing from elsewhere.
- `site/`: the website at https://sapi.motiontic.com, static files served by Cloudflare Workers:
  the landing page and a clickable dashboard demo with sample data at `/demo/`. Fonts are served
  from the site itself, the only script is the demo's own file, and a strict Content-Security-Policy
  is sent on every page; `test/unit/site.test.ts` checks all of it. No analytics.
- Docs at https://sapi.motiontic.com/docs/, in the site's look: getting started, connecting apps,
  models and endpoints, keys and limits, the dashboard, ChatGPT, Linux, commands, troubleshooting,
  and privacy and security. Built from `site/docs/` by `bun site/build-docs.ts`.
- The dashboard is tidier: one line per alert and check (details on hover or click), short helper
  text, alerts first on Providers & security, and a two-line status in the menu.

- Requests with tools the provider would run itself (web search, file search, code execution, MCP
  connectors, shell, Anthropic's bash and text editor, …), custom free-form tools or the legacy
  `functions` parameter are still refused with 400, now with a message saying why. A Responses
  `item_reference` gets a stateless hint (with the Vercel AI SDK, set `store: false`).
- `parallel_tool_calls` and `tool_choice` are honoured now, so they're no longer listed in
  `x-sapi-ignored-params`.

### Removed
- GitHub Actions workflows (CI, CodeQL, gitleaks, dependency review, Scorecard, ARI-42 gate), at
  the owner's request. `bun run ci` runs the same checks locally: install with the lockfile,
  lint, types, tests with the sandbox suite required, a compiled binary, the ARI-42 scan and
  gate, gitleaks and the sign-off check.

### AI changes
- Tool calling and JSON output (Phase 5) add no provider, model or host, and sapi runs no tools.
  What reaches the providers grows: the tools an app declares (names, descriptions, parameter
  schemas), its JSON schema, and the tool calls and results in its conversation. ChatGPT gets them
  as Responses `tools`, `tool_choice`, `text.format` and function-call items (function tools only;
  never a tool OpenAI would run). Claude gets them in the system-prompt file and the prompt, through
  the new templates `tools-v1` and `transcript-v2`; plain chats keep `transcript-v1` byte for byte.
- The Claude child, for tool and JSON requests only, gets `--json-schema` with one of three fixed
  envelopes from sapi's source, which gives it the CLI's own output-only `StructuredOutput` tool.
  The init check allows exactly that tool for those requests and nothing else; the child still
  has no tool that can act. When the model writes a call straight to an app's tool by name, the CLI
  refuses it (it has no such tool) and sapi reads the call from the stream for the output check.
- The dashboard (Phase 4) adds no provider, model, host or tool. It shows request metadata in a
  browser on loopback; prompts and replies are still never stored.
- Provider `chatgpt-sub`: the ChatGPT subscription through Sign in with ChatGPT. sapi itself (no
  child process) calls `https://api.openai.com/v1/responses` with `store: false`, and
  `auth.openai.com` for sign-in, refresh, signing keys and revocation, through a second egress
  proxy that allows only those two hosts. Models are the ones the plan lists, pinned per alias.
  The user's ChatGPT tokens are kept in the secret store.
- Two new entry points, `/v1/responses` and `/v1/messages`, reach the same providers; neither adds
  tools or new hosts.
- `sapi setup` can install the `claude` CLI (the tested version, 2.1.332) with Anthropic's official
  installer, after the user says yes. The installer runs outside sapi's sandbox, as installing it
  by hand would, with sapi's profile as its config folder.
- Provider `claude-sub`: the Claude subscription through the unmodified `claude` CLI (tested
  2.1.332), run with no tools and no MCP servers inside sandbox-exec (macOS) or bwrap / a systemd
  user service (Linux). Outbound hosts: `api.anthropic.com`, `platform.claude.com`, `claude.ai`,
  `claude.com`, through sapi's egress proxy only.
- On macOS with CLI sign-in, the Claude child can also write `~/Library/Keychains` (through one link
  in its otherwise empty per-request `HOME`): the CLI keeps its sign-in in the login keychain and
  saves refreshed tokens there.
- Default model aliases `haiku`, `sonnet`, `opus` → `claude-haiku-5-5`, `claude-sonnet-5-5`,
  `claude-opus-5-5`.
- Prompt template `transcript-v1` for multi-turn chats (single messages are passed unchanged).
