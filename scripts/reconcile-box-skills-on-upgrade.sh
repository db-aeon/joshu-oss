#!/usr/bin/env bash
# Reconcile box-evolved Hermes skills after image upgrade + bootstrap merge.
# Strips Camofox workarounds that conflict with Browser Use Cloud fleet rules.
#
# Usage (on the box):
#   bash /opt/joshu/scripts/reconcile-box-skills-on-upgrade.sh
#   bash /opt/joshu/scripts/reconcile-box-skills-on-upgrade.sh --dry-run
#
# From the Mac, for a box on an Agent37 sandbox (runs the copy of the box image through
# scripts/box-exec.mjs; needs AGENT37_API_KEY or ~/.config/agent37/key):
#   bash scripts/reconcile-box-skills-on-upgrade.sh --box <slug> --dry-run
#   bash scripts/reconcile-box-skills-on-upgrade.sh --box <slug>
# Without --dry-run the script changes the box skills: run it on a live box only when Dan asks.
set -euo pipefail

if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  sed -n '2,15p' "$0"
  exit 0
fi

if [[ "${1:-}" == --box ]]; then
  SLUG="${2:?usage: $0 --box <slug> [--dry-run]}"
  shift 2
  ARGS=""
  for arg in "$@"; do
    [[ "${arg}" == --dry-run ]] || { echo "[skill-reconcile] unknown argument ${arg}" >&2; exit 2; }
    ARGS="--dry-run"
  done
  exec node "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/box-exec.mjs" "${SLUG}" \
    "bash /opt/joshu/scripts/reconcile-box-skills-on-upgrade.sh ${ARGS}"
fi

APP_DIR="${JOSHU_REPO_ROOT:-/opt/joshu}"
HERMES_HOME="${HERMES_HOME:-/root/.hermes}"
SCRIPT="${APP_DIR}/scripts/reconcile-box-skills-on-upgrade.mjs"
NODE_BIN="${NODE_BIN:-node}"

if [[ ! -f "${SCRIPT}" ]]; then
  echo "[skill-reconcile] missing ${SCRIPT}" >&2
  exit 1
fi

# Load fleet browser flag when present
if [[ -f /etc/joshu/instance.env ]]; then
  set -a
  # shellcheck disable=SC1091
  source /etc/joshu/instance.env
  set +a
fi

export HERMES_HOME
export JOSHU_REPO_ROOT="${APP_DIR}"

echo "[skill-reconcile] running inside container when possible…"
CID=""
if command -v docker >/dev/null 2>&1 && [[ -f /opt/joshu/deploy/docker-compose.yml ]]; then
  CID="$(docker compose -f /opt/joshu/deploy/docker-compose.yml --env-file /etc/joshu/instance.env ps -q joshu-stack 2>/dev/null | head -1 || true)"
fi

if [[ -n "${CID}" ]]; then
  docker exec -e HERMES_HOME=/root/.hermes -e JOSHU_REPO_ROOT=/opt/joshu \
    "${CID}" "${NODE_BIN}" /opt/joshu/scripts/reconcile-box-skills-on-upgrade.mjs "$@"
else
  HERMES_HOME="${HERMES_HOME}" JOSHU_REPO_ROOT="${APP_DIR}" \
    "${NODE_BIN}" "${SCRIPT}" "$@"
fi

if [[ " $* " == *" --dry-run "* ]]; then
  echo "[skill-reconcile] dry run: nothing changed"
  exit 0
fi

# The Joshu API answers on localhost in a Compose stack and in single-container mode.
echo "[skill-reconcile] nudge Hermes gateway (config reload)…"
curl -fsS --max-time 30 "http://127.0.0.1:8788/joshu/api/hermes-chat/status?after_mcp_boot=1" >/dev/null || true

echo "[skill-reconcile] complete — start a new jChat session before smoke tests"
