"""Tool schemas for owner mobile browser handoff."""

BROWSER_HANDOFF_REQUEST_SCHEMA = {
    "name": "browser_handoff_request",
    "description": (
        "Hand the shared browser tab to the owner on mobile for live HITL — payment, login, 2FA, "
        "irreversible confirms, or any sensitive owner-only browser step. Snapshots current page URL/title, "
        "returns a signed handoff URL for email/chat. Agent navigate/click/type is blocked until the owner "
        "taps I'm done or the handoff expires. Call after staging the page the owner should see."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "instructions": {
                "type": "string",
                "description": (
                    "Concise owner brief: site, what to verify, what action to take, policy caps "
                    "(price, dates, cancellation, refund amount, etc.)."
                ),
            },
            "kanban_task_id": {
                "type": "string",
                "description": "Optional Kanban task id. A Kanban worker can leave it out, because the plugin then sends HERMES_KANBAN_TASK.",
            },
        },
        "required": ["instructions"],
    },
}

BROWSER_HANDOFF_STATUS_SCHEMA = {
    "name": "browser_handoff_status",
    "description": (
        "Poll owner mobile browser handoff status (pending, completed, expired, cancelled). "
        "After completed, check the page with browser_exec (page_info()) to verify the outcome before kanban_complete."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "handoff_id": {
                "type": "string",
                "description": "Handoff id returned by browser_handoff_request.",
            },
        },
        "required": ["handoff_id"],
    },
}

BROWSER_HANDOFF_COMPLETE_SCHEMA = {
    "name": "browser_handoff_complete",
    "description": (
        "Mark a browser handoff done for the owner, when the owner wrote to you (SMS, jChat, voice, "
        "Slack, Telegram) after you made the handoff and said that they finished the step. The owner "
        "then does not need to tap I'm done on the handoff page. Unlocks the browser. Joshu refuses "
        "the call when no message of the owner came after the handoff: only the owner ends a handoff. "
        "If the handoff shows the wrong page, call browser_handoff_cancel instead."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "handoff_id": {
                "type": "string",
                "description": (
                    "Handoff id from browser_handoff_request. Omit when only one handoff is pending "
                    "and the owner just confirmed completion."
                ),
            },
            "owner_message": {
                "type": "string",
                "description": (
                    "Optional verbatim owner text (e.g. I'm done with RapidAPI). Used to complete "
                    "the pending handoff when handoff_id is omitted."
                ),
            },
        },
        "required": [],
    },
}

BROWSER_HANDOFF_CANCEL_SCHEMA = {
    "name": "browser_handoff_cancel",
    "description": (
        "Cancel a pending browser handoff that the owner should not finish: it shows the wrong page, "
        "or the owner no longer wants the step. The handoff link stops working and the browser unlocks. "
        "A cancelled handoff is not done: do not tell the owner that the step happened. To try again, "
        "stage the page with browser_exec and call browser_handoff_request. If the owner already has the "
        "old link, say in your next message that the new link replaces it."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "handoff_id": {
                "type": "string",
                "description": "Handoff id returned by browser_handoff_request.",
            },
        },
        "required": ["handoff_id"],
    },
}
