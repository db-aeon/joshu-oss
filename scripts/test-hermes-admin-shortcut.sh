#!/usr/bin/env bash
# Checks sync_hermes_admin_shortcuts in scripts/lib/arozos-desktop-shortcuts.sh on a temporary ArozOS
# data folder: a box with a control plane shows no Hermes Admin shortcut, and a self-hosted box keeps it
# (change owner-projects-always-on, task 3.4).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

export AROZ_DATA="${TMP}/arozos"
desktop="${AROZ_DATA}/files/users/owner/Desktop"
shortcut="${desktop}/Hermes Admin.shortcut"
mkdir -p "${desktop}" "${AROZ_DATA}/system/desktop/template"
unset CONTROL_PLANE_URL JOSHU_INSTANCE_ID JOSHU_OWNER_PROJECTS
# shellcheck source=lib/arozos-desktop-shortcuts.sh
source "${ROOT_DIR}/scripts/lib/arozos-desktop-shortcuts.sh"

# A self-hosted box has no control plane.
sync_hermes_admin_shortcuts
[[ -f "${shortcut}" ]] || fail "a self-hosted box has no Hermes Admin shortcut"

# The same desktop on a box that Joshu runs, also when the box still has the old switch off.
export CONTROL_PLANE_URL="https://control.example.test" JOSHU_INSTANCE_ID="i_test" JOSHU_OWNER_PROJECTS=0
sync_hermes_admin_shortcuts
[[ ! -e "${shortcut}" ]] || fail "the Hermes Admin shortcut is still on the desktop of a box with a control plane"
[[ ! -e "${AROZ_DATA}/system/desktop/template/Hermes Admin.shortcut" ]] || fail "the shortcut is still in the desktop template"

echo "PASS Hermes Admin shortcut"
