import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SafeHttpClient,
  StepError,
  encryptCredentials,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import type { CredentialBinding, TokenEndpointAuthMethod } from '@wap/tool-schemas';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { ExternalConnectorRepo } from '../../src/db/repositories/external-connector-repo.js';
import type { ConnectorActor } from '../../src/services/external/policy.js';
import {
  ConnectorCredentialError,
  ExternalCredentialVault,
  type ActiveDispatchSecret,
  type RefreshLeaseSnapshot,
} from '../../src/services/external/credentials.js';
import { computeSha256Hex } from '../../src/services/plugins/oauth-engine.js';
import {
  ExternalVaultLeaseStore,
  LeaseTokenManager,
  NativeServiceCredentialLeaseStore,
  type AcquireAccessTokenScope,
  type AcquireLeaseResult,
  type AcquiredRefreshLease,
  type CurrentTokenSnapshot,
  type TokenLeaseStore,
} from '../../src/services/plugins/token-manager.js';

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

const LIVE_POLICY: AddressPolicyConfig = {
  mode: 'live',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: false,
};

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    await handler(req, res, Buffer.concat(chunks).toString('utf8'));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface FakeLeaseRecord {
  credentialId: string;
  identityVersion: number;
  status: 'active' | 'reconnect_required' | 'revoked' | 'missing';
  payload: Record<string, unknown>;
  tokenExpiresAt: Date | null;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string | null;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  rotatingRefreshTokens: boolean;
  refreshState: 'idle' | 'refreshing';
  refreshAttemptId: string | null;
  leaseExpiresAt: Date | null;
  leaseExpired: boolean;
}

function createFakeLeaseStore(
  initial: Partial<FakeLeaseRecord> & { tokenUrl: string },
  options?: {
    onReadCurrent?: (
      scope: AcquireAccessTokenScope,
      record: FakeLeaseRecord,
      readCount: number,
    ) => Promise<void> | void;
    onBeforeAcquire?: (
      scope: AcquireAccessTokenScope,
      record: FakeLeaseRecord,
      acquireCount: number,
    ) => Promise<AcquireLeaseResult | undefined> | AcquireLeaseResult | undefined;
    nowMs?: () => number;
  },
) {
  const now = options?.nowMs ?? Date.now;
  const record: FakeLeaseRecord = {
    credentialId: initial.credentialId ?? '11111111-1111-4111-8111-111111111111',
    identityVersion: initial.identityVersion ?? 1,
    status: initial.status ?? 'active',
    payload: { ...(initial.payload ?? {}) },
    tokenExpiresAt: initial.tokenExpiresAt ?? null,
    tokenUrl: initial.tokenUrl,
    clientId: initial.clientId ?? 'demo-client',
    clientSecret: initial.clientSecret,
    tokenEndpointAuthMethod: initial.tokenEndpointAuthMethod ?? 'none',
    rotatingRefreshTokens: initial.rotatingRefreshTokens ?? true,
    refreshState: initial.refreshState ?? 'idle',
    refreshAttemptId: initial.refreshAttemptId ?? null,
    leaseExpiresAt: initial.leaseExpiresAt ?? null,
    leaseExpired: initial.leaseExpired ?? false,
  };

  let readCount = 0;
  let acquireCount = 0;
  const calls = {
    leasesGranted: 0,
    invalidateOnAuthError: [] as Array<{ attemptId: string; identityVersion: number; reason?: string }>,
    releaseOrInvalidateOnFailure: [] as Array<{
      attemptId: string;
      rotatingRefreshTokens: boolean;
      reason: string;
    }>,
    cleanupExpiredLease: 0,
    commitRefresh: [] as Array<{ attemptId: string; payload: Record<string, unknown> }>,
  };

  const store: TokenLeaseStore = {
    async readCurrent(scope): Promise<CurrentTokenSnapshot> {
      readCount++;
      await options?.onReadCurrent?.(scope, record, readCount);
      const accessToken =
        typeof record.payload.accessToken === 'string'
          ? record.payload.accessToken
          : typeof record.payload.access_token === 'string'
            ? record.payload.access_token
            : null;
      const refreshToken =
        typeof record.payload.refreshToken === 'string'
          ? record.payload.refreshToken
          : typeof record.payload.refresh_token === 'string'
            ? record.payload.refresh_token
            : null;
      return {
        credentialId: record.credentialId,
        identityVersion: record.identityVersion,
        status: record.status,
        accessToken,
        refreshToken,
        tokenExpiresAt: record.tokenExpiresAt,
        refreshState: record.refreshState,
        leaseExpired: record.leaseExpired,
      };
    },

    async acquireLease(scope, leaseTtlMs, acquireOptions): Promise<AcquireLeaseResult> {
      acquireCount++;
      const overridden = await options?.onBeforeAcquire?.(scope, record, acquireCount);
      if (overridden) return overridden;

      if (record.status !== 'active') {
        return { kind: 'inactive_or_missing' };
      }
      if (record.refreshState === 'refreshing') {
        return record.leaseExpired
          ? { kind: 'lease_expired', credentialId: record.credentialId }
          : { kind: 'lease_active' };
      }
      const accessToken =
        typeof record.payload.accessToken === 'string'
          ? record.payload.accessToken
          : typeof record.payload.access_token === 'string'
            ? record.payload.access_token
            : null;
      const refreshToken =
        typeof record.payload.refreshToken === 'string'
          ? record.payload.refreshToken
          : typeof record.payload.refresh_token === 'string'
            ? record.payload.refresh_token
            : '';
      if (acquireOptions?.shouldAcquireLease) {
        const shouldAcquire = acquireOptions.shouldAcquireLease({
          credentialId: record.credentialId,
          identityVersion: record.identityVersion,
          status: record.status,
          accessToken,
          refreshToken: refreshToken || null,
          tokenExpiresAt: record.tokenExpiresAt,
          refreshState: record.refreshState,
          leaseExpired: record.leaseExpired,
        });
        if (!shouldAcquire) {
          return { kind: 'already_fresh' };
        }
      }
      const attemptId = randomUUID();
      const leaseExpiresAt = new Date(now() + leaseTtlMs);
      record.refreshState = 'refreshing';
      record.refreshAttemptId = attemptId;
      record.leaseExpiresAt = leaseExpiresAt;
      record.leaseExpired = false;
      calls.leasesGranted++;
      return {
        kind: 'acquired',
        lease: {
          credentialId: record.credentialId,
          identityVersion: record.identityVersion,
          refreshAttemptId: attemptId,
          leaseExpiresAt,
          tokenUrl: record.tokenUrl,
          clientId: record.clientId,
          ...(record.clientSecret !== undefined ? { clientSecret: record.clientSecret } : {}),
          tokenEndpointAuthMethod: record.tokenEndpointAuthMethod,
          rotatingRefreshTokens: record.rotatingRefreshTokens,
          refreshToken,
          existingPayload: { ...record.payload },
          currentAccessToken: accessToken,
          currentTokenExpiresAt: record.tokenExpiresAt,
        },
      };
    },

    async commitRefresh(_scope, lease, nextPayload, tokenExpiresAt) {
      calls.commitRefresh.push({
        attemptId: lease.refreshAttemptId,
        payload: { ...nextPayload },
      });
      if (
        record.status !== 'active' ||
        record.refreshState !== 'refreshing' ||
        record.refreshAttemptId !== lease.refreshAttemptId ||
        record.identityVersion !== lease.identityVersion ||
        record.leaseExpired
      ) {
        return { committed: false };
      }
      record.payload = { ...nextPayload };
      record.tokenExpiresAt = tokenExpiresAt;
      record.refreshState = 'idle';
      record.refreshAttemptId = null;
      record.leaseExpiresAt = null;
      record.leaseExpired = false;
      return { committed: true };
    },

    async invalidateOnAuthError(_scope, lease, reason) {
      calls.invalidateOnAuthError.push({
        attemptId: lease.refreshAttemptId,
        identityVersion: lease.identityVersion,
        reason,
      });
      if (
        record.refreshState !== 'refreshing' ||
        record.refreshAttemptId !== lease.refreshAttemptId ||
        record.identityVersion !== lease.identityVersion
      ) {
        return { action: 'noop' };
      }
      record.status = 'reconnect_required';
      record.identityVersion += 1;
      record.payload = {};
      record.tokenExpiresAt = null;
      record.refreshState = 'idle';
      record.refreshAttemptId = null;
      record.leaseExpiresAt = null;
      record.leaseExpired = false;
      return { action: 'invalidated' };
    },

    async releaseOrInvalidateOnFailure(_scope, lease, opts) {
      calls.releaseOrInvalidateOnFailure.push({
        attemptId: lease.refreshAttemptId,
        rotatingRefreshTokens: opts.rotatingRefreshTokens,
        reason: opts.reason,
      });
      if (
        record.refreshState !== 'refreshing' ||
        record.refreshAttemptId !== lease.refreshAttemptId ||
        record.identityVersion !== lease.identityVersion
      ) {
        return { action: 'noop' };
      }
      if (opts.rotatingRefreshTokens) {
        record.status = 'reconnect_required';
        record.identityVersion += 1;
        record.payload = {};
        record.tokenExpiresAt = null;
        record.refreshState = 'idle';
        record.refreshAttemptId = null;
        record.leaseExpiresAt = null;
        return { action: 'invalidated' };
      }
      record.refreshState = 'idle';
      record.refreshAttemptId = null;
      record.leaseExpiresAt = null;
      return { action: 'released' };
    },

    async cleanupExpiredLease() {
      calls.cleanupExpiredLease++;
      if (record.refreshState !== 'refreshing') {
        return { action: 'noop' };
      }
      if (!record.leaseExpired) {
        return { action: 'active_lease' };
      }
      if (record.rotatingRefreshTokens) {
        record.status = 'reconnect_required';
        record.identityVersion += 1;
        record.payload = {};
        record.tokenExpiresAt = null;
        record.refreshState = 'idle';
        record.refreshAttemptId = null;
        record.leaseExpiresAt = null;
        record.leaseExpired = false;
        return { action: 'invalidated' };
      }
      record.refreshState = 'idle';
      record.refreshAttemptId = null;
      record.leaseExpiresAt = null;
      record.leaseExpired = false;
      return { action: 'released' };
    },
  };

  return { store, record, calls };
}

function makeNativeScope(
  overrides?: Partial<Extract<AcquireAccessTokenScope, { kind: 'native' }>>,
): Extract<AcquireAccessTokenScope, { kind: 'native' }> {
  return {
    kind: 'native',
    service: 'demo_plugin',
    userId: '22222222-2222-4222-8222-222222222222',
    workspaceId: null,
    ...overrides,
  };
}

function makeExternalScope(
  actorUserId = '33333333-3333-4333-8333-333333333333',
): Extract<AcquireAccessTokenScope, { kind: 'external' }> {
  return {
    kind: 'external',
    connectorId: '44444444-4444-4444-8444-444444444444',
    actor: {
      userId: actorUserId,
      workspaceMode: 'organization',
      workspaceId: '55555555-5555-4555-8555-555555555555',
      orgRole: 'member',
      membershipStatus: 'active',
    },
  };
}

