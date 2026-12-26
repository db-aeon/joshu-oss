# Joshu sandbox stack image (VPS / self-host)
# Hermes pin: deploy/RELEASE.json — run `npm run vps:sync-hermes-pin`.
# Build: npm run vps:predeploy && npm run vps:build-image (or JOSHU_IMAGE_PUSH=1 JOSHU_IMAGE_TAG=0.1.4 …)

# Debian 13 (trixie), the same release as the sandbox image before change remove-camofox.
ARG BASE_IMAGE=debian:trixie-slim
# The upstream Hermes release image of the Hermes pin, by digest (stage hermes_upstream).
# Stage hermes_staged fails the build when its install stamp names another commit.
ARG HERMES_UPSTREAM_IMAGE=nousresearch/hermes-agent:v0.23.5@sha256:bc79a80fc9cb97521f4380c5d5b2ad88e2469e50fc1d5027339bbb42cc206854

FROM ${BASE_IMAGE} AS builder

# v0.23.5 → Hermes Agent v0.23.5 (synced from deploy/RELEASE.json)
ARG HERMES_AGENT_REF=a428f5344f777ccafe389c79d5b09384abef1437
ARG GO_VERSION=1.26.11
ARG PGVECTOR_REPO=https://github.com/pgvector/pgvector.git
ARG PGVECTOR_REF=v0.8.1
ARG POSTGRES_VERSION=17

