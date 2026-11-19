/**
 * agent-config: local diagnostics for upstream OAuth token refresh.
 *
 * Events (level info, via writeLocalDiagnostic): `oauth.refresh.started`, `oauth.refresh.succeeded`,
 * `oauth.refresh.failed`. Fields are an allow-list of non-secret facts: server name, trigger, stage, check
 * name, HTTP status, normalized OAuth error code, durations and booleans. Token values, codes, client secrets
 * and response bodies are never passed to the logger.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { oauthAuthorityError } from '@src/auth/oauthAuthority.js';
import { readOAuthDiagnostic } from '@src/auth/oauthDiagnostics.js';
import { writeLocalDiagnostic } from '@src/logger/localDiagnostics.js';

/** Why a refresh was started: ahead of expiry, locally known expiry, resource 401/403, or anything else. */
export type RefreshTrigger = 'proactive' | 'expired' | '401' | 'other';

/** Facts gathered while one refresh operation runs (stored in the provider operation context). */
export interface RefreshDiagnostic {
  startedAt: number;
  tokenRequest?: boolean;
  httpStatus?: number;
  oauthError?: string;
  stage?: string;
  reason?: string;
  check?: string;
  refreshTokenReturned?: boolean;
  expiresIn?: number;
  saved?: boolean;
}

const OAUTH_ERROR_CODES = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'invalid_scope',
  'access_denied',
  'server_error',
]);

const triggers = new AsyncLocalStorage<RefreshTrigger>();

export function withRefreshTrigger<T>(trigger: RefreshTrigger, operation: () => T): T {
  return triggers.run(trigger, operation);
}

export function currentRefreshTrigger(): RefreshTrigger {
  return triggers.getStore() ?? 'other';
}

export function refreshStarted(serverName: string, trigger: RefreshTrigger): RefreshDiagnostic {
  writeLocalDiagnostic('info', 'oauth.refresh.started', { serverName, trigger });
  return { startedAt: Date.now() };
}

/** Records the token endpoint answer: status, normalized error code and whether a new refresh token came back. */
export async function noteTokenResponse(diagnostic: RefreshDiagnostic, response: Response): Promise<void> {
  diagnostic.tokenRequest = true;
  diagnostic.httpStatus = response.status;
  try {
    const body = (await response.clone().json()) as Record<string, unknown>;
    if (response.ok) {
      diagnostic.refreshTokenReturned = typeof body.refresh_token === 'string';
      if (typeof body.expires_in === 'number' && Number.isFinite(body.expires_in))
        diagnostic.expiresIn = body.expires_in;
    } else {
      diagnostic.stage = 'token_endpoint';
      const code = typeof body.error === 'string' ? body.error : undefined;
      diagnostic.oauthError = code && OAUTH_ERROR_CODES.has(code) ? code : 'other';
    }
  } catch {
    if (!response.ok) diagnostic.stage = 'token_endpoint';
  }
}

/** Records an endpoint failure (network, deadline, DNS pinning, request-side authority checks). */
export function noteEndpointError(diagnostic: RefreshDiagnostic, error: unknown): void {
  diagnostic.tokenRequest = true;
  if (diagnostic.stage) return;
  const classified = classify(error);
  diagnostic.stage = classified.stage;
  diagnostic.reason = classified.reason;
}

function classify(error: unknown): { stage: string; reason: string } {
  const message = error instanceof Error ? error.message : undefined;
  if (message === oauthAuthorityError().message) return { stage: 'authority', reason: 'authority_mismatch' };
  const diagnostic = readOAuthDiagnostic(message);
  if (diagnostic) return { stage: diagnostic.stage, reason: diagnostic.reason };
  if (error instanceof Error && error.name === 'AbortError') return { stage: 'aborted', reason: 'aborted' };
  return { stage: 'unknown', reason: error instanceof Error ? error.name : 'unknown' };
}

/** Logs the outcome of the refresh flight owned by this process. */
export function refreshFinished(
  serverName: string,
  trigger: RefreshTrigger,
  diagnostic: RefreshDiagnostic,
  outcome: { result?: 'AUTHORIZED' | 'REDIRECT'; error?: unknown },
): void {
  const durationMs = Date.now() - diagnostic.startedAt;
  if (outcome.result === 'AUTHORIZED' && diagnostic.saved) {
    writeLocalDiagnostic('info', 'oauth.refresh.succeeded', {
      serverName,
      trigger,
      durationMs,
      rotated: diagnostic.refreshTokenReturned === true, // key avoids the sanitizer's /token/ redaction
      ...(diagnostic.expiresIn === undefined ? {} : { expiresInSeconds: diagnostic.expiresIn }),
    });
    return;
  }
  let stage = diagnostic.stage;
  let reason = diagnostic.reason;
  if (outcome.result === 'REDIRECT') {
    stage ??= 'token_endpoint';
    reason ??= 'rejected_login_required';
  } else if (outcome.result === 'AUTHORIZED') {
    stage ??= 'unknown';
    reason ??= 'authorized_without_refresh';
  } else if (!stage) {
    const classified = classify(outcome.error);
    stage = diagnostic.tokenRequest ? classified.stage : 'before_token_request';
    reason = classified.reason;
  }
  writeLocalDiagnostic('info', 'oauth.refresh.failed', {
    serverName,
    trigger,
    durationMs,
    stage,
    ...(reason === undefined ? {} : { reason }),
    ...(diagnostic.check === undefined ? {} : { check: diagnostic.check }),
    ...(diagnostic.httpStatus === undefined ? {} : { httpStatus: diagnostic.httpStatus }),
    ...(diagnostic.oauthError === undefined ? {} : { oauthError: diagnostic.oauthError }),
    loginRequired: outcome.result === 'REDIRECT',
  });
}
