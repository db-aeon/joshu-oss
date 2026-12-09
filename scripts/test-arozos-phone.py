#!/usr/bin/env python3
"""Test of the phone home screen of the theme script (change mobile-view).

The test runs _patch_mobile_page() and _patch_mobile_ux_page() of scripts/apply_arozos_joshu_theme.py
on a stand-in of mobile.html and of the Mobile UX settings page, and checks the injected tags,
the files next to the page, and that a second run changes nothing. It runs joshuIsPhone() of
aroz-phone-device.js in Node with the user agents of a phone, a tablet, and a computer. When the
ArozOS submodule is checked out, the test also checks that the pinned mobile.html still has each
page function that aroz-phone.js replaces or calls. It needs no browser and no ArozOS build.
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PINNED_MOBILE = REPO / "vendor" / "arozos" / "src" / "web" / "mobile.html"
VANILLA = REPO / "arozos" / "web-overlays-vanilla"

spec = importlib.util.spec_from_file_location("theme", REPO / "scripts" / "apply_arozos_joshu_theme.py")
theme = importlib.util.module_from_spec(spec)
spec.loader.exec_module(theme)

# A stand-in of the pinned mobile.html: the page functions and the tags that the patch looks for.
STAND_IN = "<html><head><title>ArozOS</title>\n<link rel=\"manifest\" href=\"manifest.webmanifest\">\n</head><body>\n<script>\n"
STAND_IN += "\n".join(f"function {name}() {{}}" for name in theme.PHONE_PAGE_FUNCTIONS)
STAND_IN += "\n</script>\n</body></html>\n"

MOBILE_UX = '<div class="ui container"><input id="mux-sc1"></div>\n'


def is_phone(user_agent: str) -> bool:
    script = (
        "global.window = global; global.navigator = { userAgent: '' };"
        f"require({json.dumps(str(VANILLA / theme.PHONE_DEVICE_JS))});"
        f"console.log(JSON.stringify(window.joshuIsPhone({json.dumps(user_agent)})));"
    )
    done = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True)
    return json.loads(done.stdout)


# ── Phone test (design D3) ──────────────────────────────────────────────────
UA = {
    "iPhone": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    "Android phone": "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    "iPad": "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    "iPad as a Mac": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
    "Android tablet": "Mozilla/5.0 (Linux; Android 15; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "computer": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
}
for name, ua in UA.items():
    expected = name in ("iPhone", "Android phone")
    assert is_phone(ua) is expected, f"{name}: joshuIsPhone should be {expected}"

# ── The pinned page still has the functions (design D1) ─────────────────────
if PINNED_MOBILE.is_file():
    missing = theme._missing_phone_page_functions(PINNED_MOBILE.read_text(encoding="utf-8"))
    assert not missing, f"the pinned mobile.html lacks {missing}; update aroz-phone.js"
    for needed in ('id="fw-layer"', 'id="dl1"', 'id="d4"', "mobile/appOrder", "ao/mobile/shorcut/"):
        assert needed in PINNED_MOBILE.read_text(encoding="utf-8"), f"the pinned mobile.html lacks {needed}"
else:
    print("arozos phone: vendor/arozos not checked out; the pinned page check is skipped")

assert not theme._missing_phone_page_functions(STAND_IN)
assert theme._missing_phone_page_functions("function renderGrid() {}") != []

# ── The patch of mobile.html (design D1, D4, D5, D6) ────────────────────────
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    web = base / "web"
    web.mkdir()
    (web / "mobile.html").write_text(STAND_IN, encoding="utf-8")
    settings = web / "SystemAO" / "desktop" / "settings"
    settings.mkdir(parents=True)
    (settings / "mobile_ux.html").write_text(MOBILE_UX, encoding="utf-8")
    files_page = web / "SystemAO" / "file_system" / "file_explorer.html"
    files_page.parent.mkdir(parents=True)
    files_page.write_text("<html><head><title>File Manager</title></head><body></body></html>\n", encoding="utf-8")
    # Installed apps of the box: the subservice folder next to the web folder.
    for folder, app_name in (("hermes-chat", "jChat"), ("jmail", "jMail"), ("research", "Research")):
        (base / "subservice" / folder).mkdir(parents=True)
        (base / "subservice" / folder / "moduleInfo.json").write_text(json.dumps({"Name": app_name}), encoding="utf-8")

    overlay = base / "no-design-pack"
    overlay.mkdir()
    theme._patch_mobile_page(web, overlay, REPO, branded=False)
    theme._patch_mobile_ux_page(web)
    theme._patch_file_explorer_phone(web, REPO)
    page = (web / "mobile.html").read_text(encoding="utf-8")
    files = files_page.read_text(encoding="utf-8")
    assert f'href="../../{theme.PHONE_FILES_CSS}' in files.split("</head>")[0], "file manager lacks the phone stylesheet"
    assert (web / theme.PHONE_FILES_CSS).is_file()
    ux = (settings / "mobile_ux.html").read_text(encoding="utf-8")

    assert "<title>Joshu</title>" in page and "<title>ArozOS</title>" not in page
    head, body = page.split("</head>", 1)
    for tag in (
        theme.PHONE_DEVICE_JS,
        theme.VANILLA_PHONE_CSS,
        'rel="apple-touch-icon" href="img/public/joshu-icon-180.png',
        'name="apple-mobile-web-app-capable" content="yes"',
        'name="apple-mobile-web-app-title" content="Joshu"',
        theme.PHONE_MOTION_CSS,
    ):
        assert tag in head, f"head lacks {tag}"
    for script in (theme.PHONE_DEFAULTS_JS, theme.PHONE_JS, theme.PHONE_ONBOARDING_JS):
        assert script in body, f"body lacks {script}"
    # The defaults load before aroz-phone.js, which reads them.
    assert body.index(theme.PHONE_DEFAULTS_JS) < body.index(theme.PHONE_JS)
    # aroz-phone.js comes after the inline script of the page, which defines the functions.
    assert body.index("function renderGrid") < body.index(theme.PHONE_JS)

    for name in (theme.PHONE_DEVICE_JS, theme.PHONE_DEFAULTS_JS, theme.PHONE_JS, theme.PHONE_ONBOARDING_JS, theme.VANILLA_PHONE_CSS):
        assert (web / name).is_file(), f"{name} not copied"
    for size in theme.PHONE_ICON_SIZES:
        assert (web / "img" / "public" / f"joshu-icon-{size}.png").is_file(), f"icon {size} not copied"

    manifest = json.loads((web / "manifest.webmanifest").read_text(encoding="utf-8"))
    assert manifest["name"] == manifest["short_name"] == "Joshu"
    assert manifest["display"] == "standalone" and manifest["start_url"] == "./mobile.html"
    assert {icon["sizes"] for icon in manifest["icons"]} == {"192x192", "512x512"}
    assert "ArozOS" not in json.dumps(manifest)

    assert json.loads((web / "script" / "joshu-apps.json").read_text(encoding="utf-8")) == ["jChat", "jMail", "Research"]

    assert theme.PHONE_DEFAULTS_JS in ux and "joshuFillMobileUxPickers()" in ux

    # A second run changes nothing.
    theme._patch_mobile_page(web, overlay, REPO, branded=False)
    theme._patch_mobile_ux_page(web)
    assert (web / "mobile.html").read_text(encoding="utf-8") == page, "the mobile.html patch applies once"
    assert (settings / "mobile_ux.html").read_text(encoding="utf-8") == ux, "the Mobile UX patch applies once"
    theme._patch_file_explorer_phone(web, REPO)
    assert files_page.read_text(encoding="utf-8") == files, "the file manager patch applies once"

    # A design pack with a phone stylesheet replaces the vanilla one.
    (overlay / theme.BRANDED_PHONE_CSS).write_text("/* branded */", encoding="utf-8")
    theme._patch_mobile_page(web, overlay, REPO, branded=True)
    branded_page = (web / "mobile.html").read_text(encoding="utf-8")
    assert theme.BRANDED_PHONE_CSS in branded_page and theme.VANILLA_PHONE_CSS not in branded_page
    assert branded_page.count("<!-- joshu-phone-head -->") == 1

    # A web folder with no mobile.html is not an error.
    theme._patch_mobile_page(base / "missing", overlay, REPO, branded=False)
    theme._patch_mobile_ux_page(base / "missing")
    theme._patch_file_explorer_phone(base / "missing", REPO)

# ── The phone dock defaults (design D2) ─────────────────────────────────────
defaults_js = (VANILLA / theme.PHONE_DEFAULTS_JS).read_text(encoding="utf-8")
assert '["jChat", "jMail", "Research", "File Manager"]' in defaults_js

print("arozos phone: all checks passed")