ENV APP_DIR=/opt/joshu \
    HERMES_DIR=/opt/hermes-agent \
    AROZ_TEMPLATE=/opt/arozos-template \
    DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash build-essential ca-certificates curl git postgresql-server-dev-${POSTGRES_VERSION} python3-venv rsync \
    && rm -rf /var/lib/apt/lists/*

# Go for ArozOS build
RUN rm -rf /usr/local/go \
    && curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" | tar -C /usr/local -xz \
    && ln -sf /usr/local/go/bin/go /usr/local/bin/go

# Hindsight server in its own Python environment (change hermes-v0234-upgrade, design.md
# decision 4), so its dependencies never move a package of the Hermes environment. It uses
# the Python 3.13 of Debian; Hermes brings its own Python 3.14 (stage hermes_staged below).
# LiteLLM comes only with the Hindsight server (hindsight-api-slim 1.3.1 asks for
# litellm>=1.109.0, with no upper limit). The pin keeps a new LiteLLM release out of the image
# until a person checks it (malicious litellm 1.107.0, 2026-10-21). 1.110.2 has the fixes of
# GHSA-4xm2-x5g5-wc8q (1.108.13) and GHSA-w5h5-479w-p5hx (1.110.0), issue #322.
# Packages that a box does not use (issue #332). Hindsight imports each of them only for a
# setting that a box does not use, so the image leaves them out:
# - extra embedded-db (pg0-embedded) runs its own PostgreSQL; a box uses the PostgreSQL 17 of
#   the image (HINDSIGHT_API_DATABASE_URL);
# - claude-agent-sdk is only for HINDSIGHT_API_LLM_PROVIDER=claude-code;
# - litellm is only for the LLM providers litellm, litellmrouter, and bedrock, and for the
#   embeddings and reranker providers litellm and litellm-sdk.
# A box uses the LLM provider openrouter, the embeddings provider google, and the reranker
# openrouter (cohere/rerank-v3.5; Hindsight runs it on the cohere package, not on litellm),
# google, or rrf. pip installs litellm with hindsight-api-slim, so the pin stays: the build never
# installs an unchecked LiteLLM release, not even for the short time before the uninstall.
# onnxruntime stays: MarkItDown, which Hindsight uses to read files, needs it through magika.
# Hindsight 1.3.0 gave the openai client an httpx.Timeout, and httpx2 2.17.0 (2026-11-30), which
# openai 3.x uses, refuses it, so the server stopped at start. 1.3.1 builds the timeout with
# openai.Timeout. The check after the install makes the OpenRouter client of the Hindsight
# server with its own code, so the build fails when a new openai or httpx2 release breaks the
# client again; `hindsight-api --help` does not make the client.
# OpenTelemetry 1.46.0 (2026-12-04) made each argument of `get_logger` after the name a keyword
# argument. FastAPI 0.165 passes the version as a positional argument, so each request to the
# Hindsight server failed, and the server did not start (issue #387). 1.46.1 takes the positional
# arguments again, so the install leaves out 1.46.0 only. The last check sends one request through
# FastAPI with an OpenTelemetry logger provider set, as the server does, so the build fails when
# a new FastAPI or OpenTelemetry release breaks a request again.
ARG HINDSIGHT_API_VERSION=1.3.1
ARG LITELLM_VERSION=1.110.2
RUN python3 -m venv /opt/hindsight/venv \
    && /opt/hindsight/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/hindsight/venv/bin/pip install --no-cache-dir "hindsight-api-slim==${HINDSIGHT_API_VERSION}" "litellm==${LITELLM_VERSION}" "opentelemetry-api!=1.46.0" "opentelemetry-sdk!=1.46.0" \
    && /opt/hindsight/venv/bin/python -c "import importlib.metadata as m; v = m.version('litellm'); print('litellm', v); assert v == '${LITELLM_VERSION}', v" \
    && /opt/hindsight/venv/bin/pip uninstall --yes claude-agent-sdk litellm \
    && /opt/hindsight/venv/bin/python -c "import importlib.util as u; left = [n for n in ('claude_agent_sdk', 'litellm', 'pg0') if u.find_spec(n)]; assert not left, left; import openai, cohere, google.genai, google.auth, markitdown, hindsight_api.engine.embeddings, hindsight_api.engine.cross_encoder, hindsight_api.engine.providers.openai_compatible_llm; print('hindsight venv ok')" \
    && /opt/hindsight/venv/bin/python -c "from hindsight_api.engine.providers.openai_compatible_llm import OpenAICompatibleLLM; OpenAICompatibleLLM(provider='openrouter', api_key='build-check', base_url='https://openrouter.ai/api/v1', model='build-check', timeout=30.0); print('hindsight openrouter client ok')" \
    && /opt/hindsight/venv/bin/hindsight-api --help >/dev/null \
    && /opt/hindsight/venv/bin/python -c "from opentelemetry import _logs; from opentelemetry.sdk._logs import LoggerProvider; _logs.set_logger_provider(LoggerProvider()); from fastapi import FastAPI; from fastapi.testclient import TestClient; app = FastAPI(); app.get('/build-check')(lambda: {'ok': True}); r = TestClient(app).get('/build-check'); assert r.status_code == 200, r.status_code; print('hindsight fastapi request ok')" \
    && rm -rf /root/.cache/pip

# Hindsight uses local PostgreSQL on VPS. Build pgvector with portable flags so
# the extension does not depend on the builder CPU's native instruction set.
RUN set -eux; \
    PG_CONFIG="/usr/lib/postgresql/${POSTGRES_VERSION}/bin/pg_config"; \
    rm -rf /tmp/pgvector; \
    for attempt in 1 2 3 4 5; do \
      git clone --depth 1 --branch "${PGVECTOR_REF}" "${PGVECTOR_REPO}" /tmp/pgvector && break; \
      rm -rf /tmp/pgvector; sleep $((attempt * 5)); \
    done; \
    test -d /tmp/pgvector/.git; \
    cd /tmp/pgvector; \
    make PG_CONFIG="${PG_CONFIG}" OPTFLAGS=""; \
    make install PG_CONFIG="${PG_CONFIG}" OPTFLAGS=""; \
    ldd "/usr/lib/postgresql/${POSTGRES_VERSION}/lib/vector.so"; \
    rm -rf /tmp/pgvector

ENV HERMES_BIN=${HERMES_DIR}/venv/bin/hermes \
    HERMES_AGENT_REF=${HERMES_AGENT_REF}

# Build the ArozOS template in the builder stage so Go and source do not land in
# the runtime image.
# Layer order: the Go builds copy only their own sources first, so the build layer
# cache keeps them when only app code (dist, scripts, subservices) changes.
WORKDIR ${APP_DIR}
COPY patches/arozos ./patches/arozos
COPY vendor/arozos ./vendor/arozos
COPY scripts/apply-arozos-patches.sh ./scripts/apply-arozos-patches.sh

# Go modules of ArozOS above its go.mod, for the Trivy findings of 0.1.65 (x/crypto,
# x/net, x/image, x/text). go get also raises what they need. The vendor/arozos pin
# e3819d1 already has go-git v5.19.2 and go-billy v5.9.0, so those two are not in the
# list any more. Drop a version here when the pin reaches it.
# github.com/pion/dtls/v3 3.1.14 fixes GHSA-hhpj-h56m-9f2p (critical, client authentication bypass)
# and GHSA-cqhp-ggp7-58qj; the pin has 3.1.4 as an indirect module. klauspost/compress 1.20.2 fixes
# GHSA-fpmh-frq8-7rj8 (zstd panic); the pin has 1.18.7 (security bulletins of 2026-12-16).
RUN bash ${APP_DIR}/scripts/apply-arozos-patches.sh \
    && cd ${APP_DIR}/vendor/arozos/src \
    && go get golang.org/x/net@v0.64.0 golang.org/x/image@v0.45.0 github.com/pion/dtls/v3@v3.1.14 github.com/klauspost/compress@v1.20.2 \
    && go mod download \
    && go build -o ${AROZ_TEMPLATE}/arozos . \
    && mkdir -p ${AROZ_TEMPLATE}/web ${AROZ_TEMPLATE}/system ${AROZ_TEMPLATE}/subservice \
    && rsync -a web/ ${AROZ_TEMPLATE}/web/ \
    && rsync -a system/ ${AROZ_TEMPLATE}/system/

# The ArozOS password helper, for a desktop password reset in single-container mode, where no
# Docker can run it with `go run` (change sandbox-box-commands).
COPY scripts/arozos-reset-password ./scripts/arozos-reset-password
RUN cd ${APP_DIR}/scripts/arozos-reset-password \
    && go build -o /opt/joshu-tools/arozos-reset-password . \
    && test -x /opt/joshu-tools/arozos-reset-password

COPY dist ./dist
COPY arozos/subservice ./arozos-subservice-staging
COPY arozos/icons ./arozos/icons
COPY arozos/desktop-icons ./arozos/desktop-icons
# The shared icon set (web/img/tango). Only the builder stage has these folders: the theme script puts the
# icons into the ArozOS template, and each start of a box copies the template to the box. A second copy in
# the runtime stage would add 6 MB to the image and do nothing.
COPY arozos/tango-icons ./arozos/tango-icons
COPY arozos/tango-icons-joshu ./arozos/tango-icons-joshu
COPY arozos/web-overlays-vanilla ./arozos/web-overlays-vanilla
COPY arozos/system-setting ./arozos/system-setting
COPY arozos/locale ./arozos/locale
COPY arozos/new-files ./arozos/new-files
COPY scripts ./scripts
COPY proprietary ./proprietary
# Fleet: populated by scripts/stage-docker-design-pack.sh before build. OSS: empty marker only.
COPY .docker-staging/joshu-design /opt/joshu-design
# Fail closed for branded fleet images — missing pack → vanilla shell on customer boxes.
ARG JOSHU_REQUIRE_DESIGN_PACK=0
RUN if [ "${JOSHU_REQUIRE_DESIGN_PACK}" = "1" ]; then \
      test -f /opt/joshu-design/arozos/web-overlays/aroz-paper-shell.css \
        || (echo "JOSHU_REQUIRE_DESIGN_PACK=1 but aroz-paper-shell.css missing under /opt/joshu-design" >&2; exit 1); \
    fi

RUN rsync -a ${APP_DIR}/arozos-subservice-staging/joshu/ ${AROZ_TEMPLATE}/subservice/joshu/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/excalidraw/ ${AROZ_TEMPLATE}/subservice/excalidraw/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/md-editor/ ${AROZ_TEMPLATE}/subservice/md-editor/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/hermes-chat/ ${AROZ_TEMPLATE}/subservice/hermes-chat/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/hindsight-viewer/ ${AROZ_TEMPLATE}/subservice/hindsight-viewer/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/file-brain-viewer/ ${AROZ_TEMPLATE}/subservice/file-brain-viewer/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/schedules/ ${AROZ_TEMPLATE}/subservice/schedules/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/jmail/ ${AROZ_TEMPLATE}/subservice/jmail/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/connectors/ ${AROZ_TEMPLATE}/subservice/connectors/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/safety-settings/ ${AROZ_TEMPLATE}/subservice/safety-settings/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/welcome/ ${AROZ_TEMPLATE}/subservice/welcome/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/jterm/ ${AROZ_TEMPLATE}/subservice/jterm/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/telephone/ ${AROZ_TEMPLATE}/subservice/telephone/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/boss-mode/ ${AROZ_TEMPLATE}/subservice/boss-mode/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/research/ ${AROZ_TEMPLATE}/subservice/research/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/public-apps/ ${AROZ_TEMPLATE}/subservice/public-apps/ \
    && rsync -a ${APP_DIR}/arozos-subservice-staging/office-app/ ${AROZ_TEMPLATE}/subservice/office-app/ \
    && rsync -a ${APP_DIR}/arozos/new-files/ ${AROZ_TEMPLATE}/system/newitem/ \
    && rsync -a ${APP_DIR}/dist/excalidraw/ ${AROZ_TEMPLATE}/subservice/excalidraw/app/ \
    && rsync -a ${APP_DIR}/dist/md-editor/ ${AROZ_TEMPLATE}/subservice/md-editor/app/ \
    && rsync -a ${APP_DIR}/dist/hermes-chat/ ${AROZ_TEMPLATE}/subservice/hermes-chat/app/ \
    && rsync -a ${APP_DIR}/dist/hindsight-viewer/ ${AROZ_TEMPLATE}/subservice/hindsight-viewer/app/ \
    && rsync -a ${APP_DIR}/dist/file-brain-viewer/ ${AROZ_TEMPLATE}/subservice/file-brain-viewer/app/ \
    && rsync -a ${APP_DIR}/dist/schedules/ ${AROZ_TEMPLATE}/subservice/schedules/app/ \
    && rsync -a ${APP_DIR}/dist/jmail/ ${AROZ_TEMPLATE}/subservice/jmail/app/ \
    && rsync -a ${APP_DIR}/dist/connectors-app/ ${AROZ_TEMPLATE}/subservice/connectors/app/ \
    && rsync -a ${APP_DIR}/dist/safety-settings/ ${AROZ_TEMPLATE}/subservice/safety-settings/app/ \
    && rsync -a ${APP_DIR}/dist/welcome/ ${AROZ_TEMPLATE}/subservice/welcome/app/ \
    && rsync -a ${APP_DIR}/dist/jterm/ ${AROZ_TEMPLATE}/subservice/jterm/app/ \
    && rsync -a ${APP_DIR}/dist/telephone/ ${AROZ_TEMPLATE}/subservice/telephone/app/ \
    && rsync -a ${APP_DIR}/dist/boss-mode/ ${AROZ_TEMPLATE}/subservice/boss-mode/app/ \
    && rsync -a ${APP_DIR}/dist/research-app/ ${AROZ_TEMPLATE}/subservice/research/app/ \
    && rsync -a ${APP_DIR}/dist/public-apps-app/ ${AROZ_TEMPLATE}/subservice/public-apps/app/ \
    && rsync -a ${APP_DIR}/dist/office-app/ ${AROZ_TEMPLATE}/subservice/office-app/app/ \
    && bash ${APP_DIR}/scripts/install-proprietary-apps.sh ${AROZ_TEMPLATE}/subservice \
    && chmod +x ${AROZ_TEMPLATE}/subservice/*/start.sh \
    && (python3 ${APP_DIR}/scripts/apply_arozos_joshu_theme.py ${AROZ_TEMPLATE}/web || true)

