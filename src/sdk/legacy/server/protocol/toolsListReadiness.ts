/**
 * agent-config: the first `tools/list` of a session waits for backends that are still starting.
 *
 * With async loading the HTTP listener accepts sessions before backends are connected, so an early
 * `tools/list` returned only the servers that happened to be ready and clients never refreshed it.
 * Only servers in `pending`/`loading` are awaited; `failed`, `awaiting_oauth` and `cancelled` servers
 * never block. The wait is bounded by `ONE_MCP_TOOLS_LIST_WAIT_MS` (default 10000, `0` disables).
 */
import { LoadingState, LoadingStateEvent, type LoadingStateTracker } from '@src/core/loading/loadingStateTracker.js';
import { McpLoadingManager } from '@src/core/loading/mcpLoadingManager.js';

export const TOOLS_LIST_WAIT_ENV = 'ONE_MCP_TOOLS_LIST_WAIT_MS';
export const DEFAULT_TOOLS_LIST_WAIT_MS = 10_000;

export function toolsListWaitMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[TOOLS_LIST_WAIT_ENV]?.trim();
  if (!raw) return DEFAULT_TOOLS_LIST_WAIT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_TOOLS_LIST_WAIT_MS;
}

function startingServers(tracker: LoadingStateTracker): number {
  let count = 0;
  for (const info of tracker.getAllServerStates().values())
    if (info.state === LoadingState.Pending || info.state === LoadingState.Loading) count++;
  return count;
}

function currentTracker(): LoadingStateTracker | undefined {
  try {
    return McpLoadingManager.current.getStateTracker();
  } catch {
    return undefined; // loading manager not initialized (legacy synchronous start): nothing to wait for
  }
}

/** Resolves when no backend is starting, after `timeoutMs`, or when `signal` aborts. */
export async function waitForStartingBackends(
  signal?: AbortSignal,
  timeoutMs: number = toolsListWaitMs(),
  tracker: LoadingStateTracker | undefined = currentTracker(),
): Promise<void> {
  if (!tracker || timeoutMs <= 0 || signal?.aborted || startingServers(tracker) === 0) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      tracker.off(LoadingStateEvent.ServerStateChanged, check);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const check = () => {
      if (startingServers(tracker) === 0) done();
    };
    const timer = setTimeout(done, timeoutMs);
    tracker.on(LoadingStateEvent.ServerStateChanged, check);
    signal?.addEventListener('abort', done, { once: true });
  });
}
