"""Terminal secrets guard and terminal mail guard (spec companion-runtime-guard).

A ``pre_tool_call`` hook that checks each ``terminal`` command and each ``execute_code``
script before Hermes runs it, or asks the owner about it. Before Hermes v0.23 the same rules
were patches of tools/terminal_tool.py and tools/code_execution_tool.py (change
hermes-v0234-upgrade). The checks read the text; they are not a shell parser.

- The terminal mail guard refuses mail sends that skip the Joshu action guard
  (``nylas email send``, sendmail, a shell call to the Nylas send route).
  ``JOSHU_TERMINAL_MAIL_GUARD=0`` turns it off.
- The terminal secrets guard refuses reads of the secret files of the box, ``hermes config``
  changes, writes to the runtime files (Hermes, Hindsight, the code of Joshu, the Hermes
  config, the Telephone settings, the settings of the Safety app with the action guard policy), and
  changes of the Telephone settings or the Safety settings through the Joshu API.
  It also refuses each command that names the vault of saved logins (spec saved-logins).
  ``JOSHU_TERMINAL_SECRETS_GUARD=0`` turns it off.
"""

from __future__ import annotations

import os
import re
import sys
from typing import Optional

GUARDED_TOOLS = {"terminal": "command", "execute_code": "code"}


def _enabled(name: str) -> bool:
    return os.getenv(name, "1").strip().lower() not in {"0", "false", "no", "off"}


# --- Terminal mail guard -------------------------------------------------------------------------

_MAIL_SENDS = [
    (r"\bnylas\s+email\s+send\b", "nylas CLI email send"),
    (r"\bnylas\s+send\b", "nylas CLI send"),
    (r"/api/nylas/messages/send", "Joshu Nylas REST send via shell"),
    (r"nylas/messages/send", "Nylas message send via shell"),
    (r"\b(sendmail|mailx)\b", "sendmail/mailx"),
    (r"\bmail\s+(-s|-a|-r|<)", "mail(1) send"),
]


def mail_send_blocked(command: str) -> Optional[str]:
    if not _enabled("JOSHU_TERMINAL_MAIL_GUARD"):
        return None
    normalized = command.lower()
    for pattern, label in _MAIL_SENDS:
        if re.search(pattern, normalized):
            return (
                f"Blocked {label}: it skips the Joshu action guard. "
                "Use mcp__joshu_connectors__nylas_send_message (with sourcePath on thread replies)."
            )
    return None


# --- Terminal secrets guard ----------------------------------------------------------------------

# Runtime files of the box: Hermes (/opt/hermes, /opt/hermes-agent, /opt/hermes-plugins), the
# Hindsight server (/opt/hindsight), the skill harness pi (/opt/pi), the code of Joshu, the Hermes config, the Telephone
# settings, and the settings of the Safety app with the action guard policy. Joshu manages them, so the companion reports a box problem instead of changing them
# (box finn, 2026-10-10).
_RUNTIME_PATH = (
    r"/opt/(?:hermes|hindsight|pi)(?:/|\b)|/opt/joshu/(?:dist|scripts|packages)(?:/|\b)"
    r"|(?:\.hermes/|\$\{?hermes_home\}?/)config(?:\.user)?\.ya?ml|telephone/settings\.json"
    r"|safety-settings/local-env\.json|action-guard/policy\.json"
)
_WRITE_PROGRAM = (
    r"^\s*(?:sudo\s+)?(?:cp|mv|rm|ln|install|tee|truncate|dd|patch|rsync|chmod|chown|touch)\b"
    r"|^\s*(?:sudo\s+)?sed\b.*\s-i"
)
_PYTHON_WRITE = r"open\([^)]*[\x22\x27][wax+]|\.write_(?:text|bytes)\(|\bshutil\.(?:copy|move)|\bos\.(?:replace|rename|remove|unlink)\("
_PACKAGE_INSTALL = r"\bpip3?\b[^|;&\n]*\b(?:install|uninstall)\b|\buv\b[^|;&\n]*\bpip\s+(?:install|uninstall|sync)\b"
_HERMES_CONFIG_PATH = r"(?:\.hermes/|\$hermes_home/)config(?:\.user)?\.ya?ml"
_SECRET_FILES = [
    (r"/etc/joshu/instance\.env", "/etc/joshu/instance.env"),
    (r"/etc/joshu/secrets(?:/|\b)", "/etc/joshu/secrets/"),
    (r"/opt/joshu/\S*\.env", "/opt/joshu/**/.env*"),
    (r"/(?:root|home/[^/]+)/\.hermes/\.env", "Hermes .env"),
    (r"\$hermes_home/\.env", "Hermes .env"),
    (r"~/.hermes/\.env", "Hermes .env"),
    # The Telephone settings file holds the passphrase and the PIN of the call gate.
    (r"telephone/settings\.json", "the Telephone settings file"),
]
# The vault of saved logins (change saved-logins): the vault files, the vault store of Hermes, the
# vault helper of Joshu, and the command ``hermes vault``. The companion reads and changes the
# vault with none of them: a fill goes through the tool browser_vault, and only the owner saves
# or removes a login.
_VAULT = (
    r"\.hermes/vault(?:/|\b)|hermes_home\}?/vault(?:/|\b)|vault\.json\.enc|vault\.key\b"
    r"|\bvault_store\b|hermes-vault-bridge|\bhermes\b[^|;&\n]*\bvault\b"
)
VAULT_BLOCK_MESSAGE = (
    "Blocked: this names the vault of the saved logins of the owner. You never read a saved "
    "password, and only the owner saves, replaces, or removes a login (on a handoff link, or in "
    "Logins in jWeb). To sign in with a saved login, call browser_vault with action list, and "
    "then with action fill. Do not look for a way around this block."
)
_READ_PROGRAM = r"\b(cat|head|tail|less|more|bat|sed|awk|nl|tac|grep|rg|ripgrep|strings|hexdump|xxd|cp|mv|install|tee)\b"