# Hermes comes from the upstream release image, pinned by digest (change hermes-v0234-upgrade,
# design.md decision 1). The image holds the Python 3.14 environment built from uv.lock
# (/opt/hermes/.venv), the tools that the upstream installer pm downloaded with checksums
# (/opt/hermes/tools: Python, uv, Node 26, ffmpeg, ripgrep, Chromium), the dashboard
# (hermes_cli/web_dist), the terminal UI (ui-tui), and the install stamps that Hermes reads
# at start. HERMES_UPSTREAM_IMAGE (top of this file) names the image of the Hermes pin.
# Stage hermes_staged leaves out the parts that a box does not use (issue #333).
FROM ${HERMES_UPSTREAM_IMAGE} AS hermes_upstream

FROM hermes_upstream AS hermes_staged
USER root
ARG HERMES_AGENT_REF=a428f5344f777ccafe389c79d5b09384abef1437
# The Hindsight plugin (design.md decision 3): tag integrations/hermes/v2.0.0 of vectorize-io/hindsight.
ARG HINDSIGHT_PLUGIN_REPO=https://github.com/vectorize-io/hindsight.git
ARG HINDSIGHT_PLUGIN_REF=0aca9f80ec87237756c445ac27bf9e5affdc67fe
# Langfuse plugin 2.0.0: the commit that plugin-catalog/langfuse.yaml of the Hermes pin names.
ARG LANGFUSE_PLUGIN_REPO=https://github.com/NousResearch/hermes-official-plugins.git
ARG LANGFUSE_PLUGIN_REF=e7a218f26db88426ab3e7376f0e000b6e356f5e7
# 1. The upstream environment points at /usr/local/bin/python3. In the Joshu image that path
#    is the Python 3.13 of Debian (the companion scripts need it), so point the environment
#    at the Python 3.14 of the upstream tools. The environment is relocatable (pyvenv.cfg).
# 2. Check that the image is the Hermes pin.
# 3. Install the Hindsight plugin and the Langfuse plugin (scripts/install-hermes-plugin.sh, also
#    used by the local updater) into /opt/hermes-plugins with the upstream uv. Boxes install no
#    plugin from the network (security.allow_lazy_installs: false).
COPY scripts/install-hermes-plugin.sh /tmp/install-hermes-plugin.sh
RUN set -eu; \
    py="$(readlink /usr/local/bin/python3)"; \
    test -x "${py}"; \
    ln -sfn "${py}" /opt/hermes/.venv/bin/python; \
    sed -i "s|^home = .*|home = $(dirname "${py}")|" /opt/hermes/.venv/pyvenv.cfg; \
    /opt/hermes/.venv/bin/python -c 'import sys; assert sys.version_info[:2] == (3, 14), sys.version'; \
    stamp_commit="$(/opt/hermes/.venv/bin/python -c 'import json; print(json.load(open("/opt/hermes/install-stamp.json")).get("commit", ""))')"; \
    if [ "${stamp_commit}" != "${HERMES_AGENT_REF}" ]; then \
      echo "hermes upstream image is commit ${stamp_commit}, but the Hermes pin is ${HERMES_AGENT_REF}" >&2; exit 1; \
    fi; \
    export HERMES_PYTHON=/opt/hermes/.venv/bin/python UV="$(ls -d /opt/hermes/tools/uv-*/uv | head -n 1)"; \
    PLUGIN_REPO="${HINDSIGHT_PLUGIN_REPO}" PLUGIN_REF="${HINDSIGHT_PLUGIN_REF}" \
      PLUGIN_SUBDIR=hindsight-integrations/hermes PLUGIN_DIR=/opt/hermes-plugins/hindsight \
      PLUGIN_IMPORT=hindsight_client bash /tmp/install-hermes-plugin.sh; \
    PLUGIN_REPO="${LANGFUSE_PLUGIN_REPO}" PLUGIN_REF="${LANGFUSE_PLUGIN_REF}" \
      PLUGIN_SUBDIR=langfuse PLUGIN_DIR=/opt/hermes-plugins/langfuse \
      PLUGIN_IMPORT=langfuse bash /tmp/install-hermes-plugin.sh; \
    ln -sfn .venv /opt/hermes/venv; \
    rm -f /tmp/install-hermes-plugin.sh

