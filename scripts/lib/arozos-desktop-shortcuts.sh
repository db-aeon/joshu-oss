#!/usr/bin/env bash
# Joshu ArozOS desktop shortcuts — shared by dev-arozos and vps-start.
# Requires AROZ_DATA. See docs/arozos-desktop-shortcuts.md.

JWEB_SHORTCUT_CONTENT=$'module\njWeb\njWeb\nimg/joshu/browser.png\n'
JCHAT_SHORTCUT_CONTENT=$'module\njChat\njChat\nimg/joshu/chat.png\n'
JWHITEBOARD_SHORTCUT_CONTENT=$'module\njWhiteboard\njWhiteboard\nimg/joshu/whiteboard.png\n'
JNOTES_SHORTCUT_CONTENT=$'module\njNotes\njNotes\nimg/joshu/notes.png\n'
OFFICE_SHORTCUT_CONTENT=$'module\nOffice\nOffice\nimg/joshu/office.png\n'
# Stock ArozOS shortcuts: line 2 = display label, line 3 = module name (openModule target).
FILES_SHORTCUT_CONTENT=$'module\nFiles\nFile Manager\nimg/joshu/file-manager.png\n'
SETTINGS_SHORTCUT_CONTENT=$'module\nSettings\nSystem Setting\nimg/joshu/system-setting.png\n'
TRASH_SHORTCUT_CONTENT=$'module\nTrash\nTrash Bin\nimg/joshu/trash.png\n'
MEMORY_SHORTCUT_CONTENT=$'module\nMemory\nMemory\nimg/joshu/hindsight.png\n'
FILE_BRAIN_SHORTCUT_CONTENT=$'module\nFile Brain\nFile Brain\nimg/joshu/file-manager.png\n'
JMAIL_SHORTCUT_CONTENT=$'module\njMail\njMail\nimg/joshu/mail.png\n'
SCHEDULES_SHORTCUT_CONTENT=$'module\nSchedules\nSchedules\nimg/joshu/schedules.png\n'
WELCOME_SHORTCUT_CONTENT=$'module\nWelcome\nWelcome\nimg/joshu/chat.png\n'
CONNECTORS_SHORTCUT_CONTENT=$'module\nConnectors\nConnectors\nimg/joshu/connectors.png\n'
SAFETY_SHORTCUT_CONTENT=$'module\nSafety\nSafety\nimg/joshu/system-setting.png\n'
JTERM_SHORTCUT_CONTENT=$'module\njTerm\njTerm\nimg/joshu/terminal.png\n'
TELEPHONE_SHORTCUT_CONTENT=$'module\nTelephone\nTelephone\nimg/joshu/telephone.png\n'
BOSS_MODE_SHORTCUT_CONTENT=$'module\nMultiplayer\nMultiplayer\nimg/joshu/boss-mode.png\n'
RESEARCH_SHORTCUT_CONTENT=$'module\nResearch\nResearch\nimg/joshu/research.png\n'
APPS_SHORTCUT_CONTENT=$'module\nApps\nApps\nimg/joshu/apps.png\n'
HERMES_ADMIN_DASHBOARD_PATH="${PUBLIC_BASE_PATH:-/joshu}/hermes-admin/"

# VPS direct mode: https://hermes-admin.<CUSTOMER_DOMAIN>/ — not /joshu/hermes-admin (local dev only).
resolve_hermes_admin_shortcut_path() {
  if [[ -n "${JOSHU_HERMES_DASHBOARD_SHORTCUT_PATH:-}" ]]; then
    printf '%s' "${JOSHU_HERMES_DASHBOARD_SHORTCUT_PATH}"
    return
  fi
  if [[ -n "${HERMES_DASHBOARD_PUBLIC_URL:-}" ]]; then
    local url="${HERMES_DASHBOARD_PUBLIC_URL}"
    [[ "${url}" == */ ]] || url="${url}/"
    printf '%s' "${url}"
    return
  fi
  if [[ -n "${CUSTOMER_DOMAIN:-}" && "${JOSHU_HERMES_DASHBOARD_DIRECT:-true}" =~ ^(1|true|yes)$ ]]; then
    local host="${HERMES_DASHBOARD_DOMAIN:-hermes-admin.${CUSTOMER_DOMAIN}}"
    printf 'https://%s/' "${host}"
    return
  fi
  printf '%s' "${HERMES_ADMIN_DASHBOARD_PATH}"
}

install_hermes_admin_shortcuts() {
  local admin_path
  admin_path="$(resolve_hermes_admin_shortcut_path)"
  local content=$'url\nHermes Admin\n'"${admin_path}"$'\nimg/joshu/system-setting.png\n'
  _write_desktop_shortcut "Hermes Admin.shortcut" "${content}"
}

