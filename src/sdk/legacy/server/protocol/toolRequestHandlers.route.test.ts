import { createMockLegacyInboundConnection, createMockOutboundConnection } from '@test/unit-utils/MockFactories.js';

import { acquireRuntimeCapabilityCatalog } from '@src/core/capabilities/runtimeCapabilityCatalog.js';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { registerToolHandlers } from './toolRequestHandlers.js';

// agent-config: tools/call must enumerate only the server that owns `<server>_1mcp_<tool>`.
vi.mock('@src/config/configuredServerTargets.js', () => ({ getConfiguredServerTargets: () => ({}) }));
vi.mock('@src/core/capabilities/runtimeCapabilityCatalog.js', () => ({ acquireRuntimeCapabilityCatalog: vi.fn() }));
vi.mock('@src/core/capabilities/internalCapabilitiesProvider.js', () => ({
  InternalCapabilitiesProvider: {
    getInstance: () => ({ initialize: async () => undefined, getAvailableTools: () => [], executeTool: vi.fn() }),
  },
}));
vi.mock('@src/core/protocol/requestHandlerUtils.js', () => ({
  getRequestSession: () => undefined,
  resolveCapabilityVisibility: () => ({
    serverCandidates: new Map([
      ['a:hash-a', 'a'],
      ['b:hash-b', 'b'],
    ]),
  }),
  resolveLazyCapabilityVisibility: () => ({
    serverCandidates: new Map([
      ['a:hash-a', 'a'],
      ['b:hash-b', 'b'],
    ]),
  }),
}));

type Handler = (
  request: { params: { name: string; arguments?: object } },
  extra: { signal: AbortSignal },
) => Promise<unknown>;

async function callTool(name: string, lazy = false): Promise<string[]> {
  const handlers: Handler[] = [];
  const inbound = createMockLegacyInboundConnection({
    server: { setRequestHandler: vi.fn((_schema, callback) => handlers.push(callback)) } as never,
  });
  const connection = createMockOutboundConnection({ name: 'a' });
  const orchestrator = lazy
    ? ({ isEnabled: () => true, getCapabilitiesForVisibility: async () => ({ tools: [] }) } as never)
    : undefined;
  registerToolHandlers(new Map([['a:hash-a', connection]]), inbound, orchestrator);
  // The catalog has nothing to resolve: the call ends in a routing error, which is irrelevant here.
  await handlers[1]({ params: { name } }, { signal: new AbortController().signal }).catch(() => undefined);
  const call = vi.mocked(acquireRuntimeCapabilityCatalog).mock.calls.at(-1);
  return [...(call![1] as { serverCandidates: Map<string, string> }).serverCandidates.values()];
}

describe('tools/call routing to the owning server', () => {
  beforeEach(() => {
    vi.mocked(acquireRuntimeCapabilityCatalog).mockReset();
    vi.mocked(acquireRuntimeCapabilityCatalog).mockResolvedValue({
      resolve: () => undefined,
      generation: { resolve: () => undefined },
    } as never);
  });

  it('enumerates only server a for a_1mcp_tool (b is not queried)', async () => {
    expect(await callTool('a_1mcp_tool')).toEqual(['a']);
  });

  it('keeps all servers for names without the separator', async () => {
    expect(await callTool('compact_name')).toEqual(['a', 'b']);
  });

  it('keeps all servers when the prefix matches no server', async () => {
    expect(await callTool('zzz_1mcp_tool')).toEqual(['a', 'b']);
  });

  it('keeps all servers in lazy mode', async () => {
    expect(await callTool('a_1mcp_tool', true)).toEqual(['a', 'b']);
  });
});