# The Joshu Hermes patches. Each one fails the build when its target moved (spec hermes-pin).
COPY scripts/apply-hermes-patches.sh scripts/patch-hermes-*.py /tmp/joshu-hermes-patches/
RUN HERMES_DIR=/opt/hermes bash /tmp/joshu-hermes-patches/apply-hermes-patches.sh \
    && rm -rf /tmp/joshu-hermes-patches

# Parts of the upstream copy that a box does not use (issue #333). This step runs after the
# plugin install, which uses the upstream uv.
# - uv-cache/ only seeds the uv cache of a later Python install. A box installs no Python
#   package at run time (security.allow_lazy_installs: false).
# - apps/desktop holds the Hermes desktop app and the Webapp, which Hermes serves only with
#   webapp.enabled: true. A box runs the dashboard (hermes_cli/web_dist) and no Webapp.
# - The ffmpeg and Chromium of the upstream tools become links to the ffmpeg and Chromium of
#   the image. Hermes finds both through the facts of its tool store (tools/facts.json): it puts
#   the ffmpeg folder first on PATH, and it starts that Chromium when a browser tool has no
#   browser.cdp_url and no browser provider (a box always sets one of the two). A missing folder would make
#   Hermes report "install out of sync" at each start, because ffmpeg is a required tool.
# - The Node 26 of the tools stays: the terminal UI of the dashboard chat runs on it, and Hermes
#   cannot install another Node on a box.
RUN set -eu; \
    test -d /opt/hermes/uv-cache; \
    test -d /opt/hermes/apps/desktop; \
    rm -rf /opt/hermes/uv-cache /opt/hermes/apps/desktop; \
    set -- /opt/hermes/tools/ffmpeg-*; \
    [ "$#" -eq 1 ] && [ -x "$1/bin/ffmpeg" ] || { echo "expected one ffmpeg in /opt/hermes/tools: $*" >&2; exit 1; }; \
    rm -rf "$1"; mkdir -p "$1/bin"; \
    ln -s /usr/bin/ffmpeg "$1/bin/ffmpeg"; ln -s /usr/bin/ffprobe "$1/bin/ffprobe"; \
    set -- /opt/hermes/tools/chromium-*; \
    [ "$#" -eq 1 ] && [ -x "$1/chrome-linux64/chrome" ] && [ -f "$1/INSTALLATION_COMPLETE" ] \
      || { echo "expected one Chromium in /opt/hermes/tools: $*" >&2; exit 1; }; \
    rm -rf "$1"; mkdir -p "$1/chrome-linux64"; \
    : > "$1/INSTALLATION_COMPLETE"; \
    ln -s /usr/bin/chromium "$1/chrome-linux64/chrome"; \
    du -sh /opt/hermes /opt/hermes/tools

