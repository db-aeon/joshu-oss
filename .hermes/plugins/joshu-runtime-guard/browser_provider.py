"""Browser provider ``joshu`` of Hermes (spec shared-browser, change worker-browsers).

On Browser Use Cloud, the Hermes config of a box sets ``browser.cloud_provider: joshu``. Hermes
then asks this provider for the CDP address of each browser session. The Joshu server owns the
browsers: the ``pre_tool_call`` hook of browser_guard.py makes the browser of a call ready, and
this provider reads its address, which is a CDP relay on localhost.

- A session with a name (key ``bu-named-<name>``) gets the worker browser of that name.
- Each other session gets the shared browser.

When no address is ready, the provider returns an address that no process listens on, so the
call fails. The provider never raises an error, because Hermes starts a browser inside the stack
container when a provider raises.
"""

from __future__ import annotations

from . import browser_guard

try:
    from agent.browser_provider import BrowserProvider
except Exception:  # pragma: no cover - the tests run without Hermes
    BrowserProvider = object  # type: ignore[assignment,misc]

PROVIDER_NAME = "joshu"


class JoshuBrowserProvider(BrowserProvider):  # type: ignore[misc,valid-type]
    @property
    def name(self) -> str:
        return PROVIDER_NAME

    @property
    def display_name(self) -> str:
        return "Joshu"

    def is_available(self) -> bool:
        return True

    def create_session(self, task_id: str) -> dict:
        return browser_guard.provider_session(task_id)

    def close_session(self, session_id: str) -> bool:
        try:
            return browser_guard.provider_close(session_id)
        except Exception:
            return False

    def emergency_cleanup(self, session_id: str) -> None:
        try:
            browser_guard.provider_close(session_id, timeout=3)
        except Exception:
            pass
