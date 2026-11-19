import { randomUUID } from 'node:crypto';

import {
  admitBackendPreparationTool,
  revalidatePreparationAuthentication,
} from '@src/application/backendPreparationAdmission.js';
import { getConfiguredServerTargets } from '@src/config/configuredServerTargets.js';
import { MCP_URI_SEPARATOR } from '@src/constants.js';
import { attachCatalogCursorOwner } from '@src/core/capabilities/capabilityCatalog.js';
import { InternalCapabilitiesProvider } from '@src/core/capabilities/internalCapabilitiesProvider.js';
import { LazyLoadingOrchestrator } from '@src/core/capabilities/lazyLoadingOrchestrator.js';
import {
  acquireRuntimeCapabilityCatalog,
  type PreparedToolCall,
} from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { ToolRegistry } from '@src/core/capabilities/toolRegistry.js';
import { requestLegacyAdapter } from '@src/core/client/legacyAdapterRequest.js';
import { executeWithPostAuthOAuthRecovery } from '@src/core/client/postAuthOAuthRecovery.js';
import {
  getRequestSession,
  resolveCapabilityVisibility,
  resolveLazyCapabilityVisibility,
} from '@src/core/protocol/requestHandlerUtils.js';
import { getDisabledSourceToolError } from '@src/core/server/disabledTools.js';
import { ServerManager } from '@src/core/server/serverManager.js';
import { InboundConnection } from '@src/core/types/index.js';
import { SchemaBoundaryError } from '@src/core/validation/schemaBoundary.js';
import { schemaInputErrorResult } from '@src/core/validation/toolSchemaBoundary.js';
import { getProjectBinding } from '@src/domains/project-selection/projectBindingScope.js';
import { projectSelectionDiagnostic } from '@src/domains/project-selection/projectPolicy.js';
import { withSelectedNativeInputResponses } from '@src/gateway/interactions/nativeInputResponses.js';
import { writeLocalDiagnostic } from '@src/logger/localDiagnostics.js';
import { ownData } from '@src/observability/privacy/fields.js';
import { ErrorCode, RESPONSE_JSON_VALUE_LIMITS, toJsonValue } from '@src/sdk/contracts/index.js';
import type { CallToolResult, Tool } from '@src/sdk/contracts/index.js';
import { type LegacyOutboundConnections } from '@src/sdk/legacy/client/runtime/legacyOutboundConnection.js';
import { revalidateLegacyRequestAuthInfo } from '@src/sdk/legacy/server/auth/requestAuthRevalidation.js';
import { getLegacyInboundServer } from '@src/sdk/legacy/server/runtime/legacyInboundConnection.js';
import {
  canonicalBridgeToolRegistrar,
  projectCanonicalToolResult,
  projectLegacyTool,
  projectLegacyToolResult,
  projectLegacyTools,
} from '@src/sdk/legacy/shared/schemaProjection.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@src/sdk/legacy/types.js';
import { withErrorHandling } from '@src/utils/core/errorHandling.js';
import { MCPError } from '@src/utils/core/errorTypes.js';
import { scopesToTags } from '@src/utils/validation/scopeValidation.js';

import { withPrivateInteractionConnection } from './privateInteractionConnection.js';
import { withInboundProjectAdmission } from './projectAdmission.js';
import { withProviderRequestProgress } from './requestProviderProgress.js';
import { bindOwnedCatalogConnections, bindOwnedNotificationAuthorization } from './resourceSubscriptions.js';
import { waitForStartingBackends } from './toolsListReadiness.js';
import { unauthorizedToolError, visibleServerNames, withRememberedTools } from './unauthorizedBackend.js';

interface AcquireOptions {
  upstream?: boolean;
  only?: string;
}

