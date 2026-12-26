#!/usr/bin/env bash
# Start Joshu-supervised gbrain MCP HTTP server (one gbrain serve + :8794).
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/joshu}"
SCRIPTS_DIR="${JOSHU_SCRIPTS_ROOT:-${APP_DIR}/scripts}"
# shellcheck source=lib/gbrain-env.sh
source "${SCRIPTS_DIR}/lib/gbrain-env.sh"
gbrain_env_init "${BASH_SOURCE[0]}"
# shellcheck source=lib/pid-file.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/pid-file.sh"

AROZ_DATA="${AROZ_DATA:-/var/lib/arozos}"
# shellcheck source=lib/joshu-files-paths.sh
source "${SCRIPTS_DIR}/lib/joshu-files-paths.sh"
joshu_files_resolve_paths "${APP_DIR}" 2>/dev/null || true
export JOSHU_FILES_ROOT JOSHU_DESKTOP_ROOT JOSHU_AROZ_USER GBRAIN_SOURCE AROZ_DATA

export GOOGLE_API_KEY="${GOOGLE_API_KEY:-${HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY:-}}"
export GOOGLE_GENERATIVE_AI_API_KEY="${GOOGLE_GENERATIVE_AI_API_KEY:-${HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY:-${GOOGLE_API_KEY:-}}}"
export OPENAI_API_KEY="${OPENAI_API_KEY:-${HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY:-}}"

gbrain_require_pglite_brain
GBRAIN_BIN="${GBRAIN_BIN:-gbrain}"

# The vps-start watchdog, the MCP supervisor of the Joshu API, the brain API, and
# ensure-gbrain-indexed.sh can each run this script. Two runs at once each start a bridge, and
# the second run stops the first bridge while the gbrain serve of that bridge keeps the brain,
# so one start runs at a time. A run that waited finds the bridge healthy and exits.
if command -v flock >/dev/null 2>&1; then
  mkdir -p "${GBRAIN_HOME}"
  exec 9>"${GBRAIN_HOME}/gbrain-mcp-http.start.lock"
  if ! flock -w "${GBRAIN_MCP_HTTP_START_LOCK_WAIT:-300}" 9; then
    echo "[gbrain-mcp-http] another start still runs after ${GBRAIN_MCP_HTTP_START_LOCK_WAIT:-300}s; giving up" >&2
    exit 1
  fi
fi

GBRAIN_MCP_HTTP_PORT="${GBRAIN_MCP_HTTP_PORT:-8794}"
GBRAIN_MCP_HTTP_HOST="${GBRAIN_MCP_HTTP_HOST:-127.0.0.1}"
GBRAIN_MCP_HTTP_URL="${GBRAIN_MCP_HTTP_URL:-http://${GBRAIN_MCP_HTTP_HOST}:${GBRAIN_MCP_HTTP_PORT}}"
GBRAIN_MCP_HTTP_PID_FILE="${GBRAIN_MCP_HTTP_PID_FILE:-${GBRAIN_HOME}/gbrain-mcp-http.pid}"
GBRAIN_LOG_FILE="${GBRAIN_LOG_FILE:-${GBRAIN_HOME}/gbrain-mcp-http.log}"

health_url="${GBRAIN_MCP_HTTP_URL%/}/health"

gbrain_mcp_session_ready() {
  curl -fsS "${health_url}" 2>/dev/null | grep -q '"session_ready":true'
}

gbrain_mcp_process_up() {
  curl -fsS "${health_url}" 2>/dev/null | grep -q '"ok":true'
}

# Check before anything that stops gbrain. A run that waited for the lock usually finds the
# bridge of the run before it healthy, and must leave that bridge running. (Before this check
# came first, the waiting run stopped the new bridge and started its own, so two restarts at
# once became a loop of restarts.)
if gbrain_mcp_session_ready; then
  echo "[gbrain-mcp-http] already healthy at ${health_url}"
  exit 0
fi

# Joshu gbrain fixes (idempotent; also baked into the image).
node "${SCRIPTS_DIR}/patch-gbrain.mjs" || true

# One PGLite holder: stop stale serve/sync before MCP HTTP spawns gbrain serve.
bash "${SCRIPTS_DIR}/stop-gbrain.sh"
gbrain_repair_pglite_config_if_needed

