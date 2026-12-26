#!/usr/bin/env python3
"""
Copy jōshu ArozOS web overlay into an ArozOS web/ tree and ensure desktop.html links it.

Usage:
  python3 scripts/apply_arozos_joshu_theme.py /path/to/arozos-template/web

Do not use a filename starting with `joshu-` under paths served via the Joshu
subservice: `/joshu/joshu-*.css` is rewritten to `/joshu/-*.css` and 404s.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import textwrap
from pathlib import Path

BRANDED_THEME_FILE = "aroz-paper-shell.css"
VANILLA_THEME_FILE = "aroz-vanilla-shell.css"
# Fleet images bake the branded design pack here (staged by scripts/stage-docker-design-pack.sh).
# OSS images leave only a marker, so auto-detection cleanly falls back to the vanilla shell.
BAKED_DESIGN_PACK_DIR = "/opt/joshu-design"


def _has_branded_overlay(candidate: Path) -> bool:
    """True only when a design-pack dir actually ships the branded shell CSS."""
    return (candidate / "arozos" / "web-overlays" / BRANDED_THEME_FILE).is_file()


def _resolve_theme_paths(root: Path) -> tuple[Path, str, Path, bool]:
    """Return (overlay_dir, theme_file, asset_root, branded).

    Branding is image-intrinsic: an explicit JOSHU_DESIGN_PACK wins, otherwise we
    auto-detect the baked fleet pack at /opt/joshu-design, then a sibling
    `joshu-design` checkout (same as dev-arozos.sh). Both sources fall back to
    the vanilla shell when the branded CSS is missing (OSS images, absent pack), so a
    stale host vps-start.sh or a missing env export can no longer silently revert
    fleet chrome to vanilla.
    """
    design_pack = os.environ.get("JOSHU_DESIGN_PACK", "").strip()
    if not design_pack and _has_branded_overlay(Path(BAKED_DESIGN_PACK_DIR)):
        design_pack = BAKED_DESIGN_PACK_DIR
    if not design_pack:
        sibling = root.parent / "joshu-design"
        if _has_branded_overlay(sibling):
            design_pack = str(sibling)
    if design_pack:
        asset_root = Path(design_pack).resolve()
        if _has_branded_overlay(asset_root):
            overlay = asset_root / "arozos" / "web-overlays"
            return overlay, BRANDED_THEME_FILE, asset_root, True
    overlay = root / "arozos" / "web-overlays-vanilla"
    return overlay, VANILLA_THEME_FILE, root, False


# Bump when Share / File Manager overlays must bust browser iframe caches.
# Keep SHARE_DIALOG_CACHE_BUST in lockstep so File Manager / desktop Share
# floats reload HTML whenever overlay CSS is redeployed.
OVERLAY_VERSION = "20261219a"
SHARE_DIALOG_CACHE_BUST = OVERLAY_VERSION
DESKTOP_SHARE_TO_MARKER = "/* joshu-desktop-share-to */"
FOLDER_ICON_VERSION = "2"
FWCSS_NEEDLE = '<link id="fwcss" rel="stylesheet" href="./script/ao.css">'
SHELL_SCRIPTS = (
    "aroz-taskbar-focus.js",
    "aroz-desktop-icon-tooltips.js",
    "aroz-desktop-overlay-guard.js",
    # After overlay-guard so we can chain __arozOnDesktopInitComplete.
    "aroz-desktop-window-session.js",
    "aroz-onboarding-launch.js",
    "aroz-jchat-tray.js",
    "aroz-filebrain-toast.js",
    # Default apps of file types: Office for office files (change office-editor), Photo for image
    # files (change image-default-app), and HTML Viewer for HTML files (change html-viewer).
    "aroz-file-type-defaults.js",
)
HTML_VIEWER_DIR = "HTML Viewer"
AUTH_PAGE_FILES = ("login.html", "user.html", "index.html")
AUTH_ASSET_FILES = ("joshu-auth-pages.css", "joshu-wordmark.svg")
RESET_TEMPLATE_FILES = ("resetCodeTemplate.html", "resetPasswordTemplate.html")
# login.html / user.html are shown before auth — assets must live on public ArozOS paths.
AUTH_CSS_WEB_PATH = "script/joshu-auth-pages.css"
AUTH_WORDMARK_WEB_PATH = "img/public/joshu-wordmark.svg"
AUTH_ICON_WEB_PATH = "img/public/joshu-icon.svg"
PUBLIC_PAGES_CSS = "joshu-public-pages.css"
PUBLIC_PAGES_CSS_WEB_PATH = "script/joshu-public-pages.css"
# Owner float dialogs (Share To / File Share / Chat sharing). Lives under
# ArozOS `script/` like auth + public-page CSS — not the Joshu subservice,
# so the `joshu-*.css` prefix is safe here.
SHARE_DIALOGS_CSS = "joshu-share-dialogs.css"
SHARE_DIALOGS_CSS_WEB_PATH = "script/joshu-share-dialogs.css"
PUBLIC_IDENTITY_JS = "joshu-public-identity.js"
PUBLIC_IDENTITY_JS_WEB_PATH = "script/joshu-public-identity.js"
PUBLIC_PERSONA_JSON_WEB_PATH = "script/joshu-public-persona.json"
OLD_LINK_PATTERNS = (
    r'<link rel="stylesheet" href="\./joshu-desktop-theme\.css">\s*',
    r'<link rel="stylesheet" href="\./joshu-desktop-theme\.css">',
)
FILE_EXPLORER_TANGO_MARKER = "<!-- joshu-file-explorer-tango-icons -->"
FILE_EXPLORER_SHARE_FLOAT_MARKER = "<!-- joshu-file-explorer-share-float -->"
FILE_EXPLORER_SHARE_TO_MARKER = "<!-- joshu-file-explorer-share-to -->"
# ArozOS e3819d1 and later keeps the File Manager code in js/explorer/*.js.
FILE_EXPLORER_MODULE_DIR = ("SystemAO", "file_system", "js", "explorer")
FILE_EXPLORER_REFRESH_HOOK_MARKER = "joshu-file-explorer-refresh-hook"
FILE_EXPLORER_TANGO_JS_MARKER = "/* joshu-file-explorer-tango-icons */"
SYSTEM_SETTINGS_OVERLAY_JS = "joshu-settings.js"
DESKTOP_FOLDER_MARKER = "<!-- joshu-desktop-tango-folder-icons -->"
FOLDER_EMPTY_PATH = f"img/joshu/folder.png?v={FOLDER_ICON_VERSION}"
FOLDER_OPEN_PATH = f"img/joshu/folder-open.png?v={FOLDER_ICON_VERSION}"
JOSHU_FAVICON_PATH = f"{AUTH_ICON_WEB_PATH}?v={OVERLAY_VERSION}"


def _joshu_favicon_link() -> str:
    return f'<link rel="icon" href="{JOSHU_FAVICON_PATH}" type="image/svg+xml">'


def _patch_favicon_link(text: str) -> str:
    """Point browser tab icon at the Joshu app icon (icon.svg)."""
    link = _joshu_favicon_link()
    if 'rel="icon"' in text:
        return re.sub(r'<link rel="icon" href="[^"]*"(?: type="[^"]*")?>', link, text, count=1)
    return text.replace("<head>", f"<head>\n    {link}", 1)


def _copy_joshu_app_icon(web: Path, asset_root: Path) -> None:
    """Deploy canonical Joshu favicon (joshu-public app/icon.svg)."""
    for src in (
        asset_root / "arozos" / "icons" / "icon.svg",
        asset_root / "arozos" / "web-overlays-vanilla" / "icon.svg",
    ):
        if src.is_file():
            dest = web / AUTH_ICON_WEB_PATH
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
            return


def _remove_vendor_setting_tab(web: Path) -> None:
    """Drop imuslab vendor page so ArozOS does not register a Vendor About tab on restart."""
    vendor_index = web / "SystemAO" / "vendor" / "index.html"
    if vendor_index.is_file():
        vendor_index.unlink()


def _patch_hide_vendor_setting_tab(text: str) -> str:
    """Hide Vendor tab until next process restart (module list is built at boot)."""
    if 'thisModuleInfo.Name === "Vendor"' in text:
        return text
    return text.replace(
        "for (var i =0; i < moduleListInReverse.length; i ++){\n"
        "                    var thisModuleInfo = moduleListInReverse[i];",
        "for (var i =0; i < moduleListInReverse.length; i ++){\n"
        "                    var thisModuleInfo = moduleListInReverse[i];\n"
        '                    if (thisModuleInfo.Name === "Vendor") {\n'
        "                        continue;\n"
        "                    }",
        1,
    )


def _has_theme_link(html: str, theme_file: str) -> bool:
    return f'href="./{theme_file}' in html


def _patch_desktop_tango_folder_icons(text: str) -> str:
    """Route desktop wallpaper folders to versioned Joshu Tango PNGs; sync src on noflash refresh."""
    text = re.sub(
        r'imagePath = "img/desktop/system_icon/folder\.png(?:\?[^"]*)?";',
        f'imagePath = "{FOLDER_EMPTY_PATH}";',
        text,
    )
    text = re.sub(
        r'imagePath = "img/desktop/system_icon/folder-with-content\.png(?:\?[^"]*)?";',
        f'imagePath = "{FOLDER_OPEN_PATH}";',
        text,
    )
    text = re.sub(
        r'imagePath = "img/joshu/folder\.png(?:\?[^"]*)?";',
        f'imagePath = "{FOLDER_EMPTY_PATH}";',
        text,
    )
    text = re.sub(
        r'imagePath = "img/joshu/folder-open\.png(?:\?[^"]*)?";',
        f'imagePath = "{FOLDER_OPEN_PATH}";',
        text,
    )

    skip_old = (
        '                    if (updateObject.attr("filedata") == compressedFiledata){\n'
        "                        //Identical. Skipping\n"
        "                    }else{"
    )
    skip_new = (
        '                    if (updateObject.attr("filedata") == compressedFiledata){\n'
        "                        //Identical. Skipping layout rewrite but sync glyph path.\n"
        '                        updateObject.find(".launchIconImage").attr("src", imagePath);\n'
        "                    }else{"
    )
    if skip_old in text:
        text = text.replace(skip_old, skip_new)

    top_line = 'updateObject.css("top", screenY + "px");'
    src_sync = 'updateObject.find(".launchIconImage").attr("src", imagePath);'
    if top_line in text:
        block_start = text.index(top_line)
        block_end = text.index("}else{", block_start)
        block = text[block_start:block_end]
        if src_sync not in block:
            text = text.replace(
                top_line + "\n",
                top_line + "\n                        " + src_sync + "\n",
                1,
            )

    if DESKTOP_FOLDER_MARKER not in text:
        text = text.replace("<head>", f"<head>\n    {DESKTOP_FOLDER_MARKER}", 1)

    ws_needle = (
        '                $(".launchIcon").each(function(){\n'
        "                    if (thumbData[1].length > 0){\n"
        '                        if ($(this).attr("filename") == thumbData[0]){'
    )
    ws_patch = (
        '                $(".launchIcon").each(function(){\n'
        '                    if ($(this).attr("type") === "folder") {\n'
        "                        return;\n"
        "                    }\n"
        "                    if (thumbData[1].length > 0){\n"
        '                        if ($(this).attr("filename") == thumbData[0]){'
    )
    if ws_needle in text and 'type") === "folder"' not in text.split("thumbRenderWebSocket.onmessage")[1].split("thumbRenderWebSocket.onclose")[0]:
        text = text.replace(ws_needle, ws_patch, 1)

    fb_needle = (
        "        function startFallbackThumbnailLoader(){\n"
        '                $(".launchIcon").each(function(){\n'
        '                    let fd = JSON.parse(decodeURIComponent($(this).attr("filedata")))'
    )
    fb_patch = (
        "        function startFallbackThumbnailLoader(){\n"
        '                $(".launchIcon").each(function(){\n'
        '                    if ($(this).attr("type") === "folder") {\n'
        "                        return;\n"
        "                    }\n"
        '                    let fd = JSON.parse(decodeURIComponent($(this).attr("filedata")))'
    )
    if fb_needle in text and 'startFallbackThumbnailLoader' in text:
        fb_body = text.split("function startFallbackThumbnailLoader()")[1].split("function openfm()")[0]
        if 'type") === "folder"' not in fb_body:
            text = text.replace(fb_needle, fb_patch, 1)

    return text


def _refresh_desktop_overlay_links(text: str, theme_file: str, theme_link: str) -> str:
    text = re.sub(
        rf'<link rel="stylesheet" href="\./(?:{re.escape(BRANDED_THEME_FILE)}|{re.escape(VANILLA_THEME_FILE)})(?:\?[^"]*)?">',
        theme_link,
        text,
    )
    for script_name in SHELL_SCRIPTS:
        versioned = f'./{script_name}?v={OVERLAY_VERSION}'
        text = re.sub(
            rf'<script defer src="\./{re.escape(script_name)}(?:\?[^"]*)?"></script>',
            f'<script defer src="{versioned}"></script>',
            text,
        )
    return text


def _copy_joshu_system_setting(web: Path, asset_root: Path) -> None:
    """Joshu System Setting pages (Box State) under SystemAO/joshu/."""
    src = asset_root / "arozos" / "system-setting"
    if not src.is_dir():
        return
    dest = web / "SystemAO" / "joshu"
    dest.mkdir(parents=True, exist_ok=True)
    for item in src.iterdir():
        if item.is_file():
            shutil.copyfile(item, dest / item.name)


def _merge_joshu_system_settings_locale(web: Path, asset_root: Path) -> None:
    """Merge Joshu menu/tab strings into System Setting locale (runtime web tree)."""
    overlay_path = asset_root / "arozos" / "locale" / "system_settings_joshu_overlay.json"
    locale_path = web / "SystemAO" / "locale" / "system_settings.json"
    if not overlay_path.is_file() or not locale_path.is_file():
        return

    data = json.loads(locale_path.read_text(encoding="utf-8"))
    overlay = json.loads(overlay_path.read_text(encoding="utf-8"))
    keys = data.setdefault("keys", {})

    for lang, patch in overlay.items():
        if lang not in keys or not isinstance(patch, dict):
            continue
        for section in ("strings", "titles", "placeholder"):
            section_patch = patch.get(section)
            if not isinstance(section_patch, dict):
                continue
            keys[lang].setdefault(section, {})
            keys[lang][section].update(section_patch)

    # applocale uses navigator.language.toLowerCase() → "en-us"; keep alias in sync with en-US.
    if "en-US" in keys:
        keys["en-us"] = json.loads(json.dumps(keys["en-US"]))

    locale_path.write_text(json.dumps(data, indent=4, ensure_ascii=False) + "\n", encoding="utf-8")


SYSTEM_SETTINGS_BRANDING_MARKER_PREFIX = "joshu-settings-branding-"


def _system_settings_branding_marker() -> str:
    return f"{SYSTEM_SETTINGS_BRANDING_MARKER_PREFIX}{OVERLAY_VERSION}"


def _copy_joshu_settings_banner_assets(web: Path, overlay: Path) -> None:
    """Replace stock banner.png ('powered by ArozOS core') even when index.html is cached."""
    banner_dir = web / "SystemAO" / "system_setting" / "img"
    banner_dir.mkdir(parents=True, exist_ok=True)
    wordmark_src = overlay / "joshu-wordmark.svg"
    if wordmark_src.is_file():
        shutil.copyfile(wordmark_src, banner_dir / "joshu-wordmark.svg")
        public_dir = web / "img" / "public"
        public_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(wordmark_src, public_dir / "joshu-wordmark.svg")
    # Stale iframes may still request img/banner.png — overwrite the file on disk.
    for candidate in (
        web / "img" / "joshu" / "system-setting.png",
        web / "img" / "joshu" / "chat.png",
    ):
        if candidate.is_file():
            shutil.copyfile(candidate, banner_dir / "banner.png")
            return


def _copy_system_settings_info_pages(
    web: Path, overlay: Path, root: Path, release_version: str
) -> None:
    """Joshu About + Overview pages (replace imuslab vendor graphics).

    These are brand-neutral engine pages that ship in the vanilla overlay. The
    branded design pack does not carry a SystemAO/ tree, so fall back to the vanilla
    overlay (mirroring the reset-template resolution). Without this, branded fleet
    boxes silently keep the stock ArozOS pages while OSS boxes get the patched design.
    """
    info_overlay = overlay / "SystemAO" / "info"
    vanilla_info = root / "arozos" / "web-overlays-vanilla" / "SystemAO" / "info"
    dest_info = web / "SystemAO" / "info"
    substitutions = {
        "{{joshu_release_version}}": release_version,
        "{{joshu_overlay_version}}": OVERLAY_VERSION,
    }
    for name in ("about.html", "overview.html"):
        src = info_overlay / name
        if not src.is_file():
            src = vanilla_info / name
        if not src.is_file():
            continue
        dest_info.mkdir(parents=True, exist_ok=True)
        text = src.read_text(encoding="utf-8")
        for needle, repl in substitutions.items():
            text = text.replace(needle, repl)
        (dest_info / name).write_text(text, encoding="utf-8")


def _copy_file_share_dialog(web: Path, overlay: Path, root: Path) -> None:
    """Joshu-owned Share To picker + File Share dialog (+ locale).

    Same resolution pattern as System Settings info pages: prefer branded overlay if
    present, else vanilla. Locale ships alongside so future string edits stay in-repo.
    """
    names = (
        ("SystemAO/file_system/share_to.html", web / "SystemAO" / "file_system" / "share_to.html"),
        ("SystemAO/file_system/chat_share.html", web / "SystemAO" / "file_system" / "chat_share.html"),
        ("SystemAO/file_system/file_share.html", web / "SystemAO" / "file_system" / "file_share.html"),
        ("SystemAO/locale/file_share.json", web / "SystemAO" / "locale" / "file_share.json"),
    )
    vanilla = root / "arozos" / "web-overlays-vanilla"

    # Owner-dialog CSS is required: without it Share To / File Share / Chat
    # sharing render as unstyled HTML (Semantic UI alone is not enough).
    css_src = overlay / SHARE_DIALOGS_CSS
    if not css_src.is_file():
        css_src = vanilla / SHARE_DIALOGS_CSS
    if css_src.is_file():
        css_dest = web / SHARE_DIALOGS_CSS_WEB_PATH
        css_dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(css_src, css_dest)
        print(f"[joshu] applied share dialog CSS -> {css_dest}")
    else:
        print(f"[joshu] share dialog CSS missing: {SHARE_DIALOGS_CSS}", file=sys.stderr)

    for rel, dest in names:
        src = overlay / rel
        if not src.is_file():
            src = vanilla / rel
        if not src.is_file():
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        content = src.read_text(encoding="utf-8")
        # Keep Share To cache-bust constant aligned with theme apply
        if rel.endswith("share_to.html"):
            content = re.sub(
                r'var SHARE_DIALOG_CACHE_BUST = "[^"]*";',
                f'var SHARE_DIALOG_CACHE_BUST = "{SHARE_DIALOG_CACHE_BUST}";',
                content,
                count=1,
            )
        # Keep CSS query aligned so iframe reloads pick up the copied file
        content = re.sub(
            r"joshu-share-dialogs\.css\?v=[^\"']+",
            f"joshu-share-dialogs.css?v={OVERLAY_VERSION}",
            content,
        )
        dest.write_text(content, encoding="utf-8")
    print(f"[joshu] applied share dialogs -> {web / 'SystemAO' / 'file_system'}")


def _joshu_share_file_function() -> str:
    """File Manager shareFile(): open Share To picker (no share/new until destination chosen)."""
    return f"""            function shareFile(){{
                var selectedFileObjects = [];
                $(".fileObject.selected").each(function(){{
                    selectedFileObjects.push({{
                        "filepath": $(this).attr("filepath"),
                        "filename": $(this).attr("filename")
                    }});
                }});

                if (selectedFileObjects.length == 0){{
                    msgbox("question", applocale.getString("message/No file selected", "No file selected"));
                    console.log("No file is selected for sharing");
                    return;
                }}

                // Joshu: Share To picker — do not create a public link until destination is chosen
                var payload = encodeURIComponent(JSON.stringify(selectedFileObjects));
                var requestURL = "SystemAO/file_system/share_to.html?v={SHARE_DIALOG_CACHE_BUST}#" + payload;
                console.log("joshu share_to", selectedFileObjects, requestURL);
                if (typeof ao_module_virtualDesktop !== "undefined" && ao_module_virtualDesktop && typeof parent.newFloatWindow === "function"){{
                    parent.newFloatWindow({{
                        url: requestURL,
                        width: 420,
                        height: 360,
                        appicon: "SystemAO/file_system/img/share.svg",
                        title: "Share To"
                    }});
                }} else {{
                    window.open("share_to.html?v={SHARE_DIALOG_CACHE_BUST}#" + payload, "_blank");
                }}
            }}"""


def _joshu_share_file_function_for_module() -> str:
    """The same shareFile() for js/explorer/share.js, where code starts at column 0."""
    return textwrap.dedent(_joshu_share_file_function())


def _bust_file_explorer_module_cache(web: Path, module_name: str) -> None:
    """Add ?v=<overlay version> to one js/explorer script tag of file_explorer.html."""
    path = web / "SystemAO" / "file_system" / "file_explorer.html"
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8")
    text2, n = re.subn(
        rf'src="js/explorer/{re.escape(module_name)}(?:\?v=[^"]*)?"',
        f'src="js/explorer/{module_name}?v={OVERLAY_VERSION}"',
        text,
    )
    if n == 0:
        print(
            f"[joshu] file_explorer: script tag of {module_name} not found; no cache-bust",
            file=sys.stderr,
        )
        return
    if text2 != text:
        path.write_text(text2, encoding="utf-8")


def _patch_file_explorer_share_module(web: Path, share_js: Path) -> None:
    """Share To picker for the File Manager of ArozOS e3819d1 and later.

    Upstream moved shareFile() from file_explorer.html to js/explorer/share.js.
    The files of js/explorer are classic scripts that share one global scope, so
    the refresh hook can read `currentPath` of state.js from share.js.
    """
    text = share_js.read_text(encoding="utf-8")

    refresh_hook = (
        f"// {FILE_EXPLORER_REFRESH_HOOK_MARKER}\n"
        "window.joshuRefreshFileManager = function(){\n"
        "    listDirectory(currentPath);\n"
        "};\n\n"
    )
    new_share = _joshu_share_file_function_for_module()
    text2, n = re.subn(
        r"^function shareFile\(\)\{.*?\n\}\n\nfunction removeSharing",
        lambda _m: new_share + "\n\nfunction removeSharing",
        text,
        count=1,
        flags=re.DOTALL | re.MULTILINE,
    )
    if n != 1:
        print(
            "[joshu] file_explorer share-to patch: shareFile function not found in js/explorer/share.js",
            file=sys.stderr,
        )
        return
    text = text2
    if FILE_EXPLORER_REFRESH_HOOK_MARKER not in text:
        text = text.replace("function shareFile(){", refresh_hook + "function shareFile(){", 1)
    share_js.write_text(text, encoding="utf-8")

    _bust_file_explorer_module_cache(web, "share.js")
    html_path = web / "SystemAO" / "file_system" / "file_explorer.html"
    if html_path.is_file():
        html = html_path.read_text(encoding="utf-8")
        for marker in (FILE_EXPLORER_SHARE_TO_MARKER, FILE_EXPLORER_SHARE_FLOAT_MARKER):
            if marker not in html:
                html = html.replace("<head>", f"<head>\n    {marker}", 1)
        html_path.write_text(html, encoding="utf-8")
    print(f"[joshu] patched file explorer Share -> Share To picker ({share_js})")


def _find_companion_identity_json(web: Path) -> Path | None:
    """Locate `.joshu/identity.json` under ArozOS user files (single-owner boxes)."""
    users = web.parent / "files" / "users"
    if not users.is_dir():
        return None
    hits = sorted(users.glob("*/.joshu/identity.json"))
    return hits[0] if hits else None


def _write_public_persona_json(web: Path) -> None:
    """Bake a same-origin persona snapshot for public File Share pages.

    Share pages often cannot reach `/joshu/api/...` (ArozOS subservice not mounted for
    guests). A static JSON next to the hydrator script keeps the email-signature lockup
    working on local and VPS without auth.
    """
    identity_path = _find_companion_identity_json(web)
    persona: dict = {
        "name": os.environ.get("JOSHU_NAME", "").strip() or "Companion",
        "imageUrl": os.environ.get("JOSHU_IMAGE_URL", "").strip() or None,
        "avatarUrl": os.environ.get("JOSHU_AVATAR_URL", "").strip() or None,
        "owner": {
            "displayName": os.environ.get("JOSHU_OWNER_NAME", "").strip() or "Owner",
        },
    }
    if identity_path and identity_path.is_file():
        try:
            raw = json.loads(identity_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                name = raw.get("name")
                if isinstance(name, str) and name.strip():
                    persona["name"] = name.strip()
                image_url = raw.get("imageUrl")
                if isinstance(image_url, str) and image_url.strip():
                    persona["imageUrl"] = image_url.strip()
                avatar_url = raw.get("avatarUrl")
                if isinstance(avatar_url, str) and avatar_url.strip():
                    persona["avatarUrl"] = avatar_url.strip()
                owner = raw.get("owner")
                if isinstance(owner, dict):
                    display = owner.get("displayName")
                    if isinstance(display, str) and display.strip():
                        persona["owner"] = {"displayName": display.strip()}
        except (OSError, json.JSONDecodeError) as err:
            print(f"[joshu] public persona: could not read {identity_path}: {err}", file=sys.stderr)

    # Prefer env overrides when set (provision / instance.env).
    if os.environ.get("JOSHU_NAME", "").strip():
        persona["name"] = os.environ["JOSHU_NAME"].strip()
    if os.environ.get("JOSHU_IMAGE_URL", "").strip():
        persona["imageUrl"] = os.environ["JOSHU_IMAGE_URL"].strip()
    if os.environ.get("JOSHU_AVATAR_URL", "").strip():
        persona["avatarUrl"] = os.environ["JOSHU_AVATAR_URL"].strip()
    if os.environ.get("JOSHU_OWNER_NAME", "").strip():
        persona["owner"] = {"displayName": os.environ["JOSHU_OWNER_NAME"].strip()}

    dest = web / PUBLIC_PERSONA_JSON_WEB_PATH
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(persona, indent=2) + "\n", encoding="utf-8")
    print(f"[joshu] wrote public persona snapshot -> {dest}")


def _copy_share_public_pages(web: Path, overlay: Path, root: Path) -> None:
    """Joshu-owned public share pages under system/share/ (not web/).

    Includes folder download (convertToBytes fix), not-found / permission pages
    without stock decorative artwork, and Joshu footer (joshu.me) instead of arozos.
    """
    vanilla = root / "arozos" / "web-overlays-vanilla"
    # Shared guest CSS (File Share + Share Chat language matches login).
    css_src = overlay / PUBLIC_PAGES_CSS
    if not css_src.is_file():
        css_src = vanilla / PUBLIC_PAGES_CSS
    if css_src.is_file():
        css_dest = web / PUBLIC_PAGES_CSS_WEB_PATH
        css_dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(css_src, css_dest)

    # Guest identity hydrator (portrait + name + {owner}'s Joshu on File Share pages).
    js_src = overlay / PUBLIC_IDENTITY_JS
    if not js_src.is_file():
        js_src = vanilla / PUBLIC_IDENTITY_JS
    if js_src.is_file():
        js_dest = web / PUBLIC_IDENTITY_JS_WEB_PATH
        js_dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(js_src, js_dest)

    _write_public_persona_json(web)

    names = (
        "downloadPageFolder.html",
        "downloadPage.html",
        "notfound.html",
        "permissionDenied.html",
        "index.html",
    )
    dest_dir = web.parent / "system" / "share"
    dest_dir.mkdir(parents=True, exist_ok=True)
    copied = 0
    for name in names:
        rel = f"system/share/{name}"
        src = overlay / rel
        if not src.is_file():
            src = vanilla / rel
        if not src.is_file():
            continue
        text = src.read_text(encoding="utf-8")
        # Keep public CSS cache-bust aligned with overlay version
        text = re.sub(
            r"joshu-public-pages\.css\?v=[^\"']+",
            f"joshu-public-pages.css?v={OVERLAY_VERSION}",
            text,
        )
        text = re.sub(
            r"joshu-public-identity\.js\?v=[^\"']+",
            f"joshu-public-identity.js?v={OVERLAY_VERSION}",
            text,
        )
        (dest_dir / name).write_text(text, encoding="utf-8")
        copied += 1
    if copied:
        print(f"[joshu] applied {copied} share public page(s) -> {dest_dir}")


def _patch_file_explorer_share_float_window(web: Path) -> None:
    """Open Share from File Manager via Joshu Share To picker (then file_share / chat).

    Stock ArozOS embeds file_share.html in a slide-in panel. Joshu opens share_to.html
    as a float window; destination handlers create shares only when chosen.
    """
    share_js = web.joinpath(*FILE_EXPLORER_MODULE_DIR) / "share.js"
    if share_js.is_file():
        _patch_file_explorer_share_module(web, share_js)
        return

    # ArozOS before e3819d1: shareFile() is inline in file_explorer.html.
    path = web / "SystemAO" / "file_system" / "file_explorer.html"
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8")

    # `currentPath` is a top-level `let`, so sibling float windows cannot read it as
    # `contentWindow.currentPath`. Expose the exact refresh operation intentionally.
    refresh_hook = """            // joshu-file-explorer-refresh-hook
            window.joshuRefreshFileManager = function(){
                listDirectory(currentPath);
            };
            
