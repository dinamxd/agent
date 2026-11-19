/**
 * agent-config: backends that need sign-in (state `awaiting_oauth`).
 *
 * - `tools/call` of such a backend's tool fails with an actionable error that names the server and the
 *   gateway sign-in link (`<origin>/oauth/authorize/<server>`) instead of "Error calling tool".
 * - Tools last seen while the backend was healthy stay in `tools/list`, so clients keep the server visible.
 *   The memory is per process; after a gateway restart a backend that cannot sign in has no remembered tools.
 */
import { MCP_URI_SEPARATOR } from '@src/constants.js';
import { FilteringService } from '@src/core/filtering/filteringService.js';
import { LoadingState } from '@src/core/loading/loadingStateTracker.js';
import { McpLoadingManager } from '@src/core/loading/mcpLoadingManager.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { ClientStatus, type InboundConnectionConfig, type OutboundConnections } from '@src/core/types/index.js';
import { MCPError } from '@src/utils/core/errorTypes.js';

/** Same code as the `1mcp run` status error (`server_awaiting_oauth`), so clients can treat both alike. */
export const AWAITING_OAUTH_ERROR_CODE = -32010;

const remembered = new Map<string, Array<{ name: string }>>();

export function isAwaitingOAuth(server: string): boolean {
  try {
    return McpLoadingManager.current.getStateTracker().getServerState(server)?.state === LoadingState.AwaitingOAuth;
  } catch {
    return false;
  }
}

function gatewayOrigin(): string {
  try {
    return AgentConfigManager.getInstance().getUrl().replace(/\/+$/, '');
  } catch {
    return 'http://127.0.0.1:3050';
  }
}

export function authorizationRequiredError(server: string): MCPError {
  const authorizationUrl = `${gatewayOrigin()}/oauth/authorize/${encodeURIComponent(server)}`;
  return new MCPError(
    `server_awaiting_oauth: authorization required: server '${server}' needs sign-in. ` +
      `Open ${authorizationUrl} in a browser, then retry. Recovery: open ${authorizationUrl}`,
    AWAITING_OAUTH_ERROR_CODE,
    {
      code: 'server_awaiting_oauth',
      recoveryCommand: `open ${authorizationUrl}`,
      details: { server, status: 'awaiting_oauth', authorizationUrl },
    },
  );
}

/**
 * Returns the error for a tool name owned by an awaiting-sign-in server, else undefined.
 * `servers` are the configured/visible server names (the name prefix is `<server>_1mcp_`).
 */
export function unauthorizedToolError(toolName: string, servers: Iterable<string>): MCPError | undefined {
  for (const server of servers)
    if (toolName.startsWith(`${server}${MCP_URI_SEPARATOR}`) && isAwaitingOAuth(server))
      return authorizationRequiredError(server);
  return undefined;
}

/** Remember healthy servers' tools; append remembered tools of servers that are awaiting sign-in. */
export function withRememberedTools<T extends { name: string }>(
  tools: readonly T[],
  servers: Iterable<string>,
  isLastPage: boolean,
): T[] {
  const result = [...tools];
  for (const server of new Set(servers)) {
    const prefix = `${server}${MCP_URI_SEPARATOR}`;
    const own = tools.filter((tool) => tool.name.startsWith(prefix));
    if (!isAwaitingOAuth(server)) {
      if (own.length) remembered.set(server, own);
      continue;
    }
    const known = remembered.get(server);
    if (isLastPage && !own.length && known) result.push(...(known as T[]));
  }
  return result;
}

/**
 * Names of the servers this client may see by tag/preset filters, counting servers that await sign-in
 * (the regular filter keeps connected servers only, and an unauthorized server is no longer connected).
 */
export function visibleServerNames(outbound: OutboundConnections, inbound: InboundConnectionConfig): string[] {
  const asConnected: OutboundConnections = new Map(
    Array.from(outbound, ([key, connection]) => [
      key,
      connection.status === ClientStatus.AwaitingOAuth || isAwaitingOAuth(connection.name)
        ? { ...connection, status: ClientStatus.Connected }
        : connection,
    ]),
  );
  return Array.from(FilteringService.getFilteredConnections(asConnected, inbound).values(), (c) => c.name);
}

/** Test hook. */
export function resetRememberedTools(): void {
  remembered.clear();
}
