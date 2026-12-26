import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import {
  TRELLO_SERVICE,
  type GenericDigestConfigV1,
  type ScheduleRecurrence,
  type TrelloDigestConfig,
} from '@wap/tool-schemas';
import { encryptCredentials } from '@wap/tool-adapters';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../../helpers/jira-test-db.js';
import { CredentialRepo } from '../../../src/db/repositories/credential-repo.js';
import { TrelloTeamRepo } from '../../../src/db/repositories/trello-team-repo.js';
import { WorkspaceRepo } from '../../../src/db/repositories/workspace-repo.js';
import { createTrelloPlugin } from '../../../src/services/plugins/native/trello.js';
import { createTrelloDigestRunner } from '../../../src/services/schedules/trello-digest-runner.js';
import { createVerifyNativeDigestScopeInTx } from '../../../src/services/schedules/native-digest-scope.js';
import { computeTrelloDigestConfigHash } from '../../../src/services/schedules/trello-digest-candidate.js';
import {
  createTrelloDigestSource,
  createTrelloSourceParamsResolver,
  normalizeTrelloDigestParams,
  validateTrelloDigestParams,
} from '../../../src/services/schedules/trello-digest-source.js';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const DUE_AT = new Date('2026-12-25T08:00:00.000Z');
const HOUR_MS = 3600_000;