"""
    if "joshu-file-explorer-refresh-hook" not in text:
        share_function = "            function shareFile(){"
        if share_function in text:
            text = text.replace(share_function, refresh_hook + share_function, 1)
        else:
            print(
                "[joshu] file_explorer refresh hook: shareFile function not found",
                file=sys.stderr,
            )

    new_share = _joshu_share_file_function()

    # Replace stock or prior Joshu shareFile() with Share To opener
    text2, n = re.subn(
        r"            function shareFile\(\)\{.*?\n            \}\n\n            function removeSharing",
        new_share + "\n\n            function removeSharing",
        text,
        count=1,
        flags=re.DOTALL,
    )
    if n != 1:
        print(
            "[joshu] file_explorer share-to patch: shareFile function not found",
            file=sys.stderr,
        )
        path.write_text(text, encoding="utf-8")
        return

    text = text2
    if FILE_EXPLORER_SHARE_TO_MARKER not in text:
        text = text.replace("<head>", f"<head>\n    {FILE_EXPLORER_SHARE_TO_MARKER}", 1)
    if FILE_EXPLORER_SHARE_FLOAT_MARKER not in text:
        text = text.replace("<head>", f"<head>\n    {FILE_EXPLORER_SHARE_FLOAT_MARKER}", 1)
    path.write_text(text, encoding="utf-8")
    print(f"[joshu] patched file explorer Share -> Share To picker ({path})")


def _joshu_desktop_share_to_function() -> str:
    """Desktop context-menu Share: same Share To picker as File Manager."""
    return f"""        {DESKTOP_SHARE_TO_MARKER}
        function openJoshuShareTo(target, event){{
            var selectedFileObjects = [];
            $(".launchIconWrapper.selected").each(function(){{
                var raw = $(this).parent().attr("filedata");
                if (!raw){{
                    return;
                }}
                try {{
                    var fileData = JSON.parse(decodeURIComponent(raw));
                    selectedFileObjects.push({{
                        "filepath": fileData.Filepath,
                        "filename": fileData.Filename
                    }});
                }} catch (err) {{
                    console.warn("joshu share_to: bad desktop filedata", err);
                }}
            }});

            if (selectedFileObjects.length == 0){{
                hideAllContextMenus();
                return;
            }}

            // Same Share To picker as File Manager shareFile() — no share/new until destination chosen
            var payload = encodeURIComponent(JSON.stringify(selectedFileObjects));
            var requestURL = "SystemAO/file_system/share_to.html?v={SHARE_DIALOG_CACHE_BUST}#" + payload;
            console.log("joshu desktop share_to", selectedFileObjects, requestURL);

            var basePosition = $($(".launchIconWrapper.selected")[0]).offset() || {{ left: 120, top: 120 }};
            var left = basePosition.left + 100;
            if (left + 420 > window.innerWidth){{
                left = Math.max(24, basePosition.left - 440);
            }}
            var top = basePosition.top;
            if (top + 360 > window.innerHeight){{
                top = Math.max(24, window.innerHeight - 360);
            }}

            newFloatWindow({{
                url: requestURL,
                width: 420,
                height: 360,
                left: left,
                top: top,
                appicon: "SystemAO/file_system/img/share.svg",
                title: "Share To"
            }});
            hideAllContextMenus();
        }}

