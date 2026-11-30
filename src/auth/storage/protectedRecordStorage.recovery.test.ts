/**
 * agent-config: a transient native credential-store failure (locked keychain, helper timeout while the Mac
 * sleeps) must not latch OAuth storage until restart. After `ONE_MCP_CREDENTIAL_RECOVERY_MS` the next access
 * re-runs the crash-recovery path and, on success, the same storage instances (and providers) work again.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SDKOAuthClientProvider } from '@src/auth/sdkOAuthClientProvider.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { writeLocalDiagnostic } from '@src/logger/localDiagnostics.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type NativeCredentialStore, NativeCredentialStoreError } from './nativeCredentialStore.js';
import { CREDENTIAL_RECOVERY_ENV } from './protectedRecordStorage.js';
import { activateUpstreamOAuthStore, UpstreamOAuthStorage } from './upstreamOAuthStorage.js';

vi.mock('@src/logger/localDiagnostics.js', async (original) => ({
  ...(await original<typeof import('@src/logger/localDiagnostics.js')>()),
  writeLocalDiagnostic: vi.fn(),
}));

/** Keychain stand-in that can be "locked": every helper call then fails like docker-credential-osxkeychain. */
class FlakyStore implements NativeCredentialStore {
  entries = new Map<string, string>();
  locked = false;
  failWrites = false;
  failDeletes = false;
  private check(): void {
    if (this.locked) throw new NativeCredentialStoreError('helper_timeout');
  }
  read(key: string): string | null {
    this.check();
    return this.entries.get(key) ?? null;
  }
  write(key: string, value: string): void {
    this.check();
    if (this.failWrites) throw new NativeCredentialStoreError('helper_failed');
    this.entries.set(key, value);
  }
  delete(key: string): void {
    this.check();
    if (this.failDeletes) throw new NativeCredentialStoreError('helper_failed');
    this.entries.delete(key);
  }
}

