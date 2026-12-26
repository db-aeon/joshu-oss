# Third-Party Software

The Joshu box stack combines Joshu-owned code with upstream and vendored
dependencies. This document lists major components and their licenses.

---

## ArozOS (desktop engine)

| | |
|--|--|
| **Upstream** | [tobychui/arozos](https://github.com/tobychui/arozos) |
| **License** | GNU General Public License v3.0 |
| **In this repo** | `vendor/arozos` (git submodule, pinned ref) |
| **Joshu changes** | `patches/arozos/*.patch` — must ship with source per GPLv3 |

Joshu patches cover splash behavior, media player fixes, System Settings hooks,
and related web shell adjustments (~280 lines across 8 files).

**You cannot relicense ArozOS under Joshu Commercial License terms.**

---

## Hermes Agent

| | |
|--|--|
| **Upstream** | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) |
| **Pin** | See `hermesRef` in `deploy/RELEASE.json` |
| **In the image** | Copied from the upstream image `nousresearch/hermes-agent` of the pin (`HERMES_UPSTREAM_IMAGE` in `deploy/Dockerfile`, pinned by digest), with the tools of that image in `/opt/hermes/tools`: Python 3.14, uv, Node 26, and ripgrep. The ffmpeg and Chromium of those tools are links to the ffmpeg and Chromium of the image, and the build leaves out `uv-cache` and `apps/desktop` |
| **Local install** | `scripts/update-hermes-agent.sh`: `uv sync --frozen` on Python 3.14 from the `uv.lock` of Hermes |
| **Joshu changes** | `scripts/patch-hermes-*.py`, applied by `scripts/apply-hermes-patches.sh` |

