#!/usr/bin/env python3
"""The browser helper `upload_file` can upload a file of the box to a page of Browser Use Cloud.

The code of the tool `browser_exec` runs with the helpers of the package browser-harness. At Hermes
v0.23.5 the package has version 0.1.13, and its `upload_file` gives the browser a file path. A
browser of Browser Use Cloud runs on another machine: it cannot see the files of the box, and it
refuses the path with "Files must exist in the downloads directory". On 2026-12-21 the companion
needed 54 model calls to attach one video of 3.6 MB to a post.

browser-harness 0.1.14 sends the bytes of the file through the page when the browser refuses the
path. The patch brings that part to 0.1.13:

- `upload_file(target, path)` falls back to the bytes. `target` is a CSS selector, or the
  backendNodeId of a file input, which also reaches a file input in a shadow root or a frame of the same site.
- The process that holds the browser connection accepts a request of 32 MiB. The limit was 64 KiB,
  so a larger script or argument stopped with "Broken pipe".

Two differences to 0.1.14. The bytes go in parts of 3 MiB, so a file can be larger than one
request. The `change` event does not leave the shadow root and the `input` event does, as when a
person selects a file.

The whole update of the package was rejected: 0.1.14 also gives each browser tab an owner, and
Hermes needs the changes of v1.0.8 to work with that. Hermes v1.0.8 has browser-harness 0.1.16, so
the patch goes away with that upgrade. It fails when its target is missing, so the Hermes update
that brings the new package fails the image build until a person removes the patch.

Idempotent. Marker: joshu-browser-upload-v1
Target: browser_harness/helpers.py and browser_harness/_ipc.py in the Python environment of $HERMES_DIR
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

MARKER = "joshu-browser-upload-v1"
HERMES_DIR = Path(os.environ.get("HERMES_DIR", "/opt/hermes-agent")).resolve()
PACKAGES = sorted(HERMES_DIR.glob(".venv/lib/python3.*/site-packages/browser_harness"))

OLD_UPLOAD = '''def upload_file(selector, path):
    """Set files on a file input via CDP DOM.setFileInputFiles. `path` is an absolute filepath (use tempfile.mkstemp if needed)."""
    doc = cdp("DOM.getDocument", depth=-1)
    nid = cdp("DOM.querySelector", nodeId=doc["root"]["nodeId"], selector=selector)["nodeId"]
    if not nid: raise RuntimeError(f"no element for {selector}")
    cdp("DOM.setFileInputFiles", files=[path] if isinstance(path, str) else list(path), nodeId=nid)
'''
NEW_UPLOAD = f'''# Joshu ({MARKER}): the bytes of one request to the page, and how long one request may take.
_JOSHU_UPLOAD_PART_BYTES = 3 << 20
_JOSHU_UPLOAD_TIMEOUT_SECONDS = 120.0


def upload_file(target, path):
    """Set files on a file input. `target` is a CSS selector or a backendNodeId (from the AX tree; reaches shadow
    roots and frames of the same site). `path` is an absolute filepath or a list of them. A cloud browser cannot read the files of
    this computer, so there the bytes go through the page as File objects (input and change fire, untrusted)."""
    paths = [path] if isinstance(path, (str, Path)) else list(path)
    paths = [str(p) for p in paths]
    if isinstance(target, str):
        doc = cdp("DOM.getDocument", depth=-1)
        nid = cdp("DOM.querySelector", nodeId=doc["root"]["nodeId"], selector=target)["nodeId"]
        if not nid: raise RuntimeError(f"no element for {{target}}")
        node = {{"nodeId": nid}}
    else:
        node = {{"backendNodeId": target}}
    try:
        cdp("DOM.setFileInputFiles", files=paths, **node)
        return
    except RuntimeError as e:
        if "downloads directory" not in str(e): raise
    _joshu_upload_bytes(cdp("DOM.resolveNode", **node)["object"]["objectId"], paths)


def _joshu_upload_bytes(object_id, paths):
    """Joshu ({MARKER}): build the files in the page, part by part, and give them to the file input."""
    import mimetypes

    def call(function, *arguments):
        r = cdp("Runtime.callFunctionOn", objectId=object_id, functionDeclaration=function, returnByValue=True,
                arguments=[{{"value": a}} for a in arguments], _response_timeout=_JOSHU_UPLOAD_TIMEOUT_SECONDS)
        if r.get("exceptionDetails"):
            details = r["exceptionDetails"]
            raise RuntimeError("upload_file: " + str(details.get("exception", {{}}).get("description") or details.get("text")))
        return r.get("result", {{}}).get("value")

    call("function(){{this.__joshuUpload=[]}}")
    for p in paths:
        call("function(n,t){{this.__joshuUpload.push({{n:n,t:t,parts:[]}})}}",
             os.path.basename(p), mimetypes.guess_type(p)[0] or "")
        with open(p, "rb") as f:
            while part := f.read(_JOSHU_UPLOAD_PART_BYTES):
                call("function(b){{const u=this.__joshuUpload;u[u.length-1].parts.push(Uint8Array.from(atob(b),c=>c.charCodeAt(0)))}}",
                     base64.b64encode(part).decode())
    sizes = call("function(){{const d=new DataTransfer();for(const f of this.__joshuUpload)d.items.add(new File(f.parts,f.n,{{type:f.t}}));"
                 "delete this.__joshuUpload;const s=Array.from(d.files,f=>f.size);this.files=d.files;"
                 "this.dispatchEvent(new Event('input',{{bubbles:true,composed:true}}));"
                 "this.dispatchEvent(new Event('change',{{bubbles:true}}));return s}}")
    expected = [os.path.getsize(p) for p in paths]
    if sizes != expected: raise RuntimeError(f"upload_file: the page got {{sizes}} bytes, expected {{expected}}")
'''

OLD_UNIX = "        try: server = await asyncio.start_unix_server(handler, path=path)\n"
NEW_UNIX = (
    f"        # Joshu ({MARKER}): one request can be 32 MiB. The default limit of asyncio is 64 KiB.\n"
    "        try: server = await asyncio.start_unix_server(handler, path=path, limit=32 << 20)\n"
)

CHANGES = {
    "helpers.py": (OLD_UPLOAD, NEW_UPLOAD),
    "_ipc.py": (OLD_UNIX, NEW_UNIX),
}


def main() -> int:
    if len(PACKAGES) != 1:
        print(f"[browser-upload] error: expected one browser_harness package in {HERMES_DIR}/.venv, found {len(PACKAGES)}", file=sys.stderr)
        return 1
    package = PACKAGES[0]
    patched: dict[Path, str] = {}
    for name, (old, new) in CHANGES.items():
        target = package / name
        if not target.is_file():
            print(f"[browser-upload] error: missing {target}", file=sys.stderr)
            return 1
        text = target.read_text(encoding="utf-8")
        if MARKER in text:
            continue
        if text.count(old) != 1:
            print(f"[browser-upload] error: the code to change was not found once in {target}", file=sys.stderr)
            return 1
        patched[target] = text.replace(old, new, 1)
    if not patched:
        print(f"[browser-upload] already applied ({package})")
        return 0
    for target, text in patched.items():
        # uv links the files of the package from its cache, so write a new file and leave the cache as it is.
        temporary = target.with_name(target.name + ".joshu")
        temporary.write_text(text, encoding="utf-8")
        temporary.chmod(target.stat().st_mode & 0o777)
        temporary.replace(target)
        print(f"[browser-upload] patched {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
