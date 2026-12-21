#!/usr/bin/env bash
# Shift 2: finish the issue queue on the fixed code.
# The model key is never written here: OMEGA_MODEL_API_KEY_FILE names the vault-written file
# and src/run.mjs reads it at the point of use.
set -euo pipefail
cd "$(dirname "$0")"
export INTERVAL_MINUTES="${INTERVAL_MINUTES:-15}"
export DURATION_HOURS="${DURATION_HOURS:-7}"
export LOG_FILE="${LOG_FILE:-shift-2.log}"
exec node src/run.mjs >> runs/stdout.log 2>&1
