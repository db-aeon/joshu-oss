#!/usr/bin/env bash
# Hermes upgrade backup and restore (spec hermes-pin, change hermes-v0234-upgrade).
#
# A new Hermes version migrates the session history, the Kanban databases, and (with a new
# Hindsight server) the Hindsight database at its first start, and an older Hermes cannot use
# them after that. So before the first start on a new Hermes pin, the box saves a Hermes upgrade
# backup, and a rollback restores it.
#
#   hermes-upgrade-backup.sh files      before anything opens the Hermes files (vps-start.sh)
#   hermes-upgrade-backup.sh hindsight  after PostgreSQL starts and before the Hindsight server
#
# Phase "files" saves state.db and each Kanban database (SQLite online backup), cron/jobs.json,
# and config.yaml into $JOSHU_STATE_DIR/hermes-upgrade-backups/<old commit>/. Phase "hindsight"
# adds a dump of the Hindsight database and then records the new Hermes pin, so a start that
# fails before the backup is complete makes the backup again.
#
# A restore runs only on a restore request: the file $JOSHU_STATE_DIR/hermes-restore-request
# with the Hermes commit to restore, written by the rollback path. The restore runs when that
# commit is the Hermes pin of the image and a backup of it exists.
#
# Env: HERMES_HOME, JOSHU_STATE_DIR, HERMES_AGENT_REF (the Hermes pin of the image),
# JOSHU_HINDSIGHT_ENABLED, HINDSIGHT_API_DATABASE_URL, HINDSIGHT_POSTGRES_BIN_DIR.
# Exit 0 when there is nothing to do or the step worked, 1 when the step failed.
set -euo pipefail

phase="${1:-}"
HERMES_HOME="${HERMES_HOME:-${HOME}/.hermes}"
state_dir="${JOSHU_STATE_DIR:?JOSHU_STATE_DIR is not set}"
current="${HERMES_AGENT_REF:?HERMES_AGENT_REF is not set}"
# Boxes that ran a release before this change have no record of their Hermes pin. Every one of
# them ran this commit (Joshu 0.1.68 and older).
previous_default="${JOSHU_HERMES_PREVIOUS_PIN:-3c27eb6234bf91b8ceee9e9071591b31e9b148cb}"
keep="${JOSHU_HERMES_BACKUPS_KEEP:-2}"
pg_bin="${HINDSIGHT_POSTGRES_BIN_DIR:-/usr/lib/postgresql/17/bin}"
db_url="${HINDSIGHT_API_DATABASE_URL:-postgresql://hindsight:hindsight@127.0.0.1:5432/hindsight}"

backups="${state_dir}/hermes-upgrade-backups"
pin_file="${HERMES_HOME}/.joshu-hermes-pin"
request_file="${state_dir}/hermes-restore-request"
pending_dump="${backups}/.pending-dump"
pending_restore="${backups}/.pending-restore"

log() { echo "[hermes-upgrade-backup] $*"; }
warn() { echo "[hermes-upgrade-backup] $*" >&2; }

hindsight_on() {
  [[ "$(printf '%s' "${JOSHU_HINDSIGHT_ENABLED:-true}" | tr '[:upper:]' '[:lower:]')" =~ ^(1|true|yes|on|auto)$ ]]
}

# The SQLite databases of Hermes, relative to HERMES_HOME.
sqlite_files() {
  [[ -f "${HERMES_HOME}/state.db" ]] && echo "state.db"
  if [[ -d "${HERMES_HOME}/kanban" ]]; then
    (cd "${HERMES_HOME}" && find kanban -name 'kanban.db' -type f | sort)
  fi
  return 0
}

# Plain files, relative to HERMES_HOME.
plain_files() {
  local f
  for f in cron/jobs.json config.yaml; do
    [[ -f "${HERMES_HOME}/${f}" ]] && echo "${f}"
  done
  return 0
}

sqlite_backup() {
  python3 - "$1" "$2" <<'PY'
import sqlite3, sys
src = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)
dst.close()
src.close()
PY
}

