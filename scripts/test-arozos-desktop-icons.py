#!/usr/bin/env python3
"""Test of the Tango icons of the box desktop (spec arozos-desktop, change desktop-apps-and-icons).

1. The file type icons of .md/.txt, .docx, .xlsx/.csv, .pptx, and .pdf are five different images.
2. The icons of the Office app, jTerm, and HTML Viewer are 800 pixels square and differ from each file type icon.
3. The Joshu patch of ArozOS gives a .csv file the spreadsheet icon.
4. The theme script copies the app icons and the file type icons from the repository, also when
   the box has a design pack whose icons differ.
5. Each icon of a public app is in the shared icon set (web/img/tango) and has a desktop picture with a
   margin, and the image gets the shared icon set (change public-app-desktop-shortcut).
6. The theme script copies the app HTML Viewer with both shells (change html-viewer).

The test needs no ArozOS build, no design pack checkout, and no Pillow.

Usage: npm run test:arozos-desktop-icons
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
FILE_ICONS = REPO / "arozos" / "desktop-icons" / "files_icon" / "default"
APP_ICONS = REPO / "arozos" / "icons"
THEME = REPO / "scripts" / "apply_arozos_joshu_theme.py"
FWCSS_NEEDLE = '<link id="fwcss" rel="stylesheet" href="./script/ao.css">'

FILE_TYPE_ICONS = {
    "file text outline": ".md and .txt",
    "file word outline": ".docx",
    "file excel outline": ".xlsx and .csv",
    "file powerpoint outline": ".pptx",
    "file pdf outline": ".pdf",
}


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def png_size(path: Path) -> tuple[int, int]:
    """Width and height from the IHDR chunk of a PNG file."""
    data = path.read_bytes()[:24]
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"{path.name} is not a PNG file"
    return struct.unpack(">II", data[16:24])


# 1. Five different file type icons.
file_digests = {name: digest(FILE_ICONS / f"{name}.png") for name in FILE_TYPE_ICONS}
assert len(set(file_digests.values())) == len(FILE_TYPE_ICONS), (
    "each of " + ", ".join(FILE_TYPE_ICONS.values()) + " needs its own icon"
)

# 2. App icons of the Office app, jTerm, and HTML Viewer.
for app in ("office.png", "terminal.png", "html-viewer.png"):
    icon = APP_ICONS / app
    assert png_size(icon) == (800, 800), f"{app} has the size of the other app icons"
    assert digest(icon) not in file_digests.values(), f"{app} is not a file type icon"

# 3. The patch maps .csv to the spreadsheet icon.
patch = (REPO / "patches" / "arozos" / "joshu-core.patch").read_text(encoding="utf-8")
assert '+                csv:"file excel outline",' in patch, "the patch gives .csv the spreadsheet icon"

# 4. The theme script ignores the icons of the design pack.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    web = base / "web"
    web.mkdir()
    (web / "desktop.html").write_text(f"<html><head>{FWCSS_NEEDLE}</head><body></body></html>", encoding="utf-8")
    pack = base / "pack" / "arozos"
    (pack / "web-overlays").mkdir(parents=True)
    (pack / "web-overlays" / "aroz-paper-shell.css").write_text("/* fake design pack */\n", encoding="utf-8")
    (pack / "icons").mkdir()
    (pack / "icons" / "office.png").write_bytes(b"pack icon")
    (pack / "desktop-icons" / "files_icon" / "default").mkdir(parents=True)
    (pack / "desktop-icons" / "files_icon" / "default" / "file word outline.png").write_bytes(b"pack icon")

    env = {**os.environ, "JOSHU_DESIGN_PACK": str(base / "pack")}
    env.pop("APP_DIR", None)
    done = subprocess.run([sys.executable, str(THEME), str(web)], env=env, capture_output=True, text=True)
    assert done.returncode == 0, f"the theme script failed:\n{done.stderr}"

    assert digest(web / "img" / "joshu" / "office.png") == digest(APP_ICONS / "office.png"), (
        "the Office app icon comes from the repository, not from the design pack"
    )
    assert digest(web / "img" / "desktop" / "files_icon" / "default" / "file word outline.png") == file_digests[
        "file word outline"
    ], "the .docx icon comes from the repository, not from the design pack"

    # 5. The shared icon set and the icons of the public apps.
    icon_list = (REPO / "packages/public-app-service/src/shared/appIcons.ts").read_text(encoding="utf-8")
    app_icons = re.findall(r'^  "([a-z0-9-]+)": \{ folder: "([a-z]+)", label: "', icon_list, re.M)
    assert len(app_icons) == 48, f"{len(app_icons)} icons in appIcons.ts"
    tango = web / "img" / "tango"
    for name, folder in app_icons:
        assert (tango / folder / f"{name}.png").is_file(), f"{folder}/{name}.png is in the shared icon set"
        assert png_size(web / "img" / "desktop" / "app_icon" / f"{name}.png") == (192, 192), f"desktop picture of {name}"
    assert {p.stem for p in (web / "img/desktop/app_icon").iterdir()} == {name for name, _ in app_icons}
    assert len(list(tango.rglob("*.png"))) == 231, "the Tango library and our own PDF icon"
    assert (tango / "mimetypes" / "application-pdf.png").is_file(), "our own icons are in the shared set too"

    # 6. HTML Viewer. The second run uses the shell of this repository, as in joshu-oss.
    def check_html_viewer() -> None:
        app = web / "HTML Viewer"
        assert (app / "init.agi").is_file() and (app / "viewer.js").is_file(), "the theme script copies HTML Viewer"
        assert 'src="viewer.js?v=' in (app / "index.html").read_text(encoding="utf-8"), (
            "a new release does not use the viewer.js of the browser cache"
        )

    check_html_viewer()
    shutil.rmtree(web / "HTML Viewer")
    (base / "empty").mkdir()
    env["JOSHU_DESIGN_PACK"] = str(base / "empty")
    done = subprocess.run([sys.executable, str(THEME), str(web)], env=env, capture_output=True, text=True)
    assert done.returncode == 0 and "vanilla" in done.stdout, f"the theme script failed:\n{done.stdout}{done.stderr}"
    check_html_viewer()

builder = (REPO / "deploy" / "Dockerfile").read_text(encoding="utf-8").split("\nRUN rsync -a ${APP_DIR}/arozos-subservice-staging")[0]
for folder in ("tango-icons", "tango-icons-joshu"):
    assert f"\nCOPY arozos/{folder} ./arozos/{folder}\n" in builder, f"the image build gets arozos/{folder} before the theme script runs"

# An open desktop draws a changed shortcut again and does not add a second icon.
assert '+                    }else if ($(this).attr("filepath") == filepath){' in patch
# The window of a shortcut to an address is white behind a page that sets no background.
assert '+                        "background-color": "#ffffff",' in patch

print("test:arozos-desktop-icons — 5 file type icons differ, app icons, shared icon set, and theme copy OK")
