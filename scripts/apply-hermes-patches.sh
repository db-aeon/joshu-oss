#!/usr/bin/env bash
# Apply the Joshu Hermes patches to a Hermes checkout (change hermes-v0234-upgrade).
#
# One list for the image build (stage hermes_staged of deploy/Dockerfile) and the local Hermes
# tools. Joshu keeps a Hermes patch only as a safety rail or a fix that Hermes has no public hook
# or setting for; the other rules are hooks in the Joshu plugins or Hermes config.
#
# Each Hermes patch exits with an error when its target is missing, so a Hermes update that
# moves the code fails the build (spec hermes-pin). A patch that is already in the source
# changes nothing, so the script is safe to run again.
#
# Usage: HERMES_DIR=/opt/hermes bash scripts/apply-hermes-patches.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERMES_DIR="${HERMES_DIR:?HERMES_DIR is not set}"
PYTHON="${HERMES_PATCH_PYTHON:-python3}"
export HERMES_DIR

PATCHES=(
  patch-hermes-approval-no-permanent.py
  patch-hermes-approval-transport-all-gates.py
  patch-hermes-approval-reviewer-final.py
  patch-hermes-browser-upload.py
  patch-hermes-cron-data-collection.py
  patch-hermes-ea-kanban-no-autodecompose.py
  patch-hermes-kanban-idle-board-count.py
  patch-hermes-openrouter-quantizations.py
  patch-hermes-slack-group-dm.py
)

for patch in "${PATCHES[@]}"; do
  echo "[apply-hermes-patches] ${patch}"
  "${PYTHON}" "${ROOT}/${patch}"
done
echo "[apply-hermes-patches] ${#PATCHES[@]} Hermes patches applied to ${HERMES_DIR}"
