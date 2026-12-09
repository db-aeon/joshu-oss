"""Tool `media_make` of plugin joshu-media (change media-studio-board, design decisions D8 and D9).

The tool posts one request to `POST /api/router/media` of the Joshu API on localhost. The Joshu API
buys the file through the content router, saves it, and, with a whiteboard, adds the media card in
the same call. The answer of the tool has paths, ids, and links, and never file data. This module
writes nothing to stdout.
"""

from __future__ import annotations

import json
from typing import Any, Dict

from .providers import _error_text, _post_media

TOOLSET = "joshu-media"
# The Joshu API waits for the content router. Each limit is one minute longer than the limit of the route.
TIMEOUT_SECONDS = {"image": 4 * 60, "audio": 6 * 60, "video": 11 * 60}

MEDIA_MAKE_SCHEMA = {
    "name": "media_make",
    "description": (
        "Make one picture, one video, or one audio file (a voiceover or a piece of music) through "
        "the content router (Data Bodega), and save it. One call makes one file, and the cost comes "
        "from the usage wallet of the owner. Without board, the file goes to the Desktop of the "
        "owner, and the answer has its path. With board, the file goes to the media folder of that "
        "whiteboard and gets its media card in the same call, and the answer also has the id of the "
        "media card and the whiteboard link. The tool waits until the file is done: seconds for a picture, up "
        "to 5 minutes for audio, up to 10 minutes for a video. The answer never has file data. "
        "Follow skill joshu-media-requests."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "kind": {
                "type": "string",
                "enum": ["image", "video", "audio"],
                "description": "image for a picture, video for a clip, audio for a voiceover or a piece of music.",
            },
            "prompt": {
                "type": "string",
                "description": (
                    "The request text: what the file shows, or the words that the voice says. It goes to the "
                    "provider as input 'prompt' when the provider endpoint has that input. When the catalog "
                    "lists another name for the text, for example 'text' for a voice, also pass it in options."
                ),
            },
            "endpoint": {
                "type": "string",
                "description": (
                    "The id of the provider endpoint from the route cache or the catalog, for example "
                    "'minimax.voice-gen.speech-2-8-turbo'. Required for audio and for a request with "
                    "inputs. Leave out for a picture or a video to let the content router pick."
                ),
            },
            "options": {
                "type": "object",
                "description": (
                    "The inputs of the provider endpoint, with the names that the catalog lists, for example "
                    "{\"aspect_ratio\": \"16:9\", \"duration\": 5}. Pass each input that the catalog marks as required."
                ),
            },
            "board": {
                "type": "string",
                "description": "The path of the whiteboard that gets the file, for example 'Planning/Spring campaign.excalidraw'.",
            },
            "description": {
                "type": "string",
                "description": (
                    "A short text that tells what the file shows or says, for example 'Blue bottle on a "
                    "rock next to a lake'. Required with board. The owner reads it on the media card."
                ),
            },
            "scene": {
                "type": "integer",
                "description": "The number of the storyboard row that the file belongs to. Needs board.",
            },
            "role": {
                "type": "string",
                "enum": ["reference"],
                "description": "reference for a reference picture of a video ad. Needs board and kind image.",
            },
            "inputs": {
                "type": "object",
                "description": (
                    "Reference pictures for the purchase: the name of an input of the provider endpoint, "
                    "and the id of a media card of the same whiteboard, or a list of ids, for example "
                    "{\"image_url\": \"obj-0002\"}. Only media cards of kind picture, at most four, "
                    "and never a file path or a link. Needs board and an endpoint of capability "
                    "image.from_image or video.from_image."
                ),
            },
        },
        "required": ["kind", "prompt"],
    },
}

_REQUEST_FIELDS = ("endpoint", "options", "board", "description", "scene", "role", "inputs")
_ANSWER_FIELDS = (
    ("id", "id"),
    ("path", "path"),
    ("file", "file"),
    ("board", "board"),
    ("link", "whiteboard_link"),
    ("cardLink", "media_card_link"),
    ("desktopPath", "desktop_path"),
    ("endpoint", "endpoint"),
    ("costUsd", "cost_usd"),
)


def media_make(args: Dict[str, Any], **kwargs: Any) -> str:
    kind = str(args.get("kind") or "").strip()
    if kind not in TIMEOUT_SECONDS:
        return json.dumps({"ok": False, "error": "kind must be image, video, or audio"})
    body: Dict[str, Any] = {"kind": kind, "prompt": str(args.get("prompt") or "")}
    for name in _REQUEST_FIELDS:
        value = args.get(name)
        if value not in (None, "", {}, []):
            body[name] = value
    status, data = _post_media(body, TIMEOUT_SECONDS[kind])
    if status >= 400 or not data.get("ok"):
        error, error_type = _error_text(status, data)
        return json.dumps({"ok": False, "error": error, "error_type": error_type})
    answer: Dict[str, Any] = {"ok": True, "kind": kind}
    for source, target in _ANSWER_FIELDS:
        if data.get(source) is not None:
            answer[target] = data[source]
    return json.dumps(answer)


def register_tools(ctx) -> None:
    ctx.register_tool(name="media_make", toolset=TOOLSET, schema=MEDIA_MAKE_SCHEMA, handler=media_make, emoji="🎬")
