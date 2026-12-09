#!/usr/bin/env bash
# Office editor (change office-editor): ONLYOFFICE Docs Community, unchanged, run by the start
# script of a box in single-container mode. Three processes run as children of one function:
# docservice (127.0.0.1:8000), the converter, and the nginx of ONLYOFFICE (127.0.0.1:8793).
# Caddy serves the nginx under /onlyoffice/. ONLYOFFICE normally uses supervisord, but supervisord
# cannot make its control socket under gVisor (Agent37), so the start script runs them itself.
#
# Source this file. The paths can be moved under a prefix for tests (OFFICE_EDITOR_PREFIX).

OFFICE_EDITOR_PREFIX="${OFFICE_EDITOR_PREFIX:-}"
OFFICE_EDITOR_DS_DIR="${OFFICE_EDITOR_PREFIX}/var/www/onlyoffice/documentserver"
OFFICE_EDITOR_CONF_DIR="${OFFICE_EDITOR_PREFIX}/etc/onlyoffice/documentserver"
OFFICE_EDITOR_NGINX_CONF="${OFFICE_EDITOR_PREFIX}/etc/nginx/nginx.conf"
OFFICE_EDITOR_LOG_DIR="${OFFICE_EDITOR_PREFIX}/var/log/onlyoffice/documentserver"
OFFICE_EDITOR_NGINX_PORT="${OFFICE_EDITOR_NGINX_PORT:-8793}"
OFFICE_EDITOR_DOCSERVICE_PORT="${OFFICE_EDITOR_DOCSERVICE_PORT:-8000}"

# Edits a file in place with extended sed expressions. It writes through the path, so a link
# keeps pointing at the same file, and it works with GNU and BSD sed (the tests run on macOS).
office_editor_sed() {
  local file="$1" tmp
  shift
  tmp="$(mktemp)"
  sed -E "$@" "${file}" > "${tmp}" && cat "${tmp}" > "${file}"
  rm -f "${tmp}"
}

# 0 when the office editor should run: the package is in the image and JOSHU_OFFICE_EDITOR is not 0.
office_editor_enabled() {
  [[ "${JOSHU_OFFICE_EDITOR:-1}" != "0" ]] || return 1
  [[ -x "${OFFICE_EDITOR_DS_DIR}/server/DocService/docservice" ]]
}

# Adds JOSHU_OFFICE_JWT_SECRET (32 random bytes, hex) to the instance config when the key is
# missing or empty. The office editor secret then stays the same across restarts and updates.
office_editor_ensure_secret() {
  local env_file="$1"
  [[ -f "${env_file}" ]] || return 0
  local current
  current="$(grep -m1 '^JOSHU_OFFICE_JWT_SECRET=' "${env_file}" | cut -d= -f2- || true)"
  [[ -n "${current}" ]] && return 0
  local secret
  secret="$(openssl rand -hex 32)"
  if grep -q '^JOSHU_OFFICE_JWT_SECRET=' "${env_file}"; then
    office_editor_sed "${env_file}" "s|^JOSHU_OFFICE_JWT_SECRET=.*|JOSHU_OFFICE_JWT_SECRET=${secret}|"
  else
    printf '\nJOSHU_OFFICE_JWT_SECRET=%s\n' "${secret}" >> "${env_file}"
  fi
  echo "[office-editor] made the office editor secret"
}

# Writes local.json of ONLYOFFICE from the office editor secret: docservice listens on loopback
# only (its default in 10.0 is all interfaces), tokens on for the browser and both request
# directions, and the request filter allows loopback (the Joshu API serves the file and takes
# the save callback on 127.0.0.1) but not meta addresses.
office_editor_write_config() {
  local secret="${JOSHU_OFFICE_JWT_SECRET:?JOSHU_OFFICE_JWT_SECRET is not set}"
  mkdir -p "${OFFICE_EDITOR_CONF_DIR}"
  OFFICE_SECRET="${secret}" OFFICE_LOCAL_JSON="${OFFICE_EDITOR_CONF_DIR}/local.json" \
    OFFICE_PORT="${OFFICE_EDITOR_DOCSERVICE_PORT}" node -e '
const fs = require("node:fs");
const file = process.env.OFFICE_LOCAL_JSON;
let config = {};
try { config = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
const co = (((config.services ||= {}).CoAuthoring ||= {}));
const secret = process.env.OFFICE_SECRET;
co.server = { ...(co.server || {}), host: "127.0.0.1", port: Number(process.env.OFFICE_PORT) };
co.token = { ...(co.token || {}), enable: { browser: true, request: { inbox: true, outbox: true } } };
co.secret = {
  ...(co.secret || {}),
  inbox: { string: secret }, outbox: { string: secret }, session: { string: secret }, browser: { string: secret },
};
co["request-filtering-agent"] = { allowPrivateIPAddress: true, allowMetaIPAddress: false };
fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o640 });
'
  chown ds:ds "${OFFICE_EDITOR_CONF_DIR}/local.json" 2>/dev/null || true
}

