/** agent-config: proactive refresh must never start more than one attempt per pause while the plan stays due. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROACTIVE_RETRY_DELAY_MS, refreshAhead, resetProactiveRefresh } from './proactiveRefresh.js';
import type { SDKOAuthClientProvider } from './sdkOAuthClientProvider.js';

const MINUTE = 60_000;

function stuckProvider(generation = 'generation-a') {
  // Expiry is 10 minutes away and never moves, whatever the refresh reports.
  const expiresAt = Date.now() + 10 * MINUTE;
  return {
    isShutdown: () => false,
    tokenLifetime: () => ({ obtainedAt: expiresAt - 86_400_000, expiresAt }),
    tokens: () => ({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r' }),
    credentialSnapshot: () => ({ generation, revision: 1 }),
  } as unknown as SDKOAuthClientProvider;
}

describe('proactive refresh retry bound (agent-config)', () => {
  const providers: SDKOAuthClientProvider[] = [];
  afterEach(() => {
    for (const provider of providers.splice(0)) resetProactiveRefresh(provider);
    vi.useRealTimers();
  });

  const run = async (outcome: 'resolve' | 'reject', count = 1, minutes = 31) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const start = vi.fn(() => (outcome === 'resolve' ? Promise.resolve('AUTHORIZED') : Promise.reject(new Error('x'))));
    const list = Array.from({ length: count }, () => stuckProvider());
    providers.push(...list);
    for (const provider of list) refreshAhead(provider, start);
    // Requests keep arriving every 10 s on every provider, and timers run.
    for (let elapsed = 0; elapsed < minutes * MINUTE; elapsed += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      for (const provider of list) refreshAhead(provider, start);
    }
    return start;
  };

  it('a successful start that does not move the expiry waits for the pause', async () => {
    const start = await run('resolve');
    // 1 immediately + 1 per 5 minutes over 31 minutes.
    expect(start.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(start.mock.calls.length).toBeLessThanOrEqual(1 + Math.floor((31 * MINUTE) / PROACTIVE_RETRY_DELAY_MS));
  });

  it('a failing start waits for the pause', async () => {
    const start = await run('reject');
    expect(start.mock.calls.length).toBeLessThanOrEqual(1 + Math.floor((31 * MINUTE) / PROACTIVE_RETRY_DELAY_MS));
  });

  it('several providers of one credential generation share the pause', async () => {
    const start = await run('resolve', 3);
    expect(start.mock.calls.length).toBeLessThanOrEqual(1 + Math.floor((31 * MINUTE) / PROACTIVE_RETRY_DELAY_MS));
  });
});
