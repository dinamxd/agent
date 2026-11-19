/**
 * agent-config: refresh regression tests against a Hydra-like authorization server.
 *
 * The fake authorization server rotates the refresh token on every use and, like Ory Hydra,
 * treats a replay of an already used refresh token as theft: it answers `invalid_grant` and
 * revokes the whole token family (including the tokens it has just issued). The fake MCP
 * resource answers 401 for any access token that is unknown, revoked or marked expired.
 * The client configuration mirrors the production `vkusvill` block: pre-registered client,
 * `client_secret_post`, explicit issuer, non-default redirect URL, `autoRegister: false`.
 */
import { StreamableHTTPClientTransport as ModernTransport } from '@modelcontextprotocol/client';

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

import { StreamableHTTPClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { oauthDigest } from '@src/auth/oauthAuthority.js';
import logger from '@src/logger/logger.js';

import { afterEach, describe, expect, it, vi } from 'vitest';
import winston from 'winston';

import { authorizeUpstream, createCoordinatedOAuthFetch } from './coordinatedOAuth.js';
import { PROACTIVE_RETRY_DELAY_MS, REFRESH_AHEAD_ENV, refreshPlan } from './proactiveRefresh.js';
import { type OAuthClientConfig, SDKOAuthClientProvider } from './sdkOAuthClientProvider.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const CLIENT_ID = 'hydra-test-client';
const CLIENT_SECRET = 'hydra-test-client-secret-value';
const SCOPES = ['catalog.search', 'offline_access', 'purchase_history.read'];

interface TokenRequestRecord {
  grantType: string | null;
  refreshToken: string | null;
  clientIdInBody: string | null;
  clientSecretInBody: string | null;
  authorizationHeader: string | undefined;
  outcome: 'issued' | 'reused' | 'unknown' | 'invalid_client' | 'dropped' | 'hung' | 'pending';
}

interface HydraBehavior {
  /** Awaited before a token request is processed (simulates a slow provider). */
  gate?: () => Promise<void>;
  /** Drop the connection before the grant is processed (rotation does not happen). */
  dropBeforeProcessing?: number;
  /** Accept the request but never answer (client deadline fires; rotation does not happen). */
  hangBeforeProcessing?: number;
  /** Error returned on refresh token reuse (Hydra/fosite versions differ). */
  reuseError?: { status: number; error: string };
  /** Rotate (commit) and then lose the response, as a provider-side timeout would. */
  dropAfterProcessing?: number;
  /** Rotate refresh tokens (Hydra default). */
  rotate: boolean;
  /** Omit refresh_token from refresh responses (a non-rotating provider). */
  omitRefreshToken?: boolean;
  /** Scope string to report in token responses; defaults to the granted scope. */
  responseScope?: string;
  expiresIn: number;
}

async function listen(handler: http.RequestListener): Promise<{ base: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { base: `http://127.0.0.1:${address.port}`, server };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return body;
}

async function hydraFixture(legacy = false, overrides: Partial<OAuthClientConfig> = {}) {
  let counter = 0;
  const behavior: HydraBehavior = { rotate: true, expiresIn: 86400 };
  // Hydra-like token state.
  const families = new Map<string, { revoked: boolean; scope: string }>();
  const refreshTokens = new Map<string, { family: string; used: boolean }>();
  const accessTokens = new Map<string, { family: string; expired: boolean }>();
  const tokenRequests: TokenRequestRecord[] = [];
  const resourceRequests: Array<{ authorization?: string; status: number }> = [];
  const issuedValues: string[] = [CLIENT_SECRET];

  const issue = (family: string, refresh: boolean) => {
    counter++;
    const access = `hydra-access-${counter}-${Math.random().toString(36).slice(2)}`;
    accessTokens.set(access, { family, expired: false });
    issuedValues.push(access);
    let refreshToken: string | undefined;
    if (refresh) {
      refreshToken = `hydra-refresh-${counter}-${Math.random().toString(36).slice(2)}`;
      refreshTokens.set(refreshToken, { family, used: false });
      issuedValues.push(refreshToken);
    }
    return { access, refreshToken };
  };

  const as = await listen(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url!, 'http://placeholder');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/.well-known/openid-configuration') {
      return res.end(
        JSON.stringify({
          issuer: as.base + '/',
          authorization_endpoint: as.base + '/oauth2/auth',
          token_endpoint: as.base + '/oauth2/token',
          jwks_uri: as.base + '/.well-known/jwks.json',
          revocation_endpoint: as.base + '/oauth2/revoke',
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['plain', 'S256'],
          token_endpoint_auth_methods_supported: [
            'client_secret_post',
            'client_secret_basic',
            'private_key_jwt',
            'none',
          ],
          scopes_supported: ['offline_access', 'offline', 'openid', ...SCOPES],
        }),
      );
    }
    if (url.pathname !== '/oauth2/token' || req.method !== 'POST') {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: 'not_found' }));
    }
    const params = new URLSearchParams(body);
    const record: TokenRequestRecord = {
      grantType: params.get('grant_type'),
      refreshToken: params.get('refresh_token'),
      clientIdInBody: params.get('client_id'),
      clientSecretInBody: params.get('client_secret'),
      authorizationHeader: req.headers.authorization,
      outcome: 'pending',
    };
    tokenRequests.push(record);
    if (behavior.gate) await behavior.gate();
    if (behavior.dropBeforeProcessing) {
      behavior.dropBeforeProcessing--;
      record.outcome = 'dropped';
      req.socket.destroy();
      return;
    }
    if (behavior.hangBeforeProcessing) {
      behavior.hangBeforeProcessing--;
      record.outcome = 'hung';
      return;
    }
    if (params.get('client_id') !== CLIENT_ID || params.get('client_secret') !== CLIENT_SECRET) {
      record.outcome = 'invalid_client';
      res.statusCode = 401;
      return res.end(JSON.stringify({ error: 'invalid_client', error_description: 'Client authentication failed' }));
    }
    const respond = (family: string) => {
      const { scope } = families.get(family)!;
      const { access, refreshToken } = issue(family, behavior.rotate || params.get('grant_type') !== 'refresh_token');
      record.outcome = 'issued';
      if (behavior.dropAfterProcessing) {
        behavior.dropAfterProcessing--;
        record.outcome = 'dropped';
        req.socket.destroy();
        return;
      }
      return res.end(
        JSON.stringify({
          access_token: access,
          expires_in: behavior.expiresIn,
          ...(refreshToken && !(behavior.omitRefreshToken && params.get('grant_type') === 'refresh_token')
            ? { refresh_token: refreshToken }
            : {}),
          scope: behavior.responseScope ?? scope,
          token_type: 'bearer',
        }),
      );
    };
    if (params.get('grant_type') === 'authorization_code') {
      const family = `family-${families.size + 1}`;
      families.set(family, { revoked: false, scope: params.get('scope') ?? SCOPES.join(' ') });
      return respond(family);
    }
    if (params.get('grant_type') === 'refresh_token') {
      const stored = refreshTokens.get(params.get('refresh_token') ?? '');
      if (!stored) {
        record.outcome = 'unknown';
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'unknown refresh token' }));
      }
      const family = families.get(stored.family)!;
      if (stored.used || family.revoked) {
        // Hydra: refresh token reuse revokes the whole chain, including freshly issued tokens.
        family.revoked = true;
        record.outcome = 'reused';
        res.statusCode = behavior.reuseError?.status ?? 400;
        return res.end(
          JSON.stringify({ error: behavior.reuseError?.error ?? 'invalid_grant', error_description: 'token reuse' }),
        );
      }
      if (behavior.rotate) stored.used = true;
      for (const [, token] of accessTokens) if (token.family === stored.family) token.expired = true;
      return respond(stored.family);
    }
    res.statusCode = 400;
    res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
  });

  const rs = await listen(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url!, 'http://placeholder');
    res.setHeader('content-type', 'application/json');
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return res.end(
        JSON.stringify({
          resource: rs.base + '/mcp',
          authorization_servers: [as.base + '/'],
          bearer_methods_supported: ['header'],
        }),
      );
    }
    if (url.pathname !== '/mcp') {
      res.statusCode = 404;
      return res.end('{}');
    }
    const authorization = req.headers.authorization;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
    const state = token ? accessTokens.get(token) : undefined;
    const valid = state && !state.expired && !families.get(state.family)!.revoked;
    if (!valid) {
      resourceRequests.push({ authorization: token ? 'invalid' : undefined, status: 401 });
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': `Bearer error="invalid_token", resource_metadata="${rs.base}/.well-known/oauth-protected-resource"`,
      });
      return res.end(JSON.stringify({ error: 'invalid_token' }));
    }
    resourceRequests.push({ authorization: 'valid', status: 200 });
    if (req.method !== 'POST') {
      res.statusCode = 405;
      return res.end();
    }
    const message = JSON.parse(body) as { id?: number };
    if (message.id === undefined) {
      res.statusCode = 202;
      return res.end();
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-hydra-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resourceUrl = rs.base + '/mcp';
  const config: OAuthClientConfig = {
    issuer: as.base + '/',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    scopes: SCOPES,
    redirectUrl: 'http://localhost:3000/callback',
    autoRegister: false,
    legacy,
    authority: {
      owner: 'runtime-hydra',
      source: 'vkusvill-like',
      route: { kind: 'http', connectionKey: 'vkusvill-like', url: resourceUrl },
      configuration: oauthDigest(['vkusvill-like', legacy]),
    },
    ...overrides,
  };
  const create = () => {
    const provider = new SDKOAuthClientProvider('vkusvill-like', config, dir);
    cleanups.push(() => provider.shutdown());
    return provider;
  };
  const provider = create();

  const login = async (target = provider) => {
    expect(await authorizeUpstream(target, legacy, { serverUrl: resourceUrl })).toBe('REDIRECT');
    const redirect = new URL(target.getPendingAuthorizationUrl()!);
    const code = `hydra-code-${Math.random().toString(36).slice(2)}`;
    issuedValues.push(code);
    const callback = new URLSearchParams({ state: redirect.searchParams.get('state')!, code });
    const result = await target.withAuthorizationCallback(callback, () =>
      authorizeUpstream(target, legacy, { serverUrl: resourceUrl, authorizationCode: code }),
    );
    expect(result).toBe('AUTHORIZED');
  };

  const transport = (target = provider) => {
    const Transport = legacy ? LegacyTransport : ModernTransport;
    const instance = new Transport(new URL(resourceUrl), {
      fetch: createCoordinatedOAuthFetch(target, legacy, resourceUrl),
    });
    cleanups.push(() => instance.close());
    return instance;
  };

  const expireAccessTokens = () => {
    for (const [, token] of accessTokens) token.expired = true;
  };

  /** Reads persisted tokens through a fresh provider (what a restarted gateway would see). */
  const storedTokens = () => create().tokens();

  return {
    legacy,
    behavior,
    tokenRequests,
    refreshRequests: () => tokenRequests.filter((request) => request.grantType === 'refresh_token'),
    resourceRequests,
    families,
    refreshTokens,
    issuedValues,
    provider,
    create,
    login,
    transport,
    expireAccessTokens,
    storedTokens,
    resourceUrl,
    asBase: as.base,
    dir,
  };
}