FROM ${BASE_IMAGE} AS runtime

ARG HERMES_AGENT_REF=a428f5344f777ccafe389c79d5b09384abef1437
ARG GBRAIN_REF=fbf608cf86ea7b2b912ce80151f856a1a47e9533
# gbrain 0.60 refuses to start on Bun older than 1.4.4, so Bun is pinned with it.
ARG BUN_VERSION=1.4.4
ARG POSTGRES_VERSION=17

ENV APP_DIR=/opt/joshu \
    HERMES_DIR=/opt/hermes-agent \
    AROZ_TEMPLATE=/opt/arozos-template \
    DEBIAN_FRONTEND=noninteractive

# chromium + xvfb: local Chromium (headed, on Xvfb :99). apt installs chromium without
# recommended fonts, so fontconfig and the fonts are explicit.
# python3-requests: the companion runs its own scripts with the system python3 (the
# Hermes gateway PATH has no venv), and these scripts often import requests. Before
# 0.1.50 requests came in only as a dependency of websockify (noVNC).
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl ffmpeg git libopus0 libportaudio2 openssh-client patch poppler-utils postgresql-${POSTGRES_VERSION} procps python3 python3-pip python3-requests python3-venv ripgrep rsync unzip util-linux \
    net-tools \
    chromium xvfb fontconfig fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -c "import requests" \
    && python3 -m pip install --no-cache-dir --break-system-packages 'pypdf==7.4.2' \
    && curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}" \
    && /root/.bun/bin/bun --version | grep -qx "${BUN_VERSION}" \
    && /root/.bun/bin/bun install -g "github:garrytan/gbrain#${GBRAIN_REF}" \
    && curl -fsSL https://astral.sh/uv/install.sh | sh

# Node 22 for the Joshu API, Hermes dashboard rebuild, and the Chromium supervisor (see builder stage note).
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && node -v | grep -E '^v22\.' \
    && npm -v \
    && rm -rf /var/lib/apt/lists/*

# Office editor (change office-editor): ONLYOFFICE Docs Community, unchanged (AGPL v3, see
# NOTICE). The 10.0 package needs no database, RabbitMQ, or supervisor; its Microsoft core
# fonts come from Debian contrib. DS_DOCKER_INSTALLATION and policy-rc.d keep the package
# scripts from starting services during the build. The fonts and theme images are made here,
# because at first start that took about 10 minutes. The example app is removed. The start
# script runs the services (scripts/lib/office-editor.sh).
ARG ONLYOFFICE_VERSION=10.0.0
ARG ONLYOFFICE_SHA256=c841776e56f4987d38516f5718d7b87b89263436178a03a4bee29fd748a11c20
RUN sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources \
    && printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && chmod +x /usr/sbin/policy-rc.d \
    && echo ttf-mscorefonts-installer msttcorefonts/accepted-mscorefonts-eula select true | debconf-set-selections \
    && curl -fsSL -o /tmp/onlyoffice.deb \
      "https://download.onlyoffice.com/repo/debian/pool/main/o/onlyoffice-documentserver/onlyoffice-documentserver_${ONLYOFFICE_VERSION}_amd64.deb" \
    && echo "${ONLYOFFICE_SHA256}  /tmp/onlyoffice.deb" | sha256sum -c - \
    && apt-get update \
    && DS_DOCKER_INSTALLATION=true DS_PLUGIN_INSTALLATION=false \
       apt-get install -y --no-install-recommends /tmp/onlyoffice.deb \
    && [ "$(find /usr/share/fonts/truetype/msttcorefonts -maxdepth 1 -type f -iname '*.ttf' | wc -l)" -ge 30 ] \
    && rm -f /etc/nginx/sites-enabled/default /usr/sbin/policy-rc.d \
    && rm -rf /var/www/onlyoffice/documentserver-example \
    && rm -f /etc/nginx/includes/ds-example.conf && : > /etc/nginx/includes/ds-example.conf \
    && documentserver-generate-allfonts true \
    && test -x /var/www/onlyoffice/documentserver/server/DocService/docservice \
    && id ds \
    && rm -rf /tmp/onlyoffice.deb /var/lib/apt/lists/* /var/log/onlyoffice

# Joshu names the Hermes folder /opt/hermes-agent and its environment venv/, so both are links.
COPY --from=hermes_staged /opt/hermes /opt/hermes
COPY --from=hermes_staged /opt/hermes-plugins /opt/hermes-plugins
COPY --from=builder /opt/hindsight /opt/hindsight
# The check asks the Hermes tool store whether it still finds ffmpeg and Chromium through the
# links of stage hermes_staged, and runs the ffmpeg behind the link.
RUN ln -sfn /opt/hermes /opt/hermes-agent \
    && /opt/hermes-agent/venv/bin/hermes --version \
    && cd /opt/hermes \
    && HERMES_RUNTIME_DIR=/opt/hermes/tools /opt/hermes/venv/bin/python -c "import pm; from pm.install import drift; d = drift(include_venv=False); print('hermes tool store drift', d); assert 'ffmpeg' not in d and 'node' not in d, d; f = pm.installed_package('ffmpeg'); c = pm.installed_package('chromium'); assert f and c, (f, c); print('hermes tools', f.binary, c.binary)" \
    && /opt/hermes/tools/ffmpeg-*/bin/ffmpeg -version >/dev/null \
    && test -x /opt/hermes/tools/chromium-*/chrome-linux64/chrome
