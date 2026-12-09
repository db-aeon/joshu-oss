#!/usr/bin/env bash
# Install a Hermes plugin from a Git repository at a pinned commit (change hermes-v0234-upgrade,
# design.md decision 3). One script for the image build (stage hermes_staged of deploy/Dockerfile)
# and the local Hermes updater (scripts/update-hermes-agent.sh). The image installs two plugins
# with it: Hindsight (memory) and Langfuse (traces of a box with its own Langfuse keys).
#
# 1. Fetch PLUGIN_SUBDIR of PLUGIN_REPO at PLUGIN_REF into PLUGIN_DIR (tests removed).
# 2. Install the Python dependencies of its pyproject.toml into the Hermes environment with uv.
#    The installed versions of the environment are constraints, and the script fails when the
#    install changes the version of a package that the environment already has.
# 3. Check that PLUGIN_IMPORT (a Python module of the dependencies) imports.
#
# Env: HERMES_PYTHON (python of the Hermes environment), UV (uv binary, default: uv on PATH),
# PLUGIN_REPO, PLUGIN_REF (commit), PLUGIN_SUBDIR, PLUGIN_DIR (where the plugin source goes),
# PLUGIN_IMPORT.
set -euo pipefail

HERMES_PYTHON="${HERMES_PYTHON:?HERMES_PYTHON is not set}"
PLUGIN_REPO="${PLUGIN_REPO:?PLUGIN_REPO is not set}"
PLUGIN_REF="${PLUGIN_REF:?PLUGIN_REF is not set}"
PLUGIN_SUBDIR="${PLUGIN_SUBDIR:?PLUGIN_SUBDIR is not set}"
PLUGIN_DIR="${PLUGIN_DIR:?PLUGIN_DIR is not set}"
PLUGIN_IMPORT="${PLUGIN_IMPORT:?PLUGIN_IMPORT is not set}"
UV="${UV:-uv}"
name="$(basename "${PLUGIN_DIR}")"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

"${UV}" pip freeze --python "${HERMES_PYTHON}" | sort > "${work}/before.txt"
# Constraints take name==version lines only: a local Hermes checkout lists itself as a file install.
grep -E '^[A-Za-z0-9_.-]+==' "${work}/before.txt" > "${work}/constraints.txt" || true
git init -q "${work}/src"
git -C "${work}/src" remote add origin "${PLUGIN_REPO}"
git -C "${work}/src" fetch -q --depth 1 origin "${PLUGIN_REF}"
git -C "${work}/src" checkout -q FETCH_HEAD

rm -rf "${PLUGIN_DIR}"
mkdir -p "$(dirname "${PLUGIN_DIR}")"
cp -a "${work}/src/${PLUGIN_SUBDIR}" "${PLUGIN_DIR}"
rm -rf "${PLUGIN_DIR}/tests"

"${UV}" pip install --python "${HERMES_PYTHON}" --no-cache \
  --constraint "${work}/constraints.txt" -r "${PLUGIN_DIR}/pyproject.toml"
"${UV}" pip freeze --python "${HERMES_PYTHON}" | sort > "${work}/after.txt"
changed="$(comm -23 "${work}/before.txt" "${work}/after.txt")"
if [[ -n "${changed}" ]]; then
  echo "[install-hermes-plugin] the ${name} plugin install changed Hermes packages:" >&2
  echo "${changed}" >&2
  exit 1
fi
"${HERMES_PYTHON}" -c "import ${PLUGIN_IMPORT}"
echo "[install-hermes-plugin] ${name} plugin ${PLUGIN_REF} in ${PLUGIN_DIR}"