const ping = (id: number) => ({ jsonrpc: '2.0' as const, id, method: 'ping' });

for (const legacy of [false, true])
  describe(`${legacy ? 'legacy' : 'modern'} refresh against a Hydra-like provider`, () => {
    it('1) N parallel requests with an expired access token share exactly one refresh', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      const before = f.storedTokens()!;
      f.expireAccessTokens();
      const a = f.transport();
      const second = f.create();
      const b = f.transport(second);
      const sends = [1, 2, 3, 4, 5, 6].map((id) => (id % 2 ? a : b).send(ping(id)));
      await Promise.all(sends);
      expect(f.refreshRequests()).toHaveLength(1);
      expect(f.refreshRequests()[0].outcome).toBe('issued');
      expect([...f.families.values()].every((family) => !family.revoked)).toBe(true);
      const after = f.storedTokens()!;
      expect(after.refresh_token).not.toBe(before.refresh_token);
      expect(f.refreshTokens.get(after.refresh_token!)?.used).toBe(false);
      expect(f.resourceRequests.filter((request) => request.status === 200)).toHaveLength(6);
    });

    it('2) a delayed refresh response still yields one refresh and serves late arrivals', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let arrived!: () => void;
      const refreshArrived = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      f.behavior.gate = () => {
        arrived();
        return released;
      };
      const a = f.transport();
      const b = f.transport(f.create());
      const early = [1, 2, 3].map((id) => a.send(ping(id)));
      await refreshArrived;
      // Requests that see the expired token while the provider is still answering.
      const late = [4, 5, 6].map((id) => (id % 2 ? a : b).send(ping(id)));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      release();
      await Promise.all([...early, ...late]);
      expect(f.refreshRequests()).toHaveLength(1);
      expect([...f.families.values()].every((family) => !family.revoked)).toBe(true);
      expect(f.refreshTokens.get(f.storedTokens()!.refresh_token!)?.used).toBe(false);
    });

    it('3a) a dropped connection during refresh keeps tokens and the next attempt refreshes', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      const before = f.storedTokens()!;
      f.expireAccessTokens();
      f.behavior.dropBeforeProcessing = 1;
      const a = f.transport();
      const results = await Promise.allSettled([1, 2, 3, 4, 5].map((id) => a.send(ping(id))));
      expect(results.every((result) => result.status === 'rejected')).toBe(true);
      expect(f.refreshRequests()).toHaveLength(1);
      expect(f.storedTokens()?.refresh_token).toBe(before.refresh_token);
      expect(f.provider.getPendingAuthorizationUrl()).toBeUndefined();
      await a.send(ping(10));
      expect(f.refreshRequests()).toHaveLength(2);
      expect(f.refreshRequests()[1].outcome).toBe('issued');
      expect(f.storedTokens()?.refresh_token).not.toBe(before.refresh_token);
    });

    it('3b) a refresh that exceeds the 10 s endpoint deadline keeps tokens; the next attempt refreshes', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      const before = f.storedTokens()!;
      f.expireAccessTokens();
      f.behavior.hangBeforeProcessing = 1;
      const a = f.transport();
      const startedAt = Date.now();
      const results = await Promise.allSettled([1, 2, 3, 4, 5].map((id) => a.send(ping(id))));
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(9_000);
      expect(results.every((result) => result.status === 'rejected')).toBe(true);
      expect(f.refreshRequests()).toHaveLength(1);
      expect(f.storedTokens()?.refresh_token).toBe(before.refresh_token);
      await a.send(ping(10));
      expect(f.refreshRequests()).toHaveLength(2);
      expect(f.refreshRequests()[1].outcome).toBe('issued');
    }, 30_000);

    it('3c) a lost response after the provider committed rotation ends in login, without retry loops', async () => {
      // Not fixable on the client: the provider rotated, the client never saw the new pair.
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      f.behavior.dropAfterProcessing = 1;
      const a = f.transport();
      const first = await Promise.allSettled([1, 2, 3].map((id) => a.send(ping(id))));
      expect(first.every((result) => result.status === 'rejected')).toBe(true);
      expect(f.refreshRequests()).toHaveLength(1);
      expect(f.storedTokens()?.refresh_token).toBeDefined();
      const second = await Promise.allSettled([4, 5, 6].map((id) => a.send(ping(id))));
      expect(second.every((result) => result.status === 'rejected')).toBe(true);
      expect(f.refreshRequests()).toHaveLength(2);
      expect(f.refreshRequests()[1].outcome).toBe('reused');
      expect(f.storedTokens()).toBeUndefined();
      expect(f.provider.getPendingAuthorizationUrl()).toBeDefined();
    });

    it('4) invalid_grant clears tokens, requires login and does not retry the refresh', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      // Burn the stored refresh token so the next use is a replay (the whole family is revoked).
      for (const [, token] of f.refreshTokens) token.used = true;
      const a = f.transport();
      const results = await Promise.allSettled([1, 2, 3, 4, 5].map((id) => a.send(ping(id))));
      expect(results.every((result) => result.status === 'rejected')).toBe(true);
      expect(f.refreshRequests()).toHaveLength(1);
      expect(f.refreshRequests()[0].outcome).toBe('reused');
      expect(f.storedTokens()).toBeUndefined();
      expect(f.provider.getPendingAuthorizationUrl()).toBeDefined();
      // Further requests reuse the pending authorization instead of refreshing again.
      await expect(a.send(ping(10))).rejects.toThrow();
      expect(f.refreshRequests()).toHaveLength(1);
      // A new login recovers.
      await f.login();
      await a.send(ping(11));
    });

    it('4b) documents current behaviour: a non-standard rejection (401 token_inactive) is treated as transient', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      for (const [, token] of f.refreshTokens) token.used = true;
      f.behavior.reuseError = { status: 401, error: 'token_inactive' };
      const a = f.transport();
      await expect(a.send(ping(1))).rejects.toThrow();
      await expect(a.send(ping(2))).rejects.toThrow();
      // Dead credentials are kept and every new request tries the dead refresh token again.
      expect(f.refreshRequests()).toHaveLength(2);
      expect(f.storedTokens()?.refresh_token).toBeDefined();
      expect(f.provider.getPendingAuthorizationUrl()).toBeUndefined();
    });

    it('5) a pre-registered client_secret_post client with a configured issuer refreshes', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      await f.transport().send(ping(1));
      const [refresh] = f.refreshRequests();
      expect(refresh.outcome).toBe('issued');
      expect(refresh.clientIdInBody).toBe(CLIENT_ID);
      expect(refresh.clientSecretInBody).toBe(CLIENT_SECRET);
      expect(refresh.authorizationHeader).toBeUndefined();
      expect(f.tokenRequests.every((request) => request.outcome === 'issued')).toBe(true);
    });

    it('6a) a refresh response without refresh_token keeps the previous refresh token', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      const before = f.storedTokens()!;
      f.behavior.rotate = false;
      f.behavior.omitRefreshToken = true;
      f.expireAccessTokens();
      await f.transport().send(ping(1));
      expect(f.refreshRequests()).toHaveLength(1);
      const after = f.storedTokens()!;
      expect(after.refresh_token).toBe(before.refresh_token);
      expect(after.access_token).not.toBe(before.access_token);
      f.expireAccessTokens();
      await f.transport().send(ping(2));
      expect(f.refreshRequests()).toHaveLength(2);
      expect(f.refreshRequests()[1].refreshToken).toBe(before.refresh_token);
    });

    it('6b) a reordered subset scope in the refresh response is accepted', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      f.behavior.responseScope = 'offline_access catalog.search';
      f.expireAccessTokens();
      await f.transport().send(ping(1));
      expect(f.refreshRequests()).toHaveLength(1);
      expect(f.storedTokens()?.scope).toBe('offline_access catalog.search');
    });
  });