const RECOVERY_MS = 40;
const slot = 'b'.repeat(64);
const directories: string[] = [];
const storages: UpstreamOAuthStorage[] = [];
const data = (token: string) => ({
  expires: Date.now() + 60_000,
  createdAt: Date.now(),
  generation: 'generation-one',
  revision: 1,
  tokens: { access_token: token, refresh_token: 'private-refresh-secret' },
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function directory() {
  const result = fs.mkdtempSync(path.join(os.tmpdir(), 'native-recovery-'));
  directories.push(result);
  return result;
}
function storage(baseDir: string, nativeStore: NativeCredentialStore) {
  const result = new UpstreamOAuthStorage({ baseDir, mode: 'native', nativeStore });
  fs.mkdirSync(result.getStorageDir(), { recursive: true, mode: 0o700 });
  storages.push(result);
  return result;
}
async function active(nativeStore = new FlakyStore()) {
  const base = directory();
  // Startup path as in serve: one activation per scope, provider storages derive from it.
  await activateUpstreamOAuthStore({ baseDir: base, mode: 'native', nativeStore });
  const target = storage(base, nativeStore);
  await target.ready();
  await target.withExclusiveLock('oauth-test', () => target.writeDataDurable('oauth-bound-', slot, data('first')));
  return { base, target, native: nativeStore };
}
function diagnostics(event: string) {
  return vi.mocked(writeLocalDiagnostic).mock.calls.filter((call) => call[1] === event);
}

beforeEach(() => {
  process.env[CREDENTIAL_RECOVERY_ENV] = String(RECOVERY_MS);
  vi.mocked(writeLocalDiagnostic).mockClear();
});
afterEach(() => {
  delete process.env[CREDENTIAL_RECOVERY_ENV];
  vi.restoreAllMocks();
  for (const instance of storages.splice(0)) instance.shutdown();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('native credential store recovery', () => {
  it('re-activates after a transient helper failure instead of latching until restart', async () => {
    const { base, target, native } = await active();
    const sibling = storage(base, native); // another provider's view of the same scope
    await sibling.ready();
    native.locked = true;
    expect(() => target.readData('oauth-bound-', slot)).toThrow(NativeCredentialStoreError);
    expect(target.isReady()).toBe(false);
    expect(sibling.isReady()).toBe(false);
    native.locked = false;
    // Within the backoff the store stays closed (no tight retry loop against a locked keychain).
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/incomplete/);
    await wait(RECOVERY_MS + 10);
    expect(target.readData('oauth-bound-', slot)).toMatchObject({ tokens: { access_token: 'first' } });
    expect(target.isReady()).toBe(true);
    expect(sibling.readData('oauth-bound-', slot)).toMatchObject({ tokens: { access_token: 'first' } });
    await target.withExclusiveLock('oauth-test', () => target.writeDataDurable('oauth-bound-', slot, data('second')));
    expect(sibling.readData('oauth-bound-', slot)).toMatchObject({ tokens: { access_token: 'second' } });
  });

  it('recovers through the async path used by repository transactions', async () => {
    const { target, native } = await active();
    native.locked = true;
    expect(() => target.readData('oauth-bound-', slot)).toThrow();
    native.locked = false;
    await wait(RECOVERY_MS + 10);
    await target.withExclusiveLock('oauth-test', () => target.writeDataDurable('oauth-bound-', slot, data('second')));
    expect(target.readData('oauth-bound-', slot)).toMatchObject({ tokens: { access_token: 'second' } });
  });

  it('keeps the store closed while the keychain is still locked and retries after another backoff', async () => {
    const { target, native } = await active();
    native.locked = true;
    expect(() => target.readData('oauth-bound-', slot)).toThrow();
    await wait(RECOVERY_MS + 10);
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/incomplete/);
    native.locked = false;
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/incomplete/);
    await wait(RECOVERY_MS + 10);
    expect(target.readData('oauth-bound-', slot)).toMatchObject({ tokens: { access_token: 'first' } });
  });

  it('keeps the previous behaviour when recovery is disabled with 0', async () => {
    process.env[CREDENTIAL_RECOVERY_ENV] = '0';
    const { target, native } = await active();
    native.locked = true;
    expect(() => target.readData('oauth-bound-', slot)).toThrow();
    native.locked = false;
    await wait(RECOVERY_MS + 10);
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/incomplete/);
    expect(target.isReady()).toBe(false);
  });

  it('discards an uncommitted transaction whose native write failed', async () => {
    const { target, native } = await active();
    const before = new Map(native.entries);
    native.failWrites = true;
    await expect(
      target.withExclusiveLock('oauth-test', () => target.writeDataDurable('oauth-bound-', slot, data('lost'))),
    ).rejects.toThrow(NativeCredentialStoreError);
    native.failWrites = false;
    await wait(RECOVERY_MS + 10);
    expect(target.readData('oauth-bound-', slot)).toMatchObject({ tokens: { access_token: 'first' } });
    expect(native.entries).toEqual(before);
    expect(fs.readdirSync(path.join(target.getStorageDir(), '.native-oauth')).some((f) => f.endsWith('.intent'))).toBe(
      false,
    );
  });

  it('rolls a committed transaction forward when its cleanup failed', async () => {
    const { target, native } = await active();
    native.failDeletes = true; // previous revision chunks cannot be erased after the commit marker is published
    await expect(
      target.withExclusiveLock('oauth-test', () => target.writeDataDurable('oauth-bound-', slot, data('second'))),
    ).rejects.toThrow(NativeCredentialStoreError);
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/incomplete/);
    native.failDeletes = false;
    await wait(RECOVERY_MS + 10);
    expect(target.readData('oauth-bound-', slot)).toMatchObject({ tokens: { access_token: 'second' } });
    expect(native.entries.size).toBe(1);
  });

  it('keeps integrity failures latched until restart', async () => {
    const { target, native } = await active();
    const [key, value] = [...native.entries.entries()][0];
    native.entries.set(key, Buffer.from('tampered envelope').toString('base64'));
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/incomplete/);
    native.entries.set(key, value);
    await wait(RECOVERY_MS + 10);
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/incomplete/);
    expect(target.isReady()).toBe(false);
  });

  it('keeps a changed storage generation fatal', async () => {
    const { target, native } = await active();
    native.locked = true;
    expect(() => target.readData('oauth-bound-', slot)).toThrow();
    native.locked = false;
    // Another runtime activated the same storage meanwhile and fenced this writer with a new epoch.
    const stateFile = path.join(target.getStorageDir(), '.native-oauth', 'state.meta');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { epoch: string };
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, epoch: '00000000-0000-4000-8000-000000000000' }));
    await wait(RECOVERY_MS + 10);
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/restart/i);
    await wait(RECOVERY_MS + 10);
    expect(() => target.readData('oauth-bound-', slot)).toThrow(/restart/i);
    expect(target.isReady()).toBe(false);
    const failures = diagnostics('oauth.credential-store.recovery-failed');
    expect(failures).toHaveLength(1);
    expect(failures[0][2]).toMatchObject({ recoverable: false });
    expect(diagnostics('oauth.credential-store.recovered')).toHaveLength(0);
  });

  it('logs the sanitized cause once on failure and once on recovery', async () => {
    const { target, native } = await active();
    native.locked = true;
    for (let i = 0; i < 3; i++) expect(() => target.readData('oauth-bound-', slot)).toThrow();
    native.locked = false;
    await wait(RECOVERY_MS + 10);
    target.readData('oauth-bound-', slot);
    const failed = diagnostics('oauth.credential-store.failed');
    const recovered = diagnostics('oauth.credential-store.recovered');
    expect(failed).toHaveLength(1);
    expect(failed[0][0]).toBe('warn');
    expect(failed[0][2]).toMatchObject({
      domain: 'upstream-oauth',
      mode: 'native',
      recoverable: true,
      cause: { error: 'NativeCredentialStoreError', code: 'helper_timeout' },
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0][2]).toMatchObject({ domain: 'upstream-oauth', mode: 'native', attempts: 1 });
    expect(JSON.stringify(vi.mocked(writeLocalDiagnostic).mock.calls)).not.toMatch(/first|private-refresh-secret/);
  });

  it('heals an existing native-backed provider without reconnecting it', async () => {
    const base = directory();
    const native = new FlakyStore();
    const manager = AgentConfigManager.getInstance();
    const previous = manager.get('auth');
    manager.updateConfig({ auth: { ...previous, credentialStore: 'native' } });
    const config = {
      redirectUrl: 'https://proxy.example/oauth/callback/backend',
      authority: {
        owner: 'runtime-a',
        source: 'configured-source',
        configuration: 'security-configuration-a',
        route: { kind: 'http' as const, connectionKey: 'backend', url: 'https://resource.example/mcp' },
      },
    };
    await activateUpstreamOAuthStore({ baseDir: base, mode: 'native', nativeStore: native });
    const provider = new SDKOAuthClientProvider('backend', config, base);
    try {
      await provider.saveDiscoveryState({
        authorizationServerUrl: 'https://issuer.example',
        resourceMetadata: { resource: config.authority.route.url, authorization_servers: ['https://issuer.example'] },
        authorizationServerMetadata: {
          issuer: 'https://issuer.example',
          authorization_endpoint: 'https://issuer.example/authorize',
          token_endpoint: 'https://issuer.example/token',
          response_types_supported: ['code'],
        },
      });
      expect(() => provider.tokens()).not.toThrow();
      native.locked = true;
      expect(() => provider.tokens()).toThrow();
      native.locked = false;
      expect(() => provider.tokens()).toThrow(/incomplete/);
      await wait(RECOVERY_MS + 10);
      expect(() => provider.tokens()).not.toThrow();
      expect(provider.credentialSnapshot()).toBeDefined();
    } finally {
      await provider.shutdown();
      manager.updateConfig({ auth: previous });
    }
  });

  it('lets a provider created during the outage (reconnect, background retry) work after recovery', async () => {
    const base = directory();
    const native = new FlakyStore();
    const manager = AgentConfigManager.getInstance();
    const previous = manager.get('auth');
    manager.updateConfig({ auth: { ...previous, credentialStore: 'native' } });
    const config = {
      redirectUrl: 'https://proxy.example/oauth/callback/backend',
      authority: {
        owner: 'runtime-a',
        source: 'configured-source',
        configuration: 'security-configuration-a',
        route: { kind: 'http' as const, connectionKey: 'backend', url: 'https://resource.example/mcp' },
      },
    };
    const discovery = {
      authorizationServerUrl: 'https://issuer.example',
      resourceMetadata: { resource: config.authority.route.url, authorization_servers: ['https://issuer.example'] },
      authorizationServerMetadata: {
        issuer: 'https://issuer.example',
        authorization_endpoint: 'https://issuer.example/authorize',
        token_endpoint: 'https://issuer.example/token',
        response_types_supported: ['code'],
      },
    };
    await activateUpstreamOAuthStore({ baseDir: base, mode: 'native', nativeStore: native });
    const probe = storage(base, native);
    await probe.ready();
    await probe.withExclusiveLock('oauth-test', () => probe.writeDataDurable('oauth-bound-', slot, data('other')));
    native.locked = true;
    expect(() => probe.readData('oauth-bound-', slot)).toThrow();
    native.locked = false;
    const late = new SDKOAuthClientProvider('backend', config, base);
    try {
      await expect(late.saveDiscoveryState(discovery)).rejects.toThrow(/incomplete/);
      await wait(RECOVERY_MS + 10);
      await expect(late.saveDiscoveryState(discovery)).resolves.toBeUndefined();
      expect(() => late.tokens()).not.toThrow();
    } finally {
      await late.shutdown();
      manager.updateConfig({ auth: previous });
    }
  });
});