# Change owner-projects (task 9.3): a box that Joshu runs
# (CONTROL_PLANE_URL and JOSHU_INSTANCE_ID set) shows no Hermes Admin shortcut. A self-hosted box
# keeps it. Returns 0 when the shortcut must not be on the desktop.
hermes_admin_shortcut_hidden() {
  [[ -n "${CONTROL_PLANE_URL:-}" && -n "${JOSHU_INSTANCE_ID:-}" ]]
}

remove_hermes_admin_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Hermes Admin.shortcut"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Hermes Admin.shortcut" || true
  done
}

# Install the Hermes Admin shortcut, or remove it on a box that Joshu runs.
sync_hermes_admin_shortcuts() {
  if hermes_admin_shortcut_hidden; then
    remove_hermes_admin_shortcuts
  else
    install_hermes_admin_shortcuts
  fi
}

# Subservice dirs baked into AROZ_TEMPLATE and refreshed on each boot.
JOSHU_AROZ_SUBSERVICE_IDS=(
  joshu
  excalidraw
  md-editor
  office-app
  hermes-chat
  hindsight-viewer
  file-brain-viewer
  schedules
  jmail
  connectors
  safety-settings
  welcome
  jterm
  telephone
  boss-mode
  research
  public-apps
)

# Retired desktop apps: the image no longer ships them (glossary "Retired desktop app").
# Each entry is "<subservice id>:<desktop shortcut file>". jmovie and placeholder-movie were
# removed on 2026-11-29 (change remove-movie-editor). Older images wrote Movie.shortcut for
# the placeholder app.
JOSHU_AROZ_RETIRED_DESKTOP_APPS=(
  "jmovie:jMovie.shortcut"
  "placeholder-movie:Movie.shortcut"
)

# Remove the app folder and the desktop shortcut of each retired desktop app. Only the app
# folder (code from the image) and the shortcut file that the box wrote go away. Each other
# file on the owner Desktop stays, and so does the saved data of the app.
remove_retired_joshu_desktop_apps() {
  local entry sub shortcut user_desktop
  for entry in "${JOSHU_AROZ_RETIRED_DESKTOP_APPS[@]}"; do
    sub="${entry%%:*}"
    shortcut="${entry#*:}"
    if [[ -d "${AROZ_DATA}/subservice/${sub}" ]]; then
      rm -rf "${AROZ_DATA:?}/subservice/${sub}"
      echo "[arozos-desktop] removed retired desktop app ${sub}"
    fi
    rm -f "${AROZ_DATA}/system/desktop/template/${shortcut}"
    for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
      [[ -d "${user_desktop}" ]] || continue
      rm -f "${user_desktop}/${shortcut}"
    done
  done
}

_write_desktop_shortcut() {
  local rel_path="$1"
  local content="$2"
  local template_shortcut="${AROZ_DATA}/system/desktop/template/${rel_path}"
  mkdir -p "$(dirname "${template_shortcut}")"
  printf '%s' "${content}" > "${template_shortcut}"

  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    if [[ -d "${user_desktop}" ]]; then
      printf '%s' "${content}" > "${user_desktop}/${rel_path}"
      chmod 755 "${user_desktop}/${rel_path}" || true
    fi
  done
}

install_files_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Files.shortcut"
  _write_desktop_shortcut "File Manager.shortcut" "${FILES_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Files.shortcut" || true
  done
}

install_settings_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Settings.shortcut"
  _write_desktop_shortcut "System Setting.shortcut" "${SETTINGS_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Settings.shortcut" || true
  done
}

install_trash_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Trash.shortcut"
  _write_desktop_shortcut "Trash Bin.shortcut" "${TRASH_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Trash.shortcut" || true
  done
}

install_jweb_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Joshu Browser.shortcut"
  _write_desktop_shortcut "jWeb.shortcut" "${JWEB_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Joshu Browser.shortcut" || true
  done
}

install_jwhiteboard_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Excalidraw.shortcut"
  _write_desktop_shortcut "jWhiteboard.shortcut" "${JWHITEBOARD_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Excalidraw.shortcut" || true
  done
}

install_jnotes_shortcuts() {
  _write_desktop_shortcut "jNotes.shortcut" "${JNOTES_SHORTCUT_CONTENT}"
}

# Opened from its icon, the Office app lists the files of the Desktop that it opens
# (change office-editor, Dan 2026-11-30).
install_office_shortcuts() {
  _write_desktop_shortcut "Office.shortcut" "${OFFICE_SHORTCUT_CONTENT}"
}

install_jchat_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Hermes Chat.shortcut"
  _write_desktop_shortcut "jChat.shortcut" "${JCHAT_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Hermes Chat.shortcut" || true
  done
}

install_memory_shortcuts() {
  rm -f "${AROZ_DATA}/system/desktop/template/Hindsight Viewer.shortcut"
  _write_desktop_shortcut "Memory.shortcut" "${MEMORY_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Hindsight Viewer.shortcut" || true
  done
}

