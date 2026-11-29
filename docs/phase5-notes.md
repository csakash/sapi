# Phase 5 notes: tool calling and JSON output

Date: 2026-11-29. Branch: `claude/optimistic-kapitsa-512e82`. Design: `docs/phase5-design.md`
(approved by the owner before the build; it notes where the build changed it).

## Built

| Area | Files | Tests |
|---|---|---|
| Canonical shape: tool specs, tool choice, output format, tool calls and results, `tool_call` and `progress` events, the `invalid_output` error (502) | `src/canonical.ts`, `src/doors/types.ts` | `test/unit/tools.test.ts` |
| Doors: tools, tool choice (`allowed_tools` too), parallel calls, JSON output and tool history in each API's own shapes; tool-call answers and streams; provider-run tools, custom tools and legacy `functions` refused | `src/doors/chat.ts`, `responses.ts`, `messages.ts`, `tools.ts` | `test/unit/tools.test.ts`, `test/unit/doors.test.ts` |
| The JSON Schema checker: request-time shape, size and keyword checks; an interpreter for validation (no code generation) | `src/json-schema.ts` | `test/unit/tools.test.ts` |
| Output checks in a worker thread with a 2 s limit, restarted on overrun, embedded in the release binary | `src/output-check.ts`, `src/output-check-worker.ts`, `scripts/build-release.ts` | `test/unit/tools.test.ts`, `test/security/tools.test.ts` |
| The output check between every adapter and every door: declared tools only, tool choice, parallel calls, arguments and JSON against the caller's schema, sapi's own call IDs, all-or-nothing calls | `src/output-guard.ts`, `src/gateway.ts` | `test/unit/tools.test.ts`, `test/security/tools.test.ts` |
| Claude: fixed `--json-schema` envelopes, the `tools-v1` system section, `transcript-v2`, the parser's structured mode (envelope, direct calls by name, refused envelopes) | `src/prompts/tools-v1.ts`, `transcript-v2.ts`, `index.ts`, `src/providers/claude-sub/` | `test/security/tools.test.ts`, `test/unit/tools.test.ts` |
| ChatGPT: function tools, tool choice, parallel calls, `text.format` and function-call items upstream; function calls read from the stream | `src/providers/chatgpt-sub/adapter.ts` | `test/unit/tools.test.ts`, `test/security/tools.test.ts` |
| Fakes: `fake-tools-1` (good and bad calls and JSON), function calls on the fake OpenAI, structured and direct-call modes for the fake `claude` | `src/providers/fake/adapter.ts`, `test/fixtures/` | — |
| Logging and alerts: `tool_calls_json` (counts and checked names), template versions, the "Invalid model output" alert | `src/meter.ts`, `src/alerts.ts`, `src/dashboard/ui/errors.ts` | `test/security/tools.test.ts`, `test/unit/alerts.test.ts` |
| Contract tests: openai-node (chat, Responses, `parse` with Zod), the Anthropic SDK, the Vercel AI SDK, openai-python, LangChain and the Anthropic Python SDK, each against the fake provider and ChatGPT on the fake OpenAI | `test/contract/tools.test.ts` | — |
| Real-subscription check | `scripts/e2e/real-tools.ts` | — |
| Examples: one tool call per SDK program | `examples/` | run against the fake provider |

## Verified here (macOS 26.2, Bun 1.3.14, claude 2.1.332)

- `bun run ci`: all checks (numbers in the change summary). The ARI-42 scan is clean.
- **Real subscriptions** (`bun scripts/e2e/real-tools.ts`, a throwaway gateway; config, keys and
  request log untouched), 2026-11-29: Claude (`haiku`) 6 of 6 and ChatGPT (`gpt`) 6 of 6. Each ran
  a weather-tool round trip through Chat Completions, streamed Chat Completions with a forced
  tool, Responses and the Anthropic SDK's streamed Messages, plus a JSON answer through Chat
  Completions (`parse` with a Zod schema) and Messages (`output_config`). About 1–3 s per Claude
  call and 1.5–8 s per ChatGPT call. The log rows held only counts and tool names.
- **What the real CLI does with tools:** the model writes the call straight to the caller's tool
  by name (`get_weather`), not into the envelope; the CLI answers "No such tool available" and
  stops with `error_max_turns`. Nothing runs. sapi reads the call from the stream, and the final
  answer after the tool result comes through `StructuredOutput` as designed.
  `test/fixtures/fake-claude.ts` (`direct-call`) replays that shape.
- **The compiled binary:** `bun scripts/build-release.ts --targets darwin-arm64` builds with the
  worker embedded. A compiled probe checked a value, timed out a catastrophic schema, and got a
  fresh worker afterwards. The compiled `sapi start --foreground`, with the fake provider,
  returned a checked tool call (its `pattern` ran in the worker) and refused bad arguments with 502.
- **Regular expressions:** a catastrophic pattern takes exponential time in Bun up to about 0.3 s,
  then the engine gives up and reports no match (so one bad pattern fails closed). A schema with ten
  of them in an `anyOf` overruns the worker's 2 s limit; the worker is stopped (CPU drops to zero)
  and other requests keep flowing meanwhile.
- **The examples** all pass against the fake provider (22 checks across the six programs).

## Not verified yet

- **Linux:** the code is platform-neutral, but no tool request has run under bwrap or the systemd
  fallback.
- **On real subscriptions:** parallel calls (several in one answer), `parallel_tool_calls: false`,
  `tool_choice: "none"` with tool history, `allowed_tools`, Sonnet and Opus, the Python SDKs, and
  `examples/run.sh`. All are covered against the fakes only.
- **A ChatGPT refusal in JSON mode** (`response.refusal.*`): not seen; it would fail the JSON check
  and come back as `invalid_output`.
- **The dashboard** doesn't show tool names yet (it was being restyled in parallel); they're in the
  request log.

## Decisions and changes from the design

- **Patterns: a worker instead of a refusal.** The design refused risky patterns with a 400. Zod's
  own `.email()` pattern has nested repetition and lookaheads, so that would have refused ordinary
  Zod users. Every output check now runs in a worker with a time limit instead.
- **Calls are all-or-nothing.** Tool calls are sent only when the whole answer has passed (found
  while writing the evals: with parallel calls off, a valid first call would otherwise already be
  out when a second one fails). Text is held too when a call is required.
- **Direct calls on Claude.** Found in the real run; see above. The init check is unchanged:
  `StructuredOutput` only, and only for tool and JSON requests.
- **No retries.** A call or JSON that doesn't fit is a 502; a retry would spend a second
  subscription request without the caller knowing.
- **Unknown schema keywords are annotations**; keywords sapi knows but doesn't check are a 400.
- **`strict` defaults follow each API:** true for Responses function tools, false for Chat
  Completions and Messages. sapi checks every call whatever `strict` says.
- **IDs:** sapi gives every call its own (`call_…`, `toolu_…`; Responses items `fc_…`). OpenAI's
  call IDs never reach the caller.
- **The Vercel AI SDK's Responses model refers to stored output** (`item_reference`) unless
  `store: false`; sapi refuses that with a stateless hint, and the docs say what to set.
- **Messages accepts `output_format`** (the structured-outputs beta's name) as well as
  `output_config.format`.
- **`ai` and `@ai-sdk/openai` became root dev dependencies** for the contract tests, at the
  versions already vetted for `examples/` (same hashes).
