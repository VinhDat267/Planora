import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptCredentials, StepError } from '@wap/tool-adapters';
import { createTrelloConnectionLookup } from '../../src/services/trello/connection-reference.js';
import { TrelloOAuthClient, TrelloOAuthError } from '../../src/services/trello/oauth-client.js';
import { AdapterFactory } from '../../src/services/adapter-factory.js';
import { createTrelloServiceAdapterDelegate } from '../../src/services/plugins/native/trello.js';
import {
  LeaseTokenManager,
  NativeServiceCredentialLeaseStore,
} from '../../src/services/plugins/token-manager.js';
import { TrelloTokenManager } from '../../src/services/trello/token-manager.js';
import { TRELLO_TRANSPORT } from '../../src/services/transports/trello.js';

const encryptionKey = '0123456789abcdef0123456789abcdef';
const userId = 'user-1';
const record = {
  id: 'cred-1',
  status: 'active',
  config: encryptCredentials({ refreshToken: 'ref-1', username: 'alice', memberId: 'm1' }, encryptionKey),
};
const teamRepo = {
  get: vi.fn().mockResolvedValue({
    workspaceId: 'ws-1',
    workspaceName: 'Work',
    boards: [{ boardId: 'b1', boardName: 'Frontend' }],
  }),
};

const stepError = (category: 'AUTH_ERROR' | 'NETWORK' | 'SERVER_ERROR') =>
  new StepError({ category, retryable: false, message: category });

describe('Trello connection lookup: transient vs. lost grant', () => {
  const lookupWith = (getAccessToken: () => Promise<string>, boards: () => Promise<any[]>) =>
    createTrelloConnectionLookup({
      credentialRepo: { getPersonalConnectionStatus: vi.fn().mockResolvedValue(record) } as any,
      teamRepo: teamRepo as any,
      encryptionKey,
      tokens: { forConnection: () => ({ getAccessToken }) } as any,
      client: { boards } as any,
    });

  it.each([
    ['token refresh network failure', () => Promise.reject(stepError('NETWORK')), () => Promise.resolve([])],
    ['token refresh 5xx', () => Promise.reject(stepError('SERVER_ERROR')), () => Promise.resolve([])],
    ['boards network failure', () => Promise.resolve('at'), () => Promise.reject(new TrelloOAuthError('network'))],
    ['boards 5xx', () => Promise.resolve('at'), () => Promise.reject(new TrelloOAuthError('server', 502))],
    ['boards 429', () => Promise.resolve('at'), () => Promise.reject(new TrelloOAuthError('rejected', 429))],
  ])('%s is unavailable, not reconnect_required', async (_label, token, boards) => {
    const result = await lookupWith(token as any, boards as any)(userId, 'default');
    expect(result.status).toBe('unavailable');
    expect(result.connection).toBeUndefined();
  });

  it.each([
    ['lost grant from token refresh', () => Promise.reject(stepError('AUTH_ERROR')), () => Promise.resolve([])],
    ['boards 401', () => Promise.resolve('at'), () => Promise.reject(new TrelloOAuthError('rejected', 401))],
    ['boards 403', () => Promise.resolve('at'), () => Promise.reject(new TrelloOAuthError('rejected', 403))],
    ['boards invalid_grant', () => Promise.resolve('at'), () => Promise.reject(new TrelloOAuthError('invalid_grant', 400))],
  ])('%s is reconnect_required', async (_label, token, boards) => {
    const result = await lookupWith(token as any, boards as any)(userId, 'default');
    expect(result.status).toBe('reconnect_required');
  });
});

