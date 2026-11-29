# Working on sapi

sapi is a local, single-user LLM gateway that runs your own Claude and ChatGPT subscriptions behind
OpenAI- and Anthropic-compatible endpoints. It handles people's subscription access, so the security
rules below come before anything else.

## Commands

```bash
bun install --frozen-lockfile
bun run check        # biome lint + format check, tsc, bun test
bun run ari42        # ARI-42 gate (report mode until the 0.1 release)
bun run ci           # everything that must pass before a push (there is no hosted CI)
```

## Rules that are never relaxed

- Never read, store, log or forward the Claude login (anything under a Claude config directory,
  `CLAUDE_CODE_OAUTH_TOKEN` except passing it through to the `claude` child in `--claude-auth env`
  mode). Sign-in happens inside the unmodified `claude` CLI.
- Bind `127.0.0.1` only by default; every endpoint needs a client key or the admin session.
- Child processes get an explicit, minimal environment and an empty working directory. Never spread
  `process.env` into a child.
- Spawn with argv arrays, never a shell. Client-supplied text (model names, system prompts, content)
  must never become a command-line flag, a file path or a host.
- Never use permission-bypass flags (`--dangerously-skip-permissions`, `bypassPermissions`,
  `--yolo`) anywhere.
- No telemetry, no phoning home.
- New dependencies need a reason; check the package exists, is the intended one and isn't brand new.
- Fixtures and logs must not contain personal data, keys or prompt content.
  `test/unit/claude-fixtures.test.ts` enforces this for recorded CLI fixtures.

## Where things are

- `src/` gateway code: `server.ts` and `http-guards.ts` (HTTP surface), `gateway.ts` (request
  pipeline), `auth.ts`, `budgets.ts`, `killswitch.ts`, `scheduler.ts`, `meter.ts` and `db.ts`
  (policy and logs), `egress-proxy.ts` and `ssrf.ts` (outbound), `sandbox/` (launchers),
  `providers/` (adapters and manifests), `prompts/` (versioned templates), `doors/` (API formats),
  `setup/` (setup, doctor, connect, uninstall, the launchd and systemd service, the Claude
  installer hand-off).
- `src/secrets.ts` (where provider sign-ins live), `src/egress-fetch.ts` (sapi's own outbound
  calls), `src/doors/` (one file per API format, sharing `types.ts`), `src/providers/chatgpt-sub/`
  (Sign in with ChatGPT and the Responses API).
- Tool calling and JSON output (Phase 5): `src/doors/tools.ts` (what the doors share),
  `src/json-schema.ts` (the schema checker), `src/output-guard.ts` (the output check every answer
  passes), `src/output-check.ts` and `src/output-check-worker.ts` (the checks run in a worker with
  a time limit; the release build embeds the worker as a second entry point),
  `src/prompts/tools-v1.ts` and `transcript-v2.ts` (Claude's imitated tools). sapi never runs a
  tool, and client tool text never goes on the `claude` command line: `--json-schema` only ever
  carries the constants in `tools-v1.ts`.
- `src/dashboard/`: the admin session (`admin.ts`), the admin API (`api.ts`), its numbers and cards
  (`stats.ts`, `views.ts`), the live feed (`live.ts`), `sapi dashboard` and `sapi alerts`
  (`cli.ts`), the shared API types (`types.ts`) and the browser code in `ui/`.
  `ui.generated.ts` is built from `ui/` by `bun scripts/build-ui.ts`: never edit it by hand, and
  rebuild after any UI change (a test fails otherwise). `src/alerts.ts` (LOG-2 rules) and
  `src/limits.ts` (usage windows and the projection).
- The dashboard renders request-derived text (user agents, SDK headers, hosts) as text only:
  never `innerHTML` or any HTML from data, no inline scripts or styles, nothing loaded from
  elsewhere. `test/unit/dashboard-ui.test.ts` checks this.
- `test/unit/`, `test/security/` (ARI-42 security evals; never skip them: `bun run ci` refuses to), `test/contract/`
  (real SDKs against the fake provider and a fake OpenAI), `test/fixtures/` (`fake-openai.ts`).
- Never read, log or print the ChatGPT tokens; they live only in the secret store, and tests use
  `test/fixtures/fake-openai.ts` instead of a real account.
- `scripts/install.sh` (checksum-verifying installer), `scripts/build-release.ts`,
  `scripts/e2e/real-claude.ts`, `real-chatgpt.ts` and `dashboard-demo.ts` (end-to-end against a real subscription),
  `scripts/build-ui.ts` (the dashboard bundle), `scripts/phase0/` probes,
  `docs/` findings and design notes.
- `site/`: the public website (sapi.motiontic.com), static files only, deployed with `wrangler deploy`
  from that folder. Docs pages are edited in `site/docs/` and built with `bun site/build-docs.ts`.
  It loads nothing from elsewhere and runs no inline script; `test/unit/site.test.ts`
  checks this. The dashboard demo in `site/public/demo/` uses fake data; the real dashboard never
  leaves 127.0.0.1.
- `examples/`: one program per supported SDK against a running sapi, with its own locked
  dependencies (`examples/node/bun.lock`, `examples/python/requirements.txt` with hashes). They
  read the key from the environment; never write a key into them.
- Tests that start a gateway bind loopback ports; a sandboxed shell may need local binding allowed.
- `ARI42.md` is the security record. Update it in the same change as the code it describes.

<!-- ari42:start -->
## ARI-42 agent security (required)

The `ari42` skill is the primary guideline for all development and agent work in this project.
Use it by default; do not wait to be asked.

Before any task that touches AI or agent code (LLM calls, prompts, tools or function calling, MCP
servers or clients, A2A, agent SDKs and frameworks, RAG, memory or vector stores, code execution
or sandboxes, model providers or gateways, skills or plugins, chat UIs that render model output,
agent config such as AGENTS.md, CLAUDE.md, .mcp.json or hooks, or AI steps in CI):

1. Load the `ari42` skill (`.agents/skills/ari42/SKILL.md`) and follow its workflow.
2. Read `ARI42.md` at the project root for the in-scope requirements. If it is missing, create it
   (skill step 1) before the first change.
3. Plan the change against the requirements it touches, build the controls in by default, and
   prove each one with a test.
4. Run `python3 .agents/skills/ari42/scripts/ari42_scan.py check .` and fix or justify every finding.
5. Update `ARI42.md` and tell the user the status of each requirement the change touched.

Never weaken an in-scope requirement silently. If a request would break one, explain the risk,
offer the secure alternative, and record any accepted exception in `ARI42.md`.
<!-- ari42:end -->
