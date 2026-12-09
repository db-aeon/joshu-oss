"""Joshu safety rails as public Hermes hooks (change hermes-v0234-upgrade).

Before Hermes v0.23 these were patches of the Hermes source. The hooks keep the same rules:
- pre_tool_call: the terminal secrets guard and the terminal mail guard (terminal_guard.py),
  for the tools terminal and execute_code (spec companion-runtime-guard);
- pre_tool_call and transform_tool_result: the browser guards of the shared browser and of the
  worker browsers (browser_guard.py, spec shared-browser);
- the browser provider ``joshu`` and on_session_end: Hermes gets the browser of each session
  from Joshu, and Joshu learns that a run ended (browser_provider.py, change worker-browsers);
- transform_llm_output: the DSML scrub of the final reply (dsml.py). The Joshu API scrubs the
  jChat and SMS streams itself (src/hermesStreamContentScrubber.ts).
"""

from . import browser_guard, browser_provider, dsml, terminal_guard


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", terminal_guard.pre_tool_call)
    ctx.register_hook("pre_tool_call", browser_guard.pre_tool_call)
    ctx.register_hook("transform_tool_result", browser_guard.transform_tool_result)
    ctx.register_hook("transform_llm_output", dsml.transform_llm_output)
    ctx.register_hook("on_session_end", browser_guard.on_session_end)
    ctx.register_browser_provider(browser_provider.JoshuBrowserProvider())


__all__ = ["register"]