install_file_brain_shortcuts() {
  _write_desktop_shortcut "File Brain.shortcut" "${FILE_BRAIN_SHORTCUT_CONTENT}"
}

install_jmail_shortcuts() {
  _write_desktop_shortcut "jMail.shortcut" "${JMAIL_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Mail.shortcut" || true
    rm -f "${user_desktop}/jConnect.shortcut" || true
  done
  rm -f "${AROZ_DATA}/system/desktop/template/jConnect.shortcut" || true
}

install_schedules_shortcuts() {
  _write_desktop_shortcut "Schedules.shortcut" "${SCHEDULES_SHORTCUT_CONTENT}"
}


install_welcome_shortcuts() {
  _write_desktop_shortcut "Welcome.shortcut" "${WELCOME_SHORTCUT_CONTENT}"
}

install_connectors_shortcuts() {
  _write_desktop_shortcut "Connectors.shortcut" "${CONNECTORS_SHORTCUT_CONTENT}"
}

install_safety_shortcuts() {
  _write_desktop_shortcut "Safety.shortcut" "${SAFETY_SHORTCUT_CONTENT}"
}

install_jterm_shortcuts() {
  _write_desktop_shortcut "jTerm.shortcut" "${JTERM_SHORTCUT_CONTENT}"
}

install_telephone_shortcuts() {
  _write_desktop_shortcut "Telephone.shortcut" "${TELEPHONE_SHORTCUT_CONTENT}"
}

install_boss_mode_shortcuts() {
  # The app was called Boss Mode until 2026-10-24; remove the old shortcut, which names a module that no longer exists.
  rm -f "${AROZ_DATA}/system/desktop/template/Boss Mode.shortcut"
  _write_desktop_shortcut "Multiplayer.shortcut" "${BOSS_MODE_SHORTCUT_CONTENT}"
  local user_desktop
  for user_desktop in "${AROZ_DATA}"/files/users/*/Desktop; do
    rm -f "${user_desktop}/Boss Mode.shortcut" || true
  done
}

install_research_shortcuts() {
  _write_desktop_shortcut "Research.shortcut" "${RESEARCH_SHORTCUT_CONTENT}"
}

install_apps_shortcuts() {
  _write_desktop_shortcut "Apps.shortcut" "${APPS_SHORTCUT_CONTENT}"
}

install_all_joshu_desktop_shortcuts() {
  install_files_shortcuts
  install_settings_shortcuts
  install_trash_shortcuts
  install_jweb_shortcuts
  install_jchat_shortcuts
  install_jwhiteboard_shortcuts
  install_jnotes_shortcuts
  install_office_shortcuts
  install_memory_shortcuts
  install_file_brain_shortcuts
  install_jmail_shortcuts
  install_schedules_shortcuts
  install_connectors_shortcuts
  install_safety_shortcuts
  install_welcome_shortcuts
  install_jterm_shortcuts
  install_telephone_shortcuts
  install_boss_mode_shortcuts
  install_research_shortcuts
  install_apps_shortcuts
  if hermes_admin_shortcut_hidden; then
    remove_hermes_admin_shortcuts
  elif [[ "${JOSHU_HERMES_DASHBOARD_ENABLED:-true}" =~ ^(1|true|yes)$ ]]; then
    install_hermes_admin_shortcuts
  fi
}

sync_joshu_aroz_subservices_from_template() {
  local template="${1:-${AROZ_TEMPLATE}}"
  mkdir -p "${AROZ_DATA}/subservice" "${AROZ_DATA}/web"
  if [[ -d "${template}/web" ]]; then
    rsync -a "${template}/web/" "${AROZ_DATA}/web/"
  else
    echo "[vps-start] WARN: missing ${template}/web — skip subservice web sync" >&2
  fi
  # The files of the menu New of the desktop. The rest of system/ holds data of the box, so only
  # the first start of a box copies it.
  if [[ -d "${template}/system/newitem" ]]; then
    mkdir -p "${AROZ_DATA}/system/newitem"
    rsync -a "${template}/system/newitem/" "${AROZ_DATA}/system/newitem/"
  fi
  local sub
  for sub in "${JOSHU_AROZ_SUBSERVICE_IDS[@]}"; do
    local src="${template}/subservice/${sub}"
    if [[ ! -d "${src}" ]]; then
      echo "[vps-start] WARN: missing ${src} — skip (image/git mismatch? pull newer JOSHU_IMAGE_REF)" >&2
      continue
    fi
    mkdir -p "${AROZ_DATA}/subservice/${sub}"
    rsync -a "${src}/" "${AROZ_DATA}/subservice/${sub}/"
  done
  remove_retired_joshu_desktop_apps
}
