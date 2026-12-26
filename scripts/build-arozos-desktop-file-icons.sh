#!/usr/bin/env bash
# Build the Tango icons of the ArozOS desktop: the file type icons and the app icons.
#
# Input (both in the repository, 256 x 256 pixels):
#   arozos/tango-icons/        the Tango library (scripts/build-arozos-tango-icon-library.sh imports it)
#   arozos/tango-icons-joshu/  Joshu icons in the Tango style that Tango lacks (the PDF icon)
#
# Output (the theme script copies both folders to the box at each start):
#   arozos/desktop-icons/  -> web/img/desktop/  (file types, system_icon, app_icon)
#   arozos/icons/          -> web/img/joshu/     (app icons and wallpaper folders)
#
# Usage: bash scripts/build-arozos-desktop-file-icons.sh   (needs ffmpeg)

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TANGO="${ROOT_DIR}/arozos/tango-icons"
TANGO_JOSHU="${ROOT_DIR}/arozos/tango-icons-joshu"
OUT="${ROOT_DIR}/arozos/desktop-icons"
JOSHU_ICONS="${ROOT_DIR}/arozos/icons"
CANVAS=128
GLYPH=104
SMALL_CANVAS=64
SMALL_GLYPH=52
DESKTOP_CANVAS=800
DESKTOP_GLYPH=480

# Path of a source icon: the Joshu icon when one exists, else the Tango icon.
tango_src() {
  if [[ -f "${TANGO_JOSHU}/$1" ]]; then
    echo "${TANGO_JOSHU}/$1"
  else
    echo "${TANGO}/$1"
  fi
}

copy_icon() {
  local rel_dest="$1"
  local rel_src="$2"
  local dest="${OUT}/${rel_dest}"
  local src
  src="$(tango_src "${rel_src}")"
  if [[ ! -f "${src}" ]]; then
    echo "[build-arozos-desktop-file-icons] missing source: ${rel_src}" >&2
    return 1
  fi
  mkdir -p "$(dirname "${dest}")"
  ffmpeg -y -loglevel error -i "${src}" \
    -vf "scale=${GLYPH}:${GLYPH}:flags=lanczos,pad=${CANVAS}:${CANVAS}:(ow-iw)/2:(oh-ih)/2:color=0x00000000" \
    "${dest}"
  echo "[build-arozos-desktop-file-icons] ${rel_dest} <- ${rel_src}"
}

copy_icon_small() {
  local rel_dest="$1"
  local rel_src="$2"
  local dest="${OUT}/${rel_dest}"
  local src
  src="$(tango_src "${rel_src}")"
  if [[ ! -f "${src}" ]]; then
    echo "[build-arozos-desktop-file-icons] missing source: ${rel_src}" >&2
    return 1
  fi
  mkdir -p "$(dirname "${dest}")"
  ffmpeg -y -loglevel error -i "${src}" \
    -vf "scale=${SMALL_GLYPH}:${SMALL_GLYPH}:flags=lanczos,pad=${SMALL_CANVAS}:${SMALL_CANVAS}:(ow-iw)/2:(oh-ih)/2:color=0x00000000" \
    "${dest}"
  echo "[build-arozos-desktop-file-icons] ${rel_dest} <- ${rel_src}"
}

copy_joshu_module_icon() {
  local name="$1"
  local rel_src="$2"
  local src
  src="$(tango_src "${rel_src}")"
  local dest="${JOSHU_ICONS}/${name}"
  if [[ ! -f "${src}" ]]; then
    echo "[build-arozos-desktop-file-icons] missing source: ${rel_src}" >&2
    return 1
  fi
  mkdir -p "${JOSHU_ICONS}"
  ffmpeg -y -loglevel error -i "${src}" \
    -vf "scale=${DESKTOP_GLYPH}:${DESKTOP_GLYPH}:flags=lanczos,pad=${DESKTOP_CANVAS}:${DESKTOP_CANVAS}:(ow-iw)/2:(oh-ih)/2:color=0x00000000" \
    "${dest}"
  echo "[build-arozos-desktop-file-icons] joshu/${name} <- ${rel_src}"
}

# --- files_icon/default (desktop + File Manager file types) ---
FILE_ICON="files_icon/default"

copy_icon "${FILE_ICON}/folder.png" "places/folder.png"
copy_icon "${FILE_ICON}/folder-with-content.png" "status/folder-open.png"
copy_icon "${FILE_ICON}/folder-shortcut.png" "emblems/emblem-symbolic-link.png"
copy_icon "${FILE_ICON}/shared square.png" "places/network-workgroup.png"

