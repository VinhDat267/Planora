import { describe, expect, it, vi } from 'vitest';
import { encryptCredentials } from '@wap/tool-adapters';
import { createTrelloConnectionLookup } from '../../src/services/trello/connection-reference.js';
import { AdapterFactory } from '../../src/services/adapter-factory.js';
import {
  createTrelloPlugin,
  createTrelloServiceAdapterDelegate,
  effectiveTrelloScopeMode,
} from '../../src/services/plugins/native/trello.js';
import { trelloLookupScopeId } from '../../src/services/trello/scope-mode.js';

const key = '0123456789abcdef0123456789abcdef';
const userId = 'user-demo-1';

function makeCredentialRepo() {
  const config = encryptCredentials(
    { refreshToken: 'rt-1', username: 'vinh', memberId: 'm-1' },
    key,
  );
  const record = { id: 'cred-trello-1', service: 'trello', user_id: userId, status: 'active', config };
  return {
    getPersonalConnectionStatus: vi.fn(async () => record),
    getPersonalCredentials: vi.fn(async () => record),
    getCredentials: vi.fn(async () => null),
  } as any;
}

describe('Trello legacy/personal scope alignment', () => {
  it('resolves personal:<userId> scope in legacy mode when user saved personal boards and default is empty', async () => {
    const teamRepo = {
      get: vi.fn(async (scopeId = 'default') => {
        if (scopeId === `personal:${userId}`) {
          return {
            workspaceId: 'ws-trello-1',
            workspaceName: 'My Trello',
            boards: [{ boardId: 'board-personal', boardName: 'Personal Board' }],
          };
        }
        return null;
      }),
    };
    const lookup = createTrelloConnectionLookup({
      credentialRepo: makeCredentialRepo(),
      teamRepo,
      encryptionKey: key,
      tokens: {
        forConnection: () => ({ getAccessToken: async () => 'access-1' }) as any,
      },
      client: {
        boards: async () => [{ id: 'board-personal', name: 'Personal Board', workspaceId: 'ws-trello-1', member: true }],
      },
    });

    const result = await lookup(userId, 'default');
    expect(result.status).toBe('connected');
    expect(result.connection?.boardIds).toEqual(['board-personal']);
  });

  it('keeps strict isolation for organization scope without falling back to personal or default', async () => {
    const teamRepo = {
      get: vi.fn(async (scopeId = 'default') => {
        if (scopeId === `personal:${userId}` || scopeId === 'default') {
          return {
            workspaceId: 'ws-trello-1',
            workspaceName: 'My Trello',
            boards: [{ boardId: 'board-personal', boardName: 'Personal Board' }],
          };
        }
        return null;
      }),
    };
    const lookup = createTrelloConnectionLookup({
      credentialRepo: makeCredentialRepo(),
      teamRepo,
      encryptionKey: key,
    });

    const orgResult = await lookup(userId, '44a6149f-3ff1-418e-b900-5742e53cc96e');
    expect(orgResult.status).toBe('needs_scope');
  });

  it('AdapterFactory uses personal:<userId> in legacy mode when default has no boards, while keeping org isolated', async () => {
    const teamRepo = {
      get: vi.fn(async (scopeId = 'default') => {
        if (scopeId === `personal:${userId}`) {
          return {
            workspaceId: 'ws-trello-1',
            workspaceName: 'My Trello',
            boards: [{ boardId: 'board-personal', boardName: 'Personal Board' }],
          };
        }
        return null;
      }),
    };
    const capturedAllowed: string[][] = [];
    const trelloDeps = {
      credentialRepo: makeCredentialRepo(),
      encryptionKey: key,
      trelloTeamRepo: teamRepo as any,
      trelloTokens: {
        forConnection: () => ({ getAccessToken: async () => 'access-1' }) as any,
      } as any,
      trelloOAuthClient: {
        boards: async () => [{ id: 'board-personal', name: 'Personal Board', member: true }],
      } as any,
      createTrelloAdapter: ({ allowedBoardIds }: { allowedBoardIds: string[] }) => {
        capturedAllowed.push(allowedBoardIds);
        return { execute: async () => ({ ok: true }) };
      },
    };
    const factory = new AdapterFactory({
      credentialRepo: trelloDeps.credentialRepo,
      encryptionKey: key,
      serviceAdapters: new Map([['trello', createTrelloServiceAdapterDelegate(trelloDeps)]]),
    });

    await factory.getAdapterForService('trello', { userId, phase: 'planning', workspaceMode: 'legacy', workspaceId: null });
    expect(capturedAllowed).toEqual([['board-personal']]);

    await expect(
      factory.getAdapterForService('trello', {
        userId,
        phase: 'planning',
        workspaceMode: 'organization',
        workspaceId: '44a6149f-3ff1-418e-b900-5742e53cc96e',
      }),
    ).rejects.toThrow(/chưa chọn bảng Trello/i);
  });

  it('F8: createTrelloPlugin honors rawWorkspaceMode=legacy when normalized to personal, keeps normalized metadata, and isolates true personal', async () => {
    const teamRepo = {
      get: vi.fn(async (scopeId = 'default') => {
        if (scopeId === 'default') {
          return {
            workspaceId: 'ws-trello-default',
            workspaceName: 'Default Trello',
            boards: [{ boardId: 'board-default-1', boardName: 'Default Board' }],
          };
        }
        return null;
      }),
    };
    const capturedAllowed: string[][] = [];
    const plugin = createTrelloPlugin({
      credentialRepo: makeCredentialRepo(),
      encryptionKey: key,
      trelloTeamRepo: teamRepo as any,
      trelloTokens: {
        forConnection: () => ({ getAccessToken: async () => 'access-1' }) as any,
      } as any,
      trelloOAuthClient: {
        boards: async () => [{ id: 'board-default-1', name: 'Default Board', member: true }],
      } as any,
      createTrelloAdapter: ({ allowedBoardIds }: { allowedBoardIds: string[] }) => {
        capturedAllowed.push(allowedBoardIds);
        return { execute: async () => ({ ok: true }) };
      },
    });

    // Normalized personal + rawWorkspaceMode='legacy' falls back to 'default' while keeping metadata.workspaceMode='personal'
    const legacyRuntime = await plugin.resolveRuntime({
      userId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'legacy',
      workspaceId: null,
      runtimeMode: 'live',
      phase: 'execution',
    });
    expect(legacyRuntime).not.toBeNull();
    expect(legacyRuntime!.bindings['native:trello']?.metadata?.workspaceMode).toBe('personal');
    expect(legacyRuntime!.bindings['native:trello']?.metadata?.boardIds).toEqual(['board-default-1']);

    const adapter = await legacyRuntime!.createAdapter('native:trello', {
      userId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'legacy',
      workspaceId: null,
      phase: 'execution',
      binding: legacyRuntime!.bindings['native:trello'],
    });
    await adapter.execute('trello.create_card', { listId: 'l1', title: 'Test' });
    expect(capturedAllowed).toEqual([['board-default-1']]);

    // True personal (rawWorkspaceMode='personal' or omitted) MUST NOT fall back to 'default'
    expect(
      await plugin.resolveRuntime({
        userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        runtimeMode: 'live',
        phase: 'execution',
      }),
    ).toBeNull();
    expect(
      await plugin.resolveRuntime({
        userId,
        workspaceMode: 'personal',
        workspaceId: null,
        runtimeMode: 'live',
        phase: 'execution',
      }),
    ).toBeNull();
  });

  it('P2-03: trelloLookupScopeId & effectiveTrelloScopeMode enforce organization, legacy, and strict personal rules', () => {
    // Organization with valid ID takes precedence over rawWorkspaceMode
    expect(
      effectiveTrelloScopeMode({ workspaceMode: 'organization', rawWorkspaceMode: 'legacy' }),
    ).toBe('organization');
    expect(
      trelloLookupScopeId(
        { workspaceMode: 'organization', rawWorkspaceMode: 'legacy', workspaceId: 'ws-org-1' },
        userId,
      ),
    ).toBe('ws-org-1');

    // Organization missing ID or 'default' -> null (blocks lookup before provider)
    expect(
      trelloLookupScopeId({ workspaceMode: 'organization', workspaceId: null }, userId),
    ).toBeNull();
    expect(
      trelloLookupScopeId({ workspaceMode: 'organization', workspaceId: '   ' }, userId),
    ).toBeNull();
    expect(
      trelloLookupScopeId({ workspaceMode: 'organization', workspaceId: 'default' }, userId),
    ).toBeNull();
    expect(
      trelloLookupScopeId({ workspaceMode: 'organization', workspaceId: 'DEFAULT' }, userId),
    ).toBeNull();

    // Explicit legacy or personal normalized from raw legacy -> 'default'
    expect(trelloLookupScopeId({ workspaceMode: 'legacy', workspaceId: null }, userId)).toBe('default');
    expect(
      trelloLookupScopeId(
        { workspaceMode: 'personal', rawWorkspaceMode: 'legacy', workspaceId: null },
        userId,
      ),
    ).toBe('default');

    // True personal or personal without rawWorkspaceMode -> personal:<userId>, no fallback
    expect(
      trelloLookupScopeId(
        { workspaceMode: 'personal', rawWorkspaceMode: 'personal', workspaceId: null },
        userId,
      ),
    ).toBe(`personal:${userId}`);
    expect(
      trelloLookupScopeId({ workspaceMode: 'personal', workspaceId: null }, userId),
    ).toBe(`personal:${userId}`);
  });
});