function makeFixtureBoards() {
  const b1 = { id: 'board-1', name: 'Sprint Board' };
  const b2 = { id: 'board-2', name: 'Bug Tracker' };

  const listsByBoard: Record<string, Array<{ id: string; name: string; boardId: string }>> = {
    'board-1': [
      { id: 'l-todo', name: 'To Do', boardId: 'board-1' },
      { id: 'l-not-done', name: 'Not done', boardId: 'board-1' },
      { id: 'l-done', name: '[✓] Done this sprint', boardId: 'board-1' },
    ],
    'board-2': [{ id: 'l-open', name: 'Open', boardId: 'board-2' }],
  };

  // Board 1 has overdue, due-soon, no-due, unassigned, completed before/at/after cutoff,
  // a card in negated "Not done" list, and a duplicate card ID across boards.
  const b1Cards: any[] = [
    {
      id: 'c-overdue',
      name: 'Overdue open',
      url: 'https://trello.com/c/overdue',
      listId: 'l-todo',
      due: new Date(DUE_AT.getTime() - 2 * HOUR_MS).toISOString(),
      dueComplete: false,
      idMembers: ['m1'],
    },
    {
      id: 'c-duesoon',
      name: 'Due soon unassigned',
      url: 'https://trello.com/c/duesoon',
      listId: 'l-todo',
      due: new Date(DUE_AT.getTime() + 12 * HOUR_MS).toISOString(),
      dueComplete: false,
      idMembers: [],
    },
    {
      id: 'c-nodue',
      name: 'No due assigned',
      url: 'https://trello.com/c/nodue',
      listId: 'l-todo',
      due: null,
      dueComplete: false,
      idMembers: ['m1'],
    },
    {
      id: 'c-notdone-list',
      name: 'Card in Not done list',
      url: 'https://trello.com/c/notdone',
      listId: 'l-not-done',
      due: new Date(DUE_AT.getTime() + 4 * HOUR_MS).toISOString(),
      dueComplete: false,
      idMembers: [],
    },
    {
      id: 'c-done-recent-24h',
      name: 'Done 5h ago',
      url: 'https://trello.com/c/d24',
      listId: 'l-done',
      due: new Date(DUE_AT.getTime() - 48 * HOUR_MS).toISOString(),
      dueComplete: false,
      dateLastActivity: new Date(DUE_AT.getTime() - 5 * HOUR_MS).toISOString(),
      idMembers: [],
    },
    {
      id: 'c-done-at-24h',
      name: 'Done exactly 24h ago',
      url: 'https://trello.com/c/dat24',
      listId: 'l-todo',
      due: null,
      dueComplete: true,
      dateLastActivity: new Date(DUE_AT.getTime() - 24 * HOUR_MS).toISOString(),
      idMembers: ['m1'],
    },
    {
      id: 'c-done-3d',
      name: 'Done 3 days ago (weekly only)',
      url: 'https://trello.com/c/d3d',
      listId: 'l-done',
      due: null,
      dueComplete: true,
      dateLastActivity: new Date(DUE_AT.getTime() - 72 * HOUR_MS).toISOString(),
      idMembers: ['m1'],
    },
    {
      id: 'c-done-before-week',
      name: 'Done 10 days ago',
      url: 'https://trello.com/c/d10d',
      listId: 'l-done',
      due: null,
      dueComplete: true,
      dateLastActivity: new Date(DUE_AT.getTime() - 240 * HOUR_MS).toISOString(),
      idMembers: ['m1'],
    },
    {
      id: 'c-dup',
      name: 'Duplicate card across boards',
      url: 'https://trello.com/c/dup',
      listId: 'l-todo',
      due: null,
      dueComplete: false,
      idMembers: [],
    },
  ];
  (b1Cards as any).scanMetadata = {
    available: 'UNKNOWN',
    prefixLimit: 50,
    scannedCount: b1Cards.length,
    uniqueScannedCount: b1Cards.length,
    duplicateCountDropped: 0,
    matchedCount: b1Cards.length,
    displayedCount: b1Cards.length,
    limitApplied: 50,
    prefixCapReached: false,
    truncatedByLimit: false,
    isComplete: false,
    perBoard: [{ boardId: 'board-1', fetchedCount: b1Cards.length, capReached: false }],
  };

  // Board 2 hits 50-card cap and repeats c-dup.
  const b2Cards: any[] = [
    {
      id: 'c-dup',
      name: 'Duplicate card across boards',
      url: 'https://trello.com/c/dup',
      listId: 'l-open',
      due: null,
      dueComplete: false,
      idMembers: [],
    },
    ...Array.from({ length: 49 }, (_, i) => ({
      id: `c-b2-${i}`,
      name: `Open task ${i}`,
      url: `https://trello.com/c/b2-${i}`,
      listId: 'l-open',
      due: null,
      dueComplete: false,
      idMembers: ['m1'],
    })),
  ];
  (b2Cards as any).scanMetadata = {
    available: 'UNKNOWN',
    prefixLimit: 50,
    scannedCount: 50,
    uniqueScannedCount: 50,
    duplicateCountDropped: 1,
    matchedCount: 50,
    displayedCount: 50,
    limitApplied: 50,
    prefixCapReached: true,
    truncatedByLimit: true,
    isComplete: false,
    perBoard: [{ boardId: 'board-2', fetchedCount: 50, capReached: true }],
  };

  const adapter = {
    execute: vi.fn(async (tool: string, args: Record<string, any>) => {
      if (tool === 'trello.search_cards') {
        return args.boardId === 'board-1' ? b1Cards : b2Cards;
      }
      if (tool === 'trello.search_lists') {
        return listsByBoard[args.boardId] ?? [];
      }
      if (tool === 'slack.search_channels') {
        return [{ id: 'C01GENERAL', name: 'general' }];
      }
      if (tool === 'slack.send_message') {
        return { ts: '1700000000.000100' };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    }),
  };

  return { boards: [b1, b2], adapter };
}

describe('Phase 5.4c E3.1: Trello digest source & parity', () => {
  it('registers digestSource on native Trello plugin', () => {
    const plugin = createTrelloPlugin({});
    expect(plugin.digestSource).toBeDefined();
    expect(plugin.digestSource?.supportedWorkspaceModes).toEqual(['personal', 'organization']);
  });

  it('trello daily and weekly parity matches legacy trello-digest-runner exactly', async () => {
    for (const recurrence of [
      { type: 'daily', time: '08:00' } as ScheduleRecurrence,
      { type: 'weekly', days: [1], time: '08:00' } as ScheduleRecurrence,
    ]) {
      const fx = makeFixtureBoards();
      const source = createTrelloDigestSource({
        getAdapter: async () => fx.adapter,
      });

      const entry: GenericDigestConfigV1['sources'][number] = {
        pluginId: TRELLO_SERVICE.id,
        binding: {
          pluginId: TRELLO_SERVICE.id,
          bindingKey: 'native:trello',
          credentialId: '00000000-0000-4000-8000-000000000001',
          authConfigHash: 'h1',
          identityVersion: 1,
          metadata: {
            memberId: 'mem-1',
            username: 'alice',
            trelloWorkspaceId: 'org-1',
            boards: fx.boards,
          },
        },
        params: normalizeTrelloDigestParams({
          boardIds: ['board-1', 'board-2'],
          dueSoonHours: 24,
        }),
      };

      const v1 = await source.readItems({
        entry,
        userId: '00000000-0000-4000-8000-000000000002',
        workspaceMode: 'personal',
        workspaceId: null,
        window: {
          dueAt: DUE_AT,
          recurrence,
          previousScheduledDueAt: null,
        },
        signal: AbortSignal.timeout(5000),
      });

      // Legacy runner with the exact same fixture
      const legacyConfig: TrelloDigestConfig = {
        credentialId: '00000000-0000-4000-8000-000000000001',
        trelloMemberId: 'mem-1',
        username: 'alice',
        boards: fx.boards,
        channelId: 'C01GENERAL',
        channelName: 'general',
        dueSoonHours: 24,
        destination: 'slack',
        includeAiSummary: false,
      };
      const legacyHash = computeTrelloDigestConfigHash({
        config: legacyConfig,
        recurrence,
        userId: '00000000-0000-4000-8000-000000000002',
      });
      const legacyRunner = createTrelloDigestRunner({
        pool: {
          query: vi.fn(async () => ({
            rowCount: 1,
            rows: [{ id: 'run-1', delivery_started_at: DUE_AT.toISOString() }],
          })),
        } as any,
        trelloConnection: async () => ({
          status: 'connected',
          connection: {
            credentialId: legacyConfig.credentialId,
            memberId: 'mem-1',
            username: 'alice',
            boardIds: ['board-1', 'board-2'],
          },
        }),
        getAdapter: async () => fx.adapter,
      });

      const legacyOut = await legacyRunner(
        {
          runId: '00000000-0000-4000-8000-000000000099',
          scheduleId: '00000000-0000-4000-8000-000000000088',
          scheduleVersion: 1,
          userId: '00000000-0000-4000-8000-000000000002',
          workspaceMode: 'personal',
          workspaceId: null,
          dueAt: DUE_AT,
          request: 'bản tin trello',
          trigger: 'scheduled',
          services: ['trello', 'slack'],
          recurrence,
          digestConfig: legacyConfig,
          digestConfigHash: legacyHash,
        } as any,
        'conv-1',
        AbortSignal.timeout(5000),
      );

      expect(legacyOut.state).toBe('digest_sent');
      if (legacyOut.state !== 'digest_sent') throw new Error('expected digest_sent');

      // Parity assertions
      expect(v1.truncated).toBe(true);
      expect(v1.summaryText).toMatch(/mẫu/i);
      const v1Meta = v1.metadata as any;
      const legacyDelivery = legacyOut.delivery as any;
      expect(v1Meta.counts.overdue).toBe(legacyDelivery.counts?.overdueCards ?? legacyDelivery.overdueCount);
      expect(v1Meta.counts.dueSoon).toBe(legacyDelivery.counts?.dueSoonCards ?? legacyDelivery.dueSoonCount);
      expect(v1Meta.counts.unassigned).toBe(legacyDelivery.counts?.unassignedCards ?? legacyDelivery.unassignedCount);
      expect(v1Meta.coverage.completedWindowHours).toBe(recurrence.type === 'weekly' ? 168 : 24);
      expect(v1Meta.coverage.scannedCount).toBe(legacyDelivery.coverage?.scannedCount);
      expect(v1Meta.coverage.duplicateCountDropped).toBe(
        legacyDelivery.coverage?.duplicateCountDropped,
      );
      expect(v1Meta.coverage.truncatedByFetchLimit).toBe(true);

      // Done cards never appear in open sections; negated "Not done" stays open.
      const completedIds = v1.items
        .filter((i: any) => i.section === 'completed')
        .map((i: any) => i.id);
      const openIds = v1.items
        .filter((i: any) => i.section !== 'completed')
        .map((i: any) => i.id);
      expect(openIds).toContain('c-notdone-list');
      expect(openIds).not.toContain('c-done-recent-24h');
      expect(openIds).not.toContain('c-done-at-24h');
      expect(openIds).not.toContain('c-done-3d');
      expect(completedIds).toContain('c-done-recent-24h');
      expect(completedIds).toContain('c-done-at-24h');
      if (recurrence.type === 'weekly') {
        expect(completedIds).toContain('c-done-3d');
      } else {
        expect(completedIds).not.toContain('c-done-3d');
      }
      expect(completedIds).not.toContain('c-done-before-week');
    }
  });

  it('validates 1-5 boards, dueSoonHours 1-168, explicit/ambiguous names, and clock time vs horizon', async () => {
    expect(validateTrelloDigestParams({ boardIds: [], dueSoonHours: 24 })).toBeTruthy();
    expect(
      validateTrelloDigestParams({
        boardIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'],
        dueSoonHours: 24,
      }),
    ).toBeTruthy();
    expect(validateTrelloDigestParams({ boardIds: ['b1'], dueSoonHours: 0 })).toBeTruthy();
    expect(validateTrelloDigestParams({ boardIds: ['b1'], dueSoonHours: 169 })).toBeTruthy();
    expect(validateTrelloDigestParams({ boardIds: ['b1'], dueSoonHours: 24 })).toBeNull();

    const resolver = createTrelloSourceParamsResolver({
      trelloConnection: async () => ({
        status: 'connected',
        connection: {
          credentialId: 'c1',
          memberId: 'm1',
          username: 'alice',
          boardIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'],
        },
        memberBoards: [
          { boardId: 'b1', boardName: 'Sprint Board' },
          { boardId: 'b2', boardName: 'Bug Tracker' },
          { boardId: 'b3', boardName: 'Duplicate' },
          { boardId: 'b4', boardName: 'Duplicate' },
          { boardId: 'b5', boardName: 'Design' },
          { boardId: 'b6', boardName: 'Infra' },
        ],
      }),
    });

    const baseCtx = {
      purpose: 'select' as const,
      userId: 'u1',
      workspaceMode: 'personal' as const,
      workspaceId: null,
      plugin: createTrelloPlugin({}),
      binding: {
        pluginId: TRELLO_SERVICE.id,
        bindingKey: 'native:trello',
        credentialId: 'c1',
        authConfigHash: 'h1',
        identityVersion: 1,
      },
      services: ['trello', 'slack'],
    };

    // Separates "lúc 8h" from "trong 48 giờ"
    const ok = await resolver({
      ...baseCtx,
      request: 'Mỗi sáng lúc 8h lấy thẻ trên bảng Sprint Board đến hạn trong 48 giờ gửi Slack',
    });
    expect(ok).toEqual({
      ok: true,
      params: { boardIds: ['b1'], dueSoonHours: 48 },
    });

    // Missing explicit board name rejected
    const missing = await resolver({
      ...baseCtx,
      request: 'Tóm tắt bảng KhongTonTai lúc 8h gửi Slack',
    });
    expect(missing.ok).toBe(false);

    // Ambiguous duplicate board name rejected
    const dup = await resolver({
      ...baseCtx,
      request: 'Tóm tắt bảng Duplicate lúc 8h gửi Slack',
    });
    expect(dup.ok).toBe(false);

    // >5 boards NOT silently capped to first 5
    const tooMany = await resolver({
      ...baseCtx,
      request: 'Tóm tắt tất cả bảng Trello lúc 8h gửi Slack',
    });
    expect(tooMany.ok).toBe(false);
  });
});

describe.skipIf(!process.env.DATABASE_URL)(
  'Phase 5.4c E3.1: verifyNativeDigestScopeInTx Trello lock order & drift (PG16)',
  () => {
    let ctx: IsolatedTestContext;
    let poolA: pg.Pool;
    let poolB: pg.Pool;
    let credRepo: CredentialRepo;
    let teamRepo: TrelloTeamRepo;
    let workspaceRepo: WorkspaceRepo;
    const verify = createVerifyNativeDigestScopeInTx();

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema({ maxConnections: 8 });
      await ctx.runAllMigrations();
      poolA = ctx.createWorkerPool({ max: 4, applicationName: 'e3-trello-a' });
      poolB = ctx.createWorkerPool({ max: 4, applicationName: 'e3-trello-b' });
      credRepo = new CredentialRepo(poolA, ENCRYPTION_KEY);
      teamRepo = new TrelloTeamRepo(poolB);
      workspaceRepo = new WorkspaceRepo(poolA);
    });

    afterAll(async () => {
      await ctx?.cleanup();
    });

    it('rejects revoked board, changed Trello workspace, and swapped board ID; handles concurrent replace with 0 deadlocks', async () => {
      const userId = await createSyntheticUser(ctx.pool, 'Trello Scope', 'trscope');
      const ws = await workspaceRepo.create(userId, 'Org Trello');
      const cred = await credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          { refreshToken: 'rt-1', memberId: 'mem-1', username: 'alice' },
          ENCRYPTION_KEY,
        ),
        userId,
      );

      await teamRepo.replace({
        scopeId: ws.id,
        chosenBy: userId,
        workspaceId: 'trello-ws-1',
        workspaceName: 'WS One',
        boards: [{ boardId: 'board-a', boardName: 'Alpha' }],
      });

      const makeConfig = (trelloWorkspaceId: string, boardId: string): GenericDigestConfigV1 => ({
        version: 1,
        workspaceMode: 'organization',
        workspaceId: ws.id,
        configHash: 'cfg-hash-1',
        sources: [
          {
            pluginId: TRELLO_SERVICE.id,
            binding: {
              pluginId: TRELLO_SERVICE.id,
              bindingKey: 'native:trello',
              credentialId: cred.id,
              authConfigHash: 'h1',
              identityVersion: 1,
              metadata: {
                memberId: 'mem-1',
                username: 'alice',
                trelloWorkspaceId,
                boards: [{ id: boardId, name: 'Alpha' }],
              },
            },
            params: { boardIds: [boardId], dueSoonHours: 24 },
          },
        ],
        destination: {
          pluginId: 'slack',
          binding: {
            pluginId: 'slack',
            bindingKey: 'slack:shared',
            credentialId: cred.id,
            authConfigHash: 's1',
            identityVersion: 1,
          },
          target: { channelId: 'C01GENERAL', channelName: 'general' },
        },
        includeAiSummary: false,
      });

      const runVerify = async (cfg: GenericDigestConfigV1) => {
        const client = await poolA.connect();
        try {
          await client.query('BEGIN');
          const res = await verify(client, {
            config: cfg,
            userId,
            workspaceMode: 'organization',
            workspaceId: ws.id,
          });
          await client.query('COMMIT');
          return res;
        } finally {
          client.release();
        }
      };

      expect((await runVerify(makeConfig('trello-ws-1', 'board-a'))).ok).toBe(true);
      expect((await runVerify(makeConfig('trello-ws-2', 'board-a'))).ok).toBe(false);
      expect((await runVerify(makeConfig('trello-ws-1', 'board-swapped'))).ok).toBe(false);

      // Concurrent replace + verify must complete without deadlock
      const races = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          i % 2 === 0
            ? teamRepo.replace({
                scopeId: ws.id,
                chosenBy: userId,
                workspaceId: 'trello-ws-1',
                workspaceName: 'WS One',
                boards: [{ boardId: 'board-a', boardName: `Alpha ${i}` }],
              })
            : runVerify(makeConfig('trello-ws-1', 'board-a')),
        ),
      );
      expect(races.every((r) => r.status === 'fulfilled')).toBe(true);
    });

    it('rejects out-of-range dueSoonHours instead of clamping and rejects explicit unknown board names', async () => {
      const resolver = createTrelloSourceParamsResolver({
        trelloConnection: async () => ({
          status: 'connected',
          connection: { credentialId: 'c1', boardIds: ['b1', 'b2'] },
          memberBoards: [
            { boardId: 'b1', boardName: 'Sprint Board' },
            { boardId: 'b2', boardName: 'Ops Board' },
          ],
        }),
      });

      const fakePlugin = createTrelloPlugin({ trelloConnection: async () => ({ status: 'disconnected' }) });
      const baseCtx = {
        purpose: 'select' as const,
        userId: 'u1',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: fakePlugin,
        services: ['trello', 'telegram'],
        binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: 'c1', identityVersion: 1 },
      };

      const zeroRes = await resolver({
        ...baseCtx,
        request: 'Tóm tắt thẻ trên bảng Sprint Board đến hạn trong 0 giờ',
      });
      expect(zeroRes.ok).toBe(false);

      const overRes = await resolver({
        ...baseCtx,
        request: 'Tóm tắt thẻ trên bảng Sprint Board đến hạn trong 200 giờ',
      });
      expect(overRes.ok).toBe(false);

      // Explicitly naming an out-of-scope board alongside a valid board must fail closed
      const unknownBoardRes = await resolver({
        ...baseCtx,
        request: 'Tóm tắt bảng Secret Board và Sprint Board gửi Telegram',
      });
      expect(unknownBoardRes.ok).toBe(false);

      // Comma-separated out-of-scope board must also fail closed
      const commaUnknownRes = await resolver({
        ...baseCtx,
        request: 'Tóm tắt bảng Sprint Board, Secret Board gửi Telegram',
      });
      expect(commaUnknownRes.ok).toBe(false);

      // Repeated "bảng" prefix after "và" with valid boards must succeed
      const repeatedValidRes = await resolver({
        ...baseCtx,
        request: 'Tóm tắt bảng Sprint Board và bảng Ops Board gửi Telegram',
      });
      expect(repeatedValidRes.ok).toBe(true);
      if (repeatedValidRes.ok) {
        expect(repeatedValidRes.params.boardIds).toEqual(['b1', 'b2']);
      }
    });

    it('matches longest board name with boundaries ("Sprint 2" vs "Sprint") and preserves exact names containing "and" ("Sales and Marketing")', async () => {
      const resolver = createTrelloSourceParamsResolver({
        trelloConnection: async () => ({
          status: 'connected',
          connection: { credentialId: 'c1', boardIds: ['b1', 'b2', 'b3'] },
          memberBoards: [
            { boardId: 'b1', boardName: 'Sprint' },
            { boardId: 'b2', boardName: 'Sprint 2' },
            { boardId: 'b3', boardName: 'Sales and Marketing' },
          ],
        }),
      });
      const fakePlugin = createTrelloPlugin({ trelloConnection: async () => ({ status: 'disconnected' }) });
      const baseCtx = {
        purpose: 'select' as const,
        userId: 'u1',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: fakePlugin,
        services: ['trello', 'telegram'],
        binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: 'c1', identityVersion: 1 },
      };

      const sprint2Res = await resolver({
        ...baseCtx,
        request: 'Gửi bản tin Trello bảng Sprint 2 mỗi sáng',
      });
      expect(sprint2Res.ok).toBe(true);
      if (sprint2Res.ok) {
        expect(sprint2Res.params.boardIds).toEqual(['b2']);
      }

      const compoundNameRes = await resolver({
        ...baseCtx,
        request: 'Gửi bản tin Trello bảng Sales and Marketing mỗi sáng',
      });
      expect(compoundNameRes.ok).toBe(true);
      if (compoundNameRes.ok) {
        expect(compoundNameRes.params.boardIds).toEqual(['b3']);
      }

      const unknownWithValidRes = await resolver({
        ...baseCtx,
        request: 'Gửi bản tin Trello bảng Sprint 2 và Secret Board mỗi sáng',
      });
      expect(unknownWithValidRes.ok).toBe(false);

      const multiWithCompoundRes = await resolver({
        ...baseCtx,
        request: 'Gửi bản tin Trello bảng Sales and Marketing và Sprint 2 mỗi sáng',
      });
      expect(multiWithCompoundRes.ok).toBe(true);
      if (multiWithCompoundRes.ok) {
        expect((multiWithCompoundRes.params.boardIds as string[]).sort()).toEqual(['b2', 'b3']);
      }
    });

    it('normalizes NFD Vietnamese board names and restricts duplicate-name disambiguation to explicit boardId', async () => {
      const resolver = createTrelloSourceParamsResolver({
        trelloConnection: async () => ({
          status: 'connected',
          connection: { credentialId: 'c1', boardIds: ['b-nfd', 'b-ops-1', 'b-ops-2'] },
          memberBoards: [
            { boardId: 'b-nfd', boardName: 'Kế hoạch'.normalize('NFD') },
            { boardId: 'b-ops-1', boardName: 'Ops' },
            { boardId: 'b-ops-2', boardName: 'Ops' },
          ],
        }),
      });
      const fakePlugin = createTrelloPlugin({ trelloConnection: async () => ({ status: 'disconnected' }) });
      const baseCtx = {
        purpose: 'select' as const,
        userId: 'u1',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: fakePlugin,
        services: ['trello', 'telegram'],
        binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: 'c1', identityVersion: 1 },
      };

      const nfcRes = await resolver({
        ...baseCtx,
        request: 'Gửi bản tin Trello bảng Kế hoạch mỗi sáng'.normalize('NFC'),
      });
      expect(nfcRes.ok).toBe(true);
      if (nfcRes.ok) {
        expect(nfcRes.params.boardIds).toEqual(['b-nfd']);
      }

      const disambigRes = await resolver({
        ...baseCtx,
        request: 'Gửi bản tin Trello bảng Ops (b-ops-1) mỗi sáng',
      });
      expect(disambigRes.ok).toBe(true);
      if (disambigRes.ok) {
        expect(disambigRes.params.boardIds).toEqual(['b-ops-1']);
      }

      const secretDisambigRes = await resolver({
        ...baseCtx,
        request: 'Gửi bản tin Trello bảng Ops (b-secret) mỗi sáng',
      });
      expect(secretDisambigRes.ok).toBe(false);
    });
  },
);