copy_icon "${FILE_ICON}/file outline.png" "mimetypes/text-x-generic.png"
copy_icon "${FILE_ICON}/file text outline.png" "mimetypes/text-x-generic.png"
copy_icon "${FILE_ICON}/file word outline.png" "mimetypes/x-office-document.png"
copy_icon "${FILE_ICON}/file pdf outline.png" "mimetypes/application-pdf.png"
copy_icon "${FILE_ICON}/file excel outline.png" "mimetypes/x-office-spreadsheet.png"
copy_icon "${FILE_ICON}/file powerpoint outline.png" "mimetypes/x-office-presentation.png"
copy_icon "${FILE_ICON}/file image outline.png" "mimetypes/image-x-generic.png"
copy_icon "${FILE_ICON}/file archive outline.png" "mimetypes/package-x-generic.png"
copy_icon "${FILE_ICON}/file audio outline.png" "mimetypes/audio-x-generic.png"
copy_icon "${FILE_ICON}/file video outline.png" "mimetypes/video-x-generic.png"
copy_icon "${FILE_ICON}/file code outline.png" "mimetypes/text-x-script.png"
copy_icon "${FILE_ICON}/external square.png" "emblems/emblem-symbolic-link.png"
copy_icon "${FILE_ICON}/file upload.png" "status/folder-drag-accept.png"
copy_icon "${FILE_ICON}/cube.png" "mimetypes/package-x-generic.png"
copy_icon "${FILE_ICON}/cubes.png" "mimetypes/x-office-drawing.png"

# --- system_icon (executables, shortcuts, shared badge, folders) ---
copy_icon "system_icon/folder.png" "places/folder.png"
copy_icon "system_icon/folder-with-content.png" "status/folder-open.png"
copy_icon "system_icon/folder-shortcut.png" "emblems/emblem-symbolic-link.png"
copy_icon "system_icon/script.png" "mimetypes/application-x-executable.png"
copy_icon "system_icon/shortcut.png" "emblems/emblem-symbolic-link.png"
copy_icon "system_icon/bad_shortcut.png" "status/dialog-error.png"
copy_icon_small "system_icon/shared.png" "status/network-transmit-receive.png"

# --- img/joshu module + wallpaper folder glyphs (800×800) ---
copy_joshu_module_icon "browser.png" "apps/internet-web-browser.png"
copy_joshu_module_icon "boss-mode.png" "apps/system-users.png"
copy_joshu_module_icon "research.png" "apps/internet-news-reader.png"
copy_joshu_module_icon "apps.png" "categories/applications-other.png"
copy_joshu_module_icon "chat.png" "apps/internet-group-chat.png"
copy_joshu_module_icon "whiteboard.png" "mimetypes/x-office-drawing.png"
copy_joshu_module_icon "notes.png" "apps/accessories-text-editor.png"
copy_joshu_module_icon "terminal.png" "apps/utilities-terminal.png"
copy_joshu_module_icon "office.png" "categories/applications-office.png"
copy_joshu_module_icon "mail.png" "apps/internet-mail.png"
copy_joshu_module_icon "html-viewer.png" "mimetypes/text-html.png"
copy_joshu_module_icon "file-manager.png" "apps/system-file-manager.png"
copy_joshu_module_icon "system-setting.png" "categories/preferences-system.png"
copy_joshu_module_icon "trash.png" "places/user-trash.png"
copy_joshu_module_icon "hindsight.png" "places/folder-saved-search.png"
copy_joshu_module_icon "pictures.png" "mimetypes/image-x-generic.png"
copy_joshu_module_icon "schedules.png" "mimetypes/x-office-calendar.png"
copy_joshu_module_icon "connectors.png" "status/network-transmit-receive.png"
copy_joshu_module_icon "icon-test.png" "status/dialog-information.png"
copy_joshu_module_icon "folder.png" "places/folder.png"
copy_joshu_module_icon "folder-open.png" "status/folder-open.png"

# --- the icons of public apps on the desktop, one for each icon of appIcons.ts ---
# 115 of 192 pixels is the share of the app icons above (480 of 800), so all desktop icons look equally big.
# 192 pixels are enough for the largest icon size (82 pixels) on a screen with two pixels for each one.
APP_ICON_LIST="${ROOT_DIR}/packages/public-app-service/src/shared/appIcons.ts"
APP_ICON_CANVAS=192
APP_ICON_GLYPH=115
rm -rf "${OUT}/app_icon"
mkdir -p "${OUT}/app_icon"
while read -r id folder; do
  ffmpeg -nostdin -y -loglevel error -i "$(tango_src "${folder}/${id}.png")" \
    -vf "scale=${APP_ICON_GLYPH}:${APP_ICON_GLYPH}:flags=lanczos,pad=${APP_ICON_CANVAS}:${APP_ICON_CANVAS}:(ow-iw)/2:(oh-ih)/2:color=0x00000000" \
    -compression_level 9 -pred mixed \
    "${OUT}/app_icon/${id}.png"
  echo "[build-arozos-desktop-file-icons] app_icon/${id}.png <- ${folder}/${id}.png"
done < <(sed -nE 's/^  "([a-z0-9-]+)": \{ folder: "([a-z]+)".*/\1 \2/p' "${APP_ICON_LIST}")

echo "[build-arozos-desktop-file-icons] done -> ${OUT} + ${JOSHU_ICONS}"