if ! gbrain_run sync --dry-run >/dev/null 2>&1; then
  echo "[gbrain-mcp-http] WARN: PGLite open failed; attempting repair (GBRAIN_REPAIR_PGLITE=1)" >&2
  GBRAIN_REPAIR_PGLITE=1 bash "${SCRIPTS_DIR}/repair-gbrain-pglite.sh" || true
fi

# Ensure Desktop git repo before MCP server starts (sync_brain needs it).
# shellcheck source=lib/ensure-gbrain-git.sh
source "${SCRIPTS_DIR}/lib/ensure-gbrain-git.sh"
if [[ -n "${JOSHU_DESKTOP_ROOT:-}" ]]; then
  ensure_gbrain_git_repo "${JOSHU_DESKTOP_ROOT}"
fi


mkdir -p "$(dirname "${GBRAIN_LOG_FILE}")" "${GBRAIN_HOME}"

# The server keeps the log file open while it runs, so rotate before each start. Keep one
# older file, like the service logs of vps-start.sh.
GBRAIN_LOG_MAX_BYTES="${GBRAIN_LOG_MAX_BYTES:-${JOSHU_LOG_MAX_BYTES:-20000000}}"
if [[ -f "${GBRAIN_LOG_FILE}" ]] && (( $(wc -c <"${GBRAIN_LOG_FILE}") > GBRAIN_LOG_MAX_BYTES )); then
  mv -f "${GBRAIN_LOG_FILE}" "${GBRAIN_LOG_FILE}.1" 2>/dev/null || true
fi

export GBRAIN_HOME
export GBRAIN_MCP_HTTP_PORT
export GBRAIN_MCP_HTTP_HOST
export GBRAIN_MCP_HTTP_URL
export GBRAIN_LOG_FILE
# gbrain 0.60 serve runs an idle sweep (its own sync, embeds, and upkeep) unless
# GBRAIN_SWEEP=0. The MCP bridge owns sync, so the sweep stays off.
export GBRAIN_SWEEP="${GBRAIN_SWEEP:-0}"
export PATH="${HOME}/.bun/bin:/usr/local/bin:${PATH}"

echo "[gbrain-mcp-http] starting on ${GBRAIN_MCP_HTTP_URL} (GBRAIN_HOME=${GBRAIN_HOME}, log: ${GBRAIN_LOG_FILE})"

start_server_once() {
  stop_pid_file_process "${GBRAIN_MCP_HTTP_PID_FILE}" "gbrain-mcp-http-server" "[gbrain-mcp-http]"
  # An older bridge may not end its gbrain serve when it stops; stop every serve of this brain.
  bash "${SCRIPTS_DIR}/stop-gbrain.sh" >/dev/null 2>&1 || true

  # 9>&-: the bridge must not hold the start lock, or the next start waits for it.
  nohup node "${SCRIPTS_DIR}/gbrain-mcp-http-server.mjs" >>"${GBRAIN_LOG_FILE}" 2>&1 9>&- &
  server_pid=$!
  printf '%s\n' "${server_pid}" > "${GBRAIN_MCP_HTTP_PID_FILE}"

  for _ in $(seq 1 "${GBRAIN_MCP_HTTP_STARTUP_ATTEMPTS:-180}"); do
    if gbrain_mcp_session_ready; then
      echo "[gbrain-mcp-http] healthy at ${health_url}"
      return 0
    fi
    if gbrain_mcp_process_up; then
      :
    elif ! kill -0 "${server_pid}" >/dev/null 2>&1; then
      echo "[gbrain-mcp-http] exited before becoming healthy; recent log follows" >&2
      tail -n 80 "${GBRAIN_LOG_FILE}" >&2 || true
      wait "${server_pid}" || true
      return 1
    fi
    sleep 1
  done

  echo "[gbrain-mcp-http] timed out waiting for ${health_url}; recent log follows" >&2
  tail -n 80 "${GBRAIN_LOG_FILE}" >&2 || true
  return 1
}

if start_server_once; then
  exit 0
fi

if [[ "${GBRAIN_MCP_AUTO_REPAIR:-true}" =~ ^(1|true|yes)$ ]]; then
  echo "[gbrain-mcp-http] attempting PGLite repair before retry" >&2
  GBRAIN_REPAIR_PGLITE=1 bash "${SCRIPTS_DIR}/repair-gbrain-pglite.sh" || true
  bash "${SCRIPTS_DIR}/stop-gbrain.sh" || true
  if start_server_once; then
    exit 0
  fi
fi

exit 1