# The nginx of ONLYOFFICE: loopback only (the package listens on 0.0.0.0:80 in the Docker image
# and on 0.0.0.0:8083 in the Debian package of 10.0, so any IPv4 port is replaced), 1024 connections (the ONLYOFFICE start script uses
# the open file limit, 1,048,576 on Agent37, and nginx then reserves about 450 MB), no access
# log, and a new secure link secret for the cache links at each start.
office_editor_write_nginx() {
  local site="${OFFICE_EDITOR_PREFIX}/etc/nginx/conf.d/ds.conf"
  office_editor_sed "${OFFICE_EDITOR_NGINX_CONF}" \
    -e "s/^worker_processes.*/worker_processes 1;/" \
    -e "s/worker_connections[^;]*;/worker_connections 1024;/" \
    -e "s/^([[:space:]]*access_log)[[:space:]].*;/\1 off;/"
  office_editor_sed "${site}" \
    -e "s/^([[:space:]]*listen[[:space:]]+)(0\.0\.0\.0:)?[0-9]+[^;]*;/\1127.0.0.1:${OFFICE_EDITOR_NGINX_PORT};/" \
    -e "/listen[[:space:]]+\[::\]/d"
  if command -v documentserver-update-securelink >/dev/null 2>&1; then
    documentserver-update-securelink -s "$(openssl rand -hex 16)" -r false >/dev/null
  fi
  # The package ships only api.js.tpl. The ONLYOFFICE start script builds api.js (the editor
  # script that the Office app loads) and the nginx cache tag from it, and the box does not run
  # that start script, so it builds them here. Without it the editor script answers 404.
  if command -v documentserver-flush-cache.sh >/dev/null 2>&1; then
    documentserver-flush-cache.sh -r false >/dev/null
  fi
}

office_editor_port_free() {
  ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

# Runs docservice, the converter, and nginx until one of them ends, then ends the others, so
# that run_supervised starts all three again.
office_editor_run() {
  local port
  for port in "${OFFICE_EDITOR_DOCSERVICE_PORT}" "${OFFICE_EDITOR_NGINX_PORT}"; do
    if ! office_editor_port_free "${port}"; then
      echo "[office-editor] port ${port} is in use; not starting" >&2
      sleep 25
      return 1
    fi
  done
  office_editor_write_config
  office_editor_write_nginx
  mkdir -p "${OFFICE_EDITOR_LOG_DIR}/docservice" "${OFFICE_EDITOR_LOG_DIR}/converter"
  chown -R ds:ds "${OFFICE_EDITOR_LOG_DIR}" 2>/dev/null || true

  local -a envs=(NODE_ENV=production-linux "NODE_CONFIG_DIR=${OFFICE_EDITOR_CONF_DIR}"
    NODE_DISABLE_COLORS=1 APPLICATION_NAME=onlyoffice PKG_NATIVE_CACHE_PATH=/tmp/.cache)
  local pids=()
  (cd "${OFFICE_EDITOR_DS_DIR}/server/DocService" \
    && exec runuser -u ds -- env "${envs[@]}" ./docservice) &
  pids+=($!)
  (cd "${OFFICE_EDITOR_DS_DIR}/server/FileConverter" \
    && exec runuser -u ds -- env "${envs[@]}" \
      "LD_LIBRARY_PATH=${OFFICE_EDITOR_DS_DIR}/server/FileConverter/bin" ./converter) &
  pids+=($!)
  nginx -g 'daemon off;' &
  pids+=($!)
  echo "[office-editor] started docservice, converter, and nginx on 127.0.0.1:${OFFICE_EDITOR_NGINX_PORT}"

  local status=0
  wait -n "${pids[@]}" || status=$?
  echo "[office-editor] a process ended (status ${status}); stopping the others" >&2
  kill "${pids[@]}" 2>/dev/null || true
  wait "${pids[@]}" 2>/dev/null || true
  return "${status}"
}
