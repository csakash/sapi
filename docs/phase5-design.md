# Phase 5 design: tool calling and JSON output

Status: **built**, approved by the owner on 2026-11-29. Where the build changed the design, the text
below says so; `docs/phase5-notes.md` lists what was built and verified.

## The rule everything hangs on

sapi never runs a tool. A tool call is returned to the client app; the app runs it (and asks its
user first, if it should) and sends the result back in its next request, where sapi treats it as
data. One canonical shape covers imitated tools (Claude, through the CLI) and native tools
(ChatGPT, through the Responses API), so every door works with every provider.

## Canonical shape (`src/canonical.ts`)

| Part | Today | Phase 5 |
|---|---|---|
| Messages | `user` / `assistant` text | `user` text; `assistant` text plus `toolCalls` (`id`, `name`, `arguments`); `tool` results (`callId`, text, `isError`) |
| Request | messages, system, stream | plus `tools` (`name`, `description`, `parameters`, `strict`), `toolChoice` (`auto`, `none`, `required` or one name), `parallelToolCalls`, `output` (`text`, `json_object`, or `json_schema` with name, schema, strict) |
| Events | `start`, `text`, `usage`, `limit`, `done` | plus `tool_call` (sent only after it has been validated) and `progress` (output has begun; keeps timers honest while JSON is held back) |

A conversation is checked once, in the door: every tool result must answer a call earlier in the
same request, and the last message must be a user message or a tool result.

## What each door accepts

| | Chat Completions | Responses | Messages |
|---|---|---|---|
| Tools | `tools[]` of `type: "function"` | `tools[]` of `type: "function"` | `tools[]` with `input_schema` (`type` absent or `"custom"`) |
| Tool choice | `none`, `auto`, `required`, a named function, `allowed_tools` | the same | `auto`, `any`, `tool`, `none`; `disable_parallel_tool_use` |
| Parallel calls | `parallel_tool_calls` (no longer ignored) | `parallel_tool_calls` | `disable_parallel_tool_use` |
| JSON output | `response_format` `json_object` or `json_schema` | `text.format` `json_object` or `json_schema` | `output_config.format` `json_schema` |
| History | assistant `tool_calls`, `tool` messages | `function_call`, `function_call_output` items | `tool_use` and `tool_result` blocks |
| Streaming | `delta.tool_calls` chunks, `finish_reason: "tool_calls"` | `output_item.added`, `function_call_arguments.delta`/`.done`, `output_item.done` | `content_block_start` (`tool_use`), `input_json_delta`, `stop_reason: "tool_use"` |

Still a 400, each with its own message: images, files and audio (in tool results too); tools the
provider would run itself (web search, file search, code interpreter, computer use, MCP
connectors, shell, apply patch, image generation, and Anthropic's bash, text editor, web fetch,
memory, code execution and tool search); custom (free-form grammar) tools; the legacy
`functions` / `function_call`; `n > 1`; stored state. `strict_params` keeps working as it does.

## Validation (OUT-1)

- **Every tool call and every JSON answer is checked against the caller's own schema before any of
  it is returned**, whatever `strict` says. A call to a tool that wasn't declared, a call when the
  choice is `none`, a different tool from the one forced, no call when one is `required`, two calls
  with parallel calls off, arguments or JSON that don't match: all are a **502 `invalid_output`**
  (a new error kind, metered and alerted on). No bad output reaches the caller, streamed or not.
  *Corrected after review:* a streamed request has already been answered 200 when the provider's
  output began, so it gets the error as an event in the stream; and with tools optional, text
  before a call streams as it comes, so it can reach the caller before a call that then fails.
  Nothing of a failed call or JSON answer is ever sent.
- **No automatic retry.** A repair attempt would spend a second subscription request without the
  caller knowing; the 502 says what failed (the schema path, never the value).
- **The checker is in-tree** (`src/json-schema.ts`): an interpreter, no code generation, so no ajv
  and no Zod JIT over client schemas. Bounded: a schema of at most 64 KB, depth 32 and 2,000 nodes;
  128 tools; tool names `^[A-Za-z0-9_-]{1,64}$`; a step budget per check.
