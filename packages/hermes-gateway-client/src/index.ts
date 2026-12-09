// Browser-safe exports of the Hermes gateway client. The Node client is "@joshu/hermes-gateway-client/node",
// and the wider client types are "@joshu/hermes-gateway-client/types".
export * from './gateway-events.js'
export * from './gateway-canonical.js'
export * from './gateway-text.js'
export * from './json-rpc-channel.js'
export { JsonRpcGatewayClient } from './json-rpc-gateway.js'
export type { ConnectionState } from './json-rpc-gateway.js'
