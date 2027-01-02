import { StepError } from '@wap/tool-adapters';
import type { CredentialRepo } from '../../db/repositories/credential-repo.js';
import type { LeaseTokenManager } from '../plugins/token-manager.js';
import { TrelloOAuthError, type TrelloOAuthClient } from './oauth-client.js';

const REFRESH_SKEW_MS = 60_000;
const LOCK_WAIT_SLACK_MS = 5_000;

export interface TrelloTokenManagerOptions {
  client: Pick<TrelloOAuthClient, 'refresh'>;
  credentials: Pick<CredentialRepo, 'rotatePersonalSecret' | 'markReconnectRequired'>;
  /** Unified DB-lease refresh owner (replaces Trello's legacy advisory-lock refresh path). */
  leaseTokenManager?: Pick<LeaseTokenManager, 'access'>;
  clock?: () => number;
  refreshTimeoutMs?: number;
  onReconnectRequired?: (userId: string) => void;
}

interface Cached {
  accessToken: string;
  expiresAt: number;
}

type RefreshResult =
  | { kind: 'token'; entry: Cached; refreshToken: string }
  | { kind: 'lost_grant'; marked: boolean };

/**
 * Manages personal Trello OAuth access/refresh tokens.
 *
 * - In production (DB-backed), ALL refreshes are delegated exclusively to
 *   `LeaseTokenManager.access` (single cross-process refresh owner via 30s DB
 *   leases; supports refresh-only legacy Trello grants without a stored
 *   `accessToken` and preserves `memberId`/`username`/`connectedAt`).
 * - Pure in-memory unit-test doubles without `leaseTokenManager` retain the
 *   in-process `inflight` + `rotatePersonalSecret` path.
 * - Transient failures (429, 5xx, network, abort) never revoke the grant or
 *   mark `reconnect_required`.
 */
export class TrelloTokenManager {
  private cache = new Map<string, Cached>();
  private inflight = new Map<string, Promise<Cached>>();
  private generation = new Map<string, number>();
  private refreshTokens = new Map<string, string>();
  private revokedConnections = new Set<string>();
  private clock: () => number;
  private refreshTimeoutMs: number;

  constructor(private options: TrelloTokenManagerOptions) {
    this.clock = options.clock ?? Date.now;
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? 10_000;
  }

  private failure(category: 'AUTH_ERROR' | 'NETWORK' | 'SERVER_ERROR' | 'RATE_LIMIT', statusCode?: number) {
    return new StepError({
      category,
      statusCode,
      retryable: false,
      details: { requestSent: false },
      message:
        category === 'AUTH_ERROR'
          ? 'Trello cần được kết nối lại.'
          : `Không làm mới được quyền truy cập Trello (${category}).`,
    });
  }

  forConnection(
    userId: string,
    credentialId: string,
    initialRefreshToken: string
  ): {
    getAccessToken(options?: {
      signal?: AbortSignal;
      forceRefresh?: boolean;
      failedAccessTokenHash?: string;
    }): Promise<string>;
  } {
    const key = `${userId}:${credentialId}`;
    if (!this.refreshTokens.has(key)) {
      this.refreshTokens.set(key, initialRefreshToken);
    }
    return {
      getAccessToken: (options) => {
        if (!this.refreshTokens.has(key)) this.refreshTokens.set(key, initialRefreshToken);
        return this.getAccessToken(userId, credentialId, options);
      },
    };
  }

  clear(userId: string): void {
    this.generation.set(userId, (this.generation.get(userId) ?? 0) + 1);
    const prefix = `${userId}:`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    for (const key of [...this.refreshTokens.keys()]) {
      if (key.startsWith(prefix)) this.refreshTokens.delete(key);
    }
    for (const key of [...this.revokedConnections]) {
      if (key.startsWith(prefix)) this.revokedConnections.delete(key);
    }
  }