for (const legacy of [false, true])
  describe(`${legacy ? 'legacy' : 'modern'} proactive refresh (agent-config)`, () => {
    afterEach(() => {
      vi.useRealTimers();
      delete process.env[REFRESH_AHEAD_ENV];
    });

    const DAY = 86_400_000;
    const settle = (f: Awaited<ReturnType<typeof hydraFixture>>, count: number) =>
      vi.waitFor(
        () => {
          expect(f.refreshRequests()).toHaveLength(count);
          expect(f.refreshRequests().every((request) => request.outcome !== 'pending')).toBe(true);
        },
        { timeout: 15_000, interval: 20 },
      );

    it('refreshes on the next request once less than the threshold remains, without delaying it', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      const before = f.storedTokens()!;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY - 30 * 60_000);
      expect(refreshPlan(f.provider).state).toBe('ahead');
      const a = f.transport();
      await a.send(ping(1));
      // The request itself went out with the still valid token.
      expect(f.resourceRequests.at(-1)?.status).toBe(200);
      await settle(f, 1);
      await vi.waitFor(() => expect(f.storedTokens()?.refresh_token).not.toBe(before.refresh_token));
      expect(refreshPlan(f.provider).state).toBe('fresh');
      await Promise.all([2, 3, 4].map((id) => a.send(ping(id))));
      expect(f.refreshRequests()).toHaveLength(1);
      expect([...f.families.values()].every((family) => !family.revoked)).toBe(true);
    });

    it('does nothing while the token is outside the threshold', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY - 2 * 3_600_000);
      expect(refreshPlan(f.provider).state).toBe('fresh');
      await f.transport().send(ping(1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(f.refreshRequests()).toHaveLength(0);
    });

    it('keeps tokens after a failed proactive attempt and retries only after the pause', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      const before = f.storedTokens()!;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY - 30 * 60_000);
      f.behavior.dropBeforeProcessing = 1;
      const a = f.transport();
      await a.send(ping(1));
      await settle(f, 1);
      expect(f.refreshRequests()[0].outcome).toBe('dropped');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(f.storedTokens()?.refresh_token).toBe(before.refresh_token);
      expect(f.provider.getPendingAuthorizationUrl()).toBeUndefined();
      await a.send(ping(2));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(f.refreshRequests()).toHaveLength(1);
      vi.setSystemTime(Date.now() + PROACTIVE_RETRY_DELAY_MS + 1_000);
      await a.send(ping(3));
      await settle(f, 2);
      expect(f.refreshRequests()[1].outcome).toBe('issued');
      await vi.waitFor(() => expect(f.storedTokens()?.refresh_token).not.toBe(before.refresh_token));
    });

    it('an already expired token refreshes once even with parallel requests', async () => {
      const f = await hydraFixture(legacy);
      await f.login();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY + 60_000);
      f.expireAccessTokens();
      expect(refreshPlan(f.provider).state).toBe('expired');
      const a = f.transport();
      const b = f.transport(f.create());
      await Promise.all([1, 2, 3, 4, 5, 6].map((id) => (id % 2 ? a : b).send(ping(id))));
      await settle(f, 1);
      expect(f.refreshRequests()[0].outcome).toBe('issued');
      expect([...f.families.values()].every((family) => !family.revoked)).toBe(true);
    });

    it('refreshes from the timer without any request', async () => {
      const f = await hydraFixture(legacy);
      f.behavior.expiresIn = 4;
      await f.login();
      // One request arms the timer; the lead is capped at half the lifetime (2 s here).
      await f.transport().send(ping(1));
      expect(f.refreshRequests()).toHaveLength(0);
      await settle(f, 1);
      expect(f.refreshRequests()[0].outcome).toBe('issued');
    });

    it('is disabled with the threshold set to 0', async () => {
      process.env[REFRESH_AHEAD_ENV] = '0';
      const f = await hydraFixture(legacy);
      await f.login();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY - 60_000);
      expect(refreshPlan(f.provider).state).toBe('disabled');
      await f.transport().send(ping(1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(f.refreshRequests()).toHaveLength(0);
    });
  });

