#!/usr/bin/env bash
# Read-only audit of runtime drift on fleet boxes (change image-owned-box-runtime).
# Each box runs in single-container mode on an Agent37 sandbox, so the code of a box must be
# the code of its release image. For each box the script prints:
#   - the release pins in instance.env, the image that the sandbox runs, and the release of dist/;
#   - code files under /opt/joshu and /opt/hermes-agent that changed more than 15 minutes after the
#     sandbox started (the start script patches Hermes in the first minutes). Such a file is a hot
#     patch by hand, and the next release update of the box removes it.
# It changes nothing. It runs its commands through the sandbox exec API (scripts/box-exec.mjs).
#
# Usage: bash scripts/audit-box-runtime-drift.sh [slug ...]
#   Default slugs: the live boxes from scripts/fleet-boxes.mjs (control plane, or JOSHU_FLEET_SLUGS).
# Needs: AGENT37_API_KEY or ~/.config/agent37/key.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if (($# > 0)); then
  SLUGS=("$@")
else
  LIVE="$(node "${ROOT_DIR}/scripts/fleet-boxes.mjs")"
  read -r -d '' -a SLUGS <<<"${LIVE}" || true
fi

read -r -d '' REMOTE <<'REMOTE' || true
set -u
env_value() { sed -n "s/^$1=//p" /etc/joshu/instance.env 2>/dev/null | tail -1; }
echo "release pin:    $(env_value JOSHU_RELEASE_VERSION)"
echo "image pin:      $(env_value JOSHU_IMAGE_REF)"
echo "sandbox image:  ${AGENT37_RUNTIME_IMAGE_REF:-unknown}"
echo "dist release:   $(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' /opt/joshu/dist/.release-provenance.json 2>/dev/null | head -1)"
up="$(cut -d. -f1 /proc/uptime)"
now="$(date +%s)"
echo "sandbox start:  $(date -u -d "@$((now - up))" +%Y-%m-%dT%H:%M:%SZ)"
changed="$(find /opt/joshu /opt/hermes-agent -xdev -type f -newermt "@$((now - up + 900))" \
  ! -name '*.pyc' ! -path '*/__pycache__/*' ! -path '*/node_modules/*' ! -path '/opt/hermes-agent/venv/*' 2>/dev/null)"
if [ -n "${changed}" ]; then
  echo "code files changed after the start ($(printf '%s\n' "${changed}" | wc -l | tr -d ' ')):"
  printf '%s\n' "${changed}" | head -20 | while read -r file; do
    echo "  ${file} ($(date -u -r "${file}" +%Y-%m-%dT%H:%M:%SZ))"
  done
else
  echo "code files changed after the start: none"
fi
REMOTE

for slug in "${SLUGS[@]}"; do
  echo "== ${slug}"
  node "${ROOT_DIR}/scripts/box-exec.mjs" "${slug}" "${REMOTE}" 2>&1 | sed 's/^/  /' \
    || echo "  box-exec failed"
done
