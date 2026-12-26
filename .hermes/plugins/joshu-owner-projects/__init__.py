"""Plugin joshu-owner-projects of change owner-projects.

Joshu enables it on every box (src/hermesApi.ts). It never writes to stdout: a blocked write to stdout stops every turn of the gateway (.hermes/plugins/README.md).
"""

from . import block_guard, cron_guard, hooks, platforms


def register(ctx) -> None:
    platforms.register(ctx)
    ctx.register_hook("pre_llm_call", hooks.pre_llm_call)
    ctx.register_hook("pre_gateway_dispatch", hooks.pre_gateway_dispatch)
    ctx.register_hook("pre_tool_call", cron_guard.pre_tool_call)
    ctx.register_hook("pre_tool_call", block_guard.pre_tool_call)


__all__ = ["register"]