"""


def _patch_desktop_share_context_menu(text: str) -> str:
    """Route desktop Share to Joshu Share To (File Manager parity).

    Stock desktop opens a permission submenu → file_share.html. Joshu opens
    share_to.html so owners get File sharing page vs Chat with files.
    """
    stock_share = (
        'addContextMenuItem($("#contextmenu"), lcontex(\'Share\'), '
        '"<i class=\'caret right icon\'></i>", "handleFileShare", true);'
    )
    joshu_share = (
        'addContextMenuItem($("#contextmenu"), lcontex(\'Share\'), '
        '"<i class=\'share alternate icon\'></i>", "openJoshuShareTo", false);'
    )
    if stock_share in text:
        text = text.replace(stock_share, joshu_share)
    elif "openJoshuShareTo" not in text:
        print(
            "[joshu] desktop share-to patch: Share contextmenu item not found",
            file=sys.stderr,
        )

    fn = _joshu_desktop_share_to_function()
    if DESKTOP_SHARE_TO_MARKER in text:
        text2, n = re.subn(
            rf"        {re.escape(DESKTOP_SHARE_TO_MARKER)}.*?^        function shareWithThisPermission",
            fn + "        function shareWithThisPermission",
            text,
            count=1,
            flags=re.DOTALL | re.MULTILINE,
        )
        if n == 1:
            return text2
        return text

    anchor = "        function shareWithThisPermission(target, event){"
    if anchor not in text:
        print(
            "[joshu] desktop share-to patch: shareWithThisPermission not found",
            file=sys.stderr,
        )
        return text
    return text.replace(anchor, fn + anchor, 1)


def _patch_system_settings_branding_modular(
    web: Path, overlay: Path, root: Path, index_path: Path, main_js: Path
) -> None:
    """Joshu System Settings for ArozOS e3819d1 and later (index.html + main.js).

    Upstream rewrote the page, so the text patches of the old index.html do not
    apply. The Joshu behavior is in joshu-settings.js, which loads before main.js:
    no Joshu group in the sidebar, a Joshu entry in About, no Vendor entry, and
    the label "About". This function copies that file and edits the two tags and
    the locale URL that need a cache-bust.
    """
    settings_dir = index_path.parent
    rel = f"SystemAO/system_setting/{SYSTEM_SETTINGS_OVERLAY_JS}"
    src = overlay / rel
    if not src.is_file():
        src = root / "arozos" / "web-overlays-vanilla" / rel
    if not src.is_file():
        print(f"[joshu] system settings overlay script missing: {rel}", file=sys.stderr)
        return
    shutil.copyfile(src, settings_dir / SYSTEM_SETTINGS_OVERLAY_JS)

    marker = _system_settings_branding_marker()
    text = index_path.read_text(encoding="utf-8")
    text = re.sub(r"[ \t]*<!-- joshu-settings-branding-[^>]+ -->\n?", "", text)
    if '<meta http-equiv="Cache-Control"' not in text:
        text = text.replace(
            "<head>",
            '<head>\n        <meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">',
            1,
        )
    # The page is two folders below the web root, so the icon path needs "../../".
    text = re.sub(r'\s*<link rel="icon" href="[^"]*"(?: type="[^"]*")?>', "", text)
    text = text.replace(
        "<head>",
        f'<head>\n        <link rel="icon" href="../../{JOSHU_FAVICON_PATH}" type="image/svg+xml">',
        1,
    )

    # Sidebar title: Joshu app icon in place of the ArozOS icon.
    joshu_icon = f'<img src="../../{JOSHU_FAVICON_PATH}" alt=""'
    text, n_icon = re.subn(
        r'<img src="(?:img/small_icon\.png|\.\./\.\./img/public/joshu-icon\.svg(?:\?[^"]*)?)"(?: alt="")?',
        joshu_icon,
        text,
        count=1,
    )
    if n_icon != 1:
        print("[joshu] system settings: sidebar title icon not found", file=sys.stderr)

    # joshu-settings.js must load before main.js, because main.js asks for the
    # setting list as soon as the locale file arrives.
    script_tags = (
        f'<script type="text/javascript" src="{SYSTEM_SETTINGS_OVERLAY_JS}?v={OVERLAY_VERSION}"></script>\n'
        f'        <script type="text/javascript" src="main.js?v={OVERLAY_VERSION}"></script>'
    )
    text, n_script = re.subn(
        r'(?:<script type="text/javascript" src="joshu-settings\.js(?:\?v=[^"]*)?"></script>\s*)?'
        r'<script type="text/javascript" src="main\.js(?:\?v=[^"]*)?"></script>',
        lambda _m: script_tags,
        text,
        count=1,
    )
    if n_script != 1:
        print("[joshu] system settings: main.js script tag not found; Joshu changes not loaded", file=sys.stderr)

    text = text.replace("</head>", f"    <!-- {marker} -->\n    </head>", 1)
    index_path.write_text(text, encoding="utf-8")

    # Locale file cache-bust, so a new overlay version loads the merged Joshu strings.
    js = main_js.read_text(encoding="utf-8")
    js, n_locale = re.subn(
        r"""applocale\.init\((['"])\.\./locale/system_settings\.json(?:\?v=[^'"]*)?\1""",
        lambda m: f"applocale.init({m.group(1)}../locale/system_settings.json?v={OVERLAY_VERSION}{m.group(1)}",
        js,
        count=1,
    )
    if n_locale != 1:
        print("[joshu] system settings: locale init not found in main.js; no cache-bust", file=sys.stderr)
    main_js.write_text(js, encoding="utf-8")


def _patch_system_settings_branding(
    web: Path, overlay: Path, root: Path, release_version: str
) -> None:
    """Joshu System Settings: wordmark, About labels, about page copy."""
    _copy_joshu_settings_banner_assets(web, overlay)
    _copy_system_settings_info_pages(web, overlay, root, release_version)

    index_path = web / "SystemAO" / "system_setting" / "index.html"
    if not index_path.is_file():
        return
    main_js = index_path.parent / "main.js"
    if main_js.is_file():
        _patch_system_settings_branding_modular(web, overlay, root, index_path, main_js)
        return

    # ArozOS before e3819d1: one index.html with inline script.
    text = index_path.read_text(encoding="utf-8")
    marker = _system_settings_branding_marker()
    text = re.sub(r"<!-- joshu-settings-branding-[^>]+ -->\n?", "", text)

    # Always refresh locale cache-bust when overlay version bumps.
    text = re.sub(
        r'applocale\.init\("\.\./locale/system_settings\.json(?:\?v=[^"]*)?", function\(\)\{',
        f'applocale.init("../locale/system_settings.json?v={OVERLAY_VERSION}", function(){{',
        text,
        count=1,
    )
    text = _patch_hide_vendor_setting_tab(text)
    text = _patch_favicon_link(text)

    branding_complete = (
        "loadJoshuAboutSettingTab" in text
        and 'settingGroupName === "About ArOZ"' in text
        and "joshu-wordmark.svg" in text
    )
    if branding_complete:
        if marker not in text:
            text = text.replace("</head>", f"    <!-- {marker} -->\n    </head>", 1)
        index_path.write_text(text, encoding="utf-8")
        return
    if '<meta http-equiv="Cache-Control"' not in text:
        text = text.replace(
            "<head>",
            '<head>\n    <meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">',
            1,
        )

    new_banner = (
        '<img class="ui image" src="img/joshu-wordmark.svg" '
        'alt="Joshu" style="max-height:44px;width:auto;margin:0.25em auto;">'
    )
    if "img/banner.png" in text or "joshu-wordmark.svg" in text:
        text = re.sub(
            r'<img class="ui image" src="(?:img/banner\.png|\.\./\.\./img/public/joshu-wordmark\.svg|img/joshu-wordmark\.svg)"[^>]*>',
            new_banner,
            text,
            count=1,
        )
    else:
        text = text.replace(
            '<img class="ui image" src="img/banner.png">',
            new_banner,
            1,
        )

    if 'system_settings.json?v=' not in text:
        text = text.replace(
            'applocale.init("../locale/system_settings.json", function(){',
            f'applocale.init("../locale/system_settings.json?v={OVERLAY_VERSION}", function(){{',
            1,
        )

    if 'settingGroupName === "About ArOZ"' not in text:
        menu_patch = (
            'settingGroupName = applocale.getString("menu/group/" + settingGroupName, settingGroupName);\n'
            '                        if (settingGroupName === "About ArOZ" || settingGroupName === "About ArozOS") {\n'
            '                            settingGroupName = "About";\n'
            '                        }'
        )
        text = text.replace(
            'settingGroupName = applocale.getString("menu/group/" + settingGroupName, settingGroupName);',
            menu_patch,
            1,
        )

    if 'thisModuleInfo.Name === "ArozOS"' not in text:
        tab_patch = (
            'let displayTabName = applocale.getString(localeGroupKey, thisModuleInfo.Name)\n'
            '                    if (groupName.toLowerCase() === "about" && thisModuleInfo.Name === "ArozOS") {\n'
            '                        displayTabName = "About";\n'
            '                    }'
        )
        text = text.replace(
            'let displayTabName = applocale.getString(localeGroupKey, thisModuleInfo.Name)',
            tab_patch,
            1,
        )

    if "loadJoshuAboutSettingTab" not in text:
        joshu_tab_hook = (
            "                applocale.translate();\n"
            "                if (groupName.toLowerCase() === \"about\") {\n"
            "                    let hasJoshuTab = currentSettingModuleList.some(function(m) { return m.Name === \"Joshu\"; });\n"
            "                    if (!hasJoshuTab && $(\".joshu-about-tab\").length === 0) {\n"
            "                        $(\"#toolbarBtn\").after('<a class=\"item settingTab joshu-about-tab\" title=\"Joshu box snapshots and factory profile\" onclick=\"loadJoshuAboutSettingTab();\">Joshu</a>');\n"
            "                    }\n"
            "                }\n"
            "            \n"
            "              }"
        )
        text = text.replace(
            "                applocale.translate();\n            \n              }",
            joshu_tab_hook,
            1,
        )
        joshu_menu_hide = (
            "                    applocale.translate();\n"
            "                    $(\"#mainSideMenu a.item[group=\\\"Joshu\\\"]\").remove();"
        )
        text = text.replace(
            "                    applocale.translate();\n                    ",
            joshu_menu_hide + "\n                    ",
            1,
        )
        joshu_loader = (
            "              function loadJoshuAboutSettingTab(){\n"
            "                $(\".settingTab.active\").removeClass(\"active\");\n"
            "                $(\".joshu-about-tab\").addClass(\"active\");\n"
            "                updateWindowHash(\"About\", \"Joshu\");\n"
            "                $(\"#settingContentLoader\").html(\"\");\n"
            "                $(\"#settingContentLoader\").load(\"../../SystemAO/joshu/box-state.html\", function(){\n"
            "                    injectIMEToLoadedConetentFrame();\n"
            "                });\n"
            "              }\n\n"
            "              function loadSettingModuleFromTab(object){"
        )
        text = text.replace(
            "              function loadSettingModuleFromTab(object){",
            joshu_loader,
            1,
        )

    text = text.replace("</head>", f"    <!-- {marker} -->\n    </head>", 1)
    index_path.write_text(text, encoding="utf-8")


def _patch_file_explorer_tango_icons_module(web: Path, render_js: Path) -> None:
    """Tango PNGs in the File Manager of ArozOS e3819d1 and later (js/explorer/render.js).

    Upstream draws each list row and details row icon with FileThumb.smallGlyph(),
    an inline SVG. The grid tile uses d.imagePath, a PNG of the icon theme. The
    patch makes the rows use d.imagePath too, and makes a folder use the Joshu
    folder PNG in all three views.
    """
    text = render_js.read_text(encoding="utf-8")
    folder_src = f"../../{FOLDER_EMPTY_PATH}"

    folder_line = re.compile(
        r'd\.imagePath = "\.\./\.\./img/(?:desktop/files_icon/" \+ filesIconTheme \+ "/folder\.png|joshu/folder\.png(?:\?[^"]*)?)";'
    )
    text, n_folder = folder_line.subn(f'd.imagePath = "{folder_src}";', text, count=1)
    if n_folder != 1:
        print("[joshu] file_explorer tango patch: folder image line not found in render.js", file=sys.stderr)

    stock_row_icon = '<span class="fmRowIcon">${FileThumb.smallGlyph(d.filename, d.isDir)}</span>'
    joshu_row_icon = (
        '<span class="fmRowIcon"><img src="${d.imagePath}" alt="" draggable="false" '
        'style="width:20px;height:20px;object-fit:contain;display:block;"></span>'
    )
    if stock_row_icon in text:
        text = text.replace(stock_row_icon, joshu_row_icon)
    elif joshu_row_icon not in text:
        print("[joshu] file_explorer tango patch: row icon template not found in render.js", file=sys.stderr)

    if FILE_EXPLORER_TANGO_JS_MARKER not in text:
        text = FILE_EXPLORER_TANGO_JS_MARKER + "\n" + text
    render_js.write_text(text, encoding="utf-8")
    _bust_file_explorer_module_cache(web, "render.js")


def _patch_file_explorer_tango_icons(web: Path) -> None:
    """Use Tango PNGs in File Manager list/details (default view), not Semantic UI glyphs."""
    render_js = web.joinpath(*FILE_EXPLORER_MODULE_DIR) / "render.js"
    if render_js.is_file():
        _patch_file_explorer_tango_icons_module(web, render_js)
        return

    # ArozOS before e3819d1: the row templates are inline in file_explorer.html.
    path = web / "SystemAO" / "file_system" / "file_explorer.html"
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8")

    folder_src = f'../../{FOLDER_EMPTY_PATH}'
    # Upgrade earlier patches that pointed at stock files_icon paths.
    text = text.replace(
        'src="../../img/desktop/files_icon/${filesIconTheme}/folder.png"',
        f'src="{folder_src}"',
    )
    text = re.sub(
        r'src="\.\./\.\./img/joshu/folder\.png(?:\?[^"]*)?"',
        f'src="{folder_src}"',
        text,
    )

    if FILE_EXPLORER_TANGO_MARKER in text:
        path.write_text(text, encoding="utf-8")
        return

    folder_img = (
        f'<img src="{folder_src}" alt="" '
        'style="width:20px;height:20px;margin-right:12px;object-fit:contain;vertical-align:middle;">'
    )
    file_img = (
        '${ext == "shortcut" ? `<i class="${icon} icon" style="margin-right:12px;"></i>` : '
        '`<img src="../../img/desktop/files_icon/${filesIconTheme}/${icon}.png" alt="" '
        'style="width:20px;height:20px;margin-right:12px;object-fit:contain;vertical-align:middle;">`}'
    )

    replacements = (
        (
            '<i class="${icon} icon" style="margin-right:12px; color:#eab54e;"></i>  '
            '<span class="filename">${displayName}</span> ${shareicon}',
            f"{folder_img}  <span class=\"filename\">${{displayName}}</span> ${{shareicon}}",
        ),
        (
            '<i class="${icon} icon" style="margin-right:12px; color:#eab54e;"></i> '
            '<span class="filename">${filename}</span></td>',
            f"{folder_img} <span class=\"filename\">${{filename}}</span></td>",
        ),
        (
            '<i class="${icon} icon" style="margin-right:12px;"></i>  \n'
            '                                <span class="filename">${displayName}</span>  ${shareicon}',
            f"{file_img}  \n"
            '                                <span class="filename">${displayName}</span>  ${shareicon}',
        ),
        (
            '<i class="${icon} icon" style="margin-right:12px;"></i>  '
            '<span class="filename">${filename}</span></td>',
            f"{file_img}  <span class=\"filename\">${{filename}}</span></td>",
        ),
    )

    for old, new in replacements:
        if old not in text:
            print(f"[joshu] file_explorer patch: pattern not found ({old[:48]}…)", file=sys.stderr)
            continue
        text = text.replace(old, new, 1)

    text = text.replace("<head>", f"<head>\n    {FILE_EXPLORER_TANGO_MARKER}", 1)
    path.write_text(text, encoding="utf-8")


def _copy_joshu_desktop_file_icons(web: Path, root: Path) -> None:
    """File type and system icons (Tango icons) from the repository, for both shells."""
    icons_src = root / "arozos" / "desktop-icons"
    if not icons_src.is_dir():
        return
    for icon in icons_src.rglob("*"):
        if not icon.is_file() or icon.suffix.lower() != ".png":
            continue
        rel = icon.relative_to(icons_src)
        dest = web / "img" / "desktop" / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(icon, dest)


def _copy_joshu_chat_portrait(web: Path, root: Path, branded: bool) -> None:
    if not branded:
        return
    """Tray bubble + jChat fallback portrait at a stable ArozOS web path."""
    src = root / "apps" / "hermes-chat" / "public" / "portrait-fallback.jpg"
    if not src.is_file():
        return
    dest_dir = web / "img" / "joshu"
    dest_dir.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest_dir / "chat-portrait.jpg")


def _copy_joshu_icons(web: Path, root: Path) -> None:
    """App and folder icons (Tango icons) from the repository, for both shells."""
    icons_src = root / "arozos" / "icons"
    if not icons_src.is_dir():
        return
    dest = web / "img" / "joshu"
    dest.mkdir(parents=True, exist_ok=True)
    for icon in icons_src.iterdir():
        if icon.is_file() and icon.suffix.lower() in {".svg", ".png", ".webp"}:
            shutil.copyfile(icon, dest / icon.name)


def _copy_tango_icon_library(web: Path, root: Path) -> None:
    """The shared icon set: the Tango library, then our own icons in the Tango style, at one address."""
    for folder in ("tango-icons", "tango-icons-joshu"):
        lib_src = root / "arozos" / folder
        for icon in lib_src.rglob("*.png"):
            out = web / "img" / "tango" / icon.relative_to(lib_src)
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(icon, out)


def _copy_html_viewer(web: Path, root: Path) -> None:
    """The app HTML Viewer, for both shells. ArozOS registers it from its init.agi at start."""
    src = root / "arozos" / "web-overlays-vanilla" / HTML_VIEWER_DIR
    dest = web / HTML_VIEWER_DIR
    shutil.copytree(src, dest, dirs_exist_ok=True)
    page = dest / "index.html"
    html = page.read_text(encoding="utf-8")
    page.write_text(html.replace('src="viewer.js"', f'src="viewer.js?v={OVERLAY_VERSION}"'), encoding="utf-8")


def _replace_init_splash(web: Path, overlay: Path) -> None:
    """Swap stock init.jpg for plain black tile when bundled."""
    src = overlay / "init-black.jpg"
    dest = web / "img" / "desktop" / "bg" / "init.jpg"
    if src.is_file() and dest.parent.is_dir():
        shutil.copyfile(src, dest)


def _shell_script_src(overlay: Path, root: Path, script_name: str) -> Path | None:
    """Branded pack may omit some shell JS; fall back to vanilla so fleet still gets them."""
    branded = overlay / script_name
    if branded.is_file():
        return branded
    vanilla = root / "arozos" / "web-overlays-vanilla" / script_name
    return vanilla if vanilla.is_file() else None


def _inject_before_body_close(html: str, snippet: str, marker: str) -> str:
    if marker in html or "</body>" not in html:
        return html
    return html.replace("</body>", snippet + "\n</body>", 1)


def _read_release_version(root: Path) -> str:
    """Box stack version shown on login / first-account screens."""
    release = root / "deploy" / "RELEASE.json"
    if not release.is_file():
        return "dev"
    try:
        data = json.loads(release.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return "dev"
    version = str(data.get("version", "")).strip()
    return version or "dev"


def _resolve_auth_page_src(name: str, overlay: Path, root: Path) -> Path | None:
    """Branded overlay may override; otherwise OSS vanilla templates."""
    branded = overlay / name
    if branded.is_file():
        return branded
    vanilla = root / "arozos" / "web-overlays-vanilla" / name
    return vanilla if vanilla.is_file() else None


def _apply_auth_pages(web: Path, overlay: Path, root: Path, version: str) -> None:
    """Replace ArozOS login + first-user setup with Joshu-branded pages."""
    substitutions = {
        "{{joshu_release_version}}": version,
        "{{joshu_overlay_version}}": OVERLAY_VERSION,
    }
    for asset in AUTH_ASSET_FILES:
        src = overlay / asset
        if not src.is_file():
            src = root / "arozos" / "web-overlays-vanilla" / asset
        if not src.is_file():
            continue
        if asset == "joshu-wordmark.svg":
            dest = web / AUTH_WORDMARK_WEB_PATH
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
        elif asset == "joshu-auth-pages.css":
            dest = web / AUTH_CSS_WEB_PATH
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)

    for page in AUTH_PAGE_FILES:
        src = _resolve_auth_page_src(page, overlay, root)
        if not src:
            print(f"[joshu] auth page template missing: {page}", file=sys.stderr)
            continue
        text = src.read_text(encoding="utf-8")
        for needle, repl in substitutions.items():
            text = text.replace(needle, repl)
        (web / page).write_text(text, encoding="utf-8")
    print(f"[joshu] applied auth branding (login, user setup, session boot) v{version} -> {web}")


def _apply_reset_templates(web: Path, overlay: Path, root: Path, version: str) -> None:
    """Joshu-branded ArozOS password reset templates (served from system/reset/)."""
    substitutions = {
        "{{joshu_release_version}}": version,
        "{{joshu_overlay_version}}": OVERLAY_VERSION,
    }
    dest_dir = web.parent / "system" / "reset"
    dest_dir.mkdir(parents=True, exist_ok=True)
    for name in RESET_TEMPLATE_FILES:
        src = overlay / "system" / "reset" / name
        if not src.is_file():
            src = root / "arozos" / "web-overlays-vanilla" / "system" / "reset" / name
        if not src.is_file():
            print(f"[joshu] reset template missing: {name}", file=sys.stderr)
            continue
        text = src.read_text(encoding="utf-8")
        for needle, repl in substitutions.items():
            text = text.replace(needle, repl)
        (dest_dir / name).write_text(text, encoding="utf-8")
    print(f"[joshu] applied reset templates -> {dest_dir}")


AO_MODULE_THEME_MARKER = "/* joshu-default-light-theme */"


def _patch_ao_module_default_theme(web: Path) -> None:
    """An account with no saved theme gets the light theme in each window.

    The Joshu shell is light. desktop.html reads an empty theme preference as the
    light theme. Many pages of ArozOS e3819d1 and later read it as the dark theme
    (`color !== 'whiteTheme'`), so System Settings opened dark inside the light
    shell. The patch makes ao_module_getSystemThemeColor() answer "whiteTheme"
    unless the owner saved "darkTheme".
    """
    ao_module = web / "script" / "ao_module.js"
    if not ao_module.is_file():
        return
    text = ao_module.read_text(encoding="utf-8")
    if AO_MODULE_THEME_MARKER in text:
        return
    stock = re.compile(
        r"(function ao_module_getSystemThemeColor\(callback\)\{\s*"
        r"\$\.get\([^\n]*file_explorer/theme\",\s*function\(data\)\{\s*)callback\(data\);"
    )
    text, count = stock.subn(
        lambda m: m.group(1)
        + AO_MODULE_THEME_MARKER
        + ' callback(data === "darkTheme" ? "darkTheme" : "whiteTheme");',
        text,
        count=1,
    )
    if count != 1:
        print("[joshu] ao_module theme patch: ao_module_getSystemThemeColor not found", file=sys.stderr)
        return
    ao_module.write_text(text, encoding="utf-8")
    print(f"[joshu] patched ao_module default theme ({ao_module})")


# ── Phone home screen (change mobile-view) ────────────────────────────────
# mobile.html keeps its upstream code; the Joshu changes come from the files
# below, which the theme script injects between marker comments, so a second
# run replaces the block instead of adding a second one.
PHONE_DEVICE_JS = "aroz-phone-device.js"
PHONE_DEFAULTS_JS = "aroz-phone-defaults.js"
PHONE_JS = "aroz-phone.js"
PHONE_ONBOARDING_JS = "aroz-onboarding-launch.js"
BRANDED_PHONE_CSS = "aroz-paper-phone.css"
VANILLA_PHONE_CSS = "aroz-vanilla-phone.css"
PHONE_HEAD_START = "<!-- joshu-phone-head -->"
PHONE_HEAD_END = "<!-- /joshu-phone-head -->"
PHONE_BODY_START = "<!-- joshu-phone-body -->"
PHONE_BODY_END = "<!-- /joshu-phone-body -->"
PHONE_FILES_CSS = "aroz-phone-files.css"
PHONE_FILES_START = "<!-- joshu-phone-files -->"
PHONE_FILES_END = "<!-- /joshu-phone-files -->"
MOBILE_UX_START = "<!-- joshu-mobile-ux -->"
MOBILE_UX_END = "<!-- /joshu-mobile-ux -->"
JOSHU_APPS_JSON_WEB_PATH = "script/joshu-apps.json"
PHONE_ICON_SIZES = (180, 192, 512)
PHONE_APP_NAME = "Joshu"
# The page functions that aroz-phone.js replaces or calls (design D1, D10).
# Motion of the phone page for both shells (docs/design/ux-principles.md): the app list and the
# quick panel open at once, like the start menu, and the swipe hint does not pulse.
PHONE_MOTION_CSS = (
    "<style>.lp-section,#cp-panel{transition:none!important}"
    "#home-hint{animation:none!important;opacity:.6}</style>"
)
PHONE_PAGE_FUNCTIONS = (
    "initShortcut",
    "initShortcuts",
    "getOrderedModules",
    "renderGrid",
    "cpLogout",
    "fwBack",
    "fwFocus",
    "openModule",
    "newFloatWindow",
    "getFloatWindowByID",
    "pref",
)


def _phone_icon_web_path(size: int) -> str:
    return f"img/public/joshu-icon-{size}.png"


def _replace_marked_block(text: str, start: str, end: str, block: str, anchor: str, before: bool) -> str:
    """Put `block` between the markers, replacing an earlier block; else next to `anchor`."""
    pattern = re.compile(re.escape(start) + r".*?" + re.escape(end), re.S)
    wrapped = f"{start}\n{block}\n{end}"
    if pattern.search(text):
        return pattern.sub(lambda _m: wrapped, text, count=1)
    if anchor not in text:
        return text
    replacement = f"{wrapped}\n{anchor}" if before else f"{anchor}\n{wrapped}"
    return text.replace(anchor, replacement, 1)


def _joshu_app_names(web: Path, root: Path) -> list[str]:
    """Names of the Joshu apps: the installed subservices, else the repository folder."""
    for base in (web.parent / "subservice", root / "arozos" / "subservice"):
        names: list[str] = []
        for info in sorted(base.glob("*/moduleInfo.json")):
            try:
                name = str(json.loads(info.read_text(encoding="utf-8")).get("Name", "")).strip()
            except (OSError, json.JSONDecodeError):
                continue
            if name and name not in names:
                names.append(name)
        if names:
            return names
    return []


def _write_joshu_apps_json(web: Path, root: Path) -> None:
    dest = web / JOSHU_APPS_JSON_WEB_PATH
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(_joshu_app_names(web, root)), encoding="utf-8")