export function registerToolHandlers(
  outboundConns: LegacyOutboundConnections,
  inboundConn: InboundConnection,
  lazyLoadingOrchestrator?: LazyLoadingOrchestrator,
): void {
  const admit = <T, Args extends readonly unknown[]>(work: (...args: Args) => Promise<T>) =>
    withInboundProjectAdmission(inboundConn, work);
  const sessionId = getRequestSession(inboundConn);
  const lazy = lazyLoadingOrchestrator?.isEnabled() ?? false;
  const acquire = async (cursor?: string, signal?: AbortSignal, { upstream = true, only }: AcquireOptions = {}) => {
    const resolved = lazy
      ? resolveLazyCapabilityVisibility(outboundConns, inboundConn, getRequestSession(inboundConn))
      : resolveCapabilityVisibility(outboundConns, inboundConn, getRequestSession(inboundConn), 'tools');
    // Lazy discovery lists only gateway tools, so it must not wait on upstream enumeration.
    let visibility = upstream ? resolved : { ...resolved, serverCandidates: new Map<string, string>() };
    // agent-config: tools/call enumerates only the owning server; unknown owner keeps all servers
    if (only && upstream) {
      const narrowed = new Map(
        [...visibility.serverCandidates].filter(([key, server]) => server === only || key === only),
      );
      if (narrowed.size) visibility = { ...visibility, serverCandidates: narrowed };
    }
    attachCatalogCursorOwner(visibility, inboundConn.context);
    const provider = InternalCapabilitiesProvider.getInstance();
    await provider.initialize();
    const internalTools = provider.getAvailableTools();
    const metaTools =
      lazy && lazyLoadingOrchestrator
        ? (await lazyLoadingOrchestrator.getCapabilitiesForVisibility(visibility)).tools
        : [];
    const serverConfigs = getConfiguredServerTargets();
    const snapshot = await acquireRuntimeCapabilityCatalog(outboundConns, visibility, {
      serverConfigs,
      signal,
      internalTools: lazy
        ? internalTools.filter((tool) => !['tool_list', 'tool_schema', 'tool_invoke'].includes(tool.name))
        : internalTools,
      unprefixedTools: metaTools,
      continuation: cursor
        ? {
            kind: 'tools',
            cursor,
            enablePagination: inboundConn.enablePagination ?? false,
            internalOnly: lazy,
            filterSelection: { lazy },
          }
        : undefined,
    });
    return { snapshot, visibility: resolved, provider, serverConfigs };
  };
  const server = getLegacyInboundServer(inboundConn);
  // agent-config: the first tools/list of a session waits (bounded) for backends still starting
  let firstListPending = true;
  server.setRequestHandler(
    ListToolsRequestSchema,
    withErrorHandling(
      admit(async (request, extra) => {
        bindOwnedCatalogConnections(outboundConns, inboundConn, 'tools');
        if (extra?.authInfo)
          bindOwnedNotificationAuthorization(outboundConns, inboundConn, () =>
            revalidateLegacyRequestAuthInfo(extra.authInfo),
          );
        if (firstListPending && !request.params?.cursor) {
          firstListPending = false;
          if (!lazy) await waitForStartingBackends(extra?.signal);
        }
        const { snapshot } = await acquire(request.params?.cursor, extra?.signal, { upstream: !lazy });
        const result = await snapshot.list<Tool>('tools', {
          cursor: request.params?.cursor,
          enablePagination: inboundConn.enablePagination ?? false,
          filterSelection: { lazy },
          internalOnly: lazy,
          responseBudget: {
            limits: RESPONSE_JSON_VALUE_LIMITS,
            ...(inboundConn.canonicalSchemaProjection ? {} : { project: projectLegacyTool }),
          },
        });
        // agent-config: keep remembered tools of servers that await sign-in
        const listedTools = lazy
          ? result.items
          : withRememberedTools(
              result.items,
              visibleServerNames(outboundConns, inboundConn),
              result.nextCursor === undefined,
            );
        const listed = {
          tools: listedTools,
          ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
          ...(result._meta === undefined ? {} : { _meta: result._meta }),
        };
        return inboundConn.canonicalSchemaProjection
          ? listed
          : projectLegacyTools(
              toJsonValue(listed, RESPONSE_JSON_VALUE_LIMITS) as import('@src/sdk/contracts/index.js').JsonObject,
            );
      }),
      'Error listing tools',
    ),
  );
  const registerToolCall = inboundConn.canonicalSchemaProjection
    ? canonicalBridgeToolRegistrar(server)
    : server.setRequestHandler.bind(server);
  registerToolCall(
    CallToolRequestSchema,
    withErrorHandling(
      admit(async (request, extra) => {
        const startedAt = performance.now();
        const requested = { callId: randomUUID(), requestedTool: request.params.name };
        let diagnosticRoute: Record<string, unknown> = requested;
        let phase = 'capability_acquisition';
        const reportFailure = (error: unknown) => {
          const fields = () => {
            const code = ownData(error, 'code');
            const failureKind = ownData(error, 'kind') ?? ownData(ownData(error, 'data'), 'kind');
            let outcome = 'failed';
            if (extra?.signal?.aborted || failureKind === 'cancelled') outcome = 'cancelled';
            else if (
              code === ErrorCode.RequestTimeout ||
              code === 'schema_evaluation_timeout' ||
              failureKind === 'deadline-exceeded'
            )
              outcome = 'timeout';
            else if (typeof code === 'string' && code.startsWith('schema_')) outcome = 'validation_failed';
            return { ...diagnosticRoute, phase, outcome, error, durationMs: performance.now() - startedAt };
          };
          writeLocalDiagnostic('warn', 'tool.failed', fields);
          writeLocalDiagnostic('debug', 'tool.failure-details', fields);
        };
        writeLocalDiagnostic('info', 'tool.requested', requested);
        writeLocalDiagnostic('debug', 'tool.arguments', () => ({ ...requested, arguments: request.params.arguments }));
        try {
          const args = request.params.arguments;
          let preparation;
          try {
            const auth = extra?.authInfo;
            preparation = await admitBackendPreparationTool({
              serverManager: () => ServerManager.current,
              bindingId: getRequestSession(inboundConn),
              ownerSessionId: getProjectBinding()?.context?.sessionId ?? inboundConn.context?.sessionId,
              filterConfig: inboundConn,
              authentication: auth
                ? [auth.clientId, auth.token, [...auth.scopes].sort(), scopesToTags(auth.scopes).sort()]
                : undefined,
              revalidateAuth: () =>
                revalidatePreparationAuthentication(auth, () => revalidateLegacyRequestAuthInfo(auth)),
              request: request.params,
              signal: extra?.signal,
            });
          } catch (error) {
            if (error instanceof SchemaBoundaryError && error.code === 'schema_input_invalid')
              return schemaInputErrorResult();
            throw error;
          }
          if (preparation.kind === 'blocked') return preparation.result;
          if (preparation.kind === 'ready' && !(await preparation.revalidate()))
            throw new MCPError('Preparation authorization changed', ErrorCode.InvalidParams);
          const toolListContinuation =
            lazy &&
            request.params.name === 'tool_list' &&
            args &&
            typeof args === 'object' &&
            typeof args.cursor === 'string';
          const { snapshot, visibility, provider, serverConfigs } = await acquire(undefined, extra?.signal, {
            upstream: !toolListContinuation,
            // agent-config: `<server>_1mcp_<tool>` (non-lazy) -> only that server
            only:
              !lazy && request.params.name.includes(MCP_URI_SEPARATOR)
                ? request.params.name.slice(0, request.params.name.indexOf(MCP_URI_SEPARATOR))
                : undefined,
          });
          phase = 'routing';
          const resolved = snapshot.resolve('tools', request.params.name);
          if (!resolved) {
            const backend = Object.keys(serverConfigs).find((name) =>
              request.params.name.startsWith(`${name}${MCP_URI_SEPARATOR}`),
            );
            const selectionError = backend
              ? projectSelectionDiagnostic(serverConfigs[backend], visibility.projectContext, inboundConn)
              : undefined;
            if (selectionError) throw new MCPError(selectionError, ErrorCode.InvalidParams);
            const entry = snapshot.generation.resolve('tools', request.params.name);
            const error =
              entry && getDisabledSourceToolError(serverConfigs, entry.route.server, entry.route.upstreamIdentity);
            if (error) {
              writeLocalDiagnostic('warn', 'tool.rejected', () => ({
                ...diagnosticRoute,
                phase,
                outcome: 'disabled',
                durationMs: performance.now() - startedAt,
              }));
              return structuredToolResult({ error });
            }
            // agent-config: a server awaiting sign-in answers with a link instead of "Unknown tool"
            const unauthorized = unauthorizedToolError(request.params.name, Object.keys(serverConfigs));
            if (unauthorized) throw unauthorized;
            throw new Error(`Unknown tool: ${request.params.name}`);
          }
          diagnosticRoute = {
            ...requested,
            server: resolved.entry.route.server,
            tool: resolved.entry.route.upstreamIdentity,
            origin: resolved.entry.route.origin,
            routingScope: sessionId ? 'session' : 'default',
            timeoutMs: resolved.connection?.requestTimeoutMs,
          };
          writeLocalDiagnostic('info', 'tool.routed', diagnosticRoute);
          const adapter = resolved.connection?.adapter;
          phase = 'input_validation';
          let validateOutput: PreparedToolCall;
          try {
            validateOutput = await snapshot.prepareToolCall(
              request.params.name,
              request.params.arguments,
              extra?.signal,
            );
          } catch (error) {
            if (error instanceof SchemaBoundaryError && error.code === 'schema_input_invalid') {
              reportFailure(error);
              const route = resolved.entry.route;
              if (route.origin === 'internal' && route.connectionKey === '\0app.1mcp/meta-tools') {
                const detail = { type: 'validation', message: error.code };
                switch (route.upstreamIdentity) {
                  case 'tool_list':
                    return structuredToolResult({
                      tools: [],
                      totalCount: 0,
                      servers: [],
                      hasMore: false,
                      error: detail,
                    });
                  case 'tool_schema':
                    return structuredToolResult({ schema: {}, error: detail });
                  case 'tool_invoke':
                    return structuredToolResult({ result: {}, server: '', tool: '', error: detail });
                }
              }
              return { isError: true, content: [{ type: 'text' as const, text: error.code }] };
            }
            throw error;
          }
          const finish = async <T>(result: T) => {
            phase = 'output_validation';
            await validateOutput(result);
            phase = 'result_projection';
            const projected = (
              inboundConn.canonicalSchemaProjection ? projectCanonicalToolResult : projectLegacyToolResult
            )(result, resolved.entry.sourceObject.outputSchema as Record<string, unknown> | undefined) as T;
            writeLocalDiagnostic('info', 'tool.completed', () => ({
              ...diagnosticRoute,
              outcome: ownData(result, 'isError') === true ? 'upstream_error' : 'success',
              durationMs: performance.now() - startedAt,
            }));
            writeLocalDiagnostic('debug', 'tool.result', () => ({ ...diagnosticRoute, result }));
            return projected;
          };
          phase = 'routing_revalidation';
          if (extra?.signal?.aborted) throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
          if (preparation.kind === 'ready' && !(await preparation.revalidate()))
            throw new MCPError('Preparation authorization changed', ErrorCode.InvalidParams);
          const { route } = resolved.entry;
          validateOutput.assertCurrent();
          if (!snapshot.isCurrent() || extra?.signal?.aborted)
            throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
          if (route.origin === 'internal') {
            phase = 'internal';
            if (lazyLoadingOrchestrator && route.connectionKey === '\0app.1mcp/meta-tools') {
              return await finish(
                structuredToolResult(
                  await lazyLoadingOrchestrator.callMetaTool(
                    route.upstreamIdentity,
                    request.params.arguments,
                    visibility,
                    extra?.signal,
                    // This request already enumerated its visible backends; answer from that
                    // snapshot rather than a shared registry that may be stale or partial.
                    toolListContinuation ? undefined : ToolRegistry.fromCapabilitySnapshot(snapshot),
                    preparation.kind === 'ready' ? preparation.beforeDispatch : undefined,
                  ),
                ),
              );
            }
            return await finish(
              structuredToolResult(
                await provider.executeTool(
                  route.upstreamIdentity,
                  request.params.arguments,
                  lazy ? visibility : undefined,
                ),
              ),
            );
          }
          if (!resolved.connection) throw new Error(`Server not connected: ${route.server}`);
          const connection = resolved.connection;
          if (connection.adapter !== adapter || !snapshot.isCurrent())
            throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
          const disabled = getDisabledSourceToolError(
            getConfiguredServerTargets(),
            route.server,
            route.upstreamIdentity,
          );
          if (disabled) {
            writeLocalDiagnostic('warn', 'tool.rejected', () => ({
              ...diagnosticRoute,
              phase,
              outcome: 'disabled',
              durationMs: performance.now() - startedAt,
            }));
            return structuredToolResult({ error: disabled });
          }
          phase = 'upstream';
          const setupDeadline = preparation.kind === 'ready' ? preparation.setupDeadline() : undefined;
          const dispatchExtra = setupDeadline ? { ...extra, signal: setupDeadline.signal } : extra;
          let deferred: { result: unknown } | undefined;
          let result;
          try {
            result = await withProviderRequestProgress(
              outboundConns,
              connection,
              resolved.entry,
              extra,
              request.params._meta?.progressToken,
              () =>
                withPrivateInteractionConnection(
                  connection,
                  inboundConn,
                  dispatchExtra,
                  resolved.entry,
                  async (selected) => {
                    // Setup is complete; the final native gate owns the same remaining deadline.
                    if (dispatchExtra.signal.aborted)
                      throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
                    setupDeadline?.stop();
                    if (preparation.kind === 'ready') {
                      const decision = await preparation.beforeDispatch();
                      if (decision === false) throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
                      if (typeof decision === 'object' && 'result' in decision) {
                        deferred = decision;
                        return structuredToolResult(decision.result);
                      }
                      if (typeof decision === 'object' && !decision.assertCurrent())
                        throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
                    }
                    validateOutput.assertCurrent();
                    if (!snapshot.isCurrent() || connection.adapter !== adapter || dispatchExtra.signal.aborted)
                      throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
                    const selectedAdapter = selected.adapter;
                    diagnosticRoute = { ...diagnosticRoute, timeoutMs: selected.requestTimeoutMs };
                    writeLocalDiagnostic('debug', 'tool.dispatch', () => ({ ...diagnosticRoute, phase }));
                    return withSelectedNativeInputResponses(
                      request.params.name,
                      'tools/call',
                      selectedAdapter,
                      route.upstreamIdentity,
                      () =>
                        executeWithPostAuthOAuthRecovery(route.server, selected, () =>
                          requestLegacyAdapter<CallToolResult>(
                            selectedAdapter,
                            'tools/call',
                            toJsonValue({
                              name: route.upstreamIdentity,
                              ...((validateOutput.targetArguments ?? request.params.arguments) === undefined
                                ? {}
                                : { arguments: validateOutput.targetArguments ?? request.params.arguments }),
                            }),
                            { signal: extra.signal, timeoutMs: selected.requestTimeoutMs },
                          ),
                        ),
                    );
                  },
                  validateOutput.assertCurrent,
                ),
              validateOutput.assertCurrent,
            );
          } finally {
            setupDeadline?.stop();
          }
          if (deferred) return structuredToolResult(deferred.result);
          return await finish(result);
        } catch (error) {
          reportFailure(error);
          throw error;
        }
      }),
      'Error calling tool',
    ),
  );
}

function structuredToolResult(result: unknown) {
  const isError = result !== null && typeof result === 'object' && 'error' in result && result.error !== undefined;
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
    ...(isError ? { isError: true } : {}),
  };
}
