"""openai-python against sapi: Chat Completions (plain, streaming and a tool call) and the Responses API.

Reads OPENAI_BASE_URL and OPENAI_API_KEY from the environment, as the SDK does on its own.
SAPI_CLAUDE_MODEL (default haiku) and SAPI_CHATGPT_MODEL (default gpt; empty skips) pick the models.
"""

import os
import sys

import openai
from openai import OpenAI

PROMPT = "Reply with just the word OK."
CLAUDE = os.environ.get("SAPI_CLAUDE_MODEL", "haiku")
CHATGPT = os.environ.get("SAPI_CHATGPT_MODEL", "gpt")
failed = 0


def check(name, fn, skip=False):
    global failed
    if skip:
        print(f"SKIP  {name}")
        return
    try:
        text = (fn() or "").strip()
        if not text:
            raise RuntimeError("empty reply")
        print(f"PASS  {name}: {text[:60]!r}")
    except Exception as e:  # noqa: BLE001 - report every failure the same way
        failed += 1
        print(f"FAIL  {name}: {type(e).__name__}: {e}")


client = OpenAI()
messages = [{"role": "user", "content": PROMPT}]


def chat():
    r = client.chat.completions.create(model=CLAUDE, messages=messages)
    return r.choices[0].message.content


def chat_stream():
    s = client.chat.completions.create(model=CLAUDE, messages=messages, stream=True)
    return "".join(c.choices[0].delta.content or "" for c in s if c.choices)


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "get_weather",
            "parameters": {
                "type": "object",
                "properties": {"city": {"type": "string"}},
                "required": ["city"],
                "additionalProperties": False,
            },
        },
    }
]


def tool_call():
    # sapi hands back the model's call; this program (the app) would run it.
    prompt = [{"role": "user", "content": "What's the weather in Paris right now? Use the tool."}]
    r = client.chat.completions.create(model=CLAUDE, messages=prompt, tools=TOOLS)
    call = (r.choices[0].message.tool_calls or [None])[0]
    return call and f"{call.function.name}({call.function.arguments})"


def responses():
    return client.responses.create(model=CHATGPT, input=PROMPT).output_text


print(f"openai-python {openai.__version__}")
check(f"chat completions, {CLAUDE}", chat)
check(f"chat completions streaming, {CLAUDE}", chat_stream)
check(f"chat completions tool call, {CLAUDE}", tool_call)
check(f"responses, {CHATGPT or 'ChatGPT'}", responses, skip=not CHATGPT)
sys.exit(1 if failed else 0)