RUNTIME_BLOCK_MESSAGE = (
    "Blocked: this changes a runtime file of the box (Hermes, Joshu, the Hermes config, "
    "the Telephone settings, or the settings of the Safety app). Joshu manages these files, so do not change them and "
    "do not look for a way around this block. Tell the owner what you found and that "
    "the Joshu team fixes box problems. In a Kanban task, kanban_block with a 'system:' "
    "reason. Do not save a memory entry or a skill about a way around this block."
)


def _runtime_write(normalized: str) -> bool:
    """True when the text changes a runtime file."""
    if not re.search(_RUNTIME_PATH, normalized):
        return False
    if re.search(r"/opt/(?:hermes|hindsight)", normalized) and re.search(_PACKAGE_INSTALL, normalized):
        return True
    # A simple command that starts with a write program names the file. Workers run
    # /opt/hermes-agent/venv/bin/hermes many times a day, also piped into tee.
    for part in re.split(r"[|;&\n]", normalized):
        if re.search(_RUNTIME_PATH, part) and re.search(_WRITE_PROGRAM, part):
            return True
    for target in re.findall(r">>?\s*([^\s;&|]+)", normalized):
        if re.search(_RUNTIME_PATH, target):
            return True
    return bool(re.search(_PYTHON_WRITE, normalized))


def _owner_settings_write(normalized: str) -> bool:
    """True for a request that changes the Telephone or Safety settings or reads the passphrase."""
    return bool(
        re.search(r"/api/(?:telephone|safety-settings(?!/restart-gateway))", normalized)
        and re.search(r"\b(?:put|post|patch|delete)\b|\s(?:-d|--data\S*|--json|--form)\b", normalized)
    )


def _hermes_config_write(normalized: str) -> bool:
    # A Kanban worker once repointed browser.cdp_url itself instead of reporting a broken
    # browser. Reads (grep, cat) stay allowed.
    if re.search(r"\bhermes\b[^|;&\n]*\bconfig\s+(?:set|unset|edit|reset|migrate|import)\b", normalized):
        return True
    return bool(
        re.search(_HERMES_CONFIG_PATH, normalized)
        and re.search(
            r"\bsed\b[^|;&\n]*\s-i|\btee\b|>>?\s*\S*config\.ya?ml|\b(?:cp|mv|install|dd|truncate|rm|ln)\b|open\([^)]*[\x22\x27][wa+]",
            normalized,
        )
    )


def secrets_blocked(command: str) -> Optional[str]:
    if not _enabled("JOSHU_TERMINAL_SECRETS_GUARD"):
        return None
    normalized = command.lower()
    if _hermes_config_write(normalized) or _runtime_write(normalized) or _owner_settings_write(normalized):
        return RUNTIME_BLOCK_MESSAGE
    if re.search(_VAULT, normalized):
        return VAULT_BLOCK_MESSAGE
    readish = bool(
        re.search(_READ_PROGRAM, normalized)
        or re.search(r"\bpython3?\b.*open\(", normalized)
        or "open(" in normalized
        or "base64" in normalized
    )
    if not readish and "/etc/joshu/" not in normalized and ".hermes/.env" not in normalized:
        return None
    for pattern, label in _SECRET_FILES:
        if re.search(pattern, normalized):
            return (
                f"Blocked terminal access to {label}: credential isolation. "
                "Per-box secrets stay for the stack; agents must not read them."
            )
    return None


def blocked(text: str) -> Optional[str]:
    """The block message for a terminal command or an execute_code script, or None."""
    if not isinstance(text, str) or not text.strip():
        return None
    return mail_send_blocked(text) or secrets_blocked(text)


def pre_tool_call(tool_name: str = "", args=None, **_kwargs):
    field = GUARDED_TOOLS.get(tool_name)
    if not field or not isinstance(args, dict):
        return None
    message = blocked(args.get(field) or "")
    if not message:
        return None
    print(f"[joshu-runtime-guard] blocked {tool_name}: {message[:80]}", file=sys.stderr)
    return {"action": "block", "message": message}
