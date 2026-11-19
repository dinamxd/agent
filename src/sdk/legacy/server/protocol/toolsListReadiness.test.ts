import { LoadingState, LoadingStateTracker } from '@src/core/loading/loadingStateTracker.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toolsListWaitMs, waitForStartingBackends } from './toolsListReadiness.js';

// agent-config: first tools/list waits for backends that are still starting, but never for failed ones.
describe('waitForStartingBackends', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const tracker = (states: Record<string, LoadingState>) => {
    const t = new LoadingStateTracker();
    t.startLoading(Object.keys(states));
    for (const [name, state] of Object.entries(states)) t.updateServerState(name, state);
    return t;
  };
  const settled = async (p: Promise<void>) => {
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    return done;
  };

  it('returns at once when nothing is starting (failed / awaiting_oauth do not block)', async () => {
    const t = tracker({
      a: LoadingState.Ready,
      b: LoadingState.Failed,
      c: LoadingState.AwaitingOAuth,
      d: LoadingState.Cancelled,
    });
    expect(await settled(waitForStartingBackends(undefined, 10_000, t))).toBe(true);
  });

  it('waits until every loading server settles', async () => {
    const t = tracker({ a: LoadingState.Loading, b: LoadingState.Loading, c: LoadingState.Failed });
    const p = waitForStartingBackends(undefined, 10_000, t);
    expect(await settled(p)).toBe(false);
    t.updateServerState('a', LoadingState.Ready);
    expect(await settled(p)).toBe(false);
    t.updateServerState('b', LoadingState.AwaitingOAuth);
    await expect(p).resolves.toBeUndefined();
  });

  it('gives up after the timeout and leaves no listeners behind', async () => {
    const t = tracker({ a: LoadingState.Loading });
    const p = waitForStartingBackends(undefined, 5_000, t);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(t.listenerCount('server-state-changed')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBeUndefined();
    expect(t.listenerCount('server-state-changed')).toBe(0);
  });

  it('timeout 0 disables the wait; abort releases it', async () => {
    const t = tracker({ a: LoadingState.Loading });
    expect(await settled(waitForStartingBackends(undefined, 0, t))).toBe(true);
    const ac = new AbortController();
    const p = waitForStartingBackends(ac.signal, 10_000, t);
    expect(await settled(p)).toBe(false);
    ac.abort();
    await expect(p).resolves.toBeUndefined();
  });

  it('reads the limit from ONE_MCP_TOOLS_LIST_WAIT_MS (default 10000, invalid -> default, 0 allowed)', () => {
    expect(toolsListWaitMs({})).toBe(10_000);
    expect(toolsListWaitMs({ ONE_MCP_TOOLS_LIST_WAIT_MS: '2500' })).toBe(2500);
    expect(toolsListWaitMs({ ONE_MCP_TOOLS_LIST_WAIT_MS: '0' })).toBe(0);
    expect(toolsListWaitMs({ ONE_MCP_TOOLS_LIST_WAIT_MS: 'abc' })).toBe(10_000);
    expect(toolsListWaitMs({ ONE_MCP_TOOLS_LIST_WAIT_MS: '-5' })).toBe(10_000);
  });
});

describe('tools/list handler wiring', () => {
  it('waits before the first list of a session only', async () => {
    vi.resetModules();
    const order: string[] = [];
    vi.doMock('./toolsListReadiness.js', () => ({ waitForStartingBackends: async () => void order.push('wait') }));
    vi.doMock('@src/config/configuredServerTargets.js', () => ({ getConfiguredServerTargets: () => ({}) }));
    vi.doMock('@src/core/capabilities/runtimeCapabilityCatalog.js', () => ({
      acquireRuntimeCapabilityCatalog: async () => {
        order.push('acquire');
        throw new Error('stop');
      },
    }));
    vi.doMock('@src/core/capabilities/internalCapabilitiesProvider.js', () => ({
      InternalCapabilitiesProvider: {
        getInstance: () => ({ initialize: async () => undefined, getAvailableTools: () => [] }),
      },
    }));
    vi.doMock('@src/core/protocol/requestHandlerUtils.js', () => ({
      getRequestSession: () => undefined,
      resolveCapabilityVisibility: () => ({ serverCandidates: new Map() }),
      resolveLazyCapabilityVisibility: () => ({ serverCandidates: new Map() }),
    }));
    const { createMockLegacyInboundConnection } = await import('@test/unit-utils/MockFactories.js');
    const { registerToolHandlers } = await import('./toolRequestHandlers.js');
    const handlers: Array<(r: unknown, e: unknown) => Promise<unknown>> = [];
    const inbound = createMockLegacyInboundConnection({
      server: { setRequestHandler: vi.fn((_s, cb) => handlers.push(cb)) } as never,
    });
    registerToolHandlers(new Map(), inbound);
    const extra = { signal: new AbortController().signal };
    await handlers[0]({ params: {} }, extra).catch(() => undefined);
    await handlers[0]({ params: {} }, extra).catch(() => undefined);
    expect(order).toEqual(['wait', 'acquire', 'acquire']);
    vi.doUnmock('./toolsListReadiness.js');
    vi.resetModules();
  });
});