  private async getAccessToken(
    userId: string,
    credentialId: string,
    options: { signal?: AbortSignal; forceRefresh?: boolean; failedAccessTokenHash?: string } = {}
  ): Promise<string> {
    if (options.signal?.aborted) throw this.failure('NETWORK');
    const key = `${userId}:${credentialId}`;

    if (this.revokedConnections.has(key)) {
      throw this.failure('AUTH_ERROR', 400);
    }

    if (this.options.leaseTokenManager) {
      const generation = this.generation.get(userId) ?? 0;
      const effectiveSignal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(this.refreshTimeoutMs + LOCK_WAIT_SLACK_MS)])
        : AbortSignal.timeout(this.refreshTimeoutMs + LOCK_WAIT_SLACK_MS);
      try {
        const managed = await this.options.leaseTokenManager.access({
          scope: {
            kind: 'native',
            service: 'trello',
            userId,
            workspaceId: null,
            expectedCredentialId: credentialId,
          },
          signal: effectiveSignal,
          ...(options.forceRefresh ? { forceRefresh: true } : {}),
          ...(options.failedAccessTokenHash ? { failedAccessTokenHash: options.failedAccessTokenHash } : {}),
        });
        if ((this.generation.get(userId) ?? 0) === generation) {
          this.cache.set(key, {
            accessToken: managed.accessToken,
            ...(managed.tokenExpiresAt ? { expiresAt: managed.tokenExpiresAt.getTime() } : { expiresAt: this.clock() + 3600_000 }),
          });
        }
        return managed.accessToken;
      } catch (err) {
        if ((this.generation.get(userId) ?? 0) === generation && err instanceof StepError && err.category === 'AUTH_ERROR') {
          this.cache.delete(key);
          this.refreshTokens.delete(key);
          this.revokedConnections.add(key);
          this.options.onReconnectRequired?.(userId);
        }
        if (err instanceof StepError) {
          if (err.code === 'CREDENTIAL_RESOLUTION_FAILED' && err.category === 'SERVER_ERROR') {
            throw err;
          }
          if (err.statusCode === 429) throw this.failure('RATE_LIMIT', 429);
          if (err.category === 'SERVER_ERROR') throw this.failure('SERVER_ERROR', err.statusCode);
          if (err.category === 'AUTH_ERROR') throw this.failure('AUTH_ERROR', err.statusCode ?? 400);
          throw this.failure('NETWORK', err.statusCode);
        }
        throw this.failure('NETWORK');
      }
    }

    const cached = this.cache.get(key);
    if (!options.forceRefresh && cached && cached.expiresAt - this.clock() > REFRESH_SKEW_MS) {
      return cached.accessToken;
    }

    let shared = this.inflight.get(key);
    if (!shared) {
      shared = this.refreshInMemory(userId, credentialId, key);
      this.inflight.set(key, shared);
      const settle = () => {
        if (this.inflight.get(key) === shared) this.inflight.delete(key);
      };
      shared.then(settle, settle);
    }

    return (await this.wait(shared, options.signal)).accessToken;
  }

  private async refreshInMemory(userId: string, credentialId: string, key: string): Promise<Cached> {
    if (this.revokedConnections.has(key)) {
      throw this.failure('AUTH_ERROR', 400);
    }

    const credentials = this.options.credentials;
    const generation = this.generation.get(userId) ?? 0;
    const currentRefreshToken = this.refreshTokens.get(key);
    if (!currentRefreshToken) throw this.failure('AUTH_ERROR', 400);

    let result: RefreshResult;
    let tokens: { accessToken: string; refreshToken?: string; expiresInSeconds: number };
    try {
      tokens = await this.options.client.refresh(
        currentRefreshToken,
        AbortSignal.timeout(this.refreshTimeoutMs)
      );
      if (typeof tokens.refreshToken !== 'string' || !tokens.refreshToken.trim()) {
        const marked = await credentials.markReconnectRequired('trello', userId, credentialId);
        result = { kind: 'lost_grant', marked };
      } else {
        const nextRefreshToken = tokens.refreshToken;
        const expiresAt = this.clock() + tokens.expiresInSeconds * 1000;
        const rotateResult = await credentials.rotatePersonalSecret({
          service: 'trello',
          userId,
          credentialId,
          previousRefreshToken: currentRefreshToken,
          nextRefreshToken,
        });
        if (rotateResult !== 'rotated') {
          const marked = await credentials.markReconnectRequired('trello', userId, credentialId);
          result = { kind: 'lost_grant', marked };
        } else {
          result = {
            kind: 'token',
            refreshToken: nextRefreshToken,
            entry: { accessToken: tokens.accessToken, expiresAt },
          };
        }
      }
    } catch (error) {
      if (error instanceof StepError) throw error;
      if (error instanceof TrelloOAuthError && error.kind === 'invalid_grant') {
        const marked = await credentials.markReconnectRequired('trello', userId, credentialId);
        result = { kind: 'lost_grant', marked };
      } else if (error instanceof TrelloOAuthError && error.status === 429) {
        throw this.failure('RATE_LIMIT', 429);
      } else if (error instanceof TrelloOAuthError && error.kind !== 'network') {
        throw this.failure('SERVER_ERROR', error.status);
      } else {
        throw this.failure('NETWORK');
      }
    }

    if ((this.generation.get(userId) ?? 0) === generation) {
      if (result.kind === 'token') {
        this.refreshTokens.set(key, result.refreshToken);
        this.cache.set(key, result.entry);
      } else {
        this.cache.delete(key);
        this.refreshTokens.delete(key);
        this.revokedConnections.add(key);
        if (result.marked) this.options.onReconnectRequired?.(userId);
      }
    }
    if (result.kind === 'lost_grant') throw this.failure('AUTH_ERROR', 400);
    return result.entry;
  }

  private wait<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return shared;
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(this.failure('NETWORK'));
      signal.addEventListener('abort', abort, { once: true });
      shared.then(
        (value) => {
          signal.removeEventListener('abort', abort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        }
      );
    });
  }
}
