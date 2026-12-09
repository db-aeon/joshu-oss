# shellcheck shell=bash
# The Hermes pin of the image wins over the Hermes pin in instance.env (spec hermes-pin, change
# hermes-v0234-upgrade). The release update of a sandbox box rewrites only JOSHU_IMAGE_REF and
# JOSHU_RELEASE_VERSION in instance.env (releasePinsCommand in scripts/lib/agent37-box.mjs), so
# instance.env can still name the Hermes of an older release. With that stale pin,
# scripts/hermes-upgrade-backup.sh sees no new Hermes pin and saves no backup, and the health
# report names the wrong Hermes.
#
# use_image_hermes_pin <Hermes pin of the image> [<instance.env to correct>]
# Exports HERMES_AGENT_REF as the image pin. With a file, it also corrects the HERMES_AGENT_REF
# line of the file, because the Joshu API reads instance.env again while it runs.
use_image_hermes_pin() {
  local image_ref="${1:-}" env_file="${2:-}" tmp
  [[ "${image_ref}" =~ ^[0-9a-f]{7,40}$ ]] || return 0
  export HERMES_AGENT_REF="${image_ref}"
  [[ -n "${env_file}" && -f "${env_file}" ]] || return 0
  grep -q '^HERMES_AGENT_REF=' "${env_file}" || return 0
  grep -qx "HERMES_AGENT_REF=${image_ref}" "${env_file}" && return 0
  tmp="$(mktemp)"
  sed "s|^HERMES_AGENT_REF=.*|HERMES_AGENT_REF=${image_ref}|" "${env_file}" > "${tmp}"
  # cat keeps the inode, the owner, and the mode of the file.
  cat "${tmp}" > "${env_file}"
  rm -f "${tmp}"
  echo "[vps-start] HERMES_AGENT_REF in ${env_file} now names the Hermes of the image (${image_ref})"
}
