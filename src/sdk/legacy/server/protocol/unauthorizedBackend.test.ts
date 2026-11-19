import { LoadingState, LoadingStateTracker } from '@src/core/loading/loadingStateTracker.js';
import { McpLoadingManager } from '@src/core/loading/mcpLoadingManager.js';
import { ClientStatus, type InboundConnectionConfig, type OutboundConnection } from '@src/core/types/index.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  authorizationRequiredError,
  AWAITING_OAUTH_ERROR_CODE,
  resetRememberedTools,
  unauthorizedToolError,
  visibleServerNames,
  withRememberedTools,
} from './unauthorizedBackend.js';

// agent-config: a backend awaiting sign-in answers with a link and keeps its tools in the list.
describe('backends that need sign-in', () => {
  const tracker = new LoadingStateTracker();
  const names = ['auth', 'ok'];
  const tool = (server: string, name: string) => ({ name: `${server}_1mcp_${name}` });

  beforeEach(() => {
    resetRememberedTools();
    tracker.startLoading(names);
    for (const name of names) tracker.updateServerState(name, LoadingState.Ready);
    vi.spyOn(McpLoadingManager, 'current', 'get').mockReturnValue({ getStateTracker: () => tracker } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('builds an error with server name, authorize link and the awaiting_oauth marker', () => {
    const error = authorizationRequiredError('auth');
    expect(error.code).toBe(AWAITING_OAUTH_ERROR_CODE);
    expect(error.message).toMatch(/authorization required: server 'auth' needs sign-in/);
    expect(error.message).toMatch(/\/oauth\/authorize\/auth\b/);
    expect(error.data).toMatchObject({
      code: 'server_awaiting_oauth',
      details: {
        server: 'auth',
        status: 'awaiting_oauth',
        authorizationUrl: expect.stringMatching(/\/oauth\/authorize\/auth$/),
      },
    });
  });

  it('turns a tool of an awaiting server into that error, and nothing else', () => {
    expect(unauthorizedToolError('auth_1mcp_echo', names)).toBeUndefined(); // still ready
    tracker.updateServerState('auth', LoadingState.AwaitingOAuth);
    expect(unauthorizedToolError('auth_1mcp_echo', names)?.code).toBe(AWAITING_OAUTH_ERROR_CODE);
    expect(unauthorizedToolError('ok_1mcp_echo', names)).toBeUndefined();
    expect(unauthorizedToolError('plain_tool', names)).toBeUndefined();
  });

  it('keeps the last known tools of an awaiting server in the list (last page only)', () => {
    const healthy = [tool('auth', 'a'), tool('auth', 'b'), tool('ok', 'c')];
    expect(withRememberedTools(healthy, names, true)).toEqual(healthy);
    tracker.updateServerState('auth', LoadingState.AwaitingOAuth);
    const now = [tool('ok', 'c')];
    expect(withRememberedTools(now, names, true).map((t) => t.name)).toEqual([
      'ok_1mcp_c',
      'auth_1mcp_a',
      'auth_1mcp_b',
    ]);
    expect(withRememberedTools(now, names, false)).toEqual(now);
    // a server never seen healthy has nothing to remember
    resetRememberedTools();
    expect(withRememberedTools(now, names, true)).toEqual(now);
  });

  it('counts an awaiting server as visible, but still applies tag filters', () => {
    const conn = (name: string, status: ClientStatus, tags: string[]) => ({ name, status, tags }) as OutboundConnection;
    tracker.updateServerState('auth', LoadingState.AwaitingOAuth);
    const outbound = new Map([
      ['auth', conn('auth', ClientStatus.Disconnected, ['work'])],
      ['ok', conn('ok', ClientStatus.Connected, ['home'])],
      ['dead', conn('dead', ClientStatus.Disconnected, ['work'])],
    ]);
    expect(visibleServerNames(outbound, {} as InboundConnectionConfig).sort()).toEqual(['auth', 'ok']);
    expect(
      visibleServerNames(outbound, { tagFilterMode: 'simple-or', tags: ['work'] } as InboundConnectionConfig),
    ).toEqual(['auth']);
  });
});
