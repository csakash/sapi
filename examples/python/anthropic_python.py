"""The Anthropic Python SDK against sapi's Messages endpoint (/v1/messages), plain and streaming.

Reads OPENAI_BASE_URL and OPENAI_API_KEY from the environment; the Anthropic base URL is the same
address without /v1. SAPI_CLAUDE_MODEL (default haiku) picks the model.
"""

import os
import sys

import anthropic

PROMPT = "Reply with just the word OK."
CLAUDE = os.environ.get("SAPI_CLAUDE_MODEL", "haiku")
failed = 0


def check(name, fn):
    global failed
    try:
        text = (fn() or "").strip()
        if not text:
            raise RuntimeError("empty reply")
        print(f"PASS  {name}: {text[:60]!r}")
    except Exception as e:  # noqa: BLE001 - report every failure the same way
        failed += 1
        print(f"FAIL  {name}: {type(e).__name__}: {e}")


client = anthropic.Anthropic(
    base_url=os.environ["OPENAI_BASE_URL"].removesuffix("/v1"),
    api_key=os.environ["OPENAI_API_KEY"],
)
body = {"model": CLAUDE, "max_tokens": 50, "messages": [{"role": "user", "content": PROMPT}]}


def messages():
    r = client.messages.create(**body)
    return "".join(b.text for b in r.content if b.type == "text")


def messages_stream():
    with client.messages.stream(**body) as s:
        return "".join(s.text_stream)


print(f"anthropic (Python) {anthropic.__version__}")
check(f"messages, {CLAUDE}", messages)
check(f"messages streaming, {CLAUDE}", messages_stream)
sys.exit(1 if failed else 0)
