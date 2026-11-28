#!/bin/sh
# Runs every SDK example against sapi and exits non-zero if any check failed.
#
#   export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
#   export OPENAI_API_KEY=sk-sapi-…
#   examples/run.sh
#
# Python comes from examples/python/.venv when it exists (see README.md), else python3 on PATH.
cd "$(dirname "$0")" || exit 1
: "${OPENAI_BASE_URL:?export OPENAI_BASE_URL first (http://127.0.0.1:8787/v1)}"
: "${OPENAI_API_KEY:?export OPENAI_API_KEY first (a sapi client key)}"

py=python3
[ -x python/.venv/bin/python ] && py=python/.venv/bin/python

status=0
for f in openai_python anthropic_python langchain_python; do
  "$py" "python/$f.py" || status=1
  echo
done
for f in openai_node anthropic_node vercel_ai; do
  node "node/$f.mjs" || status=1
  echo
done
[ "$status" -eq 0 ] && echo "All SDK examples passed." || echo "Some SDK examples failed (see FAIL lines above)."
exit "$status"