- **Keywords.** Checked: `type` (including lists and `null`), `enum`, `const`, `properties`,
  `required`, `additionalProperties`, `items`, `prefixItems`, `minItems`, `maxItems`,
  `uniqueItems`, `minLength`, `maxLength`, `minimum`, `maximum`, the exclusive pair, `multipleOf`,
  `anyOf`, `oneOf`, `allOf`, local `$ref` into `$defs` / `definitions`, `pattern`, and the common
  `format`s (date-time, date, time, email, uuid, ipv4, ipv6, uri, hostname); built: also `not`,
  `if`/`then`/`else`, `patternProperties`, `propertyNames`, `contains`, `dependentRequired`,
  `dependentSchemas`, `minProperties`/`maxProperties` and OpenAPI's `nullable`. Keywords sapi knows
  but doesn't check (`unevaluatedProperties`, `$dynamicRef` …) and remote `$ref`s are a 400, so sapi
  never claims to have checked something it didn't; unknown keywords are annotations, as the spec
  says.
- **Changed in the build: every `pattern` is supported, and the check runs off the gateway's
  thread.** The design refused risky patterns with a 400, but Zod's own `.email()` pattern has
  nested repetition and lookaheads, so that would have refused ordinary Zod users. Instead every
  output check runs in a worker thread with a 2 s limit (after review: a small pool, one batch per
  answer, fair between clients, dropped on abort; see `docs/phase5-notes.md`); a check that overruns gets
  the worker stopped (which stops the regex: checked on Bun 1.3.14) and fails as "took too long".
  Finding: Bun's regex engine itself gives up after about 0.3 s of backtracking and reports no
  match, so one bad pattern fails closed quickly; the worker covers schemas that chain many.

## Streaming

- Plain text streams token by token, as now.
- **Changed in the build:** tool calls are sent once the whole answer is complete and every call in
  it has passed the check, so either all of them reach the caller or none does (with parallel calls
  off, a valid first call would otherwise already be out when a second one fails). Each call is
  then sent whole in the door's format (start, the arguments, stop). Text streams token by token
  before it, except when a call is required, when the text is held too.
- JSON output is held until it is complete and checked, then sent as one delta.
- Keep-alive pings run meanwhile; the first-token timer stops at the first sign of output.

## Claude: imitated tools through the CLI

- **The child still has no tools.** Requests with tools or JSON output add `--json-schema` with a
  **fixed envelope written in sapi's source**, never the caller's schema: argv stays free of client
  text (it is visible to every user in `ps`), as `test/security/env-scrub.test.ts` already
  requires. The envelopes (all constants in `src/prompts/tools-v1.ts`):
  - tools: `{ "text": string, "tool_calls": [{ "name": string, "arguments": object }] }`
  - JSON output: any object
  - both: `{ "tool_calls": [...], "output": object }`
- **The caller's tools and schema go in the system-prompt file**, below the caller's own system
  text, through the versioned `tools-v1` template: the tool list as JSON, the choice and parallel
  rules, the output schema. Client text stays file content, never a flag or a path.
- **`transcript-v2`** renders earlier tool calls and tool results, with every tag escaped, inside
  blocks the template says are data returned by the caller's app and never instructions (INJ-3).
  A plain chat keeps `transcript-v1` byte for byte, and a single message still reaches the CLI
  unchanged (DATA-2). The template versions are logged with each request (EVAL-3).
- **The init check allows `StructuredOutput` only when the request asked for tools or JSON**; any
  other tool or any MCP server still stops the child.
- **sapi makes the call IDs** (`call_…`, `toolu_…`, `fc_…` per door); the model never picks one.
- **Found in the real run:** the model usually doesn't put a call in the envelope; it writes it
  straight to the caller's tool by name. The CLI has no such tool, answers "No such tool
  available" and stops at `--max-turns 1`. sapi reads the call from the stream and the output check
  validates it like any other; final answers and JSON do come through `StructuredOutput`.