COPY --from=builder /opt/joshu-tools /opt/joshu-tools
COPY --from=builder /usr/lib/postgresql/${POSTGRES_VERSION}/lib/vector.so /usr/lib/postgresql/${POSTGRES_VERSION}/lib/vector.so
COPY --from=builder /usr/share/postgresql/${POSTGRES_VERSION}/extension/vector* /usr/share/postgresql/${POSTGRES_VERSION}/extension/

# Dependency layers come before the app files, so the build layer cache keeps them when
# only app code changes. Each one copies only the files that its install reads.
# browser-use pins old versions exactly, so install the security fixes after it:
# Pillow (image decoders), aiohttp (8 advisories of 2026-10), pypdf 7.4.2 (denial of service
# in PDF parsing, GHSA-vxwm-8m4v-3m2w), anyio (TLS host name encoding), and mcp 2.2.0 (GHSA-84m7-p3x7-pcfv).
# Drop each override when browser-use reaches it. pip itself is updated first, because
# the venv copy (25.1.1) has advisories that are fixed in 26.
COPY browser/chromium/requirements.txt /opt/browser/
RUN python3 -m venv /opt/browser/venv \
    && /opt/browser/venv/bin/pip install --no-cache-dir --upgrade 'pip>=26.2' \
    && /opt/browser/venv/bin/pip install --no-cache-dir -r /opt/browser/requirements.txt \
    && /opt/browser/venv/bin/pip install --no-cache-dir 'pillow==13.0.0' 'aiohttp==3.14.5' 'pypdf==7.4.2' 'anyio==4.14.2' 'mcp==2.2.0' \
    && /opt/browser/venv/bin/python -c 'import PIL, aiohttp, pypdf, anyio, mcp, browser_use; import importlib.metadata as m; assert m.version("mcp") == "2.2.0"; print("browser venv ok", PIL.__version__, aiohttp.__version__, pypdf.__version__, m.version("mcp"))' \
    && rm -rf /root/.cache/pip

COPY browser/chromium/package.json /opt/browser/
RUN cd /opt/browser && npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# The skill harness (pi) for skills with a harness flag (plugin joshu-skill-harness). The pin is in
# deploy/pi/package.json. The plugin finds pi at /opt/pi/node_modules/.bin/pi.
COPY deploy/pi/package.json deploy/pi/package-lock.json /opt/pi/
RUN cd /opt/pi && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && test "$(/opt/pi/node_modules/.bin/pi --version)" = "$(node -p 'require("/opt/pi/package.json").dependencies["@earendil-works/pi-coding-agent"]')" \
    && test -f /opt/pi/node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/index.ts

WORKDIR ${APP_DIR}
COPY deploy/runtime/package.json deploy/runtime/package-lock.json ./
COPY packages/app-sdk/package.json ./packages/app-sdk/
COPY packages/box-state/package.json ./packages/box-state/
COPY packages/email-signature/package.json ./packages/email-signature/
COPY packages/public-app-service/package.json ./packages/public-app-service/
COPY packages/whiteboard-cwm/package.json ./packages/whiteboard-cwm/
COPY patches/http-proxy+1.18.1.patch /tmp/joshu-runtime-patches/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && (patch --batch --forward -p1 -i /tmp/joshu-runtime-patches/http-proxy+1.18.1.patch || true) \
    && npm cache clean --force \
    && rm -rf /tmp/joshu-runtime-patches

COPY packages/voice-realtime/package.json ${APP_DIR}/packages/voice-realtime/
COPY packages/instance-agent/package.json ${APP_DIR}/packages/instance-agent/
RUN cd ${APP_DIR}/packages/voice-realtime && npm install --no-audit --no-fund \
    && cd ${APP_DIR}/packages/instance-agent && npm install --no-audit --no-fund \
    && npm cache clean --force

# The ArozOS template holds the subservices and dist apps, so it changes with app code.
COPY --from=builder /opt/arozos-template /opt/arozos-template
COPY --from=builder /opt/joshu-design /opt/joshu-design
COPY dist ./dist
# Public Chat-with-files HTML (cwd lookup). Also bundled at dist/shareChat/ui/.
COPY apps/share-chat ./apps/share-chat
COPY public ./public
COPY integrations ./integrations
COPY .hermes ./.hermes
COPY templates ./templates
COPY factory ./factory
COPY packages/app-sdk/dist ./packages/app-sdk/dist/
COPY packages/box-state/dist ./packages/box-state/dist/
COPY packages/email-signature/dist ./packages/email-signature/dist/
COPY packages/hermes-gateway-client/package.json ./packages/hermes-gateway-client/
COPY packages/hermes-gateway-client/dist ./packages/hermes-gateway-client/dist/
COPY packages/public-app-service/dist ./packages/public-app-service/dist/
COPY packages/whiteboard-cwm/dist ./packages/whiteboard-cwm/dist/
COPY arozos/icons ./arozos/icons
COPY arozos/desktop-icons ./arozos/desktop-icons
COPY arozos/web-overlays-vanilla ./arozos/web-overlays-vanilla
COPY arozos/system-setting ./arozos/system-setting
COPY arozos/locale ./arozos/locale
COPY arozos/new-files ./arozos/new-files
COPY scripts ./scripts
COPY deploy/scripts/vps-start.sh ${APP_DIR}/scripts/vps-start.sh
# The app sandbox of a public app (change public-apps). The public app service runs them from /opt/joshu/.image/scripts/.
COPY deploy/scripts/public-app-sandbox.sh deploy/scripts/public-app-bridge.py ${APP_DIR}/scripts/
COPY deploy/RELEASE.json ${APP_DIR}/RELEASE.json
COPY browser/chromium/supervisor.mjs browser/chromium/localProxy.mjs browser/chromium/idleTabs.mjs browser/chromium/entrypoint.sh browser/chromium/agent-service.py /opt/browser/

