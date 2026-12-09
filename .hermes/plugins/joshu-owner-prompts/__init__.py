"""Plugin joshu-owner-prompts of change owner-prompt-store.

Registers the approval transport `joshu` and its hooks. Joshu selects the transport and enables the
plugin in the Hermes config sync (src/hermesApi.ts). The plugin runs in the gateway process: an
approval transport and `ctx.post_message` need the live gateway. It never writes to stdout: a
blocked write to stdout stops every turn of the gateway (.hermes/plugins/README.md).
"""

from . import prompts


def register(ctx) -> None:
    prompts.bind_context(ctx)
    ctx.register_approval_transport(prompts.TRANSPORT_NAME, prompts.present)
    ctx.register_hook("pre_approval_request", prompts.pre_approval_request)
    ctx.register_hook("post_approval_response", prompts.post_approval_response)
    ctx.register_hook("pre_gateway_dispatch", prompts.pre_gateway_dispatch)


__all__ = ["register"]
