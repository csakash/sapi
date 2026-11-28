"""LangChain (langchain-openai) against sapi: invoke and stream.

Reads OPENAI_BASE_URL and OPENAI_API_KEY from the environment, as langchain-openai does on its own.
SAPI_CLAUDE_MODEL (default haiku) and SAPI_CHATGPT_MODEL (default gpt; empty skips) pick the models.
"""

import importlib.metadata
import os
import sys

from langchain_openai import ChatOpenAI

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


print(f"langchain-openai {importlib.metadata.version('langchain-openai')}")
check(f"invoke, {CLAUDE}", lambda: ChatOpenAI(model=CLAUDE).invoke(PROMPT).content)
check(f"stream, {CLAUDE}", lambda: "".join(c.content for c in ChatOpenAI(model=CLAUDE).stream(PROMPT)))
check(f"invoke, {CHATGPT or 'ChatGPT'}", lambda: ChatOpenAI(model=CHATGPT).invoke(PROMPT).content, skip=not CHATGPT)
sys.exit(1 if failed else 0)