def _copy_phone_icons(web: Path, root: Path) -> None:
    """Home screen icons of a phone, on a public path (the phone asks without a cookie)."""
    for size in PHONE_ICON_SIZES:
        src = root / "arozos" / "icons" / f"joshu-icon-{size}.png"
        if src.is_file():
            dest = web / _phone_icon_web_path(size)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)


def _write_web_manifest(web: Path) -> None:
    """The web app manifest of the phone home screen (design D6). ArozOS serves it without a sign-in."""
    manifest = {
        "name": PHONE_APP_NAME,
        "short_name": PHONE_APP_NAME,
        "start_url": "./mobile.html",
        "scope": "./",
        "display": "standalone",
        "background_color": "#f5f0eb",
        "theme_color": "#f5f0eb",
        "description": "Your Joshu desktop",
        "icons": [
            {"src": _phone_icon_web_path(192), "sizes": "192x192", "type": "image/png"},
            {"src": _phone_icon_web_path(512), "sizes": "512x512", "type": "image/png"},
        ],
    }
    (web / "manifest.webmanifest").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def _resolve_phone_css(overlay: Path, root: Path, branded: bool) -> Path | None:
    """The branded phone stylesheet when the design pack has one, else the vanilla one."""
    if branded and (overlay / BRANDED_PHONE_CSS).is_file():
        return overlay / BRANDED_PHONE_CSS
    vanilla = root / "arozos" / "web-overlays-vanilla" / VANILLA_PHONE_CSS
    return vanilla if vanilla.is_file() else None


