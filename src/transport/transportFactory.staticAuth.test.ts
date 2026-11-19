import {
  SSEClientTransport as ModernSSEClientTransport,
  StreamableHTTPClientTransport as ModernStreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';

import { SDKOAuthClientProvider } from '@src/auth/sdkOAuthClientProvider.js';
import type { MCPServerParams } from '@src/core/types/index.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTransports } from './transportFactory.js';

// agent-config: a server with a static `Authorization` header and no `oauth` block never starts OAuth.
const providerFetch = vi.hoisted(() => vi.fn());
const authorize = vi.hoisted(() => vi.fn());

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  SSEClientTransport: vi.fn().mockImplementation(function () {
    return { start: vi.fn(), close: vi.fn() };
  }),
  StreamableHTTPClientTransport: vi.fn().mockImplementation(function () {
    return { start: vi.fn(), close: vi.fn() };
  }),
}));
vi.mock('@src/auth/sdkOAuthClientProvider.js', () => ({
  SDKOAuthClientProvider: vi.fn().mockImplementation(function () {
    return {
      fetch: providerFetch,
      authorize,
      tokens: () => undefined,
      credentialSnapshot: () => undefined,
      getPendingAuthorizationUrl: () => undefined,
    };
  }),
}));
vi.mock('@src/core/runtime/runtimeIdentityService.js', () => ({
  RuntimeIdentityService: class {
    getRuntimeScopeId() {
      return 'static_auth_test';
    }
  },
}));
vi.mock('@src/core/server/agentConfig.js', () => ({
  AgentConfigManager: {
    getInstance: () => ({
      getUrl: () => 'http://localhost:3050',
      get: () => ({}),
      isEnvSubstitutionEnabled: () => false,
    }),
  },
}));

function unauthorized() {
  return new Response('nope', { status: 401, statusText: 'Unauthorized' });
}

/** Builds the transport and returns the fetch handed to the SDK transport. */
function transportFetch(config: Record<string, unknown>): typeof fetch {
  const MockedHttp = vi.mocked(ModernStreamableHTTPClientTransport);
  MockedHttp.mockClear();
  createTransports({ upstream: config } as Record<string, MCPServerParams>);
  return (MockedHttp.mock.calls[0][1] as { fetch: typeof fetch }).fetch;
}

describe('static Authorization servers bypass OAuth', () => {
  let upstream: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(SDKOAuthClientProvider).mockClear();
    providerFetch.mockReset().mockImplementation(async () => unauthorized());
    authorize.mockReset().mockResolvedValue('REDIRECT');
    upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => unauthorized());
  });

  afterEach(() => {
    upstream.mockRestore();
  });

  const url = 'http://localhost:3002/mcp';

  it.each(['Authorization', 'authorization'])(
    'http with %s and no oauth: no provider, 401 on GET/DELETE becomes 405, POST 401 is returned as is',
    async (header) => {
      const doFetch = transportFetch({ type: 'http', url, headers: { [header]: 'Bearer t' } });

      expect(SDKOAuthClientProvider).not.toHaveBeenCalled();
      expect((await doFetch(url, { method: 'GET' })).status).toBe(405);
      expect((await doFetch(url, { method: 'DELETE' })).status).toBe(405);
      expect((await doFetch(new Request(url, { method: 'GET' }))).status).toBe(405);
      expect((await doFetch(url, { method: 'POST', body: '{}' })).status).toBe(401);
      expect(upstream).toHaveBeenCalledTimes(4);
      expect(providerFetch).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
    },
  );

  it('does not rewrite non-401 statuses', async () => {
    upstream.mockImplementation(async () => new Response('ok', { status: 200 }));
    const doFetch = transportFetch({ type: 'http', url, headers: { Authorization: 'Bearer t' } });
    expect((await doFetch(url, { method: 'GET' })).status).toBe(200);
  });

  it('does not set an OAuth provider on the transport', () => {
    const config = { upstream: { type: 'http', url, headers: { Authorization: 'Bearer t' } } };
    const transports = createTransports(config as Record<string, MCPServerParams>);
    expect(transports.upstream.oauthProvider).toBeUndefined();
  });

  it('keeps upstream behaviour when an oauth block is configured next to Authorization', async () => {
    const doFetch = transportFetch({ type: 'http', url, headers: { Authorization: 'Bearer t' }, oauth: {} });

    expect(SDKOAuthClientProvider).toHaveBeenCalledTimes(1);
    await expect(doFetch(url, { method: 'GET' })).rejects.toThrow();
    expect(providerFetch).toHaveBeenCalled();
    expect(authorize).toHaveBeenCalled(); // 401 starts OAuth as before
    expect(upstream).not.toHaveBeenCalled();
  });

  it('keeps upstream behaviour when there is no Authorization header', async () => {
    const doFetch = transportFetch({ type: 'http', url, headers: { 'X-Other': 'v' } });

    expect(SDKOAuthClientProvider).toHaveBeenCalledTimes(1);
    await expect(doFetch(url, { method: 'POST', body: '{}' })).rejects.toThrow();
    expect(authorize).toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('keeps upstream behaviour when there are no headers at all', () => {
    transportFetch({ type: 'http', url });
    expect(SDKOAuthClientProvider).toHaveBeenCalledTimes(1);
  });

  it('sse with static Authorization: no provider, 401 is returned as is (the GET is the primary stream)', async () => {
    const MockedSse = vi.mocked(ModernSSEClientTransport);
    MockedSse.mockClear();
    const config = {
      upstream: { type: 'sse', url: 'http://localhost:3001/sse', headers: { Authorization: 'Bearer t' } },
    };
    const transports = createTransports(config as Record<string, MCPServerParams>);
    const doFetch = (MockedSse.mock.calls[0][1] as { fetch: typeof fetch }).fetch;

    expect(SDKOAuthClientProvider).not.toHaveBeenCalled();
    expect(transports.upstream.oauthProvider).toBeUndefined();
    expect((await doFetch('http://localhost:3001/sse', { method: 'GET' })).status).toBe(401);
    expect(authorize).not.toHaveBeenCalled();
  });
});
