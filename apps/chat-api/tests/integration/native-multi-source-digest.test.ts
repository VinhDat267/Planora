import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import {
  GITHUB_SERVICE,
  TRELLO_SERVICE,
  type GenericDigestConfigV1,
  type ServicePlugin,
} from '@wap/tool-schemas';
import { encryptCredentials } from '@wap/tool-adapters';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { GitHubTeamRepo } from '../../src/db/repositories/github-team-repo.js';
import { TrelloTeamRepo } from '../../src/db/repositories/trello-team-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import {
  computeGitHubIdentityHash,
  computeGitHubScopeHash,
  createGitHubPlugin,
} from '../../src/services/plugins/native/github.js';
import {
  computeTrelloIdentityHash,
  computeTrelloScopeHash,
  createTrelloPlugin,
} from '../../src/services/plugins/native/trello.js';
import { createGitHubSourceParamsResolver } from '../../src/services/schedules/github-digest-source.js';
import { createTrelloSourceParamsResolver } from '../../src/services/schedules/trello-digest-source.js';
import { createVerifyNativeDigestScopeInTx } from '../../src/services/schedules/native-digest-scope.js';
import { createGenericDigestBindingResolver } from '../../src/services/schedules/generic-digest-binding-resolver.js';
import {
  digestHash,
  resolveGenericDigestCandidate,
} from '../../src/services/schedules/generic-digest-candidate.js';
import { createGenericDigestRunner } from '../../src/services/schedules/generic-digest-runner.js';
import { certifyScheduleFixture } from '../../src/services/slack/slack-schedule-origin.js';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const DUE_AT = new Date('2026-12-25T08:00:00.000Z');
const RECURRENCE = { type: 'daily' as const, time: '08:00' };