describe('Task 4B: LeaseTokenManager unit + loopback HTTP tests', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('1. fast path returns valid unexpired token with 0 HTTP calls; forceRefresh with matching vs changed failedAccessTokenHash', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res, bodyText) => {
      httpHits++;
      const form = new URLSearchParams(bodyText);
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(form.get('refresh_token')).toBe('rt-initial');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'at-refreshed-1',
          token_type: 'Bearer',
          refresh_token: 'rt-rotated-1',
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    let nowMs = 1_700_000_000_000;
    const { store, record } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        payload: {
          access_token: 'at-valid-1',
          refresh_token: 'rt-initial',
        },
        tokenExpiresAt: new Date(nowMs + 300_000),
      },
      { nowMs: () => nowMs },
    );

    const manager = new LeaseTokenManager({
      nativeStore: store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    const scope = makeNativeScope();

    // Pre-aborted signal rejects immediately without touching store or HTTP
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(manager.access({ scope, signal: preAborted.signal })).rejects.toMatchObject({
      category: 'NETWORK',
      retryable: false,
      details: { requestSent: false, aborted: true },
    });
    expect(httpHits).toBe(0);

    // Unexpired fast path (supports snake_case access_token too) -> 0 HTTP calls
    const fast = await manager.access({ scope, signal: AbortSignal.timeout(3000) });
    expect(fast.accessToken).toBe('at-valid-1');
    expect(fast.accessTokenHash).toBe(computeSha256Hex('at-valid-1'));
    expect(httpHits).toBe(0);

    // forceRefresh with DIFFERENT failedAccessTokenHash -> already changed -> 0 HTTP calls
    const alreadyRotated = await manager.access({
      scope,
      signal: AbortSignal.timeout(3000),
      forceRefresh: true,
      failedAccessTokenHash: computeSha256Hex('some-older-token'),
    });
    expect(alreadyRotated.accessToken).toBe('at-valid-1');
    expect(httpHits).toBe(0);

    // forceRefresh with MATCHING failedAccessTokenHash -> refreshes exactly once
    const forced = await manager.access({
      scope,
      signal: AbortSignal.timeout(3000),
      forceRefresh: true,
      failedAccessTokenHash: computeSha256Hex('at-valid-1'),
    });
    expect(forced.accessToken).toBe('at-refreshed-1');
    expect(forced.accessTokenHash).toBe(computeSha256Hex('at-refreshed-1'));
    expect(httpHits).toBe(1);
    expect(record.refreshState).toBe('idle');
    expect(record.payload.refreshToken).toBe('rt-rotated-1');

    // Expired token without refreshToken fails closed with OAUTH_RECONNECT_REQUIRED
    record.payload = { accessToken: 'at-expired-no-rt' };
    record.tokenExpiresAt = new Date(nowMs - 1_000);
    await expect(
      manager.access({ scope, signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'OAUTH_RECONNECT_REQUIRED',
      statusCode: 401,
      retryable: false,
      details: { requestSent: false },
    });
    expect(httpHits).toBe(1);
  });

  it('2. 10 concurrent callers share 1 loopback POST refresh_token and each re-verifies its own readCurrent (binding/actor isolation)', async () => {
    let httpHits = 0;
    let releaseHttp!: () => void;
    const httpArrived = new Promise<void>((resolve) => {
      const orig = releaseHttp;
      void orig;
      releaseHttp = resolve;
    });
    let signalHttpArrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      signalHttpArrived = resolve;
    });

    const server = await startLoopbackServer(async (req, res, bodyText) => {
      httpHits++;
      const form = new URLSearchParams(bodyText);
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(req.headers.authorization).toMatch(/^Basic /);
      signalHttpArrived();
      await new Promise<void>((resolve) => {
        releaseHttp = resolve;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'at-singleflight-fresh',
          token_type: 'Bearer',
          refresh_token: 'rt-singleflight-fresh',
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const disabledActorId = '99999999-9999-4999-8999-999999999999';
    const staleBindingUserId = '88888888-8888-4888-8888-888888888888';
    let disabledAfterLeaderStarted = false;

    const { store, record } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        clientId: 'conf-client',
        clientSecret: 'conf-secret',
        tokenEndpointAuthMethod: 'client_secret_basic',
        payload: {
          accessToken: 'at-stale',
          refreshToken: 'rt-stale',
        },
        tokenExpiresAt: new Date(nowMs - 5_000),
      },
      {
        nowMs: () => nowMs,
        onReadCurrent(scope) {
          if (scope.kind === 'external' && scope.actor.userId === disabledActorId && disabledAfterLeaderStarted) {
            throw new StepError({
              message: 'Actor permission denied',
              category: 'AUTH_ERROR',
              code: 'CREDENTIAL_BINDING_MISMATCH',
              statusCode: 401,
              retryable: false,
              details: { code: 'CREDENTIAL_BINDING_MISMATCH', reason: 'actor_permission_denied', requestSent: false },
            });
          }
          if (
            scope.kind === 'external' &&
            scope.actor.userId === staleBindingUserId &&
            scope.expectedBinding &&
            disabledAfterLeaderStarted
          ) {
            throw new StepError({
              message: 'Pinned binding mismatch',
              category: 'AUTH_ERROR',
              code: 'CREDENTIAL_BINDING_MISMATCH',
              statusCode: 401,
              retryable: false,
              details: { code: 'CREDENTIAL_BINDING_MISMATCH', reason: 'pinned_binding_mismatch', requestSent: false },
            });
          }
        },
      },
    );

    const manager = new LeaseTokenManager({
      externalStore: store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    // 10 active callers concurrently
    const callers = Array.from({ length: 10 }, (_, idx) =>
      manager.access({
        scope: makeExternalScope(`33333333-3333-4333-8333-33333333330${idx}`),
        signal: AbortSignal.timeout(5000),
      }),
    );

    // Also include a disabled-mid-flight actor and a stale-binding actor joining the SAME singleflight,
    // plus a waiter whose own signal aborts mid-wait without aborting the leader!
    const disabledWaiter = manager.access({
      scope: makeExternalScope(disabledActorId),
      signal: AbortSignal.timeout(5000),
    });
    const staleBinding: CredentialBinding = {
      connectorId: '44444444-4444-4444-8444-444444444444',
      credentialId: record.credentialId,
      identityVersion: 1,
      endpointOrigin: 'https://api.example.com',
      authConfigHash: 'a'.repeat(64),
      authConfigVersion: 1,
    };
    const staleBindingWaiter = manager.access({
      scope: { ...makeExternalScope(staleBindingUserId), expectedBinding: staleBinding },
      signal: AbortSignal.timeout(5000),
    });
    const abortedWaiterCtrl = new AbortController();
    const abortedWaiter = manager.access({
      scope: makeExternalScope('77777777-7777-4777-8777-777777777777'),
      signal: abortedWaiterCtrl.signal,
    });

    await arrivedPromise;
    disabledAfterLeaderStarted = true;
    abortedWaiterCtrl.abort();
    await expect(abortedWaiter).rejects.toMatchObject({
      category: 'NETWORK',
      details: { requestSent: false, aborted: true },
    });

    releaseHttp();
    void httpArrived;

    const results = await Promise.all(callers);
    expect(httpHits).toBe(1);
    for (const r of results) {
      expect(r.accessToken).toBe('at-singleflight-fresh');
      expect(r.accessTokenHash).toBe(computeSha256Hex('at-singleflight-fresh'));
    }

    await expect(disabledWaiter).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'CREDENTIAL_BINDING_MISMATCH',
    });
    await expect(staleBindingWaiter).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'CREDENTIAL_BINDING_MISMATCH',
    });
  });

  it('3. cross-process waiter polls with AbortSignal support without issuing a 2nd HTTP call and cleans timers on abort', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'unexpected', token_type: 'Bearer' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    let pollCount = 0;
    const { store, record } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        payload: { accessToken: 'at-old', refreshToken: 'rt-old' },
        tokenExpiresAt: new Date(nowMs - 1_000),
        refreshState: 'refreshing',
        refreshAttemptId: randomUUID(),
        leaseExpiresAt: new Date(nowMs + 30_000),
      },
      {
        nowMs: () => nowMs,
        onReadCurrent(_scope, rec) {
          pollCount++;
          // Initial read (#1) + 1st sleep poll (#2) see old expired token; 2nd sleep poll (#3) sees fresh token committed by peer process
          if (pollCount >= 3) {
            rec.payload = { accessToken: 'at-peer-refreshed', refreshToken: 'rt-peer' };
            rec.tokenExpiresAt = new Date(nowMs + 3_600_000);
            rec.refreshState = 'idle';
            rec.refreshAttemptId = null;
            rec.leaseExpiresAt = null;
          }
        },
      },
    );

    const manager = new LeaseTokenManager({
      nativeStore: store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
      waitScheduleMs: [15, 15],
      maxWaitMs: 2_000,
    });

    const token = await manager.access({
      scope: makeNativeScope(),
      signal: AbortSignal.timeout(3000),
    });
    expect(token.accessToken).toBe('at-peer-refreshed');
    expect(httpHits).toBe(0);
    expect(pollCount).toBeGreaterThanOrEqual(3);

    // Abort mid-sleep cleanly without leaking timers
    pollCount = 0;
    record.payload = { accessToken: 'at-old-2', refreshToken: 'rt-old-2' };
    record.tokenExpiresAt = new Date(nowMs - 1_000);
    record.refreshState = 'refreshing';
    record.refreshAttemptId = randomUUID();
    record.leaseExpiresAt = new Date(nowMs + 30_000);

    let sleepStarted = false;
    const abortingStore: TokenLeaseStore = {
      ...store,
      async readCurrent() {
        return {
          credentialId: record.credentialId,
          identityVersion: record.identityVersion,
          status: 'active',
          accessToken: 'at-old-2',
          refreshToken: 'rt-old-2',
          tokenExpiresAt: new Date(nowMs - 1_000),
        };
      },
      async acquireLease() {
        sleepStarted = true;
        return { kind: 'lease_active' };
      },
    };

    const abortCtrl = new AbortController();
    const slowWaitManager = new LeaseTokenManager({
      nativeStore: abortingStore,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
      waitScheduleMs: [5_000],
      maxWaitMs: 10_000,
    });

    const pending = slowWaitManager.access({
      scope: makeNativeScope(),
      signal: abortCtrl.signal,
    });

    // Wait until acquireLease returned lease_active and entered sleep
    while (!sleepStarted) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const startedAt = Date.now();
    abortCtrl.abort();
    await expect(pending).rejects.toMatchObject({
      category: 'NETWORK',
      retryable: false,
      details: { requestSent: false, aborted: true },
    });
    expect(Date.now() - startedAt).toBeLessThan(500);

    // Wait deadline exceeded -> OAUTH_REFRESH_WAIT_TIMEOUT
    const timeoutManager = new LeaseTokenManager({
      nativeStore: abortingStore,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
      waitScheduleMs: [20, 20],
      maxWaitMs: 60,
    });
    await expect(
      timeoutManager.access({ scope: makeNativeScope(), signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'NETWORK',
      code: 'OAUTH_REFRESH_WAIT_TIMEOUT',
      statusCode: 504,
      retryable: true,
      details: { requestSent: false },
    });
  });

  it('4. terminal 400 invalid_grant calls invalidateOnAuthError CAS and late error after identityVersion bump is noop', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'invalid_grant',
          access_token: 'secret-body-leak-test',
          refresh_token: 'secret-refresh-leak-test',
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const { store, record, calls } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        payload: { accessToken: 'at-exp', refreshToken: 'rt-revoked' },
        tokenExpiresAt: new Date(nowMs - 1_000),
      },
      { nowMs: () => nowMs },
    );

    const manager = new LeaseTokenManager({
      externalStore: store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    let err: unknown;
    try {
      await manager.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3000) });
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(StepError);
    const stepErr = err as StepError;
    expect(stepErr.category).toBe('AUTH_ERROR');
    expect(stepErr.code).toBe('OAUTH_RECONNECT_REQUIRED');
    expect(stepErr.statusCode).toBe(401);
    expect(stepErr.retryable).toBe(false);
    expect(stepErr.details).toMatchObject({ requestSent: false, oauthError: 'invalid_grant' });
    expect(stepErr.message).not.toContain('secret-body-leak-test');
    expect(calls.invalidateOnAuthError).toHaveLength(1);
    expect(record.status).toBe('reconnect_required');
    expect(record.refreshState).toBe('idle');
    expect(record.identityVersion).toBe(2);

    // Late invalid_grant arriving after reconnect (identityVersion bumped!) must be noop and leave new grant untouched
    const slowServer = await startLoopbackServer(async (_req, res) => {
      // Simulate reconnect happening while refresh HTTP is in flight
      record.identityVersion = 3;
      record.status = 'active';
      record.payload = { accessToken: 'at-reconnected-new', refreshToken: 'rt-reconnected-new' };
      record.tokenExpiresAt = new Date(nowMs + 3_600_000);
      record.refreshState = 'idle';
      record.refreshAttemptId = null;
      record.leaseExpiresAt = null;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
    });
    cleanups.push(() => slowServer.close());

    record.tokenUrl = `${slowServer.baseUrl}/token`;
    record.status = 'active';
    record.identityVersion = 2;
    record.payload = { accessToken: 'at-old-v2', refreshToken: 'rt-old-v2' };
    record.tokenExpiresAt = new Date(nowMs - 1_000);

    await expect(
      manager.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'OAUTH_RECONNECT_REQUIRED',
      statusCode: 401,
    });
    expect(record.status).toBe('active');
    expect(record.identityVersion).toBe(3);
    expect(record.payload.accessToken).toBe('at-reconnected-new');
  });

  it('5. post-dispatch 500/timeout invalidates rotating refresh tokens and preserves non-rotating refresh tokens', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'server_error' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;

    // Rotating (default true) -> invalidates grant & throws OAUTH_RECONNECT_REQUIRED
    const rotating = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        rotatingRefreshTokens: true,
        payload: { accessToken: 'at-1', refreshToken: 'rt-1' },
        tokenExpiresAt: new Date(nowMs - 1_000),
      },
      { nowMs: () => nowMs },
    );
    const rotManager = new LeaseTokenManager({
      externalStore: rotating.store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });
    await expect(
      rotManager.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'OAUTH_RECONNECT_REQUIRED',
      statusCode: 401,
      retryable: false,
      details: { requestSent: false },
    });
    expect(rotating.calls.releaseOrInvalidateOnFailure[0]).toMatchObject({
      rotatingRefreshTokens: true,
    });
    expect(rotating.record.status).toBe('reconnect_required');

    // Non-rotating -> releases lease to idle preserving token & throws OAUTH_REFRESH_TRANSIENT_ERROR
    const nonRotating = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        rotatingRefreshTokens: false,
        payload: { accessToken: 'at-nr', refreshToken: 'rt-nr' },
        tokenExpiresAt: new Date(nowMs - 1_000),
      },
      { nowMs: () => nowMs },
    );
    const nonRotManager = new LeaseTokenManager({
      externalStore: nonRotating.store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });
    await expect(
      nonRotManager.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'NETWORK',
      code: 'OAUTH_REFRESH_TRANSIENT_ERROR',
      statusCode: 502,
      retryable: true,
      details: { requestSent: false },
    });
    expect(nonRotating.calls.releaseOrInvalidateOnFailure[0]).toMatchObject({
      rotatingRefreshTokens: false,
    });
    expect(nonRotating.record.status).toBe('active');
    expect(nonRotating.record.refreshState).toBe('idle');
    expect(nonRotating.record.payload.refreshToken).toBe('rt-nr');
  });

  it('6. pre-dispatch block (requestSent: false) releases lease back to idle even when rotatingRefreshTokens is true', async () => {
    const httpClient = new SafeHttpClient({ policy: LIVE_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const { store, record, calls } = createFakeLeaseStore(
      {
        // Loopback blocked by LIVE_POLICY before any byte leaves socket (requestSent === false)
        tokenUrl: 'http://127.0.0.1:19999/token',
        rotatingRefreshTokens: true,
        payload: { accessToken: 'at-1', refreshToken: 'rt-1' },
        tokenExpiresAt: new Date(nowMs - 1_000),
      },
      { nowMs: () => nowMs },
    );

    const manager = new LeaseTokenManager({
      externalStore: store,
      httpClient,
      addressPolicy: LIVE_POLICY,
      clock: () => nowMs,
    });

    await expect(
      manager.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      code: 'EGRESS_BLOCKED',
      retryable: false,
      details: { requestSent: false },
    });
    expect(calls.releaseOrInvalidateOnFailure).toHaveLength(1);
    expect(calls.releaseOrInvalidateOnFailure[0]).toMatchObject({
      rotatingRefreshTokens: false,
      reason: 'refresh_pre_dispatch_error',
    });
    expect(record.status).toBe('active');
    expect(record.refreshState).toBe('idle');
    expect(record.payload.refreshToken).toBe('rt-1');
  });

  it('7. expired lease branch invalidates rotating credentials and releases+recovers non-rotating credentials (max 1 retry)', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'at-recovered-nonrot',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;

    // Rotating expired lease -> invalidated -> OAUTH_RECONNECT_REQUIRED
    const rotExpired = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        rotatingRefreshTokens: true,
        payload: { accessToken: 'at-old', refreshToken: 'rt-old' },
        tokenExpiresAt: new Date(nowMs - 1_000),
        refreshState: 'refreshing',
        refreshAttemptId: randomUUID(),
        leaseExpiresAt: new Date(nowMs - 5_000),
        leaseExpired: true,
      },
      { nowMs: () => nowMs },
    );
    const rotMgr = new LeaseTokenManager({
      nativeStore: rotExpired.store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });
    await expect(
      rotMgr.access({ scope: makeNativeScope(), signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'OAUTH_RECONNECT_REQUIRED',
      statusCode: 401,
      details: { requestSent: false },
    });
    expect(rotExpired.calls.cleanupExpiredLease).toBe(1);
    expect(rotExpired.record.status).toBe('reconnect_required');
    expect(httpHits).toBe(0);

    // Non-rotating expired lease -> released -> acquires fresh lease and succeeds
    const nonRotExpired = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        rotatingRefreshTokens: false,
        payload: { accessToken: 'at-old', refreshToken: 'rt-nonrot-keep' },
        tokenExpiresAt: new Date(nowMs - 1_000),
        refreshState: 'refreshing',
        refreshAttemptId: randomUUID(),
        leaseExpiresAt: new Date(nowMs - 5_000),
        leaseExpired: true,
      },
      { nowMs: () => nowMs },
    );
    const nonRotMgr = new LeaseTokenManager({
      nativeStore: nonRotExpired.store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });
    const res = await nonRotMgr.access({
      scope: makeNativeScope(),
      signal: AbortSignal.timeout(3000),
    });
    expect(nonRotExpired.calls.cleanupExpiredLease).toBe(1);
    expect(httpHits).toBe(1);
    expect(res.accessToken).toBe('at-recovered-nonrot');
    expect(nonRotExpired.record.refreshState).toBe('idle');
  });

  it('8. preserves previous refreshToken when OAuth provider omits refresh_token in response', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'at-new-no-rt',
          token_type: 'Bearer',
          expires_in: 1800,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const { store, record } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        rotatingRefreshTokens: false,
        payload: {
          accessToken: 'at-expired',
          refreshToken: 'rt-preserved-forever',
          extraField: 'keep-me',
        },
        tokenExpiresAt: new Date(nowMs - 1_000),
      },
      { nowMs: () => nowMs },
    );

    const manager = new LeaseTokenManager({
      nativeStore: store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    const token = await manager.access({
      scope: makeNativeScope(),
      signal: AbortSignal.timeout(3000),
    });
    expect(token.accessToken).toBe('at-new-no-rt');
    expect(record.payload).toMatchObject({
      accessToken: 'at-new-no-rt',
      refreshToken: 'rt-preserved-forever',
      extraField: 'keep-me',
    });
  });

  it('9. ExternalVaultLeaseStore passes refreshIntent runtime_use and loads client_secret only when authMethod != none', async () => {
    const getActiveSecretForDispatch = vi.fn(
      async (
        _actor: ConnectorActor,
        connectorId: string,
        _binding?: CredentialBinding,
        opts?: { credentialKindOverride?: 'client_secret' },
      ): Promise<ActiveDispatchSecret> => {
        if (opts?.credentialKindOverride === 'client_secret') {
          return {
            connectorId,
            credentialId: 'cs-1',
            credentialKind: 'client_secret',
            identityVersion: 1,
            endpointOrigin: 'https://api.example.com',
            authConfigHash: 'h'.repeat(64),
            authConfigVersion: 1,
            authType: 'oauth2_pkce',
            authConfig: {},
            tokenExpiresAt: null,
            secret: { clientSecret: 'my-client-secret' },
          };
        }
        return {
          connectorId,
          credentialId: 'cred-shared-1',
          credentialKind: 'shared_secret',
          identityVersion: 2,
          endpointOrigin: 'https://api.example.com',
          authConfigHash: 'h'.repeat(64),
          authConfigVersion: 1,
          authType: 'oauth2_pkce',
          authConfig: {
            tokenUrl: 'https://idp.example.com/token',
            clientId: 'ext-client-1',
            tokenEndpointAuthMethod: 'client_secret_post',
            rotatingRefreshTokens: true,
          },
          tokenExpiresAt: new Date(Date.now() - 10_000),
          secret: { accessToken: 'old', refreshToken: 'rt-1' },
        };
      },
    );

    const acquireRefreshLease = vi.fn(async (): Promise<RefreshLeaseSnapshot> => ({
      credentialId: 'cred-shared-1',
      connectorId: '44444444-4444-4444-8444-444444444444',
      refreshAttemptId: randomUUID(),
      identityVersion: 2,
      boundAuthConfigHash: 'h'.repeat(64),
      authConfigVersion: 1,
      boundEndpointOrigin: 'https://api.example.com',
      leaseExpiresAt: new Date(Date.now() + 30_000),
      decryptedSecret: { accessToken: 'old', refreshToken: 'rt-1' },
      actorUserId: '33333333-3333-4333-8333-333333333333',
      refreshIntent: 'runtime_use',
    }));

    const store = new ExternalVaultLeaseStore({
      getActiveSecretForDispatch,
      acquireRefreshLease,
      commitConditionalRefresh: vi.fn(),
      cleanupExpiredRefreshLease: vi.fn(),
      invalidateRefreshAttemptOnAuthError: vi.fn(),
      releaseOrInvalidateExpiredRefresh: vi.fn(),
    } as unknown as ExternalCredentialVault);

    const scope = makeExternalScope() as Extract<AcquireAccessTokenScope, { kind: 'external' }>;
    const acquired = await store.acquireLease(scope, 30_000);
    expect(acquired.kind).toBe('acquired');
    if (acquired.kind === 'acquired') {
      expect(acquired.lease.clientSecret).toBe('my-client-secret');
      expect(acquired.lease.tokenEndpointAuthMethod).toBe('client_secret_post');
    }
    expect(getActiveSecretForDispatch).toHaveBeenCalledWith(
      scope.actor,
      scope.connectorId,
      undefined,
      { credentialKindOverride: 'client_secret' },
    );
    expect(acquireRefreshLease).toHaveBeenCalledWith(
      scope.connectorId,
      'cred-shared-1',
      30_000,
      scope.actor,
      { refreshIntent: 'runtime_use' },
    );
  });

  it('10. CredentialRepo lease cleanup handles legacy 42P01 via SAVEPOINT and rethrows non-42P01 errors; readNativeCredentialSnapshot distinguishes missing vs mismatch', async () => {
    const executedSql: string[] = [];
    let simulate42P01 = true;
    const mockClient = {
      query: vi.fn(async (sql: string) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        executedSql.push(normalized);
        if (normalized.includes('SELECT id') && normalized.includes('FROM service_credentials')) {
          return { rowCount: 1, rows: [{ id: '11111111-1111-4111-8111-111111111111', status: 'active' }] };
        }
        if (normalized.includes('DELETE FROM credential_refresh_leases')) {
          if (simulate42P01) {
            const err = Object.assign(new Error('relation "credential_refresh_leases" does not exist'), {
              code: '42P01',
            });
            throw err;
          }
          const err = Object.assign(new Error('deadlock detected'), { code: '40P01' });
          throw err;
        }
        if (normalized.includes('INSERT INTO service_credentials')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                service: 'demo_plugin',
                user_id: null,
                workspace_id: null,
                config: 'v1:iv:tag:cipher',
                status: 'active',
                created_at: new Date(),
                status_changed_at: new Date(),
              },
            ],
          };
        }
        return { rowCount: 0, rows: [] };
      }),
      release: vi.fn(),
    };

    const mockPool = {
      connect: vi.fn(async () => mockClient),
    } as unknown as pg.Pool;

    const repo = new CredentialRepo(mockPool, TEST_ENC_KEY);
    const upserted = await repo.upsertCredentials('demo_plugin', 'v1:iv:tag:cipher');
    expect(upserted.id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(executedSql.some((s) => s.includes('SAVEPOINT sp_lease_cleanup'))).toBe(true);
    expect(executedSql.some((s) => s.includes('ROLLBACK TO SAVEPOINT sp_lease_cleanup'))).toBe(true);
    expect(executedSql.some((s) => s === 'COMMIT')).toBe(true);

    // Non-42P01 errors MUST be rethrown and roll back the transaction
    simulate42P01 = false;
    await expect(repo.upsertCredentials('demo_plugin', 'v1:iv:tag:cipher')).rejects.toMatchObject({
      code: '40P01',
    });
    expect(executedSql.some((s) => s === 'ROLLBACK')).toBe(true);

    // readNativeCredentialSnapshot: missing -> null; expectedCredentialId mismatch -> CREDENTIAL_BINDING_MISMATCH
    let snapshotRow: any = null;
    const snapClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM service_credentials')) {
          return snapshotRow ? { rowCount: 1, rows: [snapshotRow] } : { rowCount: 0, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }),
      release: vi.fn(),
    };
    const snapRepo = new CredentialRepo(
      { connect: vi.fn(async () => snapClient) } as unknown as pg.Pool,
      TEST_ENC_KEY,
    );

    const missing = await snapRepo.readNativeCredentialSnapshot({
      service: 'demo_plugin',
      userId: '22222222-2222-4222-8222-222222222222',
      workspaceId: null,
      expectedCredentialId: '11111111-1111-4111-8111-111111111111',
    });
    expect(missing).toBeNull();

    snapshotRow = {
      id: '99999999-9999-4999-8999-999999999999',
      service: 'demo_plugin',
      user_id: '22222222-2222-4222-8222-222222222222',
      workspace_id: null,
      config: encryptCredentials({ accessToken: 'at', refreshToken: 'rt' }, TEST_ENC_KEY),
      status: 'active',
      refresh_state: null,
      lease_is_unexpired: null,
    };
    await expect(
      snapRepo.readNativeCredentialSnapshot({
        service: 'demo_plugin',
        userId: '22222222-2222-4222-8222-222222222222',
        workspaceId: null,
        expectedCredentialId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'CREDENTIAL_BINDING_MISMATCH',
      statusCode: 401,
      details: { requestSent: false },
    });

    // Matching expectedCredentialId returns decrypted snapshot & idle default
    const matched = await snapRepo.readNativeCredentialSnapshot({
      service: 'demo_plugin',
      userId: '22222222-2222-4222-8222-222222222222',
      workspaceId: null,
      expectedCredentialId: '99999999-9999-4999-8999-999999999999',
    });
    expect(matched).toMatchObject({
      credentialId: '99999999-9999-4999-8999-999999999999',
      status: 'active',
      decryptedConfig: { accessToken: 'at', refreshToken: 'rt' },
      refreshState: 'idle',
      leaseExpired: false,
    });

    // Also verify upsertPersonalCredentials, deleteCredentials, deletePersonalCredentials, markReconnectRequired all survive 42P01
    simulate42P01 = true;
    await repo.upsertPersonalCredentials({
      service: 'demo_plugin',
      userId: '22222222-2222-4222-8222-222222222222',
      config: 'v1:iv:tag:cipher',
    });
    await repo.deleteCredentials('demo_plugin', null);
    await repo.deletePersonalCredentials('demo_plugin', '22222222-2222-4222-8222-222222222222');
    const marked = await repo.markReconnectRequired(
      'demo_plugin',
      '22222222-2222-4222-8222-222222222222',
      '11111111-1111-4111-8111-111111111111',
    );
    expect(marked).toBe(false); // mock returns rowCount 0 on UPDATE, yet 42P01 cleanup succeeded without throwing

    // Verify withPersonalSecretLock().markReconnectRequired cleans credential_refresh_leases on UPDATE rowCount=1 (and survives 42P01)
    const lockSql: string[] = [];
    const lockClient = {
      query: vi.fn(async (sql: string) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        lockSql.push(normalized);
        if (normalized.startsWith('UPDATE service_credentials SET status =')) {
          return { rowCount: 1, rows: [] };
        }
        if (normalized.includes('DELETE FROM credential_refresh_leases')) {
          throw Object.assign(new Error('relation "credential_refresh_leases" does not exist'), {
            code: '42P01',
          });
        }
        if (normalized === 'COMMIT') {
          return { command: 'COMMIT', rowCount: 0, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }),
      release: vi.fn(),
    };
    const lockRepo = new CredentialRepo(
      { connect: vi.fn(async () => lockClient) } as unknown as pg.Pool,
      TEST_ENC_KEY,
    );
    const lockMarked = await lockRepo.withPersonalSecretLock(
      {
        service: 'github',
        userId: '22222222-2222-4222-8222-222222222222',
        credentialId: '11111111-1111-4111-8111-111111111111',
        lockTimeoutMs: 500,
      },
      (session) => session.markReconnectRequired(),
    );
    expect(lockMarked).toBe(true);
    expect(lockSql.some((s) => s.includes('DELETE FROM credential_refresh_leases'))).toBe(true);
    expect(lockSql.some((s) => s.includes('ROLLBACK TO SAVEPOINT sp_lease_cleanup'))).toBe(true);
  });

  it('11. NativeServiceCredentialLeaseStore + LeaseTokenManager handles native refresh lifecycle end-to-end with loopback HTTP', async () => {
    const server = await startLoopbackServer((_req, res, bodyText) => {
      const form = new URLSearchParams(bodyText);
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(form.get('client_secret')).toBe('native-secret');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'native-fresh-at',
          token_type: 'Bearer',
          refresh_token: 'native-fresh-rt',
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const credId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    let storedPayload: Record<string, unknown> = {
      accessToken: 'native-exp-at',
      refreshToken: 'native-exp-rt',
      accessTokenExpiresAt: nowMs - 10_000,
      email: 'demo@example.test',
    };
    let committedAttemptId: string | null = null;
    let leaseState: 'idle' | 'refreshing' = 'idle';

    const fakeRepo = {
      readNativeCredentialSnapshot: vi.fn(async (lookup) => {
        if (lookup.expectedCredentialId && lookup.expectedCredentialId !== credId) {
          throw new StepError({
            message: 'Mismatch',
            category: 'AUTH_ERROR',
            code: 'CREDENTIAL_BINDING_MISMATCH',
            statusCode: 401,
            retryable: false,
            details: { requestSent: false },
          });
        }
        return {
          credentialId: credId,
          service: lookup.service,
          userId: lookup.userId,
          workspaceId: lookup.workspaceId,
          status: 'active' as const,
          decryptedConfig: { ...storedPayload },
          refreshState: leaseState,
          leaseExpired: false,
        };
      }),
      acquireNativeRefreshLease: vi.fn(async (lookup, leaseTtlMs) => {
        if (leaseState === 'refreshing') return { kind: 'lease_active' as const };
        leaseState = 'refreshing';
        committedAttemptId = randomUUID();
        return {
          kind: 'acquired' as const,
          snapshot: {
            credentialId: credId,
            service: lookup.service,
            userId: lookup.userId,
            workspaceId: lookup.workspaceId,
            refreshAttemptId: committedAttemptId,
            leaseExpiresAt: new Date(nowMs + leaseTtlMs),
            decryptedConfig: { ...storedPayload },
          },
        };
      }),
      commitNativeConditionalRefresh: vi.fn(async (snap, nextConfig) => {
        if (leaseState !== 'refreshing' || snap.refreshAttemptId !== committedAttemptId) {
          return { committed: false };
        }
        storedPayload = { ...nextConfig };
        leaseState = 'idle';
        committedAttemptId = null;
        return { committed: true };
      }),
      releaseOrInvalidateNativeRefreshLease: vi.fn(async () => ({ action: 'noop' as const })),
    } as unknown as CredentialRepo;

    const manager = new LeaseTokenManager({
      credentialRepo: fakeRepo,
      nativeOAuthConfig: () => ({
        tokenUrl: `${server.baseUrl}/token`,
        clientId: 'native-client',
        clientSecret: 'native-secret',
        tokenEndpointAuthMethod: 'client_secret_post',
        rotatingRefreshTokens: true,
      }),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    const token = await manager.access({
      scope: makeNativeScope({ userId, expectedCredentialId: credId }),
      signal: AbortSignal.timeout(3000),
    });

    expect(token.accessToken).toBe('native-fresh-at');
    expect(token.credentialId).toBe(credId);
    expect(storedPayload).toMatchObject({
      accessToken: 'native-fresh-at',
      refreshToken: 'native-fresh-rt',
      email: 'demo@example.test',
      accessTokenExpiresAt: nowMs + 3600 * 1000,
    });
  });

  it('12. ExternalVaultLeaseStore.acquireLease guards identityVersion TOCTOU: releases lease, 0 HTTP calls, pinned gets mismatch and unpinned gets fresh v2', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'unexpected-http', token_type: 'Bearer' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const connectorId = '44444444-4444-4444-8444-444444444444';
    const credentialId = '11111111-1111-4111-8111-111111111111';
    const authConfigHash = 'h'.repeat(64);
    const endpointOrigin = 'https://api.example.com';

    let currentVersion = 1;
    let currentSecret = { accessToken: 'at-v1-expired', refreshToken: 'rt-v1' };
    let currentExpiry = new Date(nowMs - 10_000);
    let bumpOnAcquire = true;

    const releaseOrInvalidateExpiredRefresh = vi.fn(async () => ({ action: 'released' as const }));
    const getActiveSecretForDispatch = vi.fn(
      async (_actor: ConnectorActor, _connId: string, expectedBinding?: CredentialBinding): Promise<ActiveDispatchSecret> => {
        if (expectedBinding && expectedBinding.identityVersion !== currentVersion) {
          throw new StepError({
            message: 'Pinned binding mismatch',
            category: 'AUTH_ERROR',
            code: 'CREDENTIAL_BINDING_MISMATCH',
            statusCode: 401,
            retryable: false,
            details: { code: 'CREDENTIAL_BINDING_MISMATCH', reason: 'pinned_binding_mismatch', requestSent: false },
          });
        }
        return {
          connectorId,
          credentialId,
          credentialKind: 'shared_secret',
          identityVersion: currentVersion,
          endpointOrigin,
          authConfigHash,
          authConfigVersion: 1,
          authType: 'oauth2_pkce',
          authConfig: {
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'ext-client-1',
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
          tokenExpiresAt: currentExpiry,
          secret: { ...currentSecret },
        };
      },
    );

    const acquireRefreshLease = vi.fn(async (): Promise<RefreshLeaseSnapshot> => {
      if (bumpOnAcquire) {
        bumpOnAcquire = false;
        currentVersion = 2;
        currentSecret = { accessToken: 'at-v2-fresh', refreshToken: 'rt-v2' };
        currentExpiry = new Date(nowMs + 3_600_000);
      }
      return {
        credentialId,
        connectorId,
        refreshAttemptId: randomUUID(),
        identityVersion: currentVersion,
        boundAuthConfigHash: authConfigHash,
        authConfigVersion: 1,
        boundEndpointOrigin: endpointOrigin,
        leaseExpiresAt: new Date(nowMs + 30_000),
        decryptedSecret: { ...currentSecret },
        actorUserId: '33333333-3333-4333-8333-333333333333',
        refreshIntent: 'runtime_use',
      };
    });

    const vault = {
      getActiveSecretForDispatch,
      acquireRefreshLease,
      commitConditionalRefresh: vi.fn(),
      cleanupExpiredRefreshLease: vi.fn(),
      invalidateRefreshAttemptOnAuthError: vi.fn(),
      releaseOrInvalidateExpiredRefresh,
    } as unknown as ExternalCredentialVault;

    const manager = new LeaseTokenManager({
      externalVault: vault,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    // Case A: Pinned caller at identityVersion 1 -> lease released, 0 HTTP calls, throws CREDENTIAL_BINDING_MISMATCH
    const pinnedScope: Extract<AcquireAccessTokenScope, { kind: 'external' }> = {
      ...makeExternalScope(),
      expectedBinding: {
        connectorId,
        credentialId,
        identityVersion: 1,
        endpointOrigin,
        authConfigHash,
        authConfigVersion: 1,
      },
    };
    await expect(
      manager.access({ scope: pinnedScope, signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'CREDENTIAL_BINDING_MISMATCH',
      details: { requestSent: false },
    });
    expect(httpHits).toBe(0);
    expect(releaseOrInvalidateExpiredRefresh).toHaveBeenCalledTimes(1);
    expect(releaseOrInvalidateExpiredRefresh).toHaveBeenLastCalledWith(
      expect.objectContaining({
        rotatingRefreshTokens: false,
        reason: 'identity_version_changed_during_lease_acquire',
        identityVersion: 2,
      }),
    );

    // Case B: Unpinned caller sees v1 -> reconnect bumps to v2 before acquireRefreshLease -> releases lease and re-reads fresh v2 with 0 HTTP calls
    currentVersion = 1;
    currentSecret = { accessToken: 'at-v1-expired', refreshToken: 'rt-v1' };
    currentExpiry = new Date(nowMs - 10_000);
    bumpOnAcquire = true;
    releaseOrInvalidateExpiredRefresh.mockClear();

    const unpinnedResult = await manager.access({
      scope: makeExternalScope(),
      signal: AbortSignal.timeout(3000),
    });
    expect(unpinnedResult.accessToken).toBe('at-v2-fresh');
    expect(unpinnedResult.identityVersion).toBe(2);
    expect(httpHits).toBe(0);
    expect(releaseOrInvalidateExpiredRefresh).toHaveBeenCalledTimes(1);
    expect(releaseOrInvalidateExpiredRefresh).toHaveBeenLastCalledWith(
      expect.objectContaining({
        rotatingRefreshTokens: false,
        reason: 'identity_version_changed_during_lease_acquire',
        identityVersion: 2,
      }),
    );
  });

  it('13. forceRefresh without failedAccessTokenHash waiting on cross-process lease_active resolves with peer-committed T2 and 0 HTTP calls', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'unexpected-local-http', token_type: 'Bearer' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    let pollCount = 0;
    const { store } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        payload: { accessToken: 'T1-old', refreshToken: 'rt-1' },
        tokenExpiresAt: new Date(nowMs + 300_000),
        refreshState: 'refreshing',
        refreshAttemptId: randomUUID(),
        leaseExpiresAt: new Date(nowMs + 30_000),
      },
      {
        nowMs: () => nowMs,
        onReadCurrent(_scope, rec) {
          pollCount++;
          if (pollCount >= 3) {
            rec.payload = { accessToken: 'T2-peer-committed', refreshToken: 'rt-2' };
            rec.tokenExpiresAt = new Date(nowMs + 3_600_000);
            rec.refreshState = 'idle';
            rec.refreshAttemptId = null;
            rec.leaseExpiresAt = null;
          }
        },
      },
    );

    const manager = new LeaseTokenManager({
      nativeStore: store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
      waitScheduleMs: [10, 10],
      maxWaitMs: 2_000,
    });

    const token = await manager.access({
      scope: makeNativeScope(),
      signal: AbortSignal.timeout(3000),
      forceRefresh: true,
    });
    expect(token.accessToken).toBe('T2-peer-committed');
    expect(httpHits).toBe(0);
    expect(pollCount).toBeGreaterThanOrEqual(3);
  });

  it('14. non-rotating Org shared_secret singleflight waiter retries once as leader when disabled leader fails commit', async () => {
    let httpHits = 0;
    let signalFirstArrived!: () => void;
    const firstArrived = new Promise<void>((resolve) => {
      signalFirstArrived = resolve;
    });
    let releaseFirstHttp!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstHttp = resolve;
    });

    const server = await startLoopbackServer(async (_req, res) => {
      httpHits++;
      if (httpHits === 1) {
        signalFirstArrived();
        await firstGate;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: `at-attempt-${httpHits}`,
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const disabledLeaderId = '99999999-9999-4999-8999-999999999991';
    const activeWaiterId = '33333333-3333-4333-8333-333333333392';
    let leaderDisabled = false;

    const { store: baseStore, record } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        rotatingRefreshTokens: false,
        payload: { accessToken: 'at-expired', refreshToken: 'rt-nonrot' },
        tokenExpiresAt: new Date(nowMs - 5_000),
      },
      {
        nowMs: () => nowMs,
        onReadCurrent(scope) {
          if (scope.kind === 'external' && scope.actor.userId === disabledLeaderId && leaderDisabled) {
            throw new StepError({
              message: 'Actor permission denied',
              category: 'AUTH_ERROR',
              code: 'CREDENTIAL_BINDING_MISMATCH',
              statusCode: 401,
              retryable: false,
              details: { reason: 'actor_permission_denied', requestSent: false },
            });
          }
        },
      },
    );

    const store: TokenLeaseStore = {
      ...baseStore,
      async acquireLease(scope, leaseTtlMs) {
        const res = await baseStore.acquireLease(scope, leaseTtlMs);
        if (res.kind === 'acquired' && scope.kind === 'external') {
          res.lease.opaque = scope.actor.userId;
        }
        return res;
      },
      async commitRefresh(scope, lease, nextPayload, tokenExpiresAt) {
        if (lease.opaque === disabledLeaderId && leaderDisabled) {
          // Non-rotating shared_secret: reset lease to idle leaving original token active, return committed: false
          record.refreshState = 'idle';
          record.refreshAttemptId = null;
          record.leaseExpiresAt = null;
          return { committed: false };
        }
        return baseStore.commitRefresh(scope, lease, nextPayload, tokenExpiresAt);
      },
    };

    const manager = new LeaseTokenManager({
      externalStore: store,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    const leaderPromise = manager.access({
      scope: makeExternalScope(disabledLeaderId),
      signal: AbortSignal.timeout(5000),
    });
    const waiterPromise = manager.access({
      scope: makeExternalScope(activeWaiterId),
      signal: AbortSignal.timeout(5000),
    });

    await firstArrived;
    leaderDisabled = true;
    releaseFirstHttp();

    await expect(leaderPromise).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'CREDENTIAL_BINDING_MISMATCH',
    });
    const waiterToken = await waiterPromise;
    expect(waiterToken.accessToken).toBe('at-attempt-2');
    expect(httpHits).toBe(2);
  });

  it('15. ExternalVaultLeaseStore and NativeServiceCredentialLeaseStore wrap store boundaries into structured StepError instances', async () => {
    const extScope = makeExternalScope();
    const natScope = makeNativeScope();
    const dummyLease: AcquiredRefreshLease = {
      credentialId: '11111111-1111-4111-8111-111111111111',
      identityVersion: 1,
      refreshAttemptId: randomUUID(),
      leaseExpiresAt: new Date(Date.now() + 30_000),
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'c1',
      tokenEndpointAuthMethod: 'none',
      rotatingRefreshTokens: true,
      refreshToken: 'rt-1',
      existingPayload: {},
      opaque: {
        credentialId: '11111111-1111-4111-8111-111111111111',
        connectorId: extScope.connectorId,
        refreshAttemptId: randomUUID(),
        identityVersion: 1,
        boundAuthConfigHash: 'h'.repeat(64),
        authConfigVersion: 1,
        boundEndpointOrigin: 'https://api.example.com',
        leaseExpiresAt: new Date(Date.now() + 30_000),
        decryptedSecret: {},
      } satisfies RefreshLeaseSnapshot,
    };

    const failingVault = {
      getActiveSecretForDispatch: vi.fn(async () => {
        throw new ConnectorCredentialError(409, 'VAULT_CONFLICT', 'Raw vault conflict');
      }),
      acquireRefreshLease: vi.fn(async () => {
        throw new Error('pg connection lost');
      }),
      commitConditionalRefresh: vi.fn(async () => {
        throw new ConnectorCredentialError(400, 'INVALID_SECRET_PAYLOAD', 'Bad payload');
      }),
      invalidateRefreshAttemptOnAuthError: vi.fn(async () => {
        throw new Error('pg error on invalidate');
      }),
      releaseOrInvalidateExpiredRefresh: vi.fn(async () => {
        throw new Error('pg error on release');
      }),
      cleanupExpiredRefreshLease: vi.fn(async () => {
        throw new ConnectorCredentialError(400, 'INVALID_ID', 'Bad id');
      }),
    } as unknown as ExternalCredentialVault;

    const extStore = new ExternalVaultLeaseStore(failingVault);
    await expect(extStore.readCurrent(extScope)).rejects.toBeInstanceOf(StepError);
    await expect(extStore.commitRefresh(extScope, dummyLease, { accessToken: 'x' }, null)).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'INVALID_SECRET_PAYLOAD',
      details: { requestSent: false },
    });
    await expect(extStore.invalidateOnAuthError(extScope, dummyLease)).rejects.toBeInstanceOf(StepError);
    await expect(
      extStore.releaseOrInvalidateOnFailure(extScope, dummyLease, {
        rotatingRefreshTokens: false,
        reason: 'test',
      }),
    ).rejects.toBeInstanceOf(StepError);
    await expect(
      extStore.cleanupExpiredLease(extScope, '11111111-1111-4111-8111-111111111111'),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'INVALID_ID',
      details: { requestSent: false },
    });

    const failingRepo = {
      readNativeCredentialSnapshot: vi.fn(async () => {
        throw new Error('pg read error');
      }),
      acquireNativeRefreshLease: vi.fn(async () => {
        throw new Error('pg acquire error');
      }),
      commitNativeConditionalRefresh: vi.fn(async () => {
        throw new Error('pg commit error');
      }),
      releaseOrInvalidateNativeRefreshLease: vi.fn(async () => {
        throw new Error('pg release error');
      }),
    } as unknown as CredentialRepo;

    const natStore = new NativeServiceCredentialLeaseStore(failingRepo, () => ({
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'c1',
      tokenEndpointAuthMethod: 'none',
    }));
    await expect(natStore.readCurrent(natScope)).rejects.toBeInstanceOf(StepError);
    await expect(natStore.acquireLease(natScope, 30_000)).rejects.toBeInstanceOf(StepError);
    await expect(natStore.commitRefresh(natScope, dummyLease, { accessToken: 'x' }, null)).rejects.toBeInstanceOf(StepError);
    await expect(natStore.invalidateOnAuthError(natScope, dummyLease)).rejects.toBeInstanceOf(StepError);
    await expect(
      natStore.releaseOrInvalidateOnFailure(natScope, dummyLease, {
        rotatingRefreshTokens: false,
        reason: 'test',
      }),
    ).rejects.toBeInstanceOf(StepError);
    await expect(
      natStore.cleanupExpiredLease(natScope, '11111111-1111-4111-8111-111111111111'),
    ).rejects.toBeInstanceOf(StepError);
  });

  it('16. unpinned native mid-refresh reconnect rotating credentialId (id-1 -> id-2, identityVersion stays 1) when id-2 also needs refresh retries cleanly on id-2', async () => {
    const seenRefreshTokens: string[] = [];
    let signalFirstArrived!: () => void;
    const firstArrived = new Promise<void>((resolve) => {
      signalFirstArrived = resolve;
    });
    let releaseFirstHttp!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstHttp = resolve;
    });

    const server = await startLoopbackServer(async (_req, res, bodyText) => {
      const form = new URLSearchParams(bodyText);
      const rt = form.get('refresh_token') ?? '';
      seenRefreshTokens.push(rt);
      if (rt === 'rt-id-1') {
        signalFirstArrived();
        await firstGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-stale-id1-unused',
            token_type: 'Bearer',
            refresh_token: 'rt-stale-id1-unused',
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'at-fresh-id2',
          token_type: 'Bearer',
          refresh_token: 'rt-fresh-id2',
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const userId = '22222222-2222-4222-8222-222222222222';
    const id1 = '11111111-1111-4111-8111-000000000001';
    const id2 = '11111111-1111-4111-8111-000000000002';

    let activeRow = {
      credentialId: id1,
      decryptedConfig: {
        accessToken: 'at-exp-id1',
        refreshToken: 'rt-id-1',
        accessTokenExpiresAt: nowMs - 10_000,
      } as Record<string, unknown>,
      refreshState: 'idle' as 'idle' | 'refreshing',
      refreshAttemptId: null as string | null,
    };

    const fakeRepo = {
      readNativeCredentialSnapshot: vi.fn(async (lookup) => ({
        credentialId: activeRow.credentialId,
        service: lookup.service,
        userId: lookup.userId,
        workspaceId: lookup.workspaceId,
        status: 'active' as const,
        decryptedConfig: { ...activeRow.decryptedConfig },
        refreshState: activeRow.refreshState,
        leaseExpired: false,
      })),
      acquireNativeRefreshLease: vi.fn(async (lookup, leaseTtlMs) => {
        if (activeRow.refreshState === 'refreshing') {
          return { kind: 'lease_active' as const };
        }
        activeRow.refreshState = 'refreshing';
        activeRow.refreshAttemptId = randomUUID();
        return {
          kind: 'acquired' as const,
          snapshot: {
            credentialId: activeRow.credentialId,
            service: lookup.service,
            userId: lookup.userId,
            workspaceId: lookup.workspaceId,
            refreshAttemptId: activeRow.refreshAttemptId,
            leaseExpiresAt: new Date(nowMs + leaseTtlMs),
            decryptedConfig: { ...activeRow.decryptedConfig },
          },
        };
      }),
      commitNativeConditionalRefresh: vi.fn(async (snap, nextConfig) => {
        if (
          snap.credentialId !== activeRow.credentialId ||
          activeRow.refreshState !== 'refreshing' ||
          snap.refreshAttemptId !== activeRow.refreshAttemptId
        ) {
          return { committed: false };
        }
        activeRow.decryptedConfig = { ...nextConfig };
        activeRow.refreshState = 'idle';
        activeRow.refreshAttemptId = null;
        return { committed: true };
      }),
      releaseOrInvalidateNativeRefreshLease: vi.fn(async () => ({ action: 'noop' as const })),
    } as unknown as CredentialRepo;

    const manager = new LeaseTokenManager({
      credentialRepo: fakeRepo,
      nativeOAuthConfig: () => ({
        tokenUrl: `${server.baseUrl}/token`,
        clientId: 'native-client',
        tokenEndpointAuthMethod: 'none',
        rotatingRefreshTokens: true,
      }),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
      waitScheduleMs: [10, 10],
      maxWaitMs: 2_000,
    });

    const pending = manager.access({
      scope: makeNativeScope({ userId }),
      signal: AbortSignal.timeout(3000),
    });

    await firstArrived;
    // Mid-refresh reconnect rotates credentialId (id-1 -> id-2) while identityVersion remains 1 and id-2 is also expired
    activeRow = {
      credentialId: id2,
      decryptedConfig: {
        accessToken: 'at-exp-id2',
        refreshToken: 'rt-id-2',
        accessTokenExpiresAt: nowMs - 5_000,
      },
      refreshState: 'idle',
      refreshAttemptId: null,
    };
    releaseFirstHttp();

    const token = await pending;
    expect(token.credentialId).toBe(id2);
    expect(token.identityVersion).toBe(1);
    expect(token.accessToken).toBe('at-fresh-id2');
    expect(seenRefreshTokens).toEqual(['rt-id-1', 'rt-id-2']);
    expect(activeRow.decryptedConfig).toMatchObject({
      accessToken: 'at-fresh-id2',
      refreshToken: 'rt-fresh-id2',
    });

    // Also verify waitForPeerLease detects credentialId rotation even when identityVersion stays 1 & token string matches
    const id3 = '11111111-1111-4111-8111-000000000003';
    activeRow = {
      credentialId: id2,
      decryptedConfig: {
        accessToken: 'at-same-value',
        refreshToken: 'rt-id-2',
        accessTokenExpiresAt: nowMs + 300_000,
      },
      refreshState: 'refreshing',
      refreshAttemptId: randomUUID(),
    };
    let peerPolls = 0;
    (fakeRepo.readNativeCredentialSnapshot as ReturnType<typeof vi.fn>).mockImplementation(
      async (lookup: { service: string; userId: string | null; workspaceId: string | null }) => {
        peerPolls++;
        if (peerPolls >= 3) {
          activeRow = {
            credentialId: id3,
            decryptedConfig: {
              accessToken: 'at-same-value',
              refreshToken: 'rt-id-3',
              accessTokenExpiresAt: nowMs + 3_600_000,
            },
            refreshState: 'idle',
            refreshAttemptId: null,
          };
        }
        return {
          credentialId: activeRow.credentialId,
          service: lookup.service,
          userId: lookup.userId,
          workspaceId: lookup.workspaceId,
          status: 'active' as const,
          decryptedConfig: { ...activeRow.decryptedConfig },
          refreshState: activeRow.refreshState,
          leaseExpired: false,
        };
      },
    );

    const peerRotated = await manager.access({
      scope: makeNativeScope({ userId }),
      signal: AbortSignal.timeout(3000),
      forceRefresh: true,
    });
    expect(peerRotated.credentialId).toBe(id3);
    expect(peerRotated.identityVersion).toBe(1);
    expect(peerRotated.accessToken).toBe('at-same-value');
    expect(seenRefreshTokens).toEqual(['rt-id-1', 'rt-id-2']);
  });

  it('17. P1-01 e2e: HTTP 200 OK {"error":"invalid_grant"} on non-rotating grants calls invalidateOnAuthError and throws OAUTH_RECONNECT_REQUIRED (both External and Native)', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'invalid_grant',
          error_description: 'refresh token expired',
          access_token: 'secret-token-should-not-leak',
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const extScope = makeExternalScope();

    // Case A: ExternalVaultLeaseStore with rotatingRefreshTokens: false
    const extAttemptId = randomUUID();
    const invalidateRefreshAttemptOnAuthError = vi.fn(async () => ({ action: 'invalidated' as const }));
    const releaseOrInvalidateExpiredRefresh = vi.fn(async () => ({ action: 'released' as const }));
    const extVault = {
      getActiveSecretForDispatch: vi.fn(async (): Promise<ActiveDispatchSecret> => ({
        connectorId: extScope.connectorId,
        credentialId: '11111111-1111-4111-8111-111111111111',
        credentialKind: 'shared_secret',
        identityVersion: 1,
        endpointOrigin: 'https://api.example.com',
        authConfigHash: 'h'.repeat(64),
        authConfigVersion: 1,
        authType: 'oauth2_pkce',
        authConfig: {
          tokenUrl: `${server.baseUrl}/token`,
          clientId: 'ext-client',
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: false,
        },
        tokenExpiresAt: new Date(nowMs - 10_000),
        secret: { accessToken: 'at-ext-exp', refreshToken: 'rt-ext-bad' },
      })),
      acquireRefreshLease: vi.fn(async (): Promise<RefreshLeaseSnapshot> => ({
        credentialId: '11111111-1111-4111-8111-111111111111',
        connectorId: extScope.connectorId,
        refreshAttemptId: extAttemptId,
        identityVersion: 1,
        boundAuthConfigHash: 'h'.repeat(64),
        authConfigVersion: 1,
        boundEndpointOrigin: 'https://api.example.com',
        leaseExpiresAt: new Date(nowMs + 30_000),
        decryptedSecret: { accessToken: 'at-ext-exp', refreshToken: 'rt-ext-bad' },
        actorUserId: extScope.actor.userId,
        refreshIntent: 'runtime_use',
      })),
      commitConditionalRefresh: vi.fn(),
      cleanupExpiredRefreshLease: vi.fn(),
      invalidateRefreshAttemptOnAuthError,
      releaseOrInvalidateExpiredRefresh,
    } as unknown as ExternalCredentialVault;

    const extManager = new LeaseTokenManager({
      externalVault: extVault,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    let extErr: unknown;
    try {
      await extManager.access({ scope: extScope, signal: AbortSignal.timeout(3000) });
    } catch (err) {
      extErr = err;
    }
    expect(extErr).toBeInstanceOf(StepError);
    expect(extErr).toMatchObject({
      category: 'AUTH_ERROR',
      code: 'OAUTH_RECONNECT_REQUIRED',
      statusCode: 401,
      retryable: false,
      details: { requestSent: false, oauthError: 'invalid_grant' },
    });
    expect((extErr as StepError).message).not.toContain('secret-token-should-not-leak');
    expect(invalidateRefreshAttemptOnAuthError).toHaveBeenCalledTimes(1);
    expect(releaseOrInvalidateExpiredRefresh).not.toHaveBeenCalled();

    // Case B: NativeServiceCredentialLeaseStore with rotatingRefreshTokens: false
    const natCredId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const natAttemptId = randomUUID();
    const releaseOrInvalidateNativeRefreshLease = vi.fn(async () => ({ action: 'invalidated' as const }));
    const natRepo = {
      readNativeCredentialSnapshot: vi.fn(async (lookup) => ({
        credentialId: natCredId,
        service: lookup.service,
        userId: lookup.userId,
        workspaceId: lookup.workspaceId,
        status: 'active' as const,
        decryptedConfig: {
          accessToken: 'at-nat-exp',
          refreshToken: 'rt-nat-bad',
          accessTokenExpiresAt: nowMs - 10_000,
        },
        refreshState: 'idle' as const,
        leaseExpired: false,
      })),
      acquireNativeRefreshLease: vi.fn(async (lookup) => ({
        kind: 'acquired' as const,
        snapshot: {
          credentialId: natCredId,
          service: lookup.service,
          userId: lookup.userId,
          workspaceId: lookup.workspaceId,
          refreshAttemptId: natAttemptId,
          leaseExpiresAt: new Date(nowMs + 30_000),
          decryptedConfig: { accessToken: 'at-nat-exp', refreshToken: 'rt-nat-bad' },
        },
      })),
      commitNativeConditionalRefresh: vi.fn(),
      releaseOrInvalidateNativeRefreshLease,
    } as unknown as CredentialRepo;

    const natManager = new LeaseTokenManager({
      credentialRepo: natRepo,
      nativeOAuthConfig: () => ({
        tokenUrl: `${server.baseUrl}/token`,
        clientId: 'native-client',
        tokenEndpointAuthMethod: 'none',
        rotatingRefreshTokens: false,
      }),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });

    await expect(
      natManager.access({ scope: makeNativeScope(), signal: AbortSignal.timeout(3000) }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      code: 'OAUTH_RECONNECT_REQUIRED',
      statusCode: 401,
      retryable: false,
      details: { requestSent: false, oauthError: 'invalid_grant' },
    });
    expect(releaseOrInvalidateNativeRefreshLease).toHaveBeenCalledTimes(1);
    expect(releaseOrInvalidateNativeRefreshLease).toHaveBeenCalledWith({
      credentialId: natCredId,
      refreshAttemptId: natAttemptId,
      rotatingRefreshTokens: true,
    });
  });

  it('18. P1-02 (Probe C2 & C2.2 + pinned leader): isolates healthy singleflight waiters from disabled leader and stale pinned binding', async () => {
    const nowMs = 1_700_000_000_000;
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    // --- Subcase A (Probe C2): leader fails acquireLease with CREDENTIAL_BINDING_MISMATCH or WORKSPACE_MEMBER_DISABLED; waiter recovers & leads ---
    for (const errCode of ['CREDENTIAL_BINDING_MISMATCH', 'WORKSPACE_MEMBER_DISABLED'] as const) {
      let httpHits = 0;
      const server = await startLoopbackServer((_req, res) => {
        httpHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `at-c2-recovered-${errCode}`,
            token_type: 'Bearer',
            refresh_token: 'rt-c2-next',
            expires_in: 3600,
          }),
        );
      });
      cleanups.push(() => server.close());

      const memberId = '99999999-9999-4999-8999-999999999901';
      const adminId = '33333333-3333-4333-8333-333333333302';
      let signalMemberAcquireEntered!: () => void;
      const memberAcquireEntered = new Promise<void>((r) => {
        signalMemberAcquireEntered = r;
      });
      let releaseMemberAcquire!: () => void;
      const memberAcquireGate = new Promise<void>((r) => {
        releaseMemberAcquire = r;
      });
      let adminJoinedReadDone!: () => void;
      const pAdminJoinedReadDone = new Promise<void>((r) => {
        adminJoinedReadDone = r;
      });

      const { store } = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-exp', refreshToken: 'rt-1' },
          tokenExpiresAt: new Date(nowMs - 5_000),
        },
        {
          nowMs: () => nowMs,
          onReadCurrent(scope) {
            if (scope.kind === 'external' && scope.actor.userId === adminId) {
              adminJoinedReadDone();
            }
          },
          async onBeforeAcquire(scope) {
            if (scope.kind === 'external' && scope.actor.userId === memberId) {
              signalMemberAcquireEntered();
              await memberAcquireGate;
              throw new StepError({
                message: 'Member disabled before lease acquire',
                category: 'AUTH_ERROR',
                code: errCode,
                statusCode: errCode === 'CREDENTIAL_BINDING_MISMATCH' ? 401 : 403,
                retryable: false,
                details: { code: errCode, requestSent: false },
              });
            }
            return undefined;
          },
        },
      );

      const manager = new LeaseTokenManager({
        externalStore: store,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });

      const memberPromise = manager.access({
        scope: makeExternalScope(memberId),
        signal: AbortSignal.timeout(5_000),
      });
      await memberAcquireEntered;

      const adminPromise = manager.access({
        scope: makeExternalScope(adminId),
        signal: AbortSignal.timeout(5_000),
      });
      await pAdminJoinedReadDone;
      await new Promise((r) => setTimeout(r, 10));
      releaseMemberAcquire();

      await expect(memberPromise).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        code: errCode,
      });
      const adminToken = await adminPromise;
      expect(adminToken.accessToken).toBe(`at-c2-recovered-${errCode}`);
      expect(httpHits).toBe(1);
    }

    // --- Subcase B (Probe C2.2): leader fails readCurrent in waitForPeerLease; waiter gets peer's fresh short-TTL token with 0 duplicate HTTP calls ---
    {
      let httpHits = 0;
      const server = await startLoopbackServer((_req, res) => {
        httpHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'unexpected-c22', token_type: 'Bearer' }));
      });
      cleanups.push(() => server.close());

      const memberId = '99999999-9999-4999-8999-999999999903';
      const adminId = '33333333-3333-4333-8333-333333333304';
      let memberWaitPolls = 0;
      let memberDisabledInWait = false;
      let signalMemberInWait!: () => void;
      const pMemberInWait = new Promise<void>((r) => {
        signalMemberInWait = r;
      });
      let adminJoinedReadDone!: () => void;
      const pAdminJoinedReadDone = new Promise<void>((r) => {
        adminJoinedReadDone = r;
      });

      const { store, record } = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-old', refreshToken: 'rt-old' },
          tokenExpiresAt: new Date(nowMs - 5_000),
          refreshState: 'refreshing',
          refreshAttemptId: randomUUID(),
          leaseExpiresAt: new Date(nowMs + 30_000),
        },
        {
          nowMs: () => nowMs,
          onReadCurrent(scope) {
            if (scope.kind === 'external' && scope.actor.userId === adminId) {
              adminJoinedReadDone();
            }
            if (scope.kind === 'external' && scope.actor.userId === memberId && memberDisabledInWait) {
              memberWaitPolls++;
              // Peer already committed fresh short-TTL token while Member A became disabled!
              record.payload = { accessToken: 'at-c22-peer-short', refreshToken: 'rt-c22-peer' };
              record.tokenExpiresAt = new Date(nowMs + 30_000);
              record.refreshState = 'idle';
              record.refreshAttemptId = null;
              record.leaseExpiresAt = null;
              throw new StepError({
                message: 'Actor permission denied during waitForPeerLease',
                category: 'AUTH_ERROR',
                code: 'CREDENTIAL_BINDING_MISMATCH',
                statusCode: 401,
                retryable: false,
                details: { code: 'CREDENTIAL_BINDING_MISMATCH', requestSent: false },
              });
            }
          },
          onBeforeAcquire(scope) {
            if (scope.kind === 'external' && scope.actor.userId === memberId) {
              signalMemberInWait();
            }
            return undefined;
          },
        },
      );

      const manager = new LeaseTokenManager({
        externalStore: store,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
        waitScheduleMs: [20, 20],
        maxWaitMs: 2_000,
      });

      const memberPromise = manager.access({
        scope: makeExternalScope(memberId),
        signal: AbortSignal.timeout(5_000),
      });
      await pMemberInWait;

      const adminPromise = manager.access({
        scope: makeExternalScope(adminId),
        signal: AbortSignal.timeout(5_000),
      });
      await pAdminJoinedReadDone;
      memberDisabledInWait = true;

      await expect(memberPromise).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        code: 'CREDENTIAL_BINDING_MISMATCH',
      });
      const adminToken = await adminPromise;
      expect(adminToken.accessToken).toBe('at-c22-peer-short');
      expect(httpHits).toBe(0);
      expect(memberWaitPolls).toBeGreaterThanOrEqual(1);
    }

    // --- Subcase C: Pinned caller (stale expectedBinding) starts leader + unpinned caller joins -> pinned rejects CREDENTIAL_BINDING_MISMATCH, unpinned gets v2 with 0 HTTP calls ---
    {
      let httpHits = 0;
      const server = await startLoopbackServer((_req, res) => {
        httpHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'unexpected-http-pinned', token_type: 'Bearer' }));
      });
      cleanups.push(() => server.close());

      const connectorId = '44444444-4444-4444-8444-444444444444';
      const credentialId = '11111111-1111-4111-8111-111111111111';
      const authConfigHash = 'h'.repeat(64);
      const endpointOrigin = 'https://api.example.com';
      const pinnedUserId = '33333333-3333-4333-8333-333333333311';
      const unpinnedUserId = '33333333-3333-4333-8333-333333333312';

      let currentVersion = 1;
      let currentSecret = { accessToken: 'at-v1-expired', refreshToken: 'rt-v1' };
      let currentExpiry = new Date(nowMs - 10_000);
      let signalLeaseEntered!: () => void;
      const pLeaseEntered = new Promise<void>((r) => {
        signalLeaseEntered = r;
      });
      let releaseLease!: () => void;
      const pLeaseGate = new Promise<void>((r) => {
        releaseLease = r;
      });
      let unpinnedInitialRead!: () => void;
      const pUnpinnedInitialRead = new Promise<void>((r) => {
        unpinnedInitialRead = r;
      });

      const vault = {
        getActiveSecretForDispatch: vi.fn(
          async (actor: ConnectorActor, _connId: string, expectedBinding?: CredentialBinding): Promise<ActiveDispatchSecret> => {
            if (actor.userId === unpinnedUserId && currentVersion === 1) {
              unpinnedInitialRead();
            }
            if (expectedBinding && expectedBinding.identityVersion !== currentVersion) {
              throw new StepError({
                message: 'Pinned binding mismatch',
                category: 'AUTH_ERROR',
                code: 'CREDENTIAL_BINDING_MISMATCH',
                statusCode: 401,
                retryable: false,
                details: { code: 'CREDENTIAL_BINDING_MISMATCH', reason: 'pinned_binding_mismatch', requestSent: false },
              });
            }
            return {
              connectorId,
              credentialId,
              credentialKind: 'shared_secret',
              identityVersion: currentVersion,
              endpointOrigin,
              authConfigHash,
              authConfigVersion: 1,
              authType: 'oauth2_pkce',
              authConfig: {
                tokenUrl: `${server.baseUrl}/token`,
                clientId: 'ext-client-1',
                tokenEndpointAuthMethod: 'none',
                rotatingRefreshTokens: true,
              },
              tokenExpiresAt: currentExpiry,
              secret: { ...currentSecret },
            };
          },
        ),
        acquireRefreshLease: vi.fn(async (): Promise<RefreshLeaseSnapshot> => {
          signalLeaseEntered();
          await pLeaseGate;
          currentVersion = 2;
          currentSecret = { accessToken: 'at-v2-fresh', refreshToken: 'rt-v2' };
          currentExpiry = new Date(nowMs + 3_600_000);
          return {
            credentialId,
            connectorId,
            refreshAttemptId: randomUUID(),
            identityVersion: currentVersion,
            boundAuthConfigHash: authConfigHash,
            authConfigVersion: 1,
            boundEndpointOrigin: endpointOrigin,
            leaseExpiresAt: new Date(nowMs + 30_000),
            decryptedSecret: { ...currentSecret },
            actorUserId: pinnedUserId,
            refreshIntent: 'runtime_use',
          };
        }),
        commitConditionalRefresh: vi.fn(),
        cleanupExpiredRefreshLease: vi.fn(),
        invalidateRefreshAttemptOnAuthError: vi.fn(),
        releaseOrInvalidateExpiredRefresh: vi.fn(async () => ({ action: 'released' as const })),
      } as unknown as ExternalCredentialVault;

      const manager = new LeaseTokenManager({
        externalVault: vault,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });

      const pinnedPromise = manager.access({
        scope: {
          ...makeExternalScope(pinnedUserId),
          expectedBinding: {
            connectorId,
            credentialId,
            identityVersion: 1,
            endpointOrigin,
            authConfigHash,
            authConfigVersion: 1,
          },
        },
        signal: AbortSignal.timeout(5_000),
      });
      await pLeaseEntered;

      const unpinnedPromise = manager.access({
        scope: makeExternalScope(unpinnedUserId),
        signal: AbortSignal.timeout(5_000),
      });
      await pUnpinnedInitialRead;
      await new Promise((r) => setTimeout(r, 10));
      releaseLease();

      await expect(pinnedPromise).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        code: 'CREDENTIAL_BINDING_MISMATCH',
      });
      const unpinnedToken = await unpinnedPromise;
      expect(unpinnedToken.accessToken).toBe('at-v2-fresh');
      expect(unpinnedToken.identityVersion).toBe(2);
      expect(httpHits).toBe(0);
    }
  });

  it('19. P2-01: two separate LeaseTokenManager instances coalesce short-TTL (expires_in: 30 <= 60s skew) single-use rotating refresh into strictly 1 HTTP POST', async () => {
    let httpHits = 0;
    let activeRefreshToken = 'rt-short-1';
    let signalFirstArrived!: () => void;
    const pFirstArrived = new Promise<void>((r) => {
      signalFirstArrived = r;
    });
    let releaseHttp!: () => void;
    const pHttpGate = new Promise<void>((r) => {
      releaseHttp = r;
    });

    const server = await startLoopbackServer(async (_req, res, bodyText) => {
      httpHits++;
      const form = new URLSearchParams(bodyText);
      const sentRt = form.get('refresh_token');
      if (httpHits === 1) {
        signalFirstArrived();
        await pHttpGate;
      }
      if (sentRt !== activeRefreshToken) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      activeRefreshToken = `rt-short-${httpHits + 1}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: `short-tok-${httpHits}`,
          token_type: 'Bearer',
          refresh_token: activeRefreshToken,
          expires_in: 30,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    let procBEnteredWait!: () => void;
    const pProcBEnteredWait = new Promise<void>((r) => {
      procBEnteredWait = r;
    });

    const { store: sharedStore } = createFakeLeaseStore(
      {
        tokenUrl: `${server.baseUrl}/token`,
        rotatingRefreshTokens: true,
        payload: { accessToken: 'at-short-expired', refreshToken: 'rt-short-1' },
        tokenExpiresAt: new Date(nowMs - 5_000),
      },
      { nowMs: () => nowMs },
    );

    const storeB: TokenLeaseStore = {
      ...sharedStore,
      async acquireLease(scope, leaseTtlMs) {
        const res = await sharedStore.acquireLease(scope, leaseTtlMs);
        if (res.kind === 'lease_active') {
          procBEnteredWait();
        }
        return res;
      },
    };

    const procA = new LeaseTokenManager({
      externalStore: sharedStore,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
      waitScheduleMs: [15, 15],
      maxWaitMs: 3_000,
    });
    const procB = new LeaseTokenManager({
      externalStore: storeB,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
      waitScheduleMs: [15, 15],
      maxWaitMs: 3_000,
    });

    const pA = procA.access({
      scope: makeExternalScope('33333333-3333-4333-8333-333333333321'),
      signal: AbortSignal.timeout(5_000),
    });
    await pFirstArrived;

    const pB = procB.access({
      scope: makeExternalScope('33333333-3333-4333-8333-333333333322'),
      signal: AbortSignal.timeout(5_000),
    });
    await pProcBEnteredWait;
    releaseHttp();

    const [tokA, tokB] = await Promise.all([pA, pB]);
    expect(httpHits).toBe(1);
    expect(tokA.accessToken).toBe('short-tok-1');
    expect(tokB.accessToken).toBe('short-tok-1');

    // failedAccessTokenHash matching 'short-tok-1' MUST still trigger a fresh refresh (never return rejected token)
    const pC = procB.access({
      scope: makeExternalScope('33333333-3333-4333-8333-333333333323'),
      signal: AbortSignal.timeout(5_000),
      forceRefresh: true,
      failedAccessTokenHash: computeSha256Hex('short-tok-1'),
    });
    const tokC = await pC;
    expect(tokC.accessToken).toBe('short-tok-2');
    expect(httpHits).toBe(2);
  });

  it('20. P2-02: ExternalConnectorRepo.commitConditionalRefresh propagates snapshot.refreshIntent to executeConditionalRefreshUpdate', async () => {
    const connectorId = '44444444-4444-4444-8444-444444444444';
    const credentialId = '11111111-1111-4111-8111-111111111111';
    const attemptId = randomUUID();
    const memberUserId = '33333333-3333-4333-8333-333333333333';
    const workspaceId = '55555555-5555-4555-8555-555555555555';
    const authConfigHash = 'h'.repeat(64);
    let updatedSecretCount = 0;

    const fakeClient = {
      query: vi.fn(async (sql: string) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        if (normalized.startsWith('SELECT * FROM external_connectors WHERE id = $1')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: connectorId,
                owner_type: 'organization',
                workspace_id: workspaceId,
                owner_user_id: null,
                slug: 'demo-org',
                display_name: 'Demo Org',
                driver_type: 'openapi_rest',
                status: 'active',
                endpoint_url: null,
                base_url: 'https://api.example.com',
                endpoint_origin: 'https://api.example.com',
                auth_type: 'oauth2_pkce',
                auth_ownership: 'shared',
                auth_config: {},
                auth_config_hash: authConfigHash,
                auth_config_version: 1,
                policy_version: 1,
                created_by: memberUserId,
              },
            ],
          };
        }
        if (normalized.startsWith('SELECT * FROM external_connector_credentials WHERE id = $1')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: credentialId,
                connector_id: connectorId,
                credential_kind: 'shared_secret',
                user_id: null,
                status: 'active',
                identity_version: 1,
                bound_endpoint_origin: 'https://api.example.com',
                bound_auth_config_hash: authConfigHash,
                refresh_state: 'refreshing',
                refresh_attempt_id: attemptId,
                refresh_lease_expires_at: new Date(Date.now() + 30_000),
                encrypted_secret: 'v1:iv:tag:old',
              },
            ],
          };
        }
        if (normalized.startsWith('SELECT role, status FROM workspace_members')) {
          return { rowCount: 1, rows: [{ role: 'member', status: 'active' }] };
        }
        if (normalized.startsWith('SELECT status FROM users')) {
          return { rowCount: 1, rows: [{ status: 'active' }] };
        }
        if (normalized.startsWith('UPDATE external_connector_credentials AS c SET encrypted_secret =')) {
          updatedSecretCount++;
          return { rowCount: 1, rows: [{ id: credentialId }] };
        }
        return { rowCount: 0, rows: [] };
      }),
      release: vi.fn(),
    };

    const repo = new ExternalConnectorRepo(
      { connect: vi.fn(async () => fakeClient) } as unknown as pg.Pool,
      { encryptionKey: TEST_ENC_KEY },
    );

    const committed = await repo.commitConditionalRefresh(
      {
        credentialId,
        connectorId,
        refreshAttemptId: attemptId,
        identityVersion: 1,
        boundAuthConfigHash: authConfigHash,
        authConfigVersion: 1,
        boundEndpointOrigin: 'https://api.example.com',
        leaseExpiresAt: new Date(Date.now() + 30_000),
        decryptedSecret: { accessToken: 'old', refreshToken: 'rt-1' },
        actorUserId: memberUserId,
        refreshIntent: 'runtime_use',
      },
      { accessToken: 'new-at', refreshToken: 'new-rt' },
      new Date(Date.now() + 3_600_000),
    );

    expect(committed).toEqual({ committed: true });
    expect(updatedSecretCount).toBe(1);
  });

  it('21. P3-02: clamps refreshHttpTimeoutMs below leaseTtlMs, recovers cleanly on noop cleanup, and runs best-effort cleanup when commitRefresh returns committed: false', async () => {
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const nowMs = 1_700_000_000_000;

    // --- Subcase A: HTTP timeout clamped strictly below leaseTtlMs ---
    {
      const slowServer = await startLoopbackServer(async (req, res) => {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_200);
          req.on('close', () => {
            clearTimeout(t);
            resolve();
          });
        });
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'too-late', token_type: 'Bearer', expires_in: 3600 }));
        }
      });
      cleanups.push(() => slowServer.close());

      const { store } = createFakeLeaseStore(
        {
          tokenUrl: `${slowServer.baseUrl}/token`,
          rotatingRefreshTokens: false,
          payload: { accessToken: 'at-old', refreshToken: 'rt-old' },
          tokenExpiresAt: new Date(nowMs - 1_000),
        },
        { nowMs: () => nowMs },
      );

      const clampedMgr = new LeaseTokenManager({
        nativeStore: store,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
        leaseTtlMs: 250,
        refreshHttpTimeoutMs: 20_000,
      });

      const startedAt = Date.now();
      await expect(
        clampedMgr.access({ scope: makeNativeScope(), signal: AbortSignal.timeout(3_000) }),
      ).rejects.toMatchObject({
        category: 'NETWORK',
        code: 'OAUTH_REFRESH_TRANSIENT_ERROR',
      });
      expect(Date.now() - startedAt).toBeLessThan(800);

      // Also verify leaseTtlMs: 5_000 + refreshHttpTimeoutMs: 20_000 passes clamped timeoutMs (4_000 < 5_000)
      const fastServer = await startLoopbackServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'at-ok', token_type: 'Bearer', expires_in: 3600 }));
      });
      cleanups.push(() => fastServer.close());
      const spyStore = createFakeLeaseStore(
        {
          tokenUrl: `${fastServer.baseUrl}/token`,
          payload: { accessToken: 'at-old', refreshToken: 'rt-old' },
          tokenExpiresAt: new Date(nowMs - 1_000),
        },
        { nowMs: () => nowMs },
      ).store;
      const reqSpy = vi.spyOn(httpClient, 'request');
      try {
        const fiveSecMgr = new LeaseTokenManager({
          nativeStore: spyStore,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          clock: () => nowMs,
          leaseTtlMs: 5_000,
          refreshHttpTimeoutMs: 20_000,
        });
        await fiveSecMgr.access({ scope: makeNativeScope(), signal: AbortSignal.timeout(3_000) });
        expect(reqSpy).toHaveBeenCalledTimes(1);
        const requestInit = reqSpy.mock.calls[0]?.[1];
        expect(requestInit?.timeoutMs).toBe(4_000);
        expect(requestInit?.timeoutMs).toBeLessThan(5_000);
      } finally {
        reqSpy.mockRestore();
      }
    }

    // --- Subcase B: cleanupExpiredLease returning 'noop' recovers BOTH when peer committed short-TTL token AND when peer released expired non-rotating lease ---
    {
      let httpHits = 0;
      const srv = await startLoopbackServer((_req, res) => {
        httpHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: `at-noop-http-${httpHits}`, token_type: 'Bearer', expires_in: 3600 }));
      });
      cleanups.push(() => srv.close());

      // Case B1: Peer committed short-TTL token ('expires_in: 30') just before cleanupExpiredLease ran -> returns peer token with 0 HTTP calls
      const peerCommitted = createFakeLeaseStore(
        {
          tokenUrl: `${srv.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-exp', refreshToken: 'rt-1' },
          tokenExpiresAt: new Date(nowMs - 5_000),
          refreshState: 'refreshing',
          refreshAttemptId: randomUUID(),
          leaseExpiresAt: new Date(nowMs - 1_000),
          leaseExpired: true,
        },
        { nowMs: () => nowMs },
      );
      const noopPeerStore: TokenLeaseStore = {
        ...peerCommitted.store,
        async cleanupExpiredLease() {
          peerCommitted.record.payload = { accessToken: 'at-peer-noop-short', refreshToken: 'rt-2' };
          peerCommitted.record.tokenExpiresAt = new Date(nowMs + 30_000);
          peerCommitted.record.refreshState = 'idle';
          peerCommitted.record.refreshAttemptId = null;
          peerCommitted.record.leaseExpiresAt = null;
          peerCommitted.record.leaseExpired = false;
          return { action: 'noop' };
        },
      };
      const mgrB1 = new LeaseTokenManager({
        externalStore: noopPeerStore,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });
      const tokB1 = await mgrB1.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3_000) });
      expect(tokB1.accessToken).toBe('at-peer-noop-short');
      expect(httpHits).toBe(0);

      // Case B2: Peer released non-rotating lease without updating expired token -> cleanup returns 'noop' -> re-acquires and refreshes once!
      const peerReleased = createFakeLeaseStore(
        {
          tokenUrl: `${srv.baseUrl}/token`,
          rotatingRefreshTokens: false,
          payload: { accessToken: 'at-exp', refreshToken: 'rt-nr' },
          tokenExpiresAt: new Date(nowMs - 5_000),
          refreshState: 'refreshing',
          refreshAttemptId: randomUUID(),
          leaseExpiresAt: new Date(nowMs - 1_000),
          leaseExpired: true,
        },
        { nowMs: () => nowMs },
      );
      const noopReleasedStore: TokenLeaseStore = {
        ...peerReleased.store,
        async cleanupExpiredLease() {
          peerReleased.record.refreshState = 'idle';
          peerReleased.record.refreshAttemptId = null;
          peerReleased.record.leaseExpiresAt = null;
          peerReleased.record.leaseExpired = false;
          return { action: 'noop' };
        },
      };
      const mgrB2 = new LeaseTokenManager({
        externalStore: noopReleasedStore,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });
      const tokB2 = await mgrB2.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3_000) });
      expect(tokB2.accessToken).toBe('at-noop-http-1');
      expect(httpHits).toBe(1);
    }

    // --- Subcase C: commitRefresh returning { committed: false } triggers best-effort cleanupExpiredLease ---
    {
      const srv = await startLoopbackServer((_req, res) => {
        // Simulate lease expiring while HTTP was in flight on a rotating grant
        expiredDuringHttp.record.leaseExpired = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-late-commit-miss',
            token_type: 'Bearer',
            refresh_token: 'rt-spent',
            expires_in: 3600,
          }),
        );
      });
      cleanups.push(() => srv.close());

      const expiredDuringHttp = createFakeLeaseStore(
        {
          tokenUrl: `${srv.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-old', refreshToken: 'rt-old' },
          tokenExpiresAt: new Date(nowMs - 5_000),
        },
        { nowMs: () => nowMs },
      );
      const mgrC = new LeaseTokenManager({
        externalStore: expiredDuringHttp.store,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });

      await expect(
        mgrC.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3_000) }),
      ).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        code: 'OAUTH_RECONNECT_REQUIRED',
      });
      expect(expiredDuringHttp.calls.cleanupExpiredLease).toBe(1);
      expect(expiredDuringHttp.record.status).toBe('reconnect_required');
      expect(expiredDuringHttp.record.refreshState).toBe('idle');
    }
  });

  it('22. P3-03: CredentialRepo.rotatePersonalSecret and saveCredentials clean credential_refresh_leases with 42P01 & 42703 savepoint safety', async () => {
    const credId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    const workspaceId = '55555555-5555-4555-8555-555555555555';

    // --- Subcase A: rotatePersonalSecret cleans credential_refresh_leases, handles 42P01, rethrows non-42P01 ---
    {
      const rotateSql: string[] = [];
      let leaseErrorCode: string | null = null;
      const rotateClient = {
        query: vi.fn(async (sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          rotateSql.push(normalized);
          if (normalized.startsWith('SELECT * FROM service_credentials WHERE id = $1')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: credId,
                  service: 'github',
                  user_id: userId,
                  workspace_id: null,
                  config: encryptCredentials({ refreshToken: 'rt-prev', accessToken: 'at-prev' }, TEST_ENC_KEY),
                  status: 'active',
                  created_at: new Date(),
                  status_changed_at: null,
                },
              ],
            };
          }
          if (normalized.includes('DELETE FROM credential_refresh_leases')) {
            if (leaseErrorCode) {
              throw Object.assign(new Error(`lease error ${leaseErrorCode}`), { code: leaseErrorCode });
            }
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 1, rows: [] };
        }),
        release: vi.fn(),
      };
      const repo = new CredentialRepo(
        { connect: vi.fn(async () => rotateClient) } as unknown as pg.Pool,
        TEST_ENC_KEY,
      );

      const rotated = await repo.rotatePersonalSecret({
        service: 'github',
        userId,
        credentialId: credId,
        previousRefreshToken: 'rt-prev',
        nextRefreshToken: 'rt-next',
        nextAccessToken: 'at-next',
      });
      expect(rotated).toBe('rotated');
      expect(rotateSql.some((s) => s.includes('DELETE FROM credential_refresh_leases'))).toBe(true);
      expect(rotateSql.some((s) => s === 'COMMIT')).toBe(true);

      // 42P01 fallback via savepoint still commits
      rotateSql.length = 0;
      leaseErrorCode = '42P01';
      const rotatedLegacy = await repo.rotatePersonalSecret({
        service: 'github',
        userId,
        credentialId: credId,
        previousRefreshToken: 'rt-prev',
        nextRefreshToken: 'rt-next',
      });
      expect(rotatedLegacy).toBe('rotated');
      expect(rotateSql.some((s) => s.includes('ROLLBACK TO SAVEPOINT sp_lease_cleanup'))).toBe(true);
      expect(rotateSql.some((s) => s === 'COMMIT')).toBe(true);

      // Non-42P01 error is rethrown and rolls back
      rotateSql.length = 0;
      leaseErrorCode = '40P01';
      await expect(
        repo.rotatePersonalSecret({
          service: 'github',
          userId,
          credentialId: credId,
          previousRefreshToken: 'rt-prev',
          nextRefreshToken: 'rt-next',
        }),
      ).rejects.toMatchObject({ code: '40P01' });
      expect(rotateSql.some((s) => s === 'ROLLBACK')).toBe(true);
    }

    // --- Subcase B: saveCredentials aligns service_cred_upsert: lock, FOR UPDATE, lease cleanup, and 42703 legacy fallback ---
    {
      for (const mode of ['personal', 'shared', 'legacy_42703_personal', 'legacy_42703_shared'] as const) {
        const isShared = mode === 'shared' || mode === 'legacy_42703_shared';
        const isLegacy = mode === 'legacy_42703_personal' || mode === 'legacy_42703_shared';
        const sqlLog: string[] = [];
        const paramsLog: unknown[][] = [];
        const saveClient = {
          query: vi.fn(async (sql: string, params: unknown[] = []) => {
            const normalized = sql.replace(/\s+/g, ' ').trim();
            sqlLog.push(normalized);
            paramsLog.push(params);
            if (isLegacy && normalized.includes('workspace_id')) {
              throw Object.assign(new Error('column "workspace_id" does not exist'), { code: '42703' });
            }
            if (normalized.startsWith('SELECT id FROM service_credentials')) {
              return { rowCount: 1, rows: [{ id: credId }] };
            }
            if (normalized.includes('DELETE FROM credential_refresh_leases')) {
              throw Object.assign(new Error('relation "credential_refresh_leases" does not exist'), { code: '42P01' });
            }
            if (normalized.startsWith('INSERT INTO service_credentials')) {
              return {
                rowCount: 1,
                rows: [
                  {
                    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                    service: 'github',
                    user_id: isShared ? null : userId,
                    workspace_id: mode === 'shared' ? workspaceId : null,
                    config: 'v1:iv:tag:next',
                    status: 'active',
                    created_at: new Date(),
                    status_changed_at: new Date(),
                  },
                ],
              };
            }
            return { rowCount: 0, rows: [] };
          }),
          release: vi.fn(),
        };
        const repo = new CredentialRepo(
          { connect: vi.fn(async () => saveClient) } as unknown as pg.Pool,
          TEST_ENC_KEY,
        );

        const row =
          mode === 'shared'
            ? await repo.saveCredentials('github', 'v1:iv:tag:next', null, workspaceId)
            : mode === 'legacy_42703_shared'
              ? await repo.saveCredentials('github', 'v1:iv:tag:next', null)
              : await repo.saveCredentials('github', 'v1:iv:tag:next', userId);
        expect(row.id).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

        const lockIdx = sqlLog.findIndex((s) => s.includes("pg_advisory_xact_lock(hashtext('service_cred_upsert:'"));
        expect(lockIdx).toBeGreaterThan(-1);
        expect(paramsLog[lockIdx]).toEqual([
          'github',
          mode === 'shared' ? workspaceId : mode === 'legacy_42703_shared' ? null : userId,
        ]);

        if (mode === 'legacy_42703_personal') {
          expect(sqlLog.some((s) => s.includes('ROLLBACK TO SAVEPOINT sp_user'))).toBe(true);
          expect(sqlLog.some((s) => s === 'DELETE FROM service_credentials WHERE service = $1 AND user_id = $2')).toBe(true);
        } else if (mode === 'legacy_42703_shared') {
          expect(sqlLog.some((s) => s.includes('ROLLBACK TO SAVEPOINT sp_shared'))).toBe(true);
          expect(sqlLog.some((s) => s === 'DELETE FROM service_credentials WHERE service = $1 AND user_id IS NULL')).toBe(true);
        } else {
          const selectForUpdateIdx = sqlLog.findIndex(
            (s) => s.startsWith('SELECT id FROM service_credentials') && s.includes('FOR UPDATE'),
          );
          const leaseDeleteIdx = sqlLog.findIndex((s) => s.includes('DELETE FROM credential_refresh_leases'));
          const credDeleteIdx = sqlLog.findIndex((s) => s.startsWith('DELETE FROM service_credentials'));
          expect(selectForUpdateIdx).toBeGreaterThan(lockIdx);
          expect(leaseDeleteIdx).toBeGreaterThan(selectForUpdateIdx);
          expect(credDeleteIdx).toBeGreaterThan(leaseDeleteIdx);
        }
      }
    }
  });

  it('23. cross-process TOCTOU between readCurrent and acquireLease (initial entry + waitForPeerLease) issues strictly 1 POST refresh_token', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer(async (_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: `at-fresh-${httpHits}`,
          token_type: 'Bearer',
          refresh_token: `rt-fresh-${httpHits}`,
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const nowMs = 1_700_000_000_000;
    const scope = makeExternalScope();

    // --- Subcase A: Initial-entry TOCTOU ---
    // Manager A and Manager B both observe expired token via readCurrent(); Manager A acquires,
    // refreshes (HTTP #1), and commits BEFORE Manager B reaches acquireLease().
    {
      httpHits = 0;
      let releaseBAcquire!: () => void;
      const holdBAcquire = new Promise<void>((r) => {
        releaseBAcquire = r;
      });
      let bReadDone!: () => void;
      const waitBReadDone = new Promise<void>((r) => {
        bReadDone = r;
      });

      const shared = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          payload: { accessToken: 'at-expired', refreshToken: 'rt-initial' },
          tokenExpiresAt: new Date(nowMs - 10_000),
        },
        { nowMs: () => nowMs },
      );

      let bReadOnce = false;
      const storeB: TokenLeaseStore = {
        ...shared.store,
        async readCurrent(s) {
          const snap = await shared.store.readCurrent(s);
          if (!bReadOnce) {
            bReadOnce = true;
            bReadDone();
          }
          return snap;
        },
        async acquireLease(s, ttl, opts) {
          await holdBAcquire;
          return shared.store.acquireLease(s, ttl, opts);
        },
      };

      const mgrA = new LeaseTokenManager({
        externalStore: shared.store,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });
      const mgrB = new LeaseTokenManager({
        externalStore: storeB,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });

      const pB = mgrB.access({ scope, signal: AbortSignal.timeout(5000) });
      await waitBReadDone;

      const resA = await mgrA.access({ scope, signal: AbortSignal.timeout(5000) });
      expect(resA.accessToken).toBe('at-fresh-1');
      expect(httpHits).toBe(1);

      releaseBAcquire();
      const resB = await pB;
      expect(resB.accessToken).toBe('at-fresh-1');
      expect(httpHits).toBe(1);
      expect(shared.calls.leasesGranted).toBe(1);
    }

    // --- Subcase B: waitForPeerLease poll-to-acquire TOCTOU ---
    // Manager B sees lease_active, polls readCurrent() right BEFORE Manager A commits,
    // then Manager A commits, then Manager B calls acquireLease() in waitForPeerLease.
    {
      httpHits = 0;
      let releaseServer!: () => void;
      const holdServer = new Promise<void>((r) => {
        releaseServer = r;
      });
      let serverEntered!: () => void;
      const waitServerEntered = new Promise<void>((r) => {
        serverEntered = r;
      });

      const slowServer = await startLoopbackServer(async (_req, res) => {
        httpHits++;
        if (httpHits === 1) {
          serverEntered();
          await holdServer;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `at-slow-fresh-${httpHits}`,
            token_type: 'Bearer',
            refresh_token: `rt-slow-fresh-${httpHits}`,
            expires_in: 3600,
          }),
        );
      });
      cleanups.push(() => slowServer.close());

      const shared = createFakeLeaseStore(
        {
          tokenUrl: `${slowServer.baseUrl}/token`,
          payload: { accessToken: 'at-expired', refreshToken: 'rt-initial' },
          tokenExpiresAt: new Date(nowMs - 10_000),
        },
        { nowMs: () => nowMs },
      );

      let bPollAcquireGate!: () => void;
      const holdBPollAcquire = new Promise<void>((r) => {
        bPollAcquireGate = r;
      });
      let bPollReadSeen!: () => void;
      const waitBPollReadSeen = new Promise<void>((r) => {
        bPollReadSeen = r;
      });

      let bAcquireCalls = 0;
      let bReadCalls = 0;
      const storeB: TokenLeaseStore = {
        ...shared.store,
        async readCurrent(s) {
          bReadCalls++;
          const snap = await shared.store.readCurrent(s);
          if (bReadCalls === 2) {
            // Poll readCurrent inside waitForPeerLease (saw still-expired token while A is in HTTP)
            bPollReadSeen();
          }
          return snap;
        },
        async acquireLease(s, ttl, opts) {
          bAcquireCalls++;
          if (bAcquireCalls === 2) {
            // Hold right between waitForPeerLease readCurrent() and acquireLease() until A commits!
            await holdBPollAcquire;
          }
          return shared.store.acquireLease(s, ttl, opts);
        },
      };

      const mgrA = new LeaseTokenManager({
        externalStore: shared.store,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });
      const mgrB = new LeaseTokenManager({
        externalStore: storeB,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
        waitScheduleMs: [5, 5],
      });

      const pA = mgrA.access({ scope, signal: AbortSignal.timeout(5000) });
      await waitServerEntered;

      const pB = mgrB.access({ scope, signal: AbortSignal.timeout(5000) });
      await waitBPollReadSeen;

      // Release A to finish HTTP #1 and commit while B is paused between readCurrent() and acquireLease()
      releaseServer();
      const resA = await pA;
      expect(resA.accessToken).toBe('at-slow-fresh-1');
      expect(httpHits).toBe(1);

      bPollAcquireGate();
      const resB = await pB;
      expect(resB.accessToken).toBe('at-slow-fresh-1');
      expect(httpHits).toBe(1);
      expect(shared.calls.leasesGranted).toBe(1);
    }

    // --- Subcase C: Defense-in-depth when a legacy wrapper store ignores options.shouldAcquireLease ---
    {
      httpHits = 0;
      let releaseBAcquire!: () => void;
      const holdBAcquire = new Promise<void>((r) => {
        releaseBAcquire = r;
      });
      let bReadDone!: () => void;
      const waitBReadDone = new Promise<void>((r) => {
        bReadDone = r;
      });

      const shared = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          payload: { accessToken: 'at-expired', refreshToken: 'rt-initial' },
          tokenExpiresAt: new Date(nowMs - 10_000),
          rotatingRefreshTokens: true,
        },
        { nowMs: () => nowMs },
      );

      let bReadOnce = false;
      const legacyWrapperB: TokenLeaseStore = {
        ...shared.store,
        async readCurrent(s) {
          const snap = await shared.store.readCurrent(s);
          if (!bReadOnce) {
            bReadOnce = true;
            bReadDone();
          }
          return snap;
        },
        // Deliberately omits the 3rd `options` argument to verify runLeaderCycle defense-in-depth!
        async acquireLease(s, ttl) {
          await holdBAcquire;
          return shared.store.acquireLease(s, ttl);
        },
      };

      const mgrA = new LeaseTokenManager({
        externalStore: shared.store,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });
      const mgrB = new LeaseTokenManager({
        externalStore: legacyWrapperB,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });

      const pB = mgrB.access({ scope, signal: AbortSignal.timeout(5000) });
      await waitBReadDone;

      const resA = await mgrA.access({ scope, signal: AbortSignal.timeout(5000) });
      expect(resA.accessToken).toBe('at-fresh-1');
      expect(httpHits).toBe(1);

      releaseBAcquire();
      const resB = await pB;
      expect(resB.accessToken).toBe('at-fresh-1');
      expect(httpHits).toBe(1);
      expect(shared.calls.releaseOrInvalidateOnFailure).toContainEqual(
        expect.objectContaining({
          rotatingRefreshTokens: false,
          reason: 'peer_already_refreshed',
        }),
      );
      expect(shared.record.status).toBe('active');
      expect(shared.record.refreshState).toBe('idle');
    }

    // --- Subcase D: ExternalVaultLeaseStore + CredentialRepo.acquireNativeRefreshLease atomic skip (0 lease writes) ---
    {
      const getActiveSecretForDispatch = vi.fn(async (): Promise<ActiveDispatchSecret> => ({
        connectorId: scope.connectorId,
        credentialId: '11111111-1111-4111-8111-111111111111',
        credentialKind: 'shared_secret',
        identityVersion: 1,
        endpointOrigin: 'https://api.example.com',
        authConfigHash: 'h'.repeat(64),
        authConfigVersion: 1,
        authType: 'oauth2_pkce',
        authConfig: {
          tokenUrl: `${server.baseUrl}/token`,
          clientId: 'cid',
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        },
        tokenExpiresAt: new Date(nowMs - 10_000),
        secret: { accessToken: 'at-expired', refreshToken: 'rt-1' },
      }));
      const acquireRefreshLease = vi.fn(async () => {
        throw new ConnectorCredentialError(409, 'REFRESH_NOT_NEEDED', 'Already refreshed');
      });
      const extStore = new ExternalVaultLeaseStore({
        getActiveSecretForDispatch,
        acquireRefreshLease,
      } as unknown as ExternalCredentialVault);

      const extRes = await extStore.acquireLease(scope, 30_000, {
        shouldAcquireLease: () => true,
      });
      expect(extRes).toEqual({ kind: 'already_fresh' });

      // Short-circuit before acquireRefreshLease when dispatch is already fresh
      acquireRefreshLease.mockClear();
      const extShortCircuit = await extStore.acquireLease(scope, 30_000, {
        shouldAcquireLease: () => false,
      });
      expect(extShortCircuit).toEqual({ kind: 'already_fresh' });
      expect(acquireRefreshLease).not.toHaveBeenCalled();

      // CredentialRepo.acquireNativeRefreshLease skips INSERT INTO credential_refresh_leases when predicate returns false
      const credId = '22222222-2222-4222-8222-222222222222';
      const userId = '33333333-3333-4333-8333-333333333333';
      const freshConfig = encryptCredentials(
        {
          accessToken: 'at-native-fresh',
          refreshToken: 'rt-native-2',
          tokenExpiresAt: new Date(nowMs + 3_600_000).toISOString(),
        },
        TEST_ENC_KEY,
      );
      const sqlLog: string[] = [];
      const mockClient = {
        query: vi.fn(async (sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          sqlLog.push(normalized);
          if (normalized.startsWith('SELECT id, service')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: credId,
                  service: 'github',
                  user_id: userId,
                  workspace_id: null,
                  config: freshConfig,
                  status: 'active',
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn(),
      };
      const repo = new CredentialRepo(
        { connect: vi.fn(async () => mockClient) } as unknown as pg.Pool,
        TEST_ENC_KEY,
      );
      const natRes = await repo.acquireNativeRefreshLease(
        { service: 'github', userId, workspaceId: null },
        30_000,
        {
          shouldAcquireLease: ({ decryptedConfig }) => decryptedConfig.accessToken !== 'at-native-fresh',
        },
      );
      expect(natRes).toEqual({ kind: 'already_fresh' });
      expect(sqlLog.some((s) => s.includes('INSERT INTO credential_refresh_leases'))).toBe(false);
      expect(sqlLog.some((s) => s === 'COMMIT')).toBe(true);
    }
  });

  it('24. P2-01: aborts refresh before HTTP when lease expired or below commit margin, clamps timeoutMs by remaining lease, and compensates dbClockSkewMs on system clock only', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: `at-p201-${httpHits}`,
          token_type: 'Bearer',
          refresh_token: `rt-p201-${httpHits}`,
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    // --- Subcases A & B: default leaseTtlMs (30_000ms) delayed beyond TTL, below commitMargin (1_000ms), and below commitMargin + MIN_LEASE_DISPATCH_WINDOW_MS (50ms) ---
    for (const delayMs of [31_000, 29_050, 28_951]) {
      httpHits = 0;
      let nowMs = 1_700_000_000_000;
      const shared = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-exp', refreshToken: 'rt-rot-keep' },
          tokenExpiresAt: new Date(nowMs - 5_000),
        },
        { nowMs: () => nowMs },
      );
      const delayedStore: TokenLeaseStore = {
        ...shared.store,
        async acquireLease(scope, ttl, opts) {
          const res = await shared.store.acquireLease(scope, ttl, opts);
          if (res.kind === 'acquired') {
            nowMs += delayMs;
          }
          return res;
        },
      };

      const mgr = new LeaseTokenManager({
        externalStore: delayedStore,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => nowMs,
      });

      await expect(
        mgr.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3_000) }),
      ).rejects.toMatchObject({
        category: 'NETWORK',
        code: 'OAUTH_REFRESH_LEASE_EXPIRED',
        statusCode: 503,
        retryable: true,
        details: { requestSent: false, code: 'OAUTH_REFRESH_LEASE_EXPIRED' },
      });

      expect(httpHits).toBe(0);
      expect(shared.calls.releaseOrInvalidateOnFailure).toEqual([
        expect.objectContaining({
          rotatingRefreshTokens: false,
          reason: 'refresh_lease_expired_before_dispatch',
        }),
      ]);
      expect(shared.record.status).toBe('active');
      expect(shared.record.refreshState).toBe('idle');
      expect(shared.record.refreshAttemptId).toBeNull();
      expect(shared.record.payload.refreshToken).toBe('rt-rot-keep');
    }

    // --- Subcase C: partial delay (22_000ms on 30_000ms lease) clamps timeoutMs to <= 7_000ms ---
    {
      httpHits = 0;
      let nowMs = 1_700_000_000_000;
      const shared = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-exp', refreshToken: 'rt-partial' },
          tokenExpiresAt: new Date(nowMs - 5_000),
        },
        { nowMs: () => nowMs },
      );
      const delayedStore: TokenLeaseStore = {
        ...shared.store,
        async acquireLease(scope, ttl, opts) {
          const res = await shared.store.acquireLease(scope, ttl, opts);
          if (res.kind === 'acquired') {
            nowMs += 22_000;
          }
          return res;
        },
      };

      const reqSpy = vi.spyOn(httpClient, 'request');
      try {
        const mgr = new LeaseTokenManager({
          externalStore: delayedStore,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          clock: () => nowMs,
        });
        const tok = await mgr.access({
          scope: makeExternalScope(),
          signal: AbortSignal.timeout(3_000),
        });
        expect(tok.accessToken).toBe('at-p201-1');
        expect(httpHits).toBe(1);
        expect(reqSpy).toHaveBeenCalledTimes(1);
        const timeoutMs = reqSpy.mock.calls[0]?.[1]?.timeoutMs;
        expect(timeoutMs).toBeLessThanOrEqual(7_000);
        expect(timeoutMs).toBe(7_000);
        expect(shared.record.refreshState).toBe('idle');
      } finally {
        reqSpy.mockRestore();
      }
    }

    // --- Subcase D: dbClockSkewMs applies only on system clock; ignored with custom clock ---
    {
      httpHits = 0;
      const realBase = Date.now();
      const sysShared = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-exp', refreshToken: 'rt-skew-sys' },
          tokenExpiresAt: new Date(realBase - 5_000),
        },
        { nowMs: Date.now },
      );
      const sysSkewStore: TokenLeaseStore = {
        ...sysShared.store,
        async acquireLease(scope, ttl, opts) {
          const res = await sysShared.store.acquireLease(scope, ttl, opts);
          if (res.kind === 'acquired') {
            return {
              kind: 'acquired',
              lease: { ...res.lease, dbClockSkewMs: 29_500 },
            };
          }
          return res;
        },
      };
      const sysMgr = new LeaseTokenManager({
        externalStore: sysSkewStore,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      await expect(
        sysMgr.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3_000) }),
      ).rejects.toMatchObject({
        category: 'NETWORK',
        code: 'OAUTH_REFRESH_LEASE_EXPIRED',
        statusCode: 503,
        retryable: true,
        details: { requestSent: false, code: 'OAUTH_REFRESH_LEASE_EXPIRED' },
      });
      expect(httpHits).toBe(0);
      expect(sysShared.record.status).toBe('active');
      expect(sysShared.record.refreshState).toBe('idle');
      expect(sysShared.record.payload.refreshToken).toBe('rt-skew-sys');

      // Custom clock ignores dbClockSkewMs
      const fakeNowMs = 1_700_000_000_000;
      const fakeShared = createFakeLeaseStore(
        {
          tokenUrl: `${server.baseUrl}/token`,
          rotatingRefreshTokens: true,
          payload: { accessToken: 'at-exp', refreshToken: 'rt-skew-fake' },
          tokenExpiresAt: new Date(fakeNowMs - 5_000),
        },
        { nowMs: () => fakeNowMs },
      );
      const fakeSkewStore: TokenLeaseStore = {
        ...fakeShared.store,
        async acquireLease(scope, ttl, opts) {
          const res = await fakeShared.store.acquireLease(scope, ttl, opts);
          if (res.kind === 'acquired') {
            return {
              kind: 'acquired',
              lease: { ...res.lease, dbClockSkewMs: 50_000 },
            };
          }
          return res;
        },
      };
      const fakeMgr = new LeaseTokenManager({
        externalStore: fakeSkewStore,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        clock: () => fakeNowMs,
      });
      const tok = await fakeMgr.access({
        scope: makeExternalScope(),
        signal: AbortSignal.timeout(3_000),
      });
      expect(tok.accessToken).toBe('at-p201-1');
      expect(httpHits).toBe(1);
    }

    // --- Subcase E: ExternalCredentialVault.acquireRefreshLease & CredentialRepo.acquireNativeRefreshLease compute dbClockSkewMs and lease stores forward it ---
    {
      const connectorId = '44444444-4444-4444-8444-444444444444';
      const credId = '11111111-1111-4111-8111-111111111111';
      const userId = '22222222-2222-4222-8222-222222222222';
      const encSecret = encryptCredentials({ accessToken: 'at', refreshToken: 'rt' }, TEST_ENC_KEY);

      const extSql: string[] = [];
      const extDbNow = new Date(Date.now() + 5_000);
      const extClient = {
        query: vi.fn(async (sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          extSql.push(normalized);
          if (normalized.startsWith('SELECT * FROM external_connectors')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: connectorId,
                  owner_type: 'personal',
                  workspace_id: null,
                  owner_user_id: userId,
                  slug: 'demo-ext',
                  status: 'active',
                  endpoint_origin: 'https://api.example.com',
                  auth_type: 'oauth2_pkce',
                  auth_ownership: 'shared',
                  auth_config: {},
                  auth_config_hash: 'h'.repeat(64),
                  auth_config_version: 1,
                  created_by: userId,
                },
              ],
            };
          }
          if (normalized.includes('FROM external_connector_credentials')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: credId,
                  connector_id: connectorId,
                  credential_kind: 'shared_secret',
                  user_id: null,
                  status: 'active',
                  identity_version: 1,
                  bound_endpoint_origin: 'https://api.example.com',
                  bound_auth_config_hash: 'h'.repeat(64),
                  encrypted_secret: encSecret,
                  token_expires_at: new Date(Date.now() - 10_000),
                  refresh_state: 'idle',
                  refresh_attempt_id: null,
                  refresh_lease_expires_at: null,
                  lease_is_unexpired: false,
                },
              ],
            };
          }
          if (normalized.startsWith('SELECT status FROM users')) {
            return { rowCount: 1, rows: [{ status: 'active' }] };
          }
          if (normalized.startsWith('UPDATE external_connector_credentials')) {
            return {
              rowCount: 1,
              rows: [
                {
                  refresh_attempt_id: randomUUID(),
                  refresh_lease_expires_at: new Date(extDbNow.getTime() + 30_000),
                  db_now: extDbNow,
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn(),
      };
      const realVault = new ExternalCredentialVault(
        { connect: vi.fn(async () => extClient) } as unknown as pg.Pool,
        TEST_ENC_KEY,
      );
      const extSnap = await realVault.acquireRefreshLease(connectorId, credId, 30_000);
      expect(extSql.some((s) => s.includes('clock_timestamp() AS db_now'))).toBe(true);
      expect(extSnap.dbClockSkewMs).toBeGreaterThan(4_500);
      expect(extSnap.dbClockSkewMs).toBeLessThan(5_500);

      const extStore = new ExternalVaultLeaseStore({
        getActiveSecretForDispatch: vi.fn(async (): Promise<ActiveDispatchSecret> => ({
          connectorId,
          credentialId: credId,
          credentialKind: 'shared_secret',
          identityVersion: 1,
          endpointOrigin: 'https://api.example.com',
          authConfigHash: 'h'.repeat(64),
          authConfigVersion: 1,
          authType: 'oauth2_pkce',
          authConfig: {
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'ext-c',
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
          tokenExpiresAt: new Date(Date.now() - 10_000),
          secret: { accessToken: 'at', refreshToken: 'rt' },
        })),
        acquireRefreshLease: vi.fn(async () => extSnap),
      } as unknown as ExternalCredentialVault);
      const extAcquired = await extStore.acquireLease(makeExternalScope(), 30_000);
      expect(extAcquired.kind).toBe('acquired');
      if (extAcquired.kind === 'acquired') {
        expect(extAcquired.lease.dbClockSkewMs).toBe(extSnap.dbClockSkewMs);
      }

      const natSql: string[] = [];
      const natDbNow = new Date(Date.now() - 3_000);
      const natClient = {
        query: vi.fn(async (sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          natSql.push(normalized);
          if (normalized.startsWith('SELECT id, service')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: credId,
                  service: 'demo_plugin',
                  user_id: userId,
                  workspace_id: null,
                  config: encSecret,
                  status: 'active',
                },
              ],
            };
          }
          if (normalized.startsWith('INSERT INTO credential_refresh_leases')) {
            return {
              rowCount: 1,
              rows: [
                {
                  refresh_attempt_id: randomUUID(),
                  refresh_lease_expires_at: new Date(natDbNow.getTime() + 30_000),
                  db_now: natDbNow,
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn(),
      };
      const natRepo = new CredentialRepo(
        { connect: vi.fn(async () => natClient) } as unknown as pg.Pool,
        TEST_ENC_KEY,
      );
      const natRes = await natRepo.acquireNativeRefreshLease(
        { service: 'demo_plugin', userId, workspaceId: null },
        30_000,
      );
      expect(natSql.some((s) => s.includes('clock_timestamp() AS db_now'))).toBe(true);
      expect(natRes.kind).toBe('acquired');
      if (natRes.kind === 'acquired') {
        expect(natRes.snapshot.dbClockSkewMs).toBeLessThan(-2_500);
        expect(natRes.snapshot.dbClockSkewMs).toBeGreaterThan(-3_500);

        const natStore = new NativeServiceCredentialLeaseStore(
          {
            acquireNativeRefreshLease: vi.fn(async () => natRes),
          } as unknown as CredentialRepo,
          () => ({
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'nat-c',
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          }),
        );
        const natAcquired = await natStore.acquireLease(makeNativeScope({ userId }), 30_000);
        expect(natAcquired.kind).toBe('acquired');
        if (natAcquired.kind === 'acquired') {
          expect(natAcquired.lease.dbClockSkewMs).toBe(natRes.snapshot.dbClockSkewMs);
        }
      }
    }
  });

  it('25. P2-01 causality bound: pre-resolution stall during acquireLease query does not rewind dbClockSkewMs and still aborts before HTTP', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'at-should-not-dispatch',
          token_type: 'Bearer',
          refresh_token: 'rt-should-not-rotate',
          expires_in: 3600,
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const T = 1_700_000_000_000;
    const connectorId = '44444444-4444-4444-8444-444444444444';
    const credId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    const encSecret = encryptCredentials(
      { accessToken: 'at-expired', refreshToken: 'rt-unsent' },
      TEST_ENC_KEY,
    );

    let fakeWallNow = T;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeWallNow);
    try {
      // --- ExternalCredentialVault.acquireRefreshLease ---
      const extClient = {
        query: vi.fn(async (sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized.startsWith('SELECT * FROM external_connectors')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: connectorId,
                  owner_type: 'personal',
                  workspace_id: null,
                  owner_user_id: userId,
                  slug: 'demo-ext',
                  status: 'active',
                  endpoint_origin: 'https://api.example.com',
                  auth_type: 'oauth2_pkce',
                  auth_ownership: 'shared',
                  auth_config: {},
                  auth_config_hash: 'h'.repeat(64),
                  auth_config_version: 1,
                  created_by: userId,
                },
              ],
            };
          }
          if (normalized.includes('FROM external_connector_credentials')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: credId,
                  connector_id: connectorId,
                  credential_kind: 'shared_secret',
                  user_id: null,
                  status: 'active',
                  identity_version: 1,
                  bound_endpoint_origin: 'https://api.example.com',
                  bound_auth_config_hash: 'h'.repeat(64),
                  encrypted_secret: encSecret,
                  token_expires_at: new Date(T - 10_000),
                  refresh_state: 'idle',
                  refresh_attempt_id: null,
                  refresh_lease_expires_at: null,
                  lease_is_unexpired: false,
                },
              ],
            };
          }
          if (normalized.startsWith('SELECT status FROM users')) {
            return { rowCount: 1, rows: [{ status: 'active' }] };
          }
          if (normalized.startsWith('UPDATE external_connector_credentials')) {
            // PG executes at T (skew = 0), then response/event loop stalls 35s before resolving
            fakeWallNow = T + 35_000;
            return {
              rowCount: 1,
              rows: [
                {
                  refresh_attempt_id: randomUUID(),
                  refresh_lease_expires_at: new Date(T + 30_000),
                  db_now: new Date(T),
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn(),
      };
      const extVault = new ExternalCredentialVault(
        { connect: vi.fn(async () => extClient) } as unknown as pg.Pool,
        TEST_ENC_KEY,
      );
      const extSnap = await extVault.acquireRefreshLease(connectorId, credId, 30_000);
      expect(extSnap.dbClockSkewMs).toBe(0);

      const extReleaseSpy = vi.fn(async () => ({ action: 'released' as const }));
      const extStore = new ExternalVaultLeaseStore({
        getActiveSecretForDispatch: vi.fn(async (): Promise<ActiveDispatchSecret> => ({
          connectorId,
          credentialId: credId,
          credentialKind: 'shared_secret',
          identityVersion: 1,
          endpointOrigin: 'https://api.example.com',
          authConfigHash: 'h'.repeat(64),
          authConfigVersion: 1,
          authType: 'oauth2_pkce',
          authConfig: {
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'ext-c',
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
          tokenExpiresAt: new Date(T - 10_000),
          secret: { accessToken: 'at-expired', refreshToken: 'rt-unsent' },
        })),
        acquireRefreshLease: vi.fn(async () => extSnap),
        releaseOrInvalidateExpiredRefresh: extReleaseSpy,
      } as unknown as ExternalCredentialVault);
      const extMgr = new LeaseTokenManager({
        externalStore: extStore,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      await expect(
        extMgr.access({ scope: makeExternalScope(), signal: AbortSignal.timeout(3_000) }),
      ).rejects.toMatchObject({
        category: 'NETWORK',
        code: 'OAUTH_REFRESH_LEASE_EXPIRED',
        statusCode: 503,
        retryable: true,
        details: { requestSent: false, code: 'OAUTH_REFRESH_LEASE_EXPIRED' },
      });
      expect(httpHits).toBe(0);
      expect(extReleaseSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          rotatingRefreshTokens: false,
          reason: 'refresh_lease_expired_before_dispatch',
        }),
      );

      // --- CredentialRepo.acquireNativeRefreshLease ---
      fakeWallNow = T;
      const natReleaseSpy = vi.fn(async () => ({ action: 'released' as const }));
      const natClient = {
        query: vi.fn(async (sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized.startsWith('SELECT id, service')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: credId,
                  service: 'demo_plugin',
                  user_id: userId,
                  workspace_id: null,
                  config: encSecret,
                  status: 'active',
                },
              ],
            };
          }
          if (normalized.startsWith('INSERT INTO credential_refresh_leases')) {
            // PG executes at T (skew = 0), then response/event loop stalls 35s before resolving
            fakeWallNow = T + 35_000;
            return {
              rowCount: 1,
              rows: [
                {
                  refresh_attempt_id: randomUUID(),
                  refresh_lease_expires_at: new Date(T + 30_000),
                  db_now: new Date(T),
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: vi.fn(),
      };
      const natRepo = new CredentialRepo(
        { connect: vi.fn(async () => natClient) } as unknown as pg.Pool,
        TEST_ENC_KEY,
      );
      const natRes = await natRepo.acquireNativeRefreshLease(
        { service: 'demo_plugin', userId, workspaceId: null },
        30_000,
      );
      expect(natRes.kind).toBe('acquired');
      if (natRes.kind === 'acquired') {
        expect(natRes.snapshot.dbClockSkewMs).toBe(0);
      }

      const natReadSpy = vi.spyOn(natRepo, 'readNativeCredentialSnapshot').mockResolvedValue({
        credentialId: credId,
        service: 'demo_plugin',
        userId,
        workspaceId: null,
        status: 'active',
        decryptedConfig: {
          accessToken: 'at-expired',
          refreshToken: 'rt-unsent',
          tokenExpiresAt: new Date(T - 10_000).toISOString(),
        },
        refreshState: 'idle',
        leaseExpired: false,
      });
      const natAcquireSpy = vi.spyOn(natRepo, 'acquireNativeRefreshLease').mockResolvedValue(natRes);
      const natReleaseMethodSpy = vi
        .spyOn(natRepo, 'releaseOrInvalidateNativeRefreshLease')
        .mockImplementation(natReleaseSpy);
      try {
        const natMgr = new LeaseTokenManager({
          credentialRepo: natRepo,
          nativeOAuthConfig: () => ({
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'nat-c',
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          }),
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        await expect(
          natMgr.access({ scope: makeNativeScope({ userId }), signal: AbortSignal.timeout(3_000) }),
        ).rejects.toMatchObject({
          category: 'NETWORK',
          code: 'OAUTH_REFRESH_LEASE_EXPIRED',
          statusCode: 503,
          retryable: true,
          details: { requestSent: false, code: 'OAUTH_REFRESH_LEASE_EXPIRED' },
        });
        expect(httpHits).toBe(0);
        expect(natReleaseMethodSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            credentialId: credId,
            rotatingRefreshTokens: false,
          }),
        );
      } finally {
        natReadSpy.mockRestore();
        natAcquireSpy.mockRestore();
        natReleaseMethodSpy.mockRestore();
      }
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