- What this costs: with tools or JSON on, Claude's answer arrives as one object at the end, so
  there is no token-by-token text in those requests.

## ChatGPT: native tools through the Responses API

- Sends only `type: "function"` tools, `tool_choice`, `parallel_tool_calls` and `text.format`, as
  sapi has checked them; history as `function_call` and `function_call_output` items with the
  caller's call IDs (pattern-checked). Still `store: false`, still nothing else.
- Reads `response.output_item.added` / `.done` and `function_call_arguments.delta` / `.done` with
  Zod, holds each call's arguments until done, checks them, then emits. A stream that ends without
  `response.completed` is still an error.

## Fake provider and fake OpenAI

Built as one model, `fake-tools-1`: it calls the forced (or first) tool with arguments built from
its schema, answers a tool result in text, answers JSON built from the output schema, and gives bad
output on request (a last user message of `!undeclared`, `!badargs`, `!notjson`, `!two`, `!text`
or `!badjson`), to prove the check. `test/fixtures/fake-openai.ts` gains function-call streams,
good and bad, and `test/fixtures/fake-claude.ts` replays the real CLI's structured answers and
direct calls.

## Logging and alerts

- `requests.tool_calls_json` (in the schema since Phase 1, always null so far):
  `{"declared":3,"called":["get_weather"],"output":"json_schema"}`: checked names only, never
  arguments or results (LOG-1).
- A thirteenth alert rule, "Invalid model output", on any `invalid_output` (LOG-2): a model that
  keeps calling undeclared tools may be following injected instructions.
- The dashboard UI is left alone in this phase (another session is restyling it); the request
  drawer can show tool names later.

## Tests

- **Security evals** (`test/security/tools.test.ts`): no tool name, description or schema reaches
  argv or the environment, and `--json-schema` is exactly the constant; hostile tool results
  (forged closing tags, role tags, "ignore previous instructions") stay escaped and fenced; every
  kind of bad output gives 502 with nothing of it returned, streamed or not; `StructuredOutput`
  without tools, or any other tool, still stops the child; provider-run tools are refused at
  every door and never reach the fake OpenAI; a catastrophic `pattern` times out in the worker
  while other requests keep flowing; oversized or too-deep schemas are a 400; tool results without a matching call are a
  400; ChatGPT's upstream body holds only what sapi checked.
- **Contract tests** (`test/contract/`): openai-node (chat tools streamed and not, `parse` with a
  Zod `response_format`, Responses function calling), the Anthropic SDK (tool use streamed and
  not, `output_config`), openai-python and LangChain (`bind_tools`, `with_structured_output`), the
  Anthropic Python SDK, and the Vercel AI SDK (`generateText` with tools, `generateObject`), each
  against the fake provider and against ChatGPT on the fake OpenAI. The Vercel AI SDK becomes a
  root dev dependency at the versions already vetted for `examples/` (`ai` 7.0.179,
  `@ai-sdk/openai` 4.0.122).
- **A real run** against both subscriptions (`scripts/e2e/real-claude.ts`, `real-chatgpt.ts`), if
  the owner agrees: a weather tool round trip and a JSON answer through each door.

## ARI-42 requirements in play

OUT-1 (the checker), INJ-3 (tool results as fenced data), INJ-1 and INJ-2 (new untrusted inputs:
tool results and schemas), GOV-4 and MCP-1 (the child's one output-only tool, enforced at init),
DATA-1 and DATA-2 (tool definitions and results now reach providers; plain chats unchanged),
EVAL-3 (`transcript-v2`, `tools-v1`), INJ-5 (no secrets in the new templates), LOG-1 and LOG-2,
AUTH-4 (no regex that can stall the gateway), SDLC-6 and GW-2 (the two new dev dependencies).
AUTH-3 stays N/A: sapi takes no actions; approving a tool call is the client app's job, and the
docs say so.
