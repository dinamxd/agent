/**
 * agent-config: proactive (ahead-of-expiry) refresh of upstream OAuth tokens.
 *
 * Upstream 0.40.0 refreshes only after the resource answered 401. Here the refresh starts earlier, when the
 * stored access token is close to its `expires_in`, either on the next request or from a timer. It runs through
 * the same coordinator (`authorizeUpstream` → `SDKOAuthClientProvider.authorize`), so it shares the single
 * in-process flight with reactive refreshes and all authority checks stay in force. A failed proactive refresh
 * never touches stored credentials beyond what the coordinator already does; it is retried after a pause.
 *
 * Threshold: `ONE_MCP_OAUTH_REFRESH_AHEAD_SECONDS` (default 3600, `0` disables). The effective lead time is
 * capped at half of the token lifetime, so short-lived tokens are not refreshed on every request.
 */
import type { SDKOAuthClientProvider } from './sdkOAuthClientProvider.js';

/** Starts a refresh through the coordinator (`authorizeUpstream`), supplied by `coordinatedOAuth.ts`. */
export type StartRefresh = (trigger: 'proactive' | 'expired') => Promise<unknown>;

export const REFRESH_AHEAD_ENV = 'ONE_MCP_OAUTH_REFRESH_AHEAD_SECONDS';
export const DEFAULT_REFRESH_AHEAD_SECONDS = 3600;
/** Pause after a failed proactive attempt. */
export const PROACTIVE_RETRY_DELAY_MS = 5 * 60 * 1000;
/** Timers re-evaluate at least this often, so shut-down providers are released and clock jumps are noticed. */
const MAX_TIMER_DELAY_MS = 15 * 60 * 1000;

export type RefreshPlan =
  { state: 'unknown' | 'disabled' } | { state: 'fresh' | 'ahead' | 'expired'; refreshAt: number; expiresAt: number };

interface ProactiveState {
  inFlight?: Promise<void>;
  retryAfter: number;
  timer?: ReturnType<typeof setTimeout>;
  timerAt?: number;
}

const states = new WeakMap<SDKOAuthClientProvider, ProactiveState>();

export function refreshAheadMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[REFRESH_AHEAD_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_REFRESH_AHEAD_SECONDS * 1000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds)) return DEFAULT_REFRESH_AHEAD_SECONDS * 1000;
  return Math.max(0, seconds) * 1000;
}

export function refreshPlan(provider: SDKOAuthClientProvider, now = Date.now()): RefreshPlan {
  const ahead = refreshAheadMs();
  if (ahead === 0) return { state: 'disabled' };
  const lifetime = provider.tokenLifetime();
  if (!lifetime || !provider.tokens()?.refresh_token) return { state: 'unknown' };
  const lead = Math.min(ahead, (lifetime.expiresAt - lifetime.obtainedAt) / 2);
  const refreshAt = lifetime.expiresAt - lead;
  if (now >= lifetime.expiresAt) return { state: 'expired', refreshAt, expiresAt: lifetime.expiresAt };
  if (now >= refreshAt) return { state: 'ahead', refreshAt, expiresAt: lifetime.expiresAt };
  return { state: 'fresh', refreshAt, expiresAt: lifetime.expiresAt };
}

function stateOf(provider: SDKOAuthClientProvider): ProactiveState {
  let state = states.get(provider);
  if (!state) {
    state = { retryAfter: 0 };
    states.set(provider, state);
  }
  return state;
}

/**
 * Called before every resource request and from the timer. Never throws and never blocks the request:
 * a request with a still valid token goes out immediately; an expired one gets a 401 and joins the same flight.
 */
export function refreshAhead(provider: SDKOAuthClientProvider, start: StartRefresh): void {
  try {
    if (provider.isShutdown()) return;
    const state = stateOf(provider);
    const plan = refreshPlan(provider);
    if (plan.state === 'ahead' || plan.state === 'expired') {
      if (!state.inFlight && Date.now() >= state.retryAfter) {
        state.inFlight = start(plan.state === 'expired' ? 'expired' : 'proactive')
          .then(
            () => {
              state.retryAfter = 0;
            },
            () => {
              // Credentials are left to the coordinator; only the next proactive attempt is delayed.
              state.retryAfter = Date.now() + PROACTIVE_RETRY_DELAY_MS;
            },
          )
          .finally(() => {
            state.inFlight = undefined;
            armTimer(provider, start);
          });
      }
    }
    armTimer(provider, start);
  } catch {
    // Proactive refresh is an optimisation; the reactive 401 path remains authoritative.
  }
}

function armTimer(provider: SDKOAuthClientProvider, start: StartRefresh): void {
  try {
    const state = stateOf(provider);
    if (provider.isShutdown()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = undefined;
      return;
    }
    // The running attempt re-arms the timer when it settles.
    if (state.inFlight) return;
    const plan = refreshPlan(provider);
    if (!('refreshAt' in plan)) return;
    const now = Date.now();
    const due = Math.max(plan.refreshAt, state.retryAfter, now);
    const at = Math.min(due, now + MAX_TIMER_DELAY_MS);
    if (state.timer && state.timerAt !== undefined && state.timerAt <= at) return;
    if (state.timer) clearTimeout(state.timer);
    state.timerAt = at;
    state.timer = setTimeout(
      () => {
        state.timer = undefined;
        state.timerAt = undefined;
        refreshAhead(provider, start);
      },
      Math.max(0, at - now),
    );
    state.timer.unref?.();
  } catch {
    // See refreshAhead.
  }
}

/** Test helper: forget timers and pauses for a provider. */
export function resetProactiveRefresh(provider: SDKOAuthClientProvider): void {
  const state = states.get(provider);
  if (state?.timer) clearTimeout(state.timer);
  states.delete(provider);
}