RUN chmod +x /opt/browser/entrypoint.sh \
    && node scripts/patch-gbrain.mjs /root/.bun/install/global/node_modules/gbrain \
    && chmod +x ${APP_DIR}/scripts/vps-start.sh \
    && chmod +x ${APP_DIR}/scripts/bootstrap-joshu-files.sh \
    && chmod +x ${APP_DIR}/scripts/bootstrap-executive-assistant.sh \
    && chmod +x ${APP_DIR}/scripts/install-gbrain.sh \
    && chmod +x ${APP_DIR}/scripts/start-gbrain.sh \
    && chmod +x ${APP_DIR}/scripts/setup-gbrain-schema.sh \
    && chmod +x ${APP_DIR}/scripts/gbrain-mcp-readonly-proxy.mjs \
    && chmod +x ${APP_DIR}/scripts/gbrain-mcp-http-server.mjs \
    && chmod +x ${APP_DIR}/scripts/start-gbrain-mcp-http.sh \
    && chmod +x ${APP_DIR}/scripts/joshu-connectors-mcp-http-server.mjs \
    && chmod +x ${APP_DIR}/scripts/start-joshu-connectors-mcp.sh \
    && chmod +x ${APP_DIR}/scripts/start-hermes-dashboard.sh \
    && chmod +x ${APP_DIR}/scripts/stop-gbrain.sh \
    && chmod +x ${APP_DIR}/scripts/rebind-gbrain-owner.sh \
    && chmod +x ${APP_DIR}/scripts/joshu-box-factory-apply.sh \
    && chmod +x ${APP_DIR}/scripts/ensure-hermes-gbrain-mcp.mjs \
    && npm cache clean --force \
    && rm -rf /root/.cache/pip /tmp/* \
    && test -f node_modules/@joshu/app-sdk/dist/index.js \
    || (echo "ERROR: @joshu/app-sdk dist missing after npm ci" >&2; exit 1) \
    && test -f node_modules/@joshu/box-state/dist/index.js \
    || (echo "ERROR: @joshu/box-state dist missing after npm ci" >&2; exit 1) \
    && test -f node_modules/@joshu/email-signature/dist/index.js \
    || (echo "ERROR: @joshu/email-signature dist missing after npm ci" >&2; exit 1) \
    && test -f node_modules/@joshu/hermes-gateway-client/dist/node/gateway-client.js \
    || (echo "ERROR: @joshu/hermes-gateway-client dist missing after npm ci" >&2; exit 1) \
    && test -f node_modules/@joshu/whiteboard-cwm/dist/index.js \
    || (echo "ERROR: @joshu/whiteboard-cwm dist missing after npm ci" >&2; exit 1) \
    && test -f node_modules/@joshu/public-app-service/dist/shared/index.js \
    && test -f node_modules/@joshu/public-app-service/dist/index.js \
    || (echo "ERROR: @joshu/public-app-service dist missing after npm ci" >&2; exit 1)

# Fail closed: every runtime-assets.json dest must be in the baked dist/.
RUN node scripts/copy-runtime-assets.mjs --check \
    && test -f apps/share-chat/index.html

# Boot scripts: unshadowable copy. Compose used to bind-mount host /opt/joshu/scripts over
# the image, so a stale clone skipped jNotes/md-editor even on a current GHCR tag.
# CMD uses .image/vps-start.sh; optional host hotfix/scripts overlays at boot.
RUN mkdir -p /opt/joshu/.image \
    && cp -a ${APP_DIR}/scripts /opt/joshu/.image/scripts \
    && chmod +x /opt/joshu/.image/scripts/vps-start.sh \
    && chmod 755 /opt/joshu/.image/scripts/public-app-sandbox.sh /opt/joshu/.image/scripts/public-app-bridge.py \
    && chmod +x ${APP_DIR}/scripts/office-convert.mjs \
    && ln -sf ${APP_DIR}/scripts/office-convert.mjs /usr/local/bin/soffice \
    && test -f /opt/joshu/.image/scripts/vps-start.sh \
    && test -f /opt/joshu/.image/scripts/drop-control-plane-models.mjs \
    && test -f ${APP_DIR}/dist/joshuOpenRouterDefaults.js \
    && test -f /opt/joshu/.image/scripts/lib/arozos-desktop-shortcuts.sh

# Host bundle (change image-owned-box-runtime): the files that the host needs to start
# a box. deploy/scripts/install-host-bundle.sh writes them to /opt/joshu/deploy/ on the host.
COPY deploy/docker-compose.yml deploy/.env.vps.example /opt/joshu/.image/host/deploy/
COPY deploy/scripts/render-caddyfile.sh deploy/scripts/caddy-entrypoint.sh deploy/scripts/install-host-bundle.sh \
    deploy/scripts/ensure-instance-env-secrets.sh deploy/scripts/carry-over-joshu-state.sh \
    deploy/scripts/prune-release-images.sh \
    /opt/joshu/.image/host/deploy/scripts/
# The instance agent runs set_aroz_password from the host (the script mounts its Go source into a container).
COPY scripts/arozos-reset-password.sh /opt/joshu/.image/host/scripts/
COPY scripts/arozos-reset-password /opt/joshu/.image/host/scripts/arozos-reset-password
RUN chmod +x /opt/joshu/.image/host/deploy/scripts/*.sh \
    && test -f /opt/joshu/.image/host/deploy/docker-compose.yml \
    && test -f /opt/joshu/.image/host/deploy/.env.vps.example \
    && test -x /opt/joshu/.image/host/deploy/scripts/render-caddyfile.sh \
    && test -x /opt/joshu/.image/host/deploy/scripts/caddy-entrypoint.sh \
    && test -x /opt/joshu/.image/host/deploy/scripts/install-host-bundle.sh \
    && test -x /opt/joshu/.image/host/deploy/scripts/ensure-instance-env-secrets.sh \
    && test -x /opt/joshu/.image/host/deploy/scripts/carry-over-joshu-state.sh \
    && test -x /opt/joshu/.image/host/deploy/scripts/prune-release-images.sh \
    && test -f /opt/joshu/.image/host/scripts/arozos-reset-password.sh

# Single-container mode (change single-container-mode): on a host with no Docker, the
# stack container also runs Caddy, cloudflared, the voice service, and the instance agent
# as processes. A Compose box does not start them and uses its own containers.
ARG CLOUDFLARED_VERSION=2026.10.7
ARG CLOUDFLARED_SHA256=1f99fb518b83dec2ba8d870a7cc991d82a77e6196295a3d2754ba17ab9f91872
COPY --from=caddy:2-alpine /usr/bin/caddy /usr/local/bin/caddy
RUN curl -fsSL -o /usr/local/bin/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64" \
    && echo "${CLOUDFLARED_SHA256}  /usr/local/bin/cloudflared" | sha256sum -c - \
    && chmod +x /usr/local/bin/cloudflared \
    && caddy version \
    && cloudflared --version
COPY packages/voice-realtime/ ${APP_DIR}/packages/voice-realtime/
COPY packages/instance-agent/ ${APP_DIR}/packages/instance-agent/
# Their dependencies are installed above, before the app files.
RUN cd ${APP_DIR}/packages/voice-realtime && npm run build && npm prune --omit=dev \
    && cd ${APP_DIR}/packages/instance-agent && npm run build && npm prune --omit=dev \
    && npm cache clean --force \
    && test -f ${APP_DIR}/packages/voice-realtime/dist/index.js \
    && test -f ${APP_DIR}/packages/instance-agent/dist/index.js \
    && JOSHU_DATA_ROOT=/data CADDYFILE_OUT=/tmp/Caddyfile.single \
       sh /opt/joshu/.image/host/deploy/scripts/render-caddyfile.sh /nonexistent \
    && caddy validate --config /tmp/Caddyfile.single --adapter caddyfile \
    && rm -f /tmp/Caddyfile.single

# Release provenance of dist/ comes from the image. No host sync writes it any more.
RUN node -e 'const fs = require("fs"); \
  const r = JSON.parse(fs.readFileSync(process.env.APP_DIR + "/RELEASE.json", "utf8")); \
  fs.writeFileSync(process.env.APP_DIR + "/dist/.release-provenance.json", JSON.stringify({ \
    version: r.version, imageRef: r.imageRef, distSource: "image", syncedAt: new Date().toISOString() \
  }, null, 2) + "\n");' \
    && grep -q '"distSource": "image"' ${APP_DIR}/dist/.release-provenance.json

RUN id -u hindsight >/dev/null 2>&1 || useradd --create-home --home-dir /home/hindsight --shell /usr/sbin/nologin hindsight

# Joshu runs the Hermes gateway as root with HERMES_HOME=/root/.hermes, as it did before Hermes
# v0.23. Since v0.23, Hermes refuses a root gateway in /opt/hermes of its upstream image unless
# this flag is set, because the upstream entrypoint drops to the user hermes. Joshu does not use
# that entrypoint, and every process that writes HERMES_HOME runs as root.
ENV HERMES_ALLOW_ROOT_GATEWAY=1

ENV PATH="/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    PUBLIC_BASE_PATH=/joshu \
    PORT=8788 \
    HOST=127.0.0.1 \
    PUBLIC_AROZ_PORT=8787 \
    AROZ_DATA=/var/lib/arozos \
    JOSHU_STATE_DIR=/var/lib/arozos/joshu-state \
    HINDSIGHT_POSTGRES_DATA_DIR=/var/lib/postgresql/hindsight/data \
    HERMES_BIN=${HERMES_DIR}/venv/bin/hermes \
    HERMES_AGENT_REF=${HERMES_AGENT_REF} \
    HERMES_RUNTIME_DIR=/opt/hermes/tools \
    HERMES_WEB_DIST=/opt/hermes/hermes_cli/web_dist \
    HERMES_TUI_DIR=/opt/hermes/ui-tui \
    HINDSIGHT_API_BIN=/opt/hindsight/venv/bin/hindsight-api \
    NODE_ENV=production

EXPOSE 8787 8788

CMD ["bash", "/opt/joshu/.image/scripts/vps-start.sh"]
