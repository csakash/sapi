# SDK examples

One small program per SDK that sapi supports. Each one makes a few tiny calls ("Reply with just the
word OK.") through a sapi client key and prints PASS or FAIL for each, so they double as a check
that a key works everywhere.

| Program | SDK | Endpoints |
|---|---|---|
| `python/openai_python.py` | openai-python | Chat Completions (plain, streaming, a tool call), Responses |
| `python/anthropic_python.py` | Anthropic Python | Messages (plain, streaming, tool use) |
| `python/langchain_python.py` | LangChain (`langchain-openai`) | Chat Completions (invoke, stream, `bind_tools`) |
| `node/openai_node.mjs` | openai-node | Chat Completions (plain, streaming, a tool call), Responses |
| `node/anthropic_node.mjs` | Anthropic TypeScript | Messages (plain, streaming, tool use) |
| `node/vercel_ai.mjs` | Vercel AI SDK (`ai`, `@ai-sdk/openai`) | Chat Completions (`generateText`, `streamText`, a tool loop), Responses |

The tool checks ask for the weather in Paris with a `get_weather` tool. sapi hands the model's call
back to the program, which plays the app: only the Vercel AI SDK check runs the tool (in the
program) and sends the result back. sapi itself never runs a tool.

## Run them

Install the SDKs once. Both sets are locked: exact versions with hashes, from releases at least
7 days old, as for sapi's own dependencies.

```bash
cd examples/node && bun install --frozen-lockfile && cd ../..
```

```bash
python3 -m venv examples/python/.venv && examples/python/.venv/bin/pip install --require-hashes -r examples/python/requirements.txt
```

Then point them at sapi with a client key (`sapi clients add <name>` makes one) and run them all:

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=sk-sapi-…
examples/run.sh
```

Or one at a time: `examples/python/.venv/bin/python examples/python/openai_python.py`, `node
examples/node/vercel_ai.mjs`, and so on. The Node programs need Node 22 or later.

The programs read the key from the environment only; never write it into a file here.

## Models

- `SAPI_CLAUDE_MODEL` picks the Claude model (default `haiku`, the cheapest).
- `SAPI_CHATGPT_MODEL` picks the ChatGPT model for the Responses and LangChain checks (default
  `gpt`). If ChatGPT isn't set up on your gateway, set it to an empty string to skip those checks:
  `SAPI_CHATGPT_MODEL= examples/run.sh`.

## What to expect

- Every call uses your subscription, a few tokens each: about 23 calls for the whole set.
- On the dashboard, the key shows a **New SDK fingerprint** alert the first time it's used by each
  SDK. That alert is meant for keys that turn up in unexpected software, so after a run like this
  it's expected and can be dismissed.