def _missing_phone_page_functions(text: str) -> list[str]:
    return [name for name in PHONE_PAGE_FUNCTIONS if not re.search(rf"function {name}\(", text)]


def _patch_mobile_page(web: Path, overlay: Path, root: Path, branded: bool) -> None:
    """Joshu name, look, dock, app order, and home screen icon of mobile.html (design D1 to D7)."""
    mobile = web / "mobile.html"
    if not mobile.is_file():
        return
    text = mobile.read_text(encoding="utf-8")
    missing = _missing_phone_page_functions(text)
    if missing:
        print(f"[joshu] mobile.html: page functions not found: {', '.join(missing)}", file=sys.stderr)

    for name in (PHONE_DEVICE_JS, PHONE_DEFAULTS_JS, PHONE_JS, PHONE_ONBOARDING_JS):
        src = _shell_script_src(overlay, root, name)
        if src is not None:
            shutil.copyfile(src, web / name)
    css_src = _resolve_phone_css(overlay, root, branded)
    css_name = css_src.name if css_src else ""
    if css_src is not None:
        shutil.copyfile(css_src, web / css_name)
    _copy_phone_icons(web, root)
    _write_web_manifest(web)
    _write_joshu_apps_json(web, root)

    version = OVERLAY_VERSION
    head_lines = [
        f'<link rel="icon" href="{JOSHU_FAVICON_PATH}" type="image/svg+xml">',
        f'<link rel="apple-touch-icon" href="{_phone_icon_web_path(180)}?v={version}">',
        '<meta name="apple-mobile-web-app-capable" content="yes">',
        '<meta name="mobile-web-app-capable" content="yes">',
        f'<meta name="apple-mobile-web-app-title" content="{PHONE_APP_NAME}">',
        f'<script src="./{PHONE_DEVICE_JS}?v={version}"></script>',
        PHONE_MOTION_CSS,
    ]
    if css_name:
        head_lines.append(f'<link rel="stylesheet" href="./{css_name}?v={version}">')
    text = _replace_marked_block(text, PHONE_HEAD_START, PHONE_HEAD_END, "\n".join(head_lines), "</head>", before=True)

    body_lines = [
        f'<script src="./{PHONE_DEFAULTS_JS}?v={version}"></script>',
        f'<script src="./{PHONE_JS}?v={version}"></script>',
        f'<script src="./{PHONE_ONBOARDING_JS}?v={version}"></script>',
    ]
    text = _replace_marked_block(text, PHONE_BODY_START, PHONE_BODY_END, "\n".join(body_lines), "</body>", before=True)
    text = text.replace("<title>ArozOS</title>", f"<title>{PHONE_APP_NAME}</title>", 1)
    mobile.write_text(text, encoding="utf-8")
    print(f"[joshu] applied phone home screen ({css_name or 'no stylesheet'}) -> {mobile}")