function captureLog() {
  const entries: Array<Record<string, unknown>> = [];
  const level = logger.level;
  const transport = new winston.transports.Stream({
    stream: new Writable({
      objectMode: true,
      write(entry: Record<string, unknown>, _encoding, callback) {
        entries.push(entry);
        callback();
      },
    }),
  });
  logger.clear();
  logger.level = 'info';
  logger.add(transport);
  cleanups.push(() => {
    logger.clear();
    logger.level = level;
  });
  const refresh = () =>
    entries
      .filter((entry) => String(entry.message).startsWith('oauth.refresh.'))
      .map((entry): Record<string, unknown> => ({
        event: String(entry.message),
        ...(JSON.parse(String(entry.details)) as Record<string, unknown>),
      }));
  return { entries, refresh };
}

function expectNoSecrets(log: ReturnType<typeof captureLog>, f: Awaited<ReturnType<typeof hydraFixture>>) {
  const text = JSON.stringify(log.entries);
  expect(f.issuedValues.length).toBeGreaterThan(3);
  for (const value of f.issuedValues) expect(text).not.toContain(value);
  expect(text).not.toContain('hydra-access-');
  expect(text).not.toContain('hydra-refresh-');
  expect(text).not.toContain('hydra-code-');
}

for (const legacy of [false, true])
  describe(`${legacy ? 'legacy' : 'modern'} refresh diagnostics (agent-config)`, () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('logs one started/succeeded pair for parallel 401s and never logs token values', async () => {
      const log = captureLog();
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      const a = f.transport();
      const b = f.transport(f.create());
      await Promise.all([1, 2, 3, 4, 5, 6].map((id) => (id % 2 ? a : b).send(ping(id))));
      await vi.waitFor(() => expect(log.refresh()).toHaveLength(2));
      expect(log.refresh()).toEqual([
        { event: 'oauth.refresh.started', serverName: 'vkusvill-like', trigger: '401' },
        expect.objectContaining({
          event: 'oauth.refresh.succeeded',
          serverName: 'vkusvill-like',
          trigger: '401',
          rotated: true,
          expiresInSeconds: 86400,
        }),
      ]);
      expect(log.entries.find((entry) => entry.message === 'oauth.refresh.started')?.level).toBe('info');
      expectNoSecrets(log, f);
    });

    it('logs invalid_grant as a token endpoint rejection that requires login', async () => {
      const log = captureLog();
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      for (const [, token] of f.refreshTokens) token.used = true;
      await expect(f.transport().send(ping(1))).rejects.toThrow();
      await vi.waitFor(() => expect(log.refresh()).toHaveLength(2));
      expect(log.refresh()[1]).toEqual(
        expect.objectContaining({
          event: 'oauth.refresh.failed',
          serverName: 'vkusvill-like',
          trigger: '401',
          stage: 'token_endpoint',
          httpStatus: 400,
          oauthError: 'invalid_grant',
          loginRequired: true,
        }),
      );
      expectNoSecrets(log, f);
    });

    it('logs a non-standard provider rejection with its HTTP status', async () => {
      const log = captureLog();
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      for (const [, token] of f.refreshTokens) token.used = true;
      f.behavior.reuseError = { status: 401, error: 'token_inactive' };
      await expect(f.transport().send(ping(1))).rejects.toThrow();
      await vi.waitFor(() => expect(log.refresh()).toHaveLength(2));
      expect(log.refresh()[1]).toEqual(
        expect.objectContaining({
          event: 'oauth.refresh.failed',
          stage: 'token_endpoint',
          httpStatus: 401,
          oauthError: 'server_error',
          loginRequired: false,
        }),
      );
    });

    it('logs a dropped connection as a network failure', async () => {
      const log = captureLog();
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      f.behavior.dropBeforeProcessing = 1;
      await expect(f.transport().send(ping(1))).rejects.toThrow();
      await vi.waitFor(() => expect(log.refresh()).toHaveLength(2));
      expect(log.refresh()[1]).toEqual(
        expect.objectContaining({
          event: 'oauth.refresh.failed',
          stage: 'network',
          reason: 'network_failure',
          loginRequired: false,
        }),
      );
      expectNoSecrets(log, f);
    });

    it('names the internal check that rejected a received refresh response', async () => {
      const log = captureLog();
      const f = await hydraFixture(legacy);
      await f.login();
      f.expireAccessTokens();
      // A scope outside the configured list is refused by the provider (protective check, unchanged).
      f.behavior.responseScope = 'catalog.search offline_access openid';
      await expect(f.transport().send(ping(1))).rejects.toThrow();
      await vi.waitFor(() => expect(log.refresh()).toHaveLength(2));
      expect(log.refresh()[1]).toEqual(
        expect.objectContaining({
          event: 'oauth.refresh.failed',
          stage: 'response_validation',
          check: 'scope',
          httpStatus: 200,
          loginRequired: false,
        }),
      );
      expectNoSecrets(log, f);
    });

    it('labels proactive and expired triggers', async () => {
      const log = captureLog();
      const f = await hydraFixture(legacy);
      await f.login();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 86_400_000 - 600_000);
      await f.transport().send(ping(1));
      await vi.waitFor(() => expect(log.refresh()).toHaveLength(2));
      expect(log.refresh().map((entry) => [entry.event, entry.trigger])).toEqual([
        ['oauth.refresh.started', 'proactive'],
        ['oauth.refresh.succeeded', 'proactive'],
      ]);
      vi.setSystemTime(Date.now() + 2 * 86_400_000);
      f.expireAccessTokens();
      await f.transport().send(ping(2));
      await vi.waitFor(() => expect(log.refresh()).toHaveLength(4));
      expect(
        log
          .refresh()
          .slice(2)
          .map((entry) => [entry.event, entry.trigger]),
      ).toEqual([
        ['oauth.refresh.started', 'expired'],
        ['oauth.refresh.succeeded', 'expired'],
      ]);
      expectNoSecrets(log, f);
    });
  });