function makeTelegramDestPlugin(
  tgCredId: string,
  allowedChatIds: readonly string[],
  deliverImpl: (input: any) => Promise<{ externalId: string }>,
): ServicePlugin {
  return {
    id: 'telegram',
    kind: 'native',
    displayName: 'Telegram',
    description: 'Telegram test destination',
    ui: { category: 'messaging', iconKey: 'telegram', connectMode: 'manual' },
    routing: { keywords: ['telegram'], fallbackKeywords: [], intentPatterns: [], scopeKey: 'telegram' },
    auth: { mode: 'pairing' },
    resolveRuntime: async (ctx) => {
      if (!ctx.userId) return null;
      const binding = {
        pluginId: 'telegram',
        bindingKey: 'native:telegram',
        credentialId: tgCredId,
        identityVersion: 1,
        metadata: { chatIds: [...allowedChatIds] },
      };
      return {
        pluginId: 'telegram',
        tools: [],
        bindings: { 'native:telegram': binding },
        toolBindings: {},
        createAdapter: async () => ({ execute: async () => ({}) }),
      };
    },
    digestDestination: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeTarget: (t) => ({
        chatId: String(t.chatId ?? '').trim(),
        ...(t.title ? { title: String(t.title).trim() } : {}),
      }),
      validateTarget: (t) => {
        const id = String(t.chatId ?? '').trim();
        if (!/^-?\d{5,20}$/.test(id)) return 'Invalid Telegram chatId';
        return null;
      },
      deliver: deliverImpl,
    },
  };
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Phase 5.4c E3.2: real GitHub + Trello multi-source generic digest (PG16)',
  () => {
    let ctx: IsolatedTestContext;
    let pool: pg.Pool;
    let credRepo: CredentialRepo;
    let ghTeamRepo: GitHubTeamRepo;
    let trTeamRepo: TrelloTeamRepo;
    let workspaceRepo: WorkspaceRepo;

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema({ maxConnections: 8 });
      await ctx.runAllMigrations();
      pool = ctx.createWorkerPool({ max: 6, applicationName: 'e32-multi-digest' });
      credRepo = new CredentialRepo(pool, ENCRYPTION_KEY);
      ghTeamRepo = new GitHubTeamRepo(pool);
      trTeamRepo = new TrelloTeamRepo(pool);
      workspaceRepo = new WorkspaceRepo(pool);
    });

    afterAll(async () => {
      await ctx?.cleanup();
    });

    async function seedPersonalUser(prefix: string) {
      const userId = await createSyntheticUser(ctx.pool, `E3.2 ${prefix}`, prefix);
      const scopeId = `personal:${userId}`;
      const ghCred = await credRepo.saveCredentials(
        'github',
        encryptCredentials(
          { accessToken: 'ghu_e32', githubUserId: '9001', login: 'octo-e32' },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      const trCred = await credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          { refreshToken: 'rt_e32', memberId: 'tr-e32', username: 'trello-e32' },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      const tgCred = await credRepo.saveCredentials(
        'telegram',
        encryptCredentials(
          {
            botToken: '123456:e32_bot_token',
            telegramUserId: '555001',
            username: 'tg-e32',
            selectedChats: [{ chatId: '-100999888', title: 'ATI Team', type: 'supergroup' }],
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      await ghTeamRepo.replace({
        scopeId,
        chosenBy: userId,
        repos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
      });
      await trTeamRepo.replace({
        scopeId,
        chosenBy: userId,
        workspaceId: 'tw-1',
        workspaceName: 'TW One',
        boards: [{ boardId: 'b1', boardName: 'Sprint Board' }],
      });
      return { userId, scopeId, ghCred, trCred, tgCred };
    }

    function buildStack(
      fx: Awaited<ReturnType<typeof seedPersonalUser>>,
      hooks: {
        onAfterGitHubRead?: () => Promise<void>;
        onBeforeDeliver?: () => Promise<void>;
        deliverImpl?: (input: any) => Promise<{ externalId: string }>;
        summarizeWithAi?: (input: { renderedText: string; focus?: string; signal: AbortSignal }) => Promise<string>;
      } = {},
    ) {
      const ghConn = async () => ({
        status: 'connected',
        connection: {
          credentialId: fx.ghCred.id,
          githubUserId: '9001',
          login: 'octo-e32',
          repos: ['acme/ati'],
        },
        memberRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
      });
      const trConn = async () => {
        const scope = await trTeamRepo.get(fx.scopeId);
        const boards = scope?.boards ?? [];
        return {
          status: boards.length ? 'connected' : 'needs_scope',
          connection: boards.length
            ? {
                credentialId: fx.trCred.id,
                memberId: 'tr-e32',
                username: 'trello-e32',
                boardIds: boards.map((b) => b.boardId),
              }
            : undefined,
          memberBoards: boards,
        };
      };

      const ghPlugin = createGitHubPlugin({
        credentialRepo: credRepo,
        encryptionKey: ENCRYPTION_KEY,
        githubTeamRepo: ghTeamRepo,
        githubConnection: ghConn,
        getDigestAdapter: async () => ({
          execute: async () => {
            await hooks.onAfterGitHubRead?.();
            return [{ number: 42, title: 'Fix OAuth race', html_url: 'https://github.com/acme/ati/pull/42' }];
          },
        }),
      });
      const trPlugin = createTrelloPlugin({
        credentialRepo: credRepo,
        encryptionKey: ENCRYPTION_KEY,
        trelloTeamRepo: trTeamRepo,
        trelloConnection: trConn,
        getDigestAdapter: async () => ({
          execute: async (tool: string) => {
            if (tool === 'trello.search_lists') {
              return [{ id: 'l-todo', name: 'To Do', boardId: 'b1' }];
            }
            return [
              {
                id: 'c-1',
                name: 'Ship native digest',
                url: 'https://trello.com/c/1',
                listId: 'l-todo',
                due: new Date(DUE_AT.getTime() + 6 * 3600_000).toISOString(),
                dueComplete: false,
                idMembers: [],
              },
            ];
          },
        }),
      });

      const deliver = vi.fn(
        hooks.deliverImpl ??
          (async () => {
            await hooks.onBeforeDeliver?.();
            return { externalId: '7001' };
          }),
      );
      const tgPlugin = makeTelegramDestPlugin(fx.tgCred.id, ['-100999888'], deliver);

      const registry = new PluginRegistry();
      registry.register(ghPlugin);
      registry.register(trPlugin);
      registry.register(tgPlugin);

      const sourceParamsResolvers = new Map([
        [GITHUB_SERVICE.id, createGitHubSourceParamsResolver({ githubConnection: ghConn })],
        [TRELLO_SERVICE.id, createTrelloSourceParamsResolver({ trelloConnection: trConn })],
      ]);

      const destinationTargetResolvers = new Map([
        [
          'telegram',
          async (ctx: any) => {
            const explicitMatch = ctx.request.match(/(?:chat[\s_]*id|chatId)\s*[:=]?\s*(-?\d+)/i);
            if (explicitMatch?.[1]) {
              const id = explicitMatch[1];
              if (!/^-?\d{5,20}$/.test(id) || id !== '-100999888') {
                return { ok: false as const, reason: `Chat Telegram '${id}' không hợp lệ hoặc ngoài phạm vi.` };
              }
              return { ok: true as const, target: { chatId: id, title: 'ATI Team' } };
            }
            return { ok: true as const, target: { chatId: '-100999888', title: 'ATI Team' } };
          },
        ],
      ]);

      const bindingResolver = createGenericDigestBindingResolver({
        sourceParamsResolvers,
        destinationTargetResolvers,
        requiredSourceResolverPluginIds: new Set([GITHUB_SERVICE.id, TRELLO_SERVICE.id]),
      });

      const runner = createGenericDigestRunner({
        pool,
        pluginRegistry: registry,
        verifyLocalInTx: createVerifyNativeDigestScopeInTx(),
        ...(hooks.summarizeWithAi ? { summarizeWithAi: hooks.summarizeWithAi } : {}),
      });

      return { registry, bindingResolver, runner, deliver };
    }

    async function seedScheduleAndRun(
      fx: Awaited<ReturnType<typeof seedPersonalUser>>,
      includeAiSummary: boolean,
    ) {
      const ghScopeHash = computeGitHubScopeHash(fx.scopeId, [{ repoId: '101', fullName: 'acme/ati' }]);
      const trScopeHash = computeTrelloScopeHash(fx.scopeId, 'tw-1', ['b1']);
      const withoutHash = {
        version: 1 as const,
        workspaceMode: 'personal' as const,
        workspaceId: null,
        sources: [
          {
            pluginId: 'github' as const,
            binding: {
              pluginId: 'github' as const,
              bindingKey: 'native:github',
              credentialId: fx.ghCred.id,
              scopeHash: ghScopeHash,
              authConfigHash: computeGitHubIdentityHash('9001'),
              identityVersion: 1,
              metadata: {
                githubUserId: '9001',
                login: 'octo-e32',
                scopeId: fx.scopeId,
                workspaceMode: 'personal',
                workspaceId: null,
                repos: ['acme/ati'],
                repoEntries: [{ repoId: '101', fullName: 'acme/ati' }],
              },
            },
            params: { repos: ['acme/ati'], staleDays: 7 },
          },
          {
            pluginId: 'trello' as const,
            binding: {
              pluginId: 'trello' as const,
              bindingKey: 'native:trello',
              credentialId: fx.trCred.id,
              scopeHash: trScopeHash,
              authConfigHash: computeTrelloIdentityHash('tr-e32'),
              identityVersion: 1,
              metadata: {
                memberId: 'tr-e32',
                username: 'trello-e32',
                scopeId: fx.scopeId,
                workspaceMode: 'personal',
                workspaceId: null,
                trelloWorkspaceId: 'tw-1',
                trelloWorkspaceName: 'TW One',
                boardIds: ['b1'],
                boardEntries: [{ boardId: 'b1', boardName: 'Sprint Board' }],
              },
            },
            params: { boardIds: ['b1'], dueSoonHours: 48 },
          },
        ],
        destination: {
          pluginId: 'telegram' as const,
          binding: {
            pluginId: 'telegram' as const,
            bindingKey: 'native:telegram',
            credentialId: fx.tgCred.id,
            identityVersion: 1,
            metadata: { chatIds: ['-100999888'] },
          },
          target: { chatId: '-100999888', title: 'ATI Team' },
        },
        includeAiSummary,
      };
      const hash = digestHash(withoutHash, RECURRENCE);
      const config: GenericDigestConfigV1 = { ...withoutHash, configHash: hash };

      const convId = (
        await pool.query("INSERT INTO conversations(user_id, workspace_mode) VALUES($1, 'personal') RETURNING id", [
          fx.userId,
        ])
      ).rows[0].id as string;
      const scheduleId = (
        await pool.query(
          `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
           VALUES($1, $2, 'E3.2 Multi', 'lấy PR quá 7 ngày và thẻ đến hạn trong 48 giờ gửi Telegram', $3::jsonb, ARRAY['github','trello','telegram'], 'active', $4, 'personal', NULL, 'digest', $5::jsonb, $6, now())
           RETURNING id`,
          [fx.userId, convId, JSON.stringify(RECURRENCE), DUE_AT.toISOString(), JSON.stringify(config), hash],
        )
      ).rows[0].id as string;
      await certifyScheduleFixture(pool, scheduleId);
      const runId = (
        await pool.query(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, conv_id, due_at, status, trigger)
           VALUES($1, 1, $2, $3, 'planning', 'scheduled')
           RETURNING id`,
          [scheduleId, convId, DUE_AT.toISOString()],
        )
      ).rows[0].id as string;
      return { convId, scheduleId, runId, config, hash };
    }

    it('parses "lấy PR quá 7 ngày và thẻ đến hạn trong 48 giờ gửi Telegram" and chat_id/chatId/chat id variants without confusing 7/48 for chat IDs', async () => {
      const fx = await seedPersonalUser('parse');
      const { registry, bindingResolver } = buildStack(fx);

      for (const suffix of [
        '',
        ' chat_id -100999888',
        ' chatId: -100999888',
        ' chat id -100999888',
      ]) {
        const res = await resolveGenericDigestCandidate({
          userId: fx.userId,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['github', 'trello'],
          destinationPluginId: 'telegram',
          request: `lấy PR quá 7 ngày trên repo acme/ati và thẻ trên bảng Sprint Board đến hạn trong 48 giờ gửi Telegram${suffix}`,
          services: ['github', 'trello', 'telegram'],
          recurrence: RECURRENCE,
          plugins: registry.list(),
          bindingResolver,
          includeAiSummary: false,
          timeZone: 'Asia/Ho_Chi_Minh',
        });
        expect(res.canAutoDigest, JSON.stringify(res)).toBe(true);
        if (res.canAutoDigest) {
          expect(res.config.sources.map((s) => s.pluginId)).toEqual(['github', 'trello']);
          expect(res.config.sources[0]!.params).toEqual({ repos: ['acme/ati'], staleDays: 7 });
          expect(res.config.sources[1]!.params).toEqual({ boardIds: ['b1'], dueSoonHours: 48 });
          expect(res.config.destination.target.chatId).toBe('-100999888');
        }
      }

      // Explicit invalid chat_id must fail closed (never fall back to default chat).
      const bad = await resolveGenericDigestCandidate({
        userId: fx.userId,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github', 'trello'],
        destinationPluginId: 'telegram',
        request: 'lấy PR quá 7 ngày trên repo acme/ati và thẻ trên bảng Sprint Board đến hạn trong 48 giờ gửi Telegram chat_id 99',
        services: ['github', 'trello', 'telegram'],
        recurrence: RECURRENCE,
        plugins: registry.list(),
        bindingResolver,
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(bad.canAutoDigest).toBe(false);
    });

    it('enforces AI consent: includeAiSummary=false makes 0 AI calls; true makes 1 AI call covering both sources', async () => {
      const fxOff = await seedPersonalUser('ai-off');
      const aiOff = vi.fn(async () => 'should not be called');
      const stackOff = buildStack(fxOff, { summarizeWithAi: aiOff });
      const runOff = await seedScheduleAndRun(fxOff, false);
      const receiptOff = await stackOff.runner.runGenericDigest(
        runOff.runId,
        AbortSignal.timeout(5000),
      );
      expect(receiptOff.externalId).toBe('7001');
      expect(aiOff).toHaveBeenCalledTimes(0);
      expect(stackOff.deliver).toHaveBeenCalledTimes(1);

      const fxOn = await seedPersonalUser('ai-on');
      const aiOn = vi.fn(async () => 'Tóm tắt cả GitHub và Trello.');
      const stackOn = buildStack(fxOn, { summarizeWithAi: aiOn });
      const runOn = await seedScheduleAndRun(fxOn, true);
      const receiptOn = await stackOn.runner.runGenericDigest(
        runOn.runId,
        AbortSignal.timeout(5000),
      );
      expect(receiptOn.externalId).toBe('7001');
      expect(aiOn).toHaveBeenCalledTimes(1);
      expect(stackOn.deliver).toHaveBeenCalledTimes(1);
    });

    it('blocks partial-source delivery on mid-run Trello revocation barriers (after GitHub read & during AI summary)', async () => {
      // Barrier A: revoke Trello scope right after GitHub read
      const fxA = await seedPersonalUser('bar-a');
      const aiA = vi.fn(async () => 'must not run');
      const stackA = buildStack(fxA, {
        summarizeWithAi: aiA,
        onAfterGitHubRead: async () => {
          await pool.query('DELETE FROM trello_team_boards WHERE scope_id = $1', [fxA.scopeId]);
        },
      });
      const runA = await seedScheduleAndRun(fxA, true);
      await expect(
        stackA.runner.runGenericDigest(runA.runId, AbortSignal.timeout(5000)),
      ).rejects.toThrow();
      expect(aiA).toHaveBeenCalledTimes(0);
      expect(stackA.deliver).toHaveBeenCalledTimes(0);

      // Barrier B: revoke Trello scope during AI summary -> 0 deliveries
      const fxB = await seedPersonalUser('bar-b');
      const aiB = vi.fn(async () => {
        await pool.query('DELETE FROM trello_team_boards WHERE scope_id = $1', [fxB.scopeId]);
        return 'summary';
      });
      const stackB = buildStack(fxB, { summarizeWithAi: aiB });
      const runB = await seedScheduleAndRun(fxB, true);
      await expect(
        stackB.runner.runGenericDigest(runB.runId, AbortSignal.timeout(5000)),
      ).rejects.toThrow();
      expect(aiB).toHaveBeenCalledTimes(1);
      expect(stackB.deliver).toHaveBeenCalledTimes(0);
    });

    it('blocks auto creation when mixing migrated pilots with unmigrated or external plugins (0 legacy fallback)', async () => {
      const fx = await seedPersonalUser('mixed');
      const { registry, bindingResolver } = buildStack(fx);

      // External plugin injected alongside github + trello
      const extRegistry = new PluginRegistry();
      for (const p of registry.list()) extRegistry.register(p);
      extRegistry.register({
        id: 'ext-custom',
        kind: 'external',
        displayName: 'External',
        description: 'ext',
        ui: { category: 'other', iconKey: 'ext', connectMode: 'api_key' },
        routing: { keywords: ['ext'], fallbackKeywords: [], intentPatterns: [], scopeKey: 'ext' },
        auth: { mode: 'external' },
        resolveRuntime: async () => null,
      });

      const extAttempt = await resolveGenericDigestCandidate({
        userId: fx.userId,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github', 'trello', 'ext-custom'],
        destinationPluginId: 'telegram',
        request: 'lấy PR trên repo acme/ati và thẻ bảng Sprint Board và ext-custom gửi Telegram',
        services: ['github', 'trello', 'ext-custom', 'telegram'],
        recurrence: RECURRENCE,
        plugins: extRegistry.list(),
        bindingResolver,
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(extAttempt.canAutoDigest).toBe(false);

      // Unmigrated native service (no digestSource)
      const unmigratedAttempt = await resolveGenericDigestCandidate({
        userId: fx.userId,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github', 'calendar'],
        destinationPluginId: 'telegram',
        request: 'lấy PR trên repo acme/ati và lịch họp gửi Telegram',
        services: ['github', 'calendar', 'telegram'],
        recurrence: RECURRENCE,
        plugins: registry.list(),
        bindingResolver,
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(unmigratedAttempt.canAutoDigest).toBe(false);
    });
  },
);