def _patch_file_explorer_phone(web: Path, root: Path) -> None:
    """Tap targets of 44 pixels in the phone layout of the file manager (design D8)."""
    page = web / "SystemAO" / "file_system" / "file_explorer.html"
    src = root / "arozos" / "web-overlays-vanilla" / PHONE_FILES_CSS
    if not page.is_file() or not src.is_file():
        return
    shutil.copyfile(src, web / PHONE_FILES_CSS)
    text = page.read_text(encoding="utf-8")
    link = f'<link rel="stylesheet" href="../../{PHONE_FILES_CSS}?v={OVERLAY_VERSION}">'
    patched = _replace_marked_block(text, PHONE_FILES_START, PHONE_FILES_END, link, "</head>", before=True)
    if patched != text:
        page.write_text(patched, encoding="utf-8")


def _patch_mobile_ux_page(web: Path) -> None:
    """The Mobile UX settings page shows the default app of each empty dock place (design D2)."""
    page = web / "SystemAO" / "desktop" / "settings" / "mobile_ux.html"
    if not page.is_file():
        return
    text = page.read_text(encoding="utf-8")
    block = (
        f'<script src="../../{PHONE_DEFAULTS_JS}?v={OVERLAY_VERSION}"></script>\n'
        "<script>if (window.joshuFillMobileUxPickers) window.joshuFillMobileUxPickers();</script>"
    )
    pattern = re.compile(re.escape(MOBILE_UX_START) + r".*?" + re.escape(MOBILE_UX_END), re.S)
    wrapped = f"{MOBILE_UX_START}\n{block}\n{MOBILE_UX_END}"
    if pattern.search(text):
        text = pattern.sub(lambda _m: wrapped, text, count=1)
    else:
        text = text.rstrip("\n") + "\n" + wrapped + "\n"
    page.write_text(text, encoding="utf-8")


