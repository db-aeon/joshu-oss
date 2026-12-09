# @joshu/hermes-gateway-client

This package is a client of the Hermes gateway socket (`/api/ws`, protocol `hermes-gateway-v1`). The jChat relay uses it to talk to the Hermes gateway of the box, and jChat uses its types.

The files in `src/` are copied without changes from the Hermes repository, folder `apps/shared/src`, at commit `8fc0374447313e276f6b9a2764bfc750190c966a` (Hermes v0.23.4). Only `src/index.ts` is Joshu code. Hermes is MIT-licensed by Nous Research, and `LICENSE` is the Hermes license.

Copied files:

- `gateway-contract.generated.ts`: the types generated from the gateway contract (`gateway-contract.openrpc.json`).
- `gateway-events.ts`, `gateway-types.ts`, `billing-types.ts`, `skin.ts`: event and client types.
- `gateway-canonical.ts`, `gateway-text.ts`, `session-http-mutations.ts`: the `hermes-gateway-v1` request and result translation.
- `json-rpc-channel.ts`, `json-rpc-gateway.ts`, `reconnect-backoff.ts`, `circular-buffer.ts`: the JSON-RPC channel, with heartbeats and reconnect.
- `node/gateway-client.ts`: the Node client (ticketed dial, reconnect, typed requests and events).

When the Hermes pin of the box changes, copy the same files from the new commit, change the commit in this README, and run the relay tests against event fixtures recorded on the new Hermes.

Imports:

- `@joshu/hermes-gateway-client`: browser-safe exports (events, the JSON-RPC channel, the canonical helpers).
- `@joshu/hermes-gateway-client/types`: the wider client types.
- `@joshu/hermes-gateway-client/node`: the Node client, for the server.
