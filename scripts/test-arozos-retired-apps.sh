#!/usr/bin/env bash
# Checks remove_retired_joshu_desktop_apps in scripts/lib/arozos-desktop-shortcuts.sh on a temporary
# ArozOS data folder: the app folder and the shortcut of a retired desktop app go away, and each
# other file on the owner Desktop stays (spec arozos-desktop, change remove-movie-editor).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

export AROZ_DATA="${TMP}/arozos"
# shellcheck source=lib/arozos-desktop-shortcuts.sh
source "${ROOT_DIR}/scripts/lib/arozos-desktop-shortcuts.sh"

# A box that never had a retired desktop app: the step changes no file.
mkdir -p "${AROZ_DATA}/subservice/jmail" "${AROZ_DATA}/files/users/owner/Desktop"
echo keep > "${AROZ_DATA}/files/users/owner/Desktop/notes.md"
before="$(cd "${AROZ_DATA}" && find . | sort)"
remove_retired_joshu_desktop_apps
after="$(cd "${AROZ_DATA}" && find . | sort)"
[[ "${before}" == "${after}" ]] || fail "the step changed files on a box without a retired desktop app"

# A box that had jMovie and the placeholder app.
desktop="${AROZ_DATA}/files/users/owner/Desktop"
mkdir -p "${AROZ_DATA}/subservice/jmovie/app" "${AROZ_DATA}/subservice/placeholder-movie" \
  "${AROZ_DATA}/system/desktop/template" "${desktop}/Video projects"
echo app > "${AROZ_DATA}/subservice/jmovie/app/index.html"
printf 'module\njMovie\njMovie\nimg/joshu/movie.png\n' > "${desktop}/jMovie.shortcut"
printf 'module\nMovie\nMovie\nimg/joshu/movie.png\n' > "${desktop}/Movie.shortcut"
printf 'module\njMovie\njMovie\nimg/joshu/movie.png\n' > "${AROZ_DATA}/system/desktop/template/jMovie.shortcut"
printf 'module\njMail\njMail\nimg/joshu/mail.png\n' > "${desktop}/jMail.shortcut"
echo video > "${desktop}/trip.mp4"
echo project > "${desktop}/Video projects/cut.json"

remove_retired_joshu_desktop_apps

[[ ! -e "${AROZ_DATA}/subservice/jmovie" ]] || fail "subservice/jmovie is still there"
[[ ! -e "${AROZ_DATA}/subservice/placeholder-movie" ]] || fail "subservice/placeholder-movie is still there"
[[ ! -e "${desktop}/jMovie.shortcut" ]] || fail "jMovie.shortcut is still on the owner Desktop"
[[ ! -e "${desktop}/Movie.shortcut" ]] || fail "Movie.shortcut is still on the owner Desktop"
[[ ! -e "${AROZ_DATA}/system/desktop/template/jMovie.shortcut" ]] || fail "jMovie.shortcut is still in the desktop template"
[[ -d "${AROZ_DATA}/subservice/jmail" ]] || fail "subservice/jmail was removed"
[[ -f "${desktop}/jMail.shortcut" ]] || fail "jMail.shortcut was removed"
[[ "$(cat "${desktop}/trip.mp4")" == video ]] || fail "trip.mp4 changed"
[[ "$(cat "${desktop}/Video projects/cut.json")" == project ]] || fail "Video projects/cut.json changed"
[[ "$(cat "${desktop}/notes.md")" == keep ]] || fail "notes.md changed"

# The step is safe to run again at the next start.
remove_retired_joshu_desktop_apps

# jMovie is not in the list of subservices that the start copies from the image.
for sub in "${JOSHU_AROZ_SUBSERVICE_IDS[@]}"; do
  [[ "${sub}" != jmovie ]] || fail "jmovie is still in JOSHU_AROZ_SUBSERVICE_IDS"
done

# The desktop_open tool, the app agent, and the voice agent treat jMovie as an unknown module.
for name in jMovie movie jmovie "movie app"; do
  out="$(cd "${ROOT_DIR}/.hermes/plugins/joshu-desktop" && python3 -c 'import sys, validate; print(validate.normalize_desktop_action({"kind": "module", "target": sys.argv[1]})[1])' "${name}")"
  [[ "${out}" == "unknown desktop module: ${name}" ]] || fail "desktop_open accepts ${name}: ${out}"
done
(cd "${ROOT_DIR}" && npx --no-install tsx -e '
import { normalizeModuleAlias } from "./packages/app-agent/src/desktopActions.ts";
import { resolveDesktopModule } from "./packages/voice-realtime/src/desktopModules.ts";
for (const name of ["jMovie", "movie", "jmovie"]) {
  if (normalizeModuleAlias(name) !== null) throw new Error(`app agent opens ${name}`);
  if (resolveDesktopModule(name) !== null) throw new Error(`voice agent opens ${name}`);
}
') || fail "the app agent or the voice agent still opens jMovie"

echo "PASS arozos retired desktop apps"
