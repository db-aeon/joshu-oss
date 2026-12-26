"""Schemas of the public app tools. The rules for the code of a public app are in skill public-apps."""

_NAME = {
    "type": "string",
    "description": "The name of the public app, for example 'shipping-calculator'.",
}


def _schema(name: str, description: str, properties: dict, required: list[str]) -> dict:
    return {
        "name": name,
        "description": description,
        "parameters": {"type": "object", "properties": properties, "required": required},
    }


PUBLIC_APP_CREATE_SCHEMA = _schema(
    "public_app_create",
    (
        "Make a public app: a web app with a public address of its own that people outside the box "
        "can open after the owner puts it online. The box makes the folder and the address and "
        "returns them with the rules for the code. The new public app is in preview: nobody but the "
        "owner can open it. Read skill public-apps first."
    ),
    {
        "name": {
            "type": "string",
            "description": (
                "A short name for the address: 3 to 30 characters, lowercase letters, digits, and "
                "single hyphens, starting with a letter. For example 'shipping-calculator'. The name "
                "cannot change later."
            ),
        },
        "title": {
            "type": "string",
            "description": (
                "The name that the owner sees, for example 'Shipping calculator' (at most 60 "
                "characters). Without it, the box makes one from the name. It can change later."
            ),
        },
    },
    ["name"],
)

PUBLIC_APP_RENAME_SCHEMA = _schema(
    "public_app_rename",
    (
        "Change the name of a public app that the owner sees. The address stays the same, so the "
        "links that the owner sent still work. Use it only when the owner asked for another name."
    ),
    {"name": _NAME, "title": {"type": "string", "description": "The new name for the owner, at most 60 characters."}},
    ["name", "title"],
)

PUBLIC_APP_RESTART_SCHEMA = _schema(
    "public_app_restart",
    (
        "Start a public app again after a change of its files or of its secrets file, and wait until "
        "it answers on its port (at most 30 seconds). Returns answers=true, or answers=false with "
        "the last lines of the output of the start command. Also starts a public app that the box "
        "marked as failing."
    ),
    {"name": _NAME},
    ["name"],
)

PUBLIC_APP_PREVIEW_LINK_SCHEMA = _schema(
    "public_app_preview_link",
    (
        "Make a preview link for a public app that is not online. Only a person with the link can "
        "open the public app, for 1 day. Send the link to the owner so that the owner can look at "
        "the app before it goes online. Returns answers=false with the output when the app does not "
        "answer yet: fix it before you send the link."
    ),
    {"name": _NAME},
    ["name"],
)

PUBLIC_APP_PUBLISH_SCHEMA = _schema(
    "public_app_publish",
    (
        "Ask the owner to put a public app online, or to change who gets in. Only the owner can do it: the owner gets a card in "
        "jChat or a text message and answers there, and this tool waits for the answer (at most 5 "
        "minutes). Ask the owner first who gets in, and pass the answer as access. Do not guess it. "
        "Returns online=true with the address, and with the app passcode when the box made one. The "
        "box shows the passcode this one time: send the owner the address and the passcode in one "
        "message. Returns online=false with the reason when the owner said no or did not answer. "
        "Call it again with the same arguments to keep waiting for the same request."
    ),
    {
        "name": _NAME,
        "access": {
            "type": "string",
            "enum": ["anyone", "passcode"],
            "description": (
                "Who gets in, as the owner said: 'anyone' for anyone with the address, 'passcode' "
                "for only people with the app passcode."
            ),
        },
    },
    ["name", "access"],
)

PUBLIC_APP_STATUS_SCHEMA = _schema(
    "public_app_status",
    (
        "Read the public apps of the box: the address, the state (preview, online, offline), who "
        "gets in, whether the app runs and answers, the visitors of today, the last stop, and the "
        "folders. With a name, returns one public app. Without a name, returns all of them."
    ),
    {"name": {"type": "string", "description": "The name of one public app. Leave out to list all."}},
    [],
)

PUBLIC_APP_OFFLINE_SCHEMA = _schema(
    "public_app_offline",
    (
        "Take a public app offline. A visitor then gets the page 'This app is not available'. The "
        "files, the data, and the address stay. Needs no question to the owner."
    ),
    {"name": _NAME},
    ["name"],
)

PUBLIC_APP_DELETE_SCHEMA = _schema(
    "public_app_delete",
    (
        "Delete a public app. The address stops at once, and the box keeps the folder for 7 days "
        "before it removes the files and the data. Use it only when the owner asked to delete the "
        "app. To stop an app for a time, use public_app_offline."
    ),
    {"name": _NAME},
    ["name"],
)