describe('AdapterFactory Trello: boards failures and signals', () => {
  const build = (boards: (...args: any[]) => Promise<any[]>, getAccessToken = vi.fn().mockResolvedValue('at')) => {
    const trelloDelegate = createTrelloServiceAdapterDelegate({
      credentialRepo: { getPersonalCredentials: vi.fn().mockResolvedValue(record) } as any,
      encryptionKey,
      trelloTokens: { forConnection: () => ({ getAccessToken }), clear: vi.fn() } as any,
      trelloOAuthClient: { boards } as any,
      trelloTeamRepo: teamRepo as any,
      createTrelloAdapter: () => ({ execute: vi.fn() }) as any,
    });
    return {
      getAccessToken,
      factory: new AdapterFactory({
        credentialRepo: { getPersonalCredentials: vi.fn().mockResolvedValue(record) } as any,
        encryptionKey,
        serviceAdapters: new Map([['trello', trelloDelegate]]),
      }),
    };
  };
  const context = (signal?: AbortSignal) => ({
    userId,
    phase: 'execution' as const,
    connections: { trello: { credentialId: 'cred-1', memberId: 'm1', username: 'alice', boardIds: ['b1'] } },
    ...(signal ? { signal } : {}),
  });

  it('turns a boards network failure into a NETWORK StepError instead of a raw OAuth error', async () => {
    const { factory } = build(() => Promise.reject(new TrelloOAuthError('network')));
    await expect(factory.getAdapterForService('trello', context())).rejects.toSatisfy((err: any) => {
      expect(err).toBeInstanceOf(StepError);
      expect(err.category).toBe('NETWORK');
      expect(err.details).toMatchObject({ requestSent: false });
      return true;
    });
  });

  it('turns a boards 5xx into SERVER_ERROR and a boards 401 into AUTH_ERROR', async () => {
    const down = build(() => Promise.reject(new TrelloOAuthError('server', 503)));
    await expect(down.factory.getAdapterForService('trello', context())).rejects.toMatchObject({ category: 'SERVER_ERROR' });
    const revoked = build(() => Promise.reject(new TrelloOAuthError('rejected', 401)));
    await expect(revoked.factory.getAdapterForService('trello', context())).rejects.toMatchObject({ category: 'AUTH_ERROR' });
  });

  it('preserves RATE_LIMIT when membership lookup is throttled before a tool request', async () => {
    const { factory } = build(() => Promise.reject(new TrelloOAuthError('rejected', 429)));
    await expect(factory.getAdapterForService('trello', context())).rejects.toMatchObject({
      category: 'RATE_LIMIT',
      statusCode: 429,
      details: { requestSent: false },
    });
  });

  it('marks an invalid preflight connection as unsent', async () => {
    const { factory } = build(async () => []);
    await expect(factory.getAdapterForService('trello')).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      details: { requestSent: false },
    });
  });

  it('classifies a credential storage failure before dispatch as transient', async () => {
    const trelloDelegate = createTrelloServiceAdapterDelegate({
      credentialRepo: { getPersonalCredentials: async () => { throw new Error('Database unavailable'); } } as any,
      encryptionKey,
    });
    const factory = new AdapterFactory({
      credentialRepo: { getPersonalCredentials: async () => { throw new Error('Database unavailable'); } } as any,
      encryptionKey,
      serviceAdapters: new Map([['trello', trelloDelegate]]),
    });
    await expect(factory.getAdapterForService('trello', context())).rejects.toMatchObject({
      category: 'NETWORK',
      details: { requestSent: false },
    });
  });

  it('passes the run signal to token refresh and boards lookup', async () => {
    const controller = new AbortController();
    let boardsSignal: AbortSignal | undefined;
    const { factory, getAccessToken } = build(async (_t: string, _w: string, signal: AbortSignal) => {
      boardsSignal = signal;
      return [{ id: 'b1', name: 'Frontend', member: true }];
    });
    await factory.getAdapterForService('trello', context(controller.signal) as any);
    const tokenSignal = getAccessToken.mock.calls[0]?.[0]?.signal as AbortSignal | undefined;
    expect(tokenSignal).toBeDefined();
    expect(boardsSignal).toBeDefined();
    expect(tokenSignal!.aborted).toBe(false);
    controller.abort();
    expect(tokenSignal!.aborted).toBe(true);
    expect(boardsSignal!.aborted).toBe(true);
  });
});

describe('TrelloOAuthClient.boards', () => {
  const config = {
    clientId: 'cid',
    clientSecret: 'csec',
    redirectUri: 'http://127.0.0.1/callback',
    authorizationUrl: 'http://127.0.0.1/auth',
    tokenUrl: 'http://127.0.0.1/token',
    apiBaseUrl: 'http://127.0.0.1/api',
  };

  it('lists the caller boards without a membership filter and drops closed boards', async () => {
    let requested = '';
    const client = new TrelloOAuthClient(config, (async (url: string) => {
      requested = String(url);
      return new Response(
        JSON.stringify([
          { id: 'open', name: 'Open', idOrganization: 'ws-1', closed: false },
          { id: 'archived', name: 'Archived', idOrganization: 'ws-1', closed: true, member: true },
          { id: 'left', name: 'Left', idOrganization: 'ws-1', member: false },
        ]),
        { status: 200 }
      );
    }) as any);
    const boards = await client.boards('at', 'ws-1', new AbortController().signal);
    // Live Trello drops workspace-visible boards the caller belongs to when
    // `filter=members` is sent, which made a real connection `needs_membership`.
    expect(new URL(requested).searchParams.has('filter')).toBe(false);
    expect(boards).toEqual([
      { id: 'open', name: 'Open', workspaceId: 'ws-1', member: true },
      { id: 'left', name: 'Left', workspaceId: 'ws-1', member: false },
    ]);
  });
});