See [hermes-integration.md](hermes-integration.md#hermes-patches-hooks-and-config) for the patch inventory.

---

## Hindsight (memory)

| | |
|--|--|
| **Upstream** | [vectorize-io/hindsight](https://github.com/vectorize-io/hindsight) |
| **Hindsight server** | `hindsight-api-slim` from PyPI, version `HINDSIGHT_API_VERSION` in `deploy/Dockerfile`, in `/opt/hindsight/venv`. The build installs `litellm` at the version `LITELLM_VERSION` and then removes it and `claude-agent-sdk`, because a box does not use them |
| **Hindsight plugin** | `hindsight-integrations/hermes` at the commit `HINDSIGHT_PLUGIN_REF` in `deploy/Dockerfile`, in `/opt/hermes-plugins/hindsight` |
| **Joshu changes** | None. Joshu writes the plugin config and the server environment. |

See [hermes-integration.md](hermes-integration.md#hindsight-memory).

---

## Langfuse plugin of Hermes (traces)

| | |
|--|--|
| **Upstream** | [NousResearch/hermes-official-plugins](https://github.com/NousResearch/hermes-official-plugins), folder `langfuse` (MIT) |
| **Version** | Plugin 2.0.0 at the commit `LANGFUSE_PLUGIN_REF` in `deploy/Dockerfile`, the commit that `plugin-catalog/langfuse.yaml` of the Hermes pin names, in `/opt/hermes-plugins/langfuse`. Dependency `langfuse==4.15.2` in the Hermes environment. |
| **Joshu changes** | None. A box with its own Langfuse keys enables it with `JOSHU_HERMES_PLUGIN_NAMES=langfuse`; fleet boxes use `joshu-langfuse-relay` instead. |

See [hermes-integration.md](hermes-integration.md#langfuse-observability).

---

## pi (skill harness)

| | |
|--|--|
| **Upstream** | [earendil-works/pi](https://github.com/earendil-works/pi), package `@earendil-works/pi-coding-agent` (MIT) |
| **Version** | The version in `deploy/pi/package.json` (lock file `deploy/pi/package-lock.json`), in `/opt/pi`. The subagent extension is the example that the package ships (`examples/extensions/subagent`). |
| **Joshu changes** | None. Plugin `joshu-skill-harness` starts pi for skills with a harness flag. |

See [technical-reference/skill-harness.md](technical-reference/skill-harness.md).

---

## Excalidraw (jWhiteboard)

| | |
|--|--|
| **Fork** | [db-aeon/excalidraw](https://github.com/db-aeon/excalidraw) branch `joshu-markdown-wysiwyg` |
| **In this repo** | `vendor/excalidraw` submodule |
| **License** | MIT (upstream Excalidraw) + fork modifications |

See [excalidraw-sandbox.md](excalidraw-sandbox.md). Markdown **file** editing is **jNotes** ([jnotes-arozos-app.md](jnotes-arozos-app.md)); jWhiteboard may still import `.md` onto the canvas.

---

## ONLYOFFICE Docs Community (Office app)

| | |
|--|--|
| **Upstream** | [ONLYOFFICE/DocumentServer](https://github.com/ONLYOFFICE/DocumentServer), tag `v10.0.0` |
| **In the image** | Debian package `onlyoffice-documentserver` 10.0.0, installed unchanged (`deploy/Dockerfile`, `ONLYOFFICE_VERSION`) |
| **License** | AGPL v3. No trademark rights are granted; the editor keeps the ONLYOFFICE name and logo |
| **Joshu changes** | None. The editor loads one plugin of ours, the office bridge, from `apps/office/public/bridge/`. It is Joshu code under the license of this repository, and its [README](../apps/office/public/bridge/README.md) lists the editor functions that it uses outside the documented plugin interface |

The three blank files in `arozos/new-files/` are the files `new/en-US/new.docx`, `new.xlsx`, and `new.pptx` of [ONLYOFFICE/document-templates](https://github.com/ONLYOFFICE/document-templates) (Apache License 2.0), with other file names and no other change. The Office app and the menu **New** of the desktop copy them for a new file.

Before you change `ONLYOFFICE_VERSION`, run `npm run test:office-bridge` and `npm run test:office-panel` against a container of the new version.

See [office-arozos-app.md](office-arozos-app.md) and [technical-reference/office-editor.md](technical-reference/office-editor.md).

---

## Milkdown (jNotes)

| | |
|--|--|
| **Upstream** | [Milkdown](https://github.com/Milkdown/milkdown) / [@milkdown/crepe](https://www.npmjs.com/package/@milkdown/crepe) |
| **License** | MIT |
| **In this repo** | `apps/md-editor` (npm deps `@milkdown/crepe`, `@milkdown/kit`) |

See [jnotes-arozos-app.md](jnotes-arozos-app.md).

---

## CopilotKit + AG-UI (app agent SDK)

| | |
|--|--|
| **Upstream** | [CopilotKit/CopilotKit](https://github.com/CopilotKit/CopilotKit) |
| **License** | MIT |
| **In this repo** | `packages/app-agent` (optional app-layer dependency) |
| **Protocol** | [ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui) (MIT) |

Joshu does **not** ship Copilot Cloud or Enterprise on the box. Apps use client-side `HttpAgent` → `POST /joshu/api/ag-ui/run`.

See [app-agent.md](app-agent.md).

---

## npm dependencies

Runtime and build dependencies are listed in `package.json` with their
respective licenses (MIT, Apache-2.0, etc.). Run `npx license-checker --summary`
before release for a full report.

---

## patch-package

| | |
|--|--|
| **Patch** | `patches/http-proxy+1.18.1.patch` |
| **Reason** | Removes deprecated `util._extend` noise from http-proxy 1.18.1 |

Applied automatically via `npm run prepare`.

---

## Design assets

| Asset | License |
|-------|---------|
| **Vanilla Box Stack** (`arozos/web-overlays-vanilla/`) | AGPL (functional, unbranded) |
| **Joshu brand pack** (paper-shell, icons) | **JDL** — private `joshu-design` repo; not in public OSS tree |
| **Tango PNG library** | Public domain |
| **`arozos/icons/telephone.png`** (Telephone app) | **CC BY-SA 3.0 US** — `call-start` from the [GNOME icon theme](https://github.com/GNOME/adwaita-icon-theme), © GNOME Project ([source](https://commons.wikimedia.org/wiki/File:Gnome-call-start.svg)). Tango has no handset glyph. |
| **Inter** and **JetBrains Mono** fonts (jChat, `apps/hermes-chat`) | **SIL Open Font License 1.1**. The font files come from the npm packages `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono`, and the box serves them with the jChat window. |
| **shadcn/ui** components (jChat, `packages/jchat/src/components/ui/`) | **MIT**. Copied from the shadcn/ui registry and changed to the box UI tokens. Each file names its source. |
| **Beautiful UI** (jChat step card, `packages/jchat/src/parts.tsx`) | **MIT**, © 2026 Shane Levine. The step card follows the row pattern of the component Tool Chips; the code is written for jChat. |
| **Newsreader**, **Work Sans**, and **Silkscreen** fonts (Research reports, `src/research/fonts.ts`) | **SIL Open Font License 1.1**. The Latin font files come from the npm packages `@fontsource-variable/newsreader`, `@fontsource/work-sans`, and `@fontsource/silkscreen`, and each Research report embeds them. |

---

## Control plane (not included)

Provisioning, portal, and fleet admin (`hello.joshu.me`) are **proprietary**
and are **not** distributed in this repository.