prune_old_backups() {
  # Newest first by change time; keeps the newest $keep backups.
  local n=0 d
  while IFS= read -r d; do
    d="${d%/}"
    [[ -d "${d}" && "${d}" != *.tmp ]] || continue
    n=$((n + 1))
    if (( n > keep )); then
      rm -rf "${d}"
      log "deleted old backup ${d##*/}"
    fi
  done < <(ls -1dt "${backups}"/*/ 2>/dev/null)
}

files_backup() {
  local old="$1" tmp="${backups}/${1}.tmp" f
  rm -rf "${tmp}"
  mkdir -p "${tmp}"
  while read -r f; do
    [[ -n "${f}" ]] || continue
    mkdir -p "${tmp}/$(dirname "${f}")"
    sqlite_backup "${HERMES_HOME}/${f}" "${tmp}/${f}"
  done < <(sqlite_files)
  while read -r f; do
    [[ -n "${f}" ]] || continue
    mkdir -p "${tmp}/$(dirname "${f}")"
    cp -p "${HERMES_HOME}/${f}" "${tmp}/${f}"
  done < <(plain_files)
  rm -rf "${backups:?}/${old}"
  mv "${tmp}" "${backups}/${old}"
  echo "${old}" > "${pending_dump}"
  log "saved the Hermes files of ${old} before the first start of ${current}"
}

files_restore() {
  local want="$1" src="${backups}/${1}" f
  while read -r f; do
    [[ -n "${f}" ]] || continue
    rm -f "${HERMES_HOME}/${f}-wal" "${HERMES_HOME}/${f}-shm"
    mkdir -p "${HERMES_HOME}/$(dirname "${f}")"
    cp -p "${src}/${f}" "${HERMES_HOME}/${f}"
  done < <(cd "${src}" && { [[ -f state.db ]] && echo state.db; [[ -d kanban ]] && find kanban -name 'kanban.db' -type f; for f in cron/jobs.json config.yaml; do [[ -f "${f}" ]] && echo "${f}"; done; true; })
  echo "${want}" > "${pending_restore}"
  log "restored the Hermes files of ${want}"
}

phase_files() {
  mkdir -p "${backups}" "${HERMES_HOME}"
  if [[ -f "${request_file}" ]]; then
    local want
    want="$(tr -d '[:space:]' < "${request_file}")"
    rm -f "${request_file}"
    if [[ "${want}" == "${current}" && -d "${backups}/${want}" ]]; then
      rm -f "${pending_dump}"
      files_restore "${want}"
      return 0
    fi
    warn "ignored the restore request for ${want}: the image runs Hermes ${current}, or no backup of ${want} exists"
  fi

  local last=""
  if [[ -f "${pin_file}" ]]; then
    last="$(tr -d '[:space:]' < "${pin_file}")"
  elif [[ -f "${HERMES_HOME}/state.db" ]]; then
    last="${previous_default}"
  fi
  if [[ -z "${last}" ]]; then
    echo "${current}" > "${pin_file}"
    log "new box: recorded Hermes ${current}"
    return 0
  fi
  if [[ "${last}" == "${current}" && ! -f "${pending_dump}" ]]; then
    return 0
  fi
  if [[ "${last}" != "${current}" ]]; then
    files_backup "${last}"
  fi
}

phase_hindsight() {
  if [[ -f "${pending_restore}" ]]; then
    local want
    want="$(cat "${pending_restore}")"
    if hindsight_on && [[ -f "${backups}/${want}/hindsight.dump" ]]; then
      "${pg_bin}/pg_restore" --clean --if-exists --no-owner --dbname="${db_url}" "${backups}/${want}/hindsight.dump"
      log "restored the Hindsight database of ${want}"
    fi
    rm -f "${pending_restore}"
    echo "${current}" > "${pin_file}"
    return 0
  fi
  if [[ -f "${pending_dump}" ]]; then
    local old
    old="$(cat "${pending_dump}")"
    if hindsight_on; then
      "${pg_bin}/pg_dump" --format=custom --no-owner --file="${backups}/${old}/hindsight.dump.tmp" "${db_url}"
      mv "${backups}/${old}/hindsight.dump.tmp" "${backups}/${old}/hindsight.dump"
      log "saved the Hindsight database of ${old}"
    fi
    rm -f "${pending_dump}"
    echo "${current}" > "${pin_file}"
    prune_old_backups
  fi
}

case "${phase}" in
  files) phase_files ;;
  hindsight) phase_hindsight ;;
  *) echo "usage: hermes-upgrade-backup.sh files|hindsight" >&2; exit 2 ;;
esac