describe('Trello shared transport checkConnection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to the official endpoint even when the process has a fixture override', async () => {
    vi.stubEnv('TRELLO_API_BASE_URL', 'http://127.0.0.1:9/fake/1/');
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'm1' }), { status: 200 }));
    const ok = await TRELLO_TRANSPORT.checkConnection({ accessToken: 'fake-token' }, fetchFn, new AbortController().signal);
    expect(ok).toBe(true);
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe('https://api.trello.com/1/members/me');
  });
});

describe('F7: Native Trello LeaseTokenManager transient DB snapshot failure', () => {
  it('maps transient readNativeCredentialSnapshot DB errors to 503 SERVER_ERROR CREDENTIAL_RESOLUTION_FAILED without revoking the grant', async () => {
    const validSnap = {
      credentialId: '11111111-1111-4111-8111-111111111111',
      status: 'active' as const,
      refreshState: 'idle' as const,
      leaseExpired: false,
      decryptedConfig: {
        accessToken: 'tr_valid_at',
        refreshToken: 'tr_valid_rt',
        tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        username: 'alice',
        memberId: 'm1',
      },
    };
    const readNativeCredentialSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error('ETIMEDOUT: transient DB socket error'))
      .mockResolvedValueOnce(validSnap);
    const markReconnectRequired = vi.fn().mockResolvedValue(true);

    const fakeCredRepo = {
      readNativeCredentialSnapshot,
      getPersonalConnectionStatus: vi.fn().mockResolvedValue({
        id: validSnap.credentialId,
        status: 'active',
        config: encryptCredentials(validSnap.decryptedConfig, encryptionKey),
      }),
      markReconnectRequired,
    } as any;

    const nativeStore = new NativeServiceCredentialLeaseStore(
      fakeCredRepo,
      async () => ({
        tokenUrl: 'http://127.0.0.1:4100/oauth/token',
        clientId: 'cid',
        clientSecret: 'csec',
        tokenEndpointAuthMethod: 'client_secret_post',
        tokenRequestEncoding: 'json',
        rotatingRefreshTokens: true,
      }),
    );
    const leaseTokenManager = new LeaseTokenManager({
      nativeStore,
      httpClient: {} as any,
    });
    const onReconnectRequired = vi.fn();
    const trelloTokens = new TrelloTokenManager({
      client: {} as any,
      credentials: fakeCredRepo,
      leaseTokenManager,
      onReconnectRequired,
    });

    const provider = trelloTokens.forConnection(userId, validSnap.credentialId, 'tr_valid_rt');
    await expect(provider.getAccessToken()).rejects.toMatchObject({
      category: 'SERVER_ERROR',
      code: 'CREDENTIAL_RESOLUTION_FAILED',
      statusCode: 503,
      details: { requestSent: false },
    });
    expect(onReconnectRequired).not.toHaveBeenCalled();
    expect(markReconnectRequired).not.toHaveBeenCalled();

    // Next call in same process succeeds cleanly with cached/live valid token
    const token = await provider.getAccessToken();
    expect(token).toBe('tr_valid_at');
  });

  it('maps transient DB errors inside NativeServiceCredentialLeaseStore.cleanupExpiredLease to 503 SERVER_ERROR without revoking', async () => {
    const readNativeCredentialSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error('57P01: transient DB disconnect during lease cleanup'));
    const fakeCredRepo = {
      readNativeCredentialSnapshot,
      releaseOrInvalidateNativeRefreshLease: vi.fn(),
    } as any;

    const nativeStore = new NativeServiceCredentialLeaseStore(
      fakeCredRepo,
      async () => ({
        tokenUrl: 'http://127.0.0.1:4100/oauth/token',
        clientId: 'cid',
        clientSecret: 'csec',
        tokenEndpointAuthMethod: 'client_secret_post',
        tokenRequestEncoding: 'json',
        rotatingRefreshTokens: true,
        requireReplacementRefreshToken: true,
      }),
    );

    await expect(
      nativeStore.cleanupExpiredLease({
        kind: 'native',
        service: 'trello',
        userId,
        workspaceId: null,
      }),
    ).rejects.toMatchObject({
      category: 'SERVER_ERROR',
      code: 'CREDENTIAL_RESOLUTION_FAILED',
      statusCode: 503,
      details: { requestSent: false },
    });
    expect(fakeCredRepo.releaseOrInvalidateNativeRefreshLease).not.toHaveBeenCalled();
  });
});