def main() -> None:
    if len(sys.argv) != 2:
        print("usage: apply_arozos_joshu_theme.py <web-root>", file=sys.stderr)
        sys.exit(2)
    web = Path(sys.argv[1]).resolve()
    if not web.is_dir():
        print(f"[joshu] web root not a directory: {web}", file=sys.stderr)
        sys.exit(1)

    root = Path(os.environ["APP_DIR"]).resolve() if os.environ.get("APP_DIR") else Path(__file__).resolve().parent.parent
    overlay, theme_file, asset_root, branded = _resolve_theme_paths(root)
    release_version = _read_release_version(root)
    theme_link = f'<link rel="stylesheet" href="./{theme_file}?v={OVERLAY_VERSION}">'
    src_css = overlay / theme_file
    if not src_css.is_file():
        print(f"[joshu] missing theme file: {src_css}", file=sys.stderr)
        sys.exit(1)

    shutil.copyfile(src_css, web / theme_file)
    _copy_joshu_system_setting(web, root)
    _merge_joshu_system_settings_locale(web, root)
    # The repository is the only source of the app icons and the file type icons. The design pack
    # does not change them (spec arozos-desktop, change desktop-apps-and-icons).
    _copy_joshu_desktop_file_icons(web, root)
    _patch_file_explorer_tango_icons(web) if branded else None
    _patch_file_explorer_share_float_window(web)
    _copy_joshu_icons(web, root)
    _copy_joshu_app_icon(web, root)
    _copy_joshu_chat_portrait(web, root, branded)
    _remove_vendor_setting_tab(web)
    _copy_tango_icon_library(web, root)
    _copy_html_viewer(web, root)
    _replace_init_splash(web, overlay)
    _apply_auth_pages(web, overlay, root, release_version)
    _patch_system_settings_branding(web, overlay, root, release_version)
    _patch_ao_module_default_theme(web)
    _patch_mobile_page(web, overlay, root, branded)
    _patch_mobile_ux_page(web)
    _patch_file_explorer_phone(web, root)
    _copy_file_share_dialog(web, overlay, root)
    _copy_share_public_pages(web, overlay, root)
    _apply_reset_templates(web, overlay, root, release_version)
    for script_name in SHELL_SCRIPTS:
        src_js = _shell_script_src(overlay, root, script_name)
        if src_js is not None:
            shutil.copyfile(src_js, web / script_name)

    # Drop obsolete filename if present from a previous apply.
    old_path = web / "joshu-desktop-theme.css"
    if old_path.is_file():
        old_path.unlink()

    desktop = web / "desktop.html"
    text = desktop.read_text(encoding="utf-8")
    for pat in OLD_LINK_PATTERNS:
        text = re.sub(pat, "", text)
    text = re.sub(
        r'\s*<script defer src="\./aroz-desktop-folder-icons\.js"></script>',
        "",
        text,
    )

    obsolete_js = web / "aroz-desktop-folder-icons.js"
    if obsolete_js.is_file():
        obsolete_js.unlink()

    text = _patch_desktop_tango_folder_icons(text)
    text = _patch_desktop_share_context_menu(text)
    text = _refresh_desktop_overlay_links(text, theme_file, theme_link)
    text = _patch_favicon_link(text)

    for script_name in SHELL_SCRIPTS:
        if _shell_script_src(overlay, root, script_name) is not None:
            versioned = f"./{script_name}?v={OVERLAY_VERSION}"
            script_tag = f'    <script defer src="{versioned}"></script>'
            text = _inject_before_body_close(text, script_tag, script_name)

    if not _has_theme_link(text, theme_file):
        if FWCSS_NEEDLE not in text:
            print("[joshu] desktop.html: expected fwcss link not found; theme not injected", file=sys.stderr)
            sys.exit(1)
        text = text.replace(FWCSS_NEEDLE, FWCSS_NEEDLE + f"\n    {theme_link}", 1)

    desktop.write_text(text, encoding="utf-8")
    mode = "branded" if branded else "vanilla"
    print(f"[joshu] applied {mode} shell theme ({theme_file}) -> {web}")


if __name__ == "__main__":
    main()
