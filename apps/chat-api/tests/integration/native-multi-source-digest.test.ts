import http from 'node:http';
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
import { AdapterFactory } from '../../src/services/adapter-factory.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { createGitHubConnectionLookup } from '../../src/services/github/connection-reference.js';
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
import { createTelegramDigestTargetResolver } from '../../src/services/schedules/telegram-digest-candidate.js';
import { createTelegramDigestDestinationCapability } from '../../src/services/schedules/telegram-digest-runner.js';
import { DIGEST_DELIVERY_UNKNOWN } from '../../src/services/schedules/delivery-recovery.js';
import {
  digestHash,
  GENERIC_DIGEST_DISABLED_ON_SERVER,
  resolveGenericDigestCandidate,
} from '../../src/services/schedules/generic-digest-candidate.js';
import { createGenericDigestRunner } from '../../src/services/schedules/generic-digest-runner.js';
import { classifyLegacyDigestScheduleKind } from '../../src/services/schedules/legacy-digest-policy.js';
import { selectScheduleDigestCandidate } from '../../src/services/schedules/multi-source-digest-candidate.js';
import { reconcileScheduleRuns, ScheduleRunner } from '../../src/services/schedules/schedule-runner.js';
import { ScheduleService } from '../../src/services/schedules/schedule-service.js';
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
        githubPluginConnection?: (userId: string, scopeId?: string) => Promise<any>;
        githubResolverConnection?: (userId: string, scopeId?: string) => Promise<any>;
        trelloPluginConnection?: (userId: string, scopeId?: string) => Promise<any>;
        trelloResolverConnection?: (userId: string, scopeId?: string) => Promise<any>;
        onDestinationVerified?: () => Promise<void>;
        onAfterGitHubRead?: () => Promise<void>;
        onAfterTrelloRead?: () => Promise<void>;
        onBeforeDeliver?: () => Promise<void>;
        deliverImpl?: (input: any) => Promise<{ externalId: string }>;
        summarizeWithAi?: (input: { renderedText: string; focus?: string; signal: AbortSignal }) => Promise<string>;
      } = {},
    ) {
      const defaultGhConn = async () => ({
        status: 'connected',
        connection: {
          credentialId: fx.ghCred.id,
          githubUserId: '9001',
          login: 'octo-e32',
          repos: ['acme/ati'],
        },
        memberRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
      });
      const defaultTrConn = async () => {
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
      const ghPluginConn = hooks.githubPluginConnection ?? defaultGhConn;
      const ghResolverConn = hooks.githubResolverConnection ?? defaultGhConn;
      const trPluginConn = hooks.trelloPluginConnection ?? defaultTrConn;
      const trResolverConn = hooks.trelloResolverConnection ?? defaultTrConn;

      const ghPlugin = createGitHubPlugin({
        credentialRepo: credRepo,
        encryptionKey: ENCRYPTION_KEY,
        githubTeamRepo: ghTeamRepo,
        githubConnection: ghPluginConn,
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
        trelloConnection: trPluginConn,
        getDigestAdapter: async () => ({
          execute: async (tool: string) => {
            if (tool === 'trello.search_lists') {
              return [{ id: 'l-todo', name: 'To Do', boardId: 'b1' }];
            }
            await hooks.onAfterTrelloRead?.();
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
        [GITHUB_SERVICE.id, createGitHubSourceParamsResolver({ githubConnection: ghResolverConn })],
        [TRELLO_SERVICE.id, createTrelloSourceParamsResolver({ trelloConnection: trResolverConn })],
      ]);

      const telegramConnection = async (uid: string) => {
        if (uid !== fx.userId) return { status: 'not_connected' as const };
        return {
          status: 'connected' as const,
          connection: {
            credentialId: fx.tgCred.id,
            telegramUserId: '555001',
            username: 'tg-e32',
            chatIds: ['-100999888'],
          },
          selectedChats: [{ chatId: '-100999888', title: 'ATI Team', type: 'supergroup' as const }],
        };
      };

      const baseTelegramTargetResolver = createTelegramDigestTargetResolver({
        pool,
        telegramConnection: telegramConnection as any,
      });

      const destinationTargetResolvers = new Map([
        [
          'telegram',
          async (ctx: any) => {
            const res = await baseTelegramTargetResolver(ctx);
            if (res.ok && ctx.purpose === 'verify') {
              await hooks.onDestinationVerified?.();
            }
            return res;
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
        bindingResolver,
        verifyLocalInTx: createVerifyNativeDigestScopeInTx(),
        ...(hooks.summarizeWithAi ? { summarizeWithAi: hooks.summarizeWithAi } : {}),
      });

      return { registry, bindingResolver, runner, deliver };
    }

    async function seedSchedule(
      fx: Awaited<ReturnType<typeof seedPersonalUser>>,
      includeAiSummary: boolean,
      dueAt: Date = DUE_AT,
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
          target: { chatId: '-100999888' },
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
          [fx.userId, convId, JSON.stringify(RECURRENCE), dueAt.toISOString(), JSON.stringify(config), hash],
        )
      ).rows[0].id as string;
      await certifyScheduleFixture(pool, scheduleId);
      return { convId, scheduleId, config, hash };
    }

    async function seedScheduleAndRun(
      fx: Awaited<ReturnType<typeof seedPersonalUser>>,
      includeAiSummary: boolean,
    ) {
      const seeded = await seedSchedule(fx, includeAiSummary, DUE_AT);
      const runId = (
        await pool.query(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, conv_id, due_at, status, trigger)
           VALUES($1, 1, $2, $3, 'planning', 'scheduled')
           RETURNING id`,
          [seeded.scheduleId, seeded.convId, DUE_AT.toISOString()],
        )
      ).rows[0].id as string;
      return { ...seeded, runId };
    }

    async function readScheduledRunRow(scheduleId: string, dueAt: Date) {
      const res = await pool.query<{
        id: string;
        status: string;
        schedule_status: string;
        delivery_started_at: string | Date | null;
        dispatched_config_hash: string | null;
        dispatched_config: any;
        error: string | null;
      }>(
        `SELECT r.id,
                r.status,
                s.status AS schedule_status,
                r.delivery_started_at,
                r.dispatched_config_hash,
                r.dispatched_config,
                r.error
           FROM schedule_runs r
           JOIN schedules s ON s.id = r.schedule_id
          WHERE r.schedule_id = $1
            AND r.due_at = $2::timestamptz`,
        [scheduleId, dueAt.toISOString()],
      );
      return res.rows[0];
    }

    async function cancelOtherActiveSchedules() {
      await pool.query("UPDATE schedules SET status = 'cancelled', next_run_at = NULL WHERE status = 'active'");
    }

    async function cancelSchedule(scheduleId: string) {
      await pool.query("UPDATE schedules SET status = 'cancelled', next_run_at = NULL WHERE id = $1", [scheduleId]);
    }

    async function runDueTick(
      genericRunner: { runGenericDigest(runId: string, signal: AbortSignal): Promise<{ externalId: string }> },
      nowAt: Date,
      timeZone = 'UTC',
    ) {
      const scheduleSvc = new ScheduleService({ pool, timeZone });
      const sr = new ScheduleRunner({
        pool,
        timeZone,
        recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
        planRun: async () => {
          throw new Error('planRun must not be called for V1 generic digest schedules');
        },
        runGenericDigest: (runId, signal) => genericRunner.runGenericDigest(runId, signal),
        now: () => nowAt,
      });
      await sr.tick();
      await sr.stop();
    }

    async function prepareGitHubPreviewFixture(
      fx: Awaited<ReturnType<typeof seedPersonalUser>>,
      repos: string[],
    ) {
      const memberRepos = repos.map((fullName, index) => ({
        repoId: String(101 + index),
        fullName,
        name: fullName.split('/')[1]!,
      }));
      await ghTeamRepo.replace({ scopeId: fx.scopeId, chosenBy: fx.userId, repos: memberRepos });
      const lookup = async () => ({
        status: 'connected',
        connection: { credentialId: fx.ghCred.id, githubUserId: '9001', login: 'octo-e32', repos },
        memberRepos,
      });
      return buildStack(fx, {
        githubPluginConnection: lookup,
        githubResolverConnection: lookup,
      });
    }

    async function checkPreview(
      fx: Awaited<ReturnType<typeof seedPersonalUser>>,
      repos: string[],
      request: string,
      expected: string[] | null,
    ) {
      const { registry, bindingResolver, deliver } = await prepareGitHubPreviewFixture(fx, repos);
      const result = await resolveGenericDigestCandidate({
        userId: fx.userId,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github'],
        destinationPluginId: 'telegram',
        request,
        services: ['github', 'telegram'],
        recurrence: RECURRENCE,
        plugins: registry.list(),
        bindingResolver,
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(deliver).not.toHaveBeenCalled();
      if (expected === null) {
        expect(result, request).toMatchObject({ canAutoDigest: false, disabledReason: expect.any(String) });
        expect(result).not.toHaveProperty('config');
      } else {
        expect(result.canAutoDigest, request).toBe(true);
        if (result.canAutoDigest) {
          expect(result.config.sources[0]!.params, request).toEqual({ repos: expected, staleDays: 2 });
        }
      }
    }

    async function checkScheduleCreatePreview(
      fx: Awaited<ReturnType<typeof seedPersonalUser>>,
      repos: string[],
      request: string,
      expected: string[] | null,
      expectedStaleDays = 2,
    ) {
      const label = JSON.stringify({ request, scope: repos });
      const { registry, bindingResolver, deliver } = await prepareGitHubPreviewFixture(fx, repos);
      const legacyFallback = vi.fn(async () => ({ services: ['github', 'telegram'] }));
      const result = await selectScheduleDigestCandidate({
        genericDigestCreateEnabled: true,
        pluginRegistry: registry,
        genericDigestBindingResolver: bindingResolver,
        includeAiSummary: false,
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'GitHub Digest V1',
          request,
          recurrence: RECURRENCE,
          summary: 'Preview GitHub digest',
        },
        services: ['github', 'telegram'],
        uniqueServices: ['github', 'telegram'],
        recurrence: RECURRENCE,
        actor: { userId: fx.userId, workspaceMode: 'personal', workspaceId: null },
        trustedScope: { workspaceMode: 'personal', workspaceId: null },
        current: null,
        timeZone: 'Asia/Ho_Chi_Minh',
        now: DUE_AT,
        legacyFallback,
      });
      expect(legacyFallback, label).toHaveBeenCalledTimes(0);
      expect(deliver, label).toHaveBeenCalledTimes(0);
      const candidate = result.digestCandidate;
      expect(candidate, label).toBeDefined();
      if (!candidate) return;
      if (expected === null) {
        expect(candidate, label).toMatchObject({
          canAutoDigest: false,
          disabledReason: expect.any(String),
        });
        expect((candidate as { disabledReason?: string }).disabledReason?.trim().length, label).toBeGreaterThan(0);
        expect(candidate, label).not.toHaveProperty('config');
      } else {
        expect(candidate.canAutoDigest, label).toBe(true);
        if (
          candidate.canAutoDigest &&
          'kind' in candidate &&
          candidate.kind === 'digest' &&
          'config' in candidate &&
          candidate.config &&
          'sources' in candidate.config
        ) {
          expect(candidate.config.sources[0]!.params, label).toEqual({
            repos: expected,
            staleDays: expectedStaleDays,
          });
        } else {
          throw new Error(`Expected V1 digest candidate for ${label}`);
        }
      }
    }

    it('verifies Round 12 acceptance groups (A–H) and variants through V1 selectScheduleDigestCandidate previews (PG16)', async () => {
      const fx = await seedPersonalUser('r12-create-preview');

      // A: daily.dev is explicit, not generic -> reject when only secret is in scope
      await checkScheduleCreatePreview(
        fx,
        ['acme/secret'],
        'Summarize GitHub repos daily.dev then send to Telegram',
        null,
      );

      // B: daily.dev + web (full scope and missing-one-target variants)
      const reqB = 'Summarize GitHub repos daily.dev and web then send to Telegram';
      await checkScheduleCreatePreview(
        fx,
        ['acme/daily.dev', 'acme/web', 'acme/secret'],
        reqB,
        ['acme/daily.dev', 'acme/web'],
      );
      await checkScheduleCreatePreview(fx, ['acme/web'], reqB, null);
      await checkScheduleCreatePreview(fx, ['acme/daily.dev'], reqB, null);
      await checkScheduleCreatePreview(fx, ['acme/web', 'acme/secret'], reqB, null);

      // C: web + send.app (full scope and missing-one-target variants)
      const reqC = 'Summarize GitHub repos web and send.app via Telegram';
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/send.app'],
        reqC,
        ['acme/send.app', 'acme/web'],
      );
      await checkScheduleCreatePreview(fx, ['acme/web'], reqC, null);
      await checkScheduleCreatePreview(fx, ['acme/send.app'], reqC, null);

      // D: PR stale clause does not pull in acme/pr (with and without acme/pr in scope)
      const reqD = 'Tóm tắt GitHub repo web và PR quá 7 ngày gửi Telegram';
      await checkScheduleCreatePreview(fx, ['acme/web', 'acme/pr'], reqD, ['acme/web'], 7);
      await checkScheduleCreatePreview(fx, ['acme/web'], reqD, ['acme/web'], 7);

      // E: daily schedule clause does not pull in acme/daily (with and without acme/daily in scope)
      const reqE = 'Summarize GitHub repo web, daily at 9am via Telegram';
      await checkScheduleCreatePreview(fx, ['acme/web', 'acme/daily'], reqE, ['acme/web'], 2);
      await checkScheduleCreatePreview(fx, ['acme/web'], reqE, ['acme/web'], 2);

      // F: acme/web.repo does not reopen repo list from .repo (with and without acme/pr in scope)
      const reqF = 'Tóm tắt GitHub repo acme/web.repo PR quá 7 ngày gửi Telegram';
      await checkScheduleCreatePreview(fx, ['acme/web.repo', 'acme/pr'], reqF, ['acme/web.repo'], 7);
      await checkScheduleCreatePreview(fx, ['acme/web.repo'], reqF, ['acme/web.repo'], 7);

      // G: quoted keyword-colliding repo name is preserved
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/pr'],
        'Tóm tắt GitHub repo web và repo "pr" gửi Telegram',
        ['acme/pr', 'acme/web'],
        2,
      );

      // H: generic plural repos + schedule auto-selects sole repo or rejects multiple
      const reqH = 'Summarize my repos every morning and send to Telegram';
      await checkScheduleCreatePreview(fx, ['acme/web'], reqH, ['acme/web'], 2);
      await checkScheduleCreatePreview(fx, ['acme/web', 'acme/daily'], reqH, null);

      // Controls: delivery continuation, out-of-scope rejection, ambiguity, and unclear syntax
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/mobile'],
        'Tóm tắt repo web và mobile rồi gửi Telegram',
        ['acme/mobile', 'acme/web'],
      );
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/mobile'],
        'Tóm tắt repo web và forbidden rồi gửi Telegram',
        null,
      );
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/mobile', 'beta/mobile'],
        'Tóm tắt repo web và mobile rồi gửi Telegram',
        null,
      );
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/mobile'],
        'Tóm tắt repo web hoặc mobile gửi Telegram',
        null,
      );
      // Review fix regressions through V1 selectScheduleDigestCandidate preview path
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/morning'],
        'Summarize my repos every morning and send to Telegram',
        null,
      );
      await checkScheduleCreatePreview(
        fx,
        ['acme/secret'],
        'Tóm tắt "acme/forbidden" gửi Telegram',
        null,
      );
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/mobile'],
        'Tóm tắt acme/web hoặc acme/mobile gửi Telegram',
        null,
      );
      await checkScheduleCreatePreview(
        fx,
        ['acme/web'],
        'Summarize GitHub repos web, daily, forbidden then send to Telegram',
        null,
      );
      await checkScheduleCreatePreview(
        fx,
        ['acme/web', 'acme/issues'],
        'Tóm tắt GitHub repo web và issues gửi Telegram',
        ['acme/web'],
      );
    });

    it('keeps GUI in V1 previews and rejects the entire list when a target is outside scope', async () => {
      const fx = await seedPersonalUser('gui-repo-preview');
      const repos = ['acme/web', 'acme/gui', 'acme/mobile'];
      await checkScheduleCreatePreview(fx, ['acme/secret'], 'Summarize GitHub repo GUI then send to Telegram', null);
      await checkScheduleCreatePreview(
        fx,
        repos,
        'Summarize GitHub repos web, GUI, and mobile then send to Telegram',
        ['acme/gui', 'acme/mobile', 'acme/web'],
      );
      await checkScheduleCreatePreview(
        fx,
        repos,
        'Summarize GitHub repos web, GUI, and forbidden then send to Telegram',
        null,
      );
      await checkScheduleCreatePreview(fx, repos, 'Tom tat repo web, gui Telegram', ['acme/web']);
    });

    it('separates GUI repository targets from unaccented Vietnamese group delivery in V1 previews', async () => {
      const fx = await seedPersonalUser('vi-group-delivery');
      const repos = ['acme/web', 'acme/gui'];
      for (const scope of [['acme/web'], repos]) {
        for (const delivery of ['gui vao nhom Telegram', 'gui qua nhom Telegram', 'gui tren Telegram']) {
          await checkScheduleCreatePreview(fx, scope, `Tom tat GitHub repo web, ${delivery}`, ['acme/web']);
        }
      }
      await checkScheduleCreatePreview(fx, repos, 'Tom tat GitHub repo web, gui vao nhom', null);
      await checkScheduleCreatePreview(fx, repos, 'Tom tat GitHub repo web, GUI gui vao nhom Telegram', [
        'acme/gui',
        'acme/web',
      ]);
    });

    it('previews complete pre-service lists and distinguishes timed delivery from GUI', async () => {
      const fx = await seedPersonalUser('gh-repo-lists');
      const repos = ['acme/api', 'acme/mobile', 'acme/web'];
      const list = 'Summarize web, api, and mobile on GitHub then send to Telegram';
      await checkScheduleCreatePreview(fx, repos, list, repos);
      await checkScheduleCreatePreview(fx, ['acme/mobile'], list, null);
      await checkScheduleCreatePreview(fx, repos, 'Tóm tắt web, api, và mobile trên GitHub rồi gửi Telegram', repos);
      const generic = 'Tom tat cac repo GitHub gui vao 8h qua Telegram';
      await checkScheduleCreatePreview(fx, ['acme/web', 'acme/gui'], generic, null);
      await checkScheduleCreatePreview(fx, ['acme/web'], generic, ['acme/web']);
      await checkScheduleCreatePreview(fx, ['acme/web', 'acme/gui'], 'Tóm tắt repo web và gui vào 8h qua Telegram', null);
    });

    it('isolates GitHub sources from the Telegram group title and schedule in V1 previews', async () => {
      const fx = await seedPersonalUser('github-source-boundaries');
      const delivery = 'gui vao nhom Telegram "ATI Team"';
      for (const scope of [['acme/web', 'acme/ati'], ['acme/web', 'acme/mobile']]) {
        await checkScheduleCreatePreview(fx, scope, `Tom tat cac repo GitHub ${delivery}`, null);
        await checkScheduleCreatePreview(fx, scope, `Tom tat GitHub web ${delivery}`, ['acme/web']);
        await checkScheduleCreatePreview(fx, scope, `Tom tat repo web ${delivery}`, ['acme/web']);
      }
      await checkScheduleCreatePreview(fx, ['acme/web'], `Tom tat cac repo GitHub ${delivery}`, ['acme/web']);
      const repos = ['acme/web', 'acme/gui'];
      await checkScheduleCreatePreview(fx, repos, 'Tóm tắt repo GUI vào 8h mỗi sáng rồi gửi Telegram', ['acme/gui']);
      await checkScheduleCreatePreview(fx, repos, 'Tóm tắt repo web và GUI vào lúc 8 giờ rồi gửi Telegram', [
        'acme/gui',
        'acme/web',
      ]);
    });

    it('preserves explicit targets after GitHub and distinguishes numeric repos from dates in V1 previews', async () => {
      const fx = await seedPersonalUser('explicit-targets');
      for (const [target, repo] of [
        ['repo GitHub report', 'acme/report'],
        ['repo GitHub: report', 'acme/report'],
        ['repo "123/456"', '123/456'],
        ['repo 123/456', '123/456'],
      ] as const) {
        const request = `Tóm tắt ${target} gửi Telegram`;
        await checkPreview(fx, ['acme/ati'], request, null);
        await checkPreview(fx, ['acme/ati', repo], request, [repo]);
      }
      await checkPreview(fx, ['acme/ati', '12/12'], 'Tóm tắt repo acme/ati ngày 12/12 gửi Telegram', ['acme/ati']);
    });

    it('keeps the full repo list before delivery clauses or rejects the entire request in V1 previews', async () => {
      const fx = await seedPersonalUser('complete-repo-list');
      const repos = ['acme/web', 'acme/mobile'];
      const expected = ['acme/mobile', 'acme/web'];
      for (const request of [
        'Tóm tắt repo web và mobile rồi gửi Telegram',
        'Tóm tắt repo web, mobile sau đó gửi Telegram',
        'Summarize repos web and mobile then send to Telegram',
      ]) {
        await checkPreview(fx, repos, request, expected);
      }
      await checkPreview(fx, repos, 'Tóm tắt repo web và forbidden rồi gửi Telegram', null);
      await checkPreview(fx, [...repos, 'other/mobile'], 'Tóm tắt repo web và mobile rồi gửi Telegram', null);
      const mixed = 'Tóm tắt repo web và repo GitHub report gửi Telegram';
      await checkPreview(fx, repos, mixed, null);
      await checkPreview(fx, [...repos, 'acme/report'], mixed, ['acme/report', 'acme/web']);
      const generic = 'Summarize my repos every morning and send to Telegram';
      await checkPreview(fx, ['acme/ati'], generic, ['acme/ati']);
      await checkPreview(fx, repos, generic, null);
    });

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

    it('blocks delivery at Barrier C (post-claim, pre-HTTP revoke) with 0 outbound HTTP requests', async () => {
      const fxC = await seedPersonalUser('bar-c');
      let httpHits = 0;
      const tgServer = http.createServer((_req, res) => {
        httpHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 9001, chat: { id: -100999888, type: 'supergroup' } } }));
      });
      await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
      const tgBaseUrl = `http://127.0.0.1:${(tgServer.address() as any).port}`;

      try {
        const stackC = buildStack(fxC, {
          deliverImpl: async (input) => {
            // Barrier C: claim has already committed; revoke Trello board BEFORE assertDispatchAuthority & HTTP
            await pool.query('DELETE FROM trello_team_boards WHERE scope_id = $1', [fxC.scopeId]);
            await input.assertDispatchAuthority();
            const resp = await fetch(`${tgBaseUrl}/bot123456:e32_bot_token/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: '-100999888', text: input.renderedText }),
            });
            const body = (await resp.json()) as any;
            return { externalId: String(body.result.message_id) };
          },
        });
        const runC = await seedScheduleAndRun(fxC, false);
        await expect(
          stackC.runner.runGenericDigest(runC.runId, AbortSignal.timeout(5000)),
        ).rejects.toThrow();
        expect(httpHits).toBe(0);
        const runRow = (await pool.query('SELECT status FROM schedule_runs WHERE id = $1', [runC.runId])).rows[0];
        expect(runRow.status).not.toBe('digest_sent');
      } finally {
        await new Promise<void>((resolve) => tgServer.close(() => resolve()));
      }
    });

    it('handles Telegram 429 (0 retries per #373) and lost-ACK + worker restart with initial snapshot preserved and 0 duplicate POSTs', async () => {
      const fx = await seedPersonalUser('http-rec');
      const botToken = '123456:e32_bot_token';
      let mode: '429' | 'lost_ack' = '429';
      let sendCount = 0;

      const tgServer = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        if (req.url === `/bot${botToken}/getChatMember` || req.url === `/bot${botToken}/getChat`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              result: req.url.includes('getChatMember')
                ? { status: 'member', user: { id: 555001, is_bot: false, first_name: 'TG' } }
                : { id: -100999888, type: 'supergroup', title: 'ATI Team' },
            }),
          );
          return;
        }
        if (req.url === `/bot${botToken}/sendMessage`) {
          sendCount += 1;
          if (mode === '429') {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
            res.end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 } }));
            return;
          }
          // lost_ack: server received the message, then forcibly drops socket before responding
          res.socket?.destroy();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
      const tgBaseUrl = `http://127.0.0.1:${(tgServer.address() as any).port}`;

      try {
        const adapterFactory = new AdapterFactory({
          credentialRepo: credRepo,
          encryptionKey: ENCRYPTION_KEY,
          telegramBot: { botToken, botUsername: 'e32_bot', apiBaseUrl: tgBaseUrl },
          telegramBotClient: { getChatMember: async () => true },
        });
        const tgCap = createTelegramDigestDestinationCapability({
          pool,
          credentialRepo: credRepo,
          encryptionKey: ENCRYPTION_KEY,
          adapterFactory,
          botClient: { getChatMember: async () => true },
          botToken,
          baseUrl: tgBaseUrl,
        });

        const baseStack = buildStack(fx);
        const tgPluginReal: ServicePlugin = {
          ...baseStack.registry.get('telegram')!,
          digestDestination: tgCap,
        };
        const registry = new PluginRegistry();
        registry.register(baseStack.registry.get('github')!);
        registry.register(baseStack.registry.get('trello')!);
        registry.register(tgPluginReal);

        const runner = createGenericDigestRunner({
          pool,
          pluginRegistry: registry,
          verifyLocalInTx: createVerifyNativeDigestScopeInTx(),
        });

        // 1. HTTP 429 once -> strictly 1 sendMessage POST (0 retries per #373) and needs_attention
        const run429 = await seedScheduleAndRun(fx, false);
        await expect(
          runner.runGenericDigest(run429.runId, AbortSignal.timeout(5000)),
        ).rejects.toThrow();
        expect(sendCount).toBe(1);
        const row429 = (
          await pool.query('SELECT status, error FROM schedule_runs WHERE id = $1', [run429.runId])
        ).rows[0];
        expect(row429.status).toBe('needs_attention');

        // 2. Lost-ACK -> needs_attention (DIGEST_DELIVERY_UNKNOWN), worker restart -> snapshot preserved & 0 second POST
        mode = 'lost_ack';
        sendCount = 0;
        const runLost = await seedScheduleAndRun(fx, false);
        await expect(
          runner.runGenericDigest(runLost.runId, AbortSignal.timeout(5000)),
        ).rejects.toThrow();
        expect(sendCount).toBe(1);

        const rowLost = (
          await pool.query(
            'SELECT status, error, dispatched_config FROM schedule_runs WHERE id = $1',
            [runLost.runId],
          )
        ).rows[0];
        expect(rowLost.status).toBe('needs_attention');
        expect(rowLost.error).toContain(DIGEST_DELIVERY_UNKNOWN);
        expect(rowLost.dispatched_config?.destination?.target?.chatId).toBe('-100999888');

        // Simulate worker restart: reconcile + tick fresh ScheduleRunner
        await reconcileScheduleRuns(pool);
        const freshScheduleRunner = new ScheduleRunner({
          pool,
          timeZone: 'Asia/Ho_Chi_Minh',
          recordState: async () => ({} as any),
          planRun: async () => {
            throw new Error('Planner must not run for uncertain dispatched digest');
          },
          runGenericDigest: (runId, signal) => runner.runGenericDigest(runId, signal),
          now: () => new Date(DUE_AT.getTime() + 60_000),
        });
        await freshScheduleRunner.tick();
        await freshScheduleRunner.stop();

        expect(sendCount).toBe(1);
        const afterRestart = (
          await pool.query(
            'SELECT status, dispatched_config FROM schedule_runs WHERE id = $1',
            [runLost.runId],
          )
        ).rows[0];
        expect(afterRestart.status).toBe('needs_attention');
        expect(afterRestart.dispatched_config?.destination?.target?.chatId).toBe('-100999888');
      } finally {
        await new Promise<void>((resolve) => tgServer.close(() => resolve()));
      }
    });

    it('pins pilot flag transitions ([oldKind, newKind], preview-on -> confirm-off, and legacy multi-source coexistence)', async () => {
      const fx = await seedPersonalUser('flags');
      const { registry, bindingResolver } = buildStack(fx);

      // 1. Legacy classification stays accurate for existing multi-source schedules
      expect(
        classifyLegacyDigestScheduleKind({
          isGenericDigestSchedule: false,
          reauthorize: false,
          services: ['github', 'slack'],
          existingKind: 'slack_digest',
          candidateConfig: { destination: 'slack', sources: [{ service: 'github' }] },
        }),
      ).toBe('slack_digest');
      expect(
        classifyLegacyDigestScheduleKind({
          isGenericDigestSchedule: false,
          reauthorize: false,
          services: ['trello', 'telegram'],
          existingKind: 'telegram_digest',
          candidateConfig: { sources: [{ service: 'trello' }] },
        }),
      ).toBe('telegram_digest');

      // 2. [oldKind, newKind] for both pilots when flag toggles off -> on
      const ghOld = classifyLegacyDigestScheduleKind({
        isGenericDigestSchedule: false,
        reauthorize: false,
        services: ['github', 'telegram'],
        candidateConfig: { repos: ['acme/ati'], staleDays: 7 },
      });
      const trOld = classifyLegacyDigestScheduleKind({
        isGenericDigestSchedule: false,
        reauthorize: false,
        services: ['trello', 'telegram'],
        candidateConfig: { boards: [{ id: 'b1', name: 'Sprint Board' }] },
      });
      expect([ghOld, 'digest']).toEqual(['github_digest', 'digest']);
      expect([trOld, 'digest']).toEqual(['trello_digest', 'digest']);

      // 3. Preview with flag ON, confirm with flag OFF -> GENERIC_DIGEST_DISABLED_ON_SERVER for BOTH pilots
      const ghV1 = await resolveGenericDigestCandidate({
        userId: fx.userId,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github'],
        destinationPluginId: 'telegram',
        request: 'lấy PR quá 7 ngày trên repo acme/ati gửi Telegram',
        services: ['github', 'telegram'],
        recurrence: RECURRENCE,
        plugins: registry.list(),
        bindingResolver,
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      const trV1 = await resolveGenericDigestCandidate({
        userId: fx.userId,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'lấy thẻ trên bảng Sprint Board đến hạn trong 48 giờ gửi Telegram',
        services: ['trello', 'telegram'],
        recurrence: RECURRENCE,
        plugins: registry.list(),
        bindingResolver,
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(ghV1.canAutoDigest).toBe(true);
      expect(trV1.canAutoDigest).toBe(true);

      const convId = (
        await pool.query("INSERT INTO conversations(user_id, workspace_mode) VALUES($1, 'personal') RETURNING id", [
          fx.userId,
        ])
      ).rows[0].id as string;

      const scheduleServiceOff = new ScheduleService({
        pool,
        timeZone: 'Asia/Ho_Chi_Minh',
        genericDigestCreateEnabled: false,
        getPluginRegistry: () => registry,
        getGenericDigestBindingResolver: () => bindingResolver,
      });

      if (!ghV1.canAutoDigest || !trV1.canAutoDigest) {
        throw new Error('Expected both V1 pilot candidates to be eligible');
      }

      for (const [label, candidate, services] of [
        ['GitHub V1', ghV1, ['github', 'telegram']],
        ['Trello V1', trV1, ['trello', 'telegram']],
      ] as const) {
        const msgId = (
          await pool.query(
            `INSERT INTO messages(conv_id, role, content, metadata)
             VALUES($1, 'assistant', 'preview', $2::jsonb)
             RETURNING id`,
            [
              convId,
              JSON.stringify({
                type: 'schedule_proposal',
                services,
                proposal: {
                  kind: 'schedule',
                  action: 'create',
                  name: label,
                  request: `Test ${label}`,
                  recurrence: RECURRENCE,
                  summary: `Summary ${label}`,
                },
                digestCandidate: candidate,
              }),
            ],
          )
        ).rows[0].id as string;

        await expect(
          scheduleServiceOff.confirmProposal({
            userId: fx.userId,
            convId,
            messageId: msgId,
            now: DUE_AT,
            approvalMode: 'auto_digest',
            expectedConfigHash: candidate.configHash,
          }),
        ).rejects.toMatchObject({
          code: 'DIGEST_NOT_ELIGIBLE',
          message: GENERIC_DIGEST_DISABLED_ON_SERVER,
        });
      }
    });

    it('F1: blocks V1 digest delivery with 0 sends when live GitHub repo id/fullName pair drifts before read or before delivery', async () => {
      const fx = await seedPersonalUser('f1_repo_pair_drift');
      let liveRepos: Array<{ id: string; name: string; fullName: string; private: boolean; member?: boolean }> = [
        { id: '101', name: 'ati', fullName: 'acme/ati', private: true },
      ];
      const fakeTokens = {
        forConnection: () => ({ getAccessToken: async () => 'ghu_e32' }),
      } as any;
      const fakeClient = {
        repos: async () => liveRepos,
      } as any;
      const liveGhConn = createGitHubConnectionLookup({
        credentialRepo: credRepo,
        teamRepo: ghTeamRepo,
        encryptionKey: ENCRYPTION_KEY,
        tokens: fakeTokens,
        client: fakeClient,
      });

      const runCase = async (phase: 'before_read' | 'before_deliver', driftedRepos: typeof liveRepos) => {
        liveRepos = [{ id: '101', name: 'ati', fullName: 'acme/ati', private: true }];
        let sendCalls = 0;
        const ghPlugin = createGitHubPlugin({
          credentialRepo: credRepo,
          encryptionKey: ENCRYPTION_KEY,
          githubTeamRepo: ghTeamRepo,
          githubConnection: liveGhConn,
          getDigestAdapter: async () => ({
            execute: async () => {
              if (phase === 'before_deliver') {
                liveRepos = driftedRepos;
              }
              return [{ number: 42, title: 'PR', html_url: 'https://github.com/acme/ati/pull/42' }];
            },
          }),
        });
        const deliver = vi.fn(async () => {
          sendCalls += 1;
          return { externalId: '7001' };
        });
        const tgPlugin = makeTelegramDestPlugin(fx.tgCred.id, ['-100999888'], deliver);
        const registry = new PluginRegistry();
        registry.register(ghPlugin);
        registry.register(tgPlugin);

        const bindingResolver = createGenericDigestBindingResolver({
          sourceParamsResolvers: new Map([
            [GITHUB_SERVICE.id, createGitHubSourceParamsResolver({ githubConnection: liveGhConn })],
          ]),
          destinationTargetResolvers: new Map([
            [
              'telegram',
              createTelegramDigestTargetResolver({
                pool,
                telegramConnection: async () => ({
                  status: 'connected',
                  connection: {
                    credentialId: fx.tgCred.id,
                    telegramUserId: '555001',
                    username: 'tg-e32',
                    chatIds: ['-100999888'],
                  },
                  selectedChats: [{ chatId: '-100999888', title: 'ATI Team', type: 'supergroup' }],
                }),
              } as any),
            ],
          ]),
          requiredSourceResolverPluginIds: new Set([GITHUB_SERVICE.id]),
        });

        const candidate = await resolveGenericDigestCandidate({
          userId: fx.userId,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['github'],
          destinationPluginId: 'telegram',
          request: 'Mỗi sáng 8 giờ lấy PR quá 2 ngày trên repo acme/ati gửi Telegram',
          services: ['github', 'telegram'],
          recurrence: RECURRENCE,
          plugins: registry.list(),
          bindingResolver,
          includeAiSummary: false,
          timeZone: 'Asia/Ho_Chi_Minh',
        });
        expect(candidate.canAutoDigest).toBe(true);
        if (!candidate.canAutoDigest) throw new Error('Expected eligible candidate');

        const convId = (
          await pool.query("INSERT INTO conversations(user_id, workspace_mode) VALUES($1, 'personal') RETURNING id", [
            fx.userId,
          ])
        ).rows[0].id as string;
        const scheduleId = (
          await pool.query(
            `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
             VALUES($1, $2, $3, 'F1 drift digest', $4::jsonb, ARRAY['github','telegram'], 'active', $5, 'personal', NULL, 'digest', $6::jsonb, $7, now())
             RETURNING id`,
            [
              fx.userId,
              convId,
              `F1 ${phase}`,
              JSON.stringify(RECURRENCE),
              DUE_AT,
              JSON.stringify(candidate.config),
              candidate.configHash,
            ],
          )
        ).rows[0].id as string;
        await certifyScheduleFixture(pool, scheduleId);

        const runId = (
          await pool.query(
            `INSERT INTO schedule_runs(schedule_id, schedule_version, conv_id, due_at, status, trigger)
             VALUES($1, 1, $2, $3, 'planning', 'manual') RETURNING id`,
            [scheduleId, convId, DUE_AT.toISOString()],
          )
        ).rows[0].id as string;

        if (phase === 'before_read') {
          liveRepos = driftedRepos;
        }

        const runner = createGenericDigestRunner({
          pool,
          pluginRegistry: registry,
          verifyLocalInTx: createVerifyNativeDigestScopeInTx(),
        });
        await expect(
          runner.runGenericDigest(runId, AbortSignal.timeout(5000)),
        ).rejects.toThrow();
        expect(sendCalls).toBe(0);
      };

      // Split ID and fullName into two separate live rows before read and before deliver
      await runCase('before_read', [
        { id: '101', name: 'renamed', fullName: 'acme/renamed', private: true },
        { id: '999', name: 'ati', fullName: 'acme/ati', private: true },
      ]);
      await runCase('before_deliver', [
        { id: '101', name: 'renamed', fullName: 'acme/renamed', private: true },
        { id: '999', name: 'ati', fullName: 'acme/ati', private: true },
      ]);
    });

    it('keeps recurring digest active on first unavailable lookup across GitHub/Trello plugin and resolver paths', async () => {
      await cancelOtherActiveSchedules();
      const cases = [
        { label: 'github-plugin', provider: 'github' as const, path: 'plugin' as const },
        { label: 'github-resolver', provider: 'github' as const, path: 'resolver' as const },
        { label: 'trello-plugin', provider: 'trello' as const, path: 'plugin' as const },
        { label: 'trello-resolver', provider: 'trello' as const, path: 'resolver' as const },
      ];

      for (const tc of cases) {
        const fx = await seedPersonalUser(`unavail-${tc.label}`);
        const scheduled = await seedSchedule(fx, false, DUE_AT);
        try {
          let sendCount = 0;

          const unavailableGh = async () => ({
            status: 'unavailable' as const,
            teamRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
            memberRepos: [],
          });
          const unavailableTr = async () => ({
            status: 'unavailable' as const,
            teamBoards: [{ boardId: 'b1', boardName: 'Sprint Board' }],
            memberBoards: [],
          });

          const stack = buildStack(fx, {
            ...(tc.provider === 'github' && tc.path === 'plugin'
              ? { githubPluginConnection: unavailableGh }
              : {}),
            ...(tc.provider === 'github' && tc.path === 'resolver'
              ? { githubResolverConnection: unavailableGh }
              : {}),
            ...(tc.provider === 'trello' && tc.path === 'plugin'
              ? { trelloPluginConnection: unavailableTr }
              : {}),
            ...(tc.provider === 'trello' && tc.path === 'resolver'
              ? { trelloResolverConnection: unavailableTr }
              : {}),
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7001' };
            },
          });

          await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 1_000));

          const row = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
          expect(row, tc.label).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'active',
            delivery_started_at: null,
          });
          expect(sendCount, tc.label).toBe(0);
        } finally {
          await cancelSchedule(scheduled.scheduleId);
        }
      }
    });

    it('handles stage-specific transient outages, recovery on next window, 3x pause rule, real revocations, and pre-claim abort', async () => {
      await cancelOtherActiveSchedules();
      const makeHealthyGh = (fx: Awaited<ReturnType<typeof seedPersonalUser>>) => ({
        status: 'connected' as const,
        connection: {
          credentialId: fx.ghCred.id,
          githubUserId: '9001',
          login: 'octo-e32',
          repos: ['acme/ati'],
        },
        memberRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
      });
      const makeHealthyTr = (fx: Awaited<ReturnType<typeof seedPersonalUser>>) => ({
        status: 'connected' as const,
        connection: {
          credentialId: fx.trCred.id,
          memberId: 'tr-e32',
          username: 'trello-e32',
          boardIds: ['b1'],
        },
        memberBoards: [{ boardId: 'b1', boardName: 'Sprint Board' }],
      });
      const unavailableGh = {
        status: 'unavailable' as const,
        teamRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
        memberRepos: [],
      };
      const unavailableTr = {
        status: 'unavailable' as const,
        teamBoards: [{ boardId: 'b1', boardName: 'Sprint Board' }],
        memberBoards: [],
      };

      // Stage 1: unavailable before reading source 1 (GitHub), triggered right after initialLive destination verify
      {
        const fx = await seedPersonalUser('stage-before-src1');
        const scheduled = await seedSchedule(fx, false, DUE_AT);
        try {
          let ghDown = false;
          let sendCount = 0;
          const stack = buildStack(fx, {
            githubResolverConnection: async () => (ghDown ? unavailableGh : makeHealthyGh(fx)),
            onDestinationVerified: async () => {
              ghDown = true;
            },
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7001' };
            },
          });
          await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 1_000));
          const row = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
          expect(row).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'active',
            delivery_started_at: null,
          });
          expect(sendCount).toBe(0);
        } finally {
          await cancelSchedule(scheduled.scheduleId);
        }
      }

      // Stage 2: unavailable before reading source 2 (Trello), triggered after GitHub read
      {
        const fx = await seedPersonalUser('stage-before-src2');
        const scheduled = await seedSchedule(fx, false, DUE_AT);
        try {
          let trDown = false;
          let sendCount = 0;
          const stack = buildStack(fx, {
            trelloPluginConnection: async () => (trDown ? unavailableTr : makeHealthyTr(fx)),
            onAfterGitHubRead: async () => {
              trDown = true;
            },
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7001' };
            },
          });
          await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 1_000));
          const row = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
          expect(row).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'active',
            delivery_started_at: null,
          });
          expect(sendCount).toBe(0);
        } finally {
          await cancelSchedule(scheduled.scheduleId);
        }
      }

      // Stage 3: unavailable before AI -> 0 AI calls, active schedule, then recovers on next window (only new window sends once)
      {
        const fx = await seedPersonalUser('stage-before-ai');
        const scheduled = await seedSchedule(fx, true, DUE_AT);
        try {
          let ghDown = false;
          let failBeforeAiOnce = true;
          let aiCalls = 0;
          let sendCount = 0;
          const stack = buildStack(fx, {
            githubResolverConnection: async () => (ghDown ? unavailableGh : makeHealthyGh(fx)),
            onAfterTrelloRead: async () => {
              if (failBeforeAiOnce) {
                failBeforeAiOnce = false;
                ghDown = true;
              }
            },
            summarizeWithAi: async () => {
              aiCalls += 1;
              return 'Tóm tắt AI';
            },
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7002' };
            },
          });
          await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 1_000));
          const row1 = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
          expect(row1).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'active',
            delivery_started_at: null,
          });
          expect(aiCalls).toBe(0);
          expect(sendCount).toBe(0);

          // Next scheduled window (next day 08:00 UTC) recovers -> only new window sends once
          ghDown = false;
          const nextDueAt = new Date('2026-12-26T08:00:00.000Z');
          await runDueTick(stack.runner, new Date(nextDueAt.getTime() + 1_000));
          const row1After = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
          const row2 = await readScheduledRunRow(scheduled.scheduleId, nextDueAt);
          expect(row1After).toMatchObject({ status: 'digest_failed', delivery_started_at: null });
          expect(row2).toMatchObject({ status: 'digest_sent', schedule_status: 'active' });
          expect(aiCalls).toBe(1);
          expect(sendCount).toBe(1);
        } finally {
          await cancelSchedule(scheduled.scheduleId);
        }
      }

      // Stage 4: unavailable before claim (after AI) -> digest_failed, active, 0 sends
      {
        const fx = await seedPersonalUser('stage-before-claim');
        const scheduled = await seedSchedule(fx, true, DUE_AT);
        try {
          let trDown = false;
          let sendCount = 0;
          const stack = buildStack(fx, {
            trelloResolverConnection: async () => (trDown ? unavailableTr : makeHealthyTr(fx)),
            summarizeWithAi: async () => {
              trDown = true;
              return 'Tóm tắt AI';
            },
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7003' };
            },
          });
          await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 1_000));
          const row = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
          expect(row).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'active',
            delivery_started_at: null,
          });
          expect(sendCount).toBe(0);
        } finally {
          await cancelSchedule(scheduled.scheduleId);
        }
      }

      // 3 consecutive scheduled digest_failed still pauses recurring schedule
      {
        const fx = await seedPersonalUser('stage-3x-pause');
        const scheduled = await seedSchedule(fx, false, DUE_AT);
        try {
          let sendCount = 0;
          const stack = buildStack(fx, {
            githubPluginConnection: async () => unavailableGh,
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7004' };
            },
          });

          const day1 = new Date('2026-12-25T08:00:00.000Z');
          const day2 = new Date('2026-12-26T08:00:00.000Z');
          const day3 = new Date('2026-12-27T08:00:00.000Z');

          await runDueTick(stack.runner, new Date(day1.getTime() + 1_000));
          expect(await readScheduledRunRow(scheduled.scheduleId, day1)).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'active',
            delivery_started_at: null,
          });

          await runDueTick(stack.runner, new Date(day2.getTime() + 1_000));
          expect(await readScheduledRunRow(scheduled.scheduleId, day2)).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'active',
            delivery_started_at: null,
          });

          await runDueTick(stack.runner, new Date(day3.getTime() + 1_000));
          expect(await readScheduledRunRow(scheduled.scheduleId, day3)).toMatchObject({
            status: 'digest_failed',
            schedule_status: 'paused',
            delivery_started_at: null,
          });
          expect(sendCount).toBe(0);
        } finally {
          await cancelSchedule(scheduled.scheduleId);
        }
      }

      // Real revocations (reconnect_required, lost membership, repoId swap, unclassified throw) -> blocked, paused, 0 sends
      for (const revCase of [
        {
          label: 'reconnect_required',
          hooks: {
            githubPluginConnection: async () => ({
              status: 'reconnect_required' as const,
              teamRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
              memberRepos: [],
            }),
          },
        },
        {
          label: 'needs_membership',
          hooks: {
            trelloPluginConnection: async () => ({
              status: 'needs_membership' as const,
              teamBoards: [{ boardId: 'b1', boardName: 'Sprint Board' }],
              memberBoards: [],
            }),
          },
        },
        {
          label: 'repoId_swap',
          hooks: (fx: Awaited<ReturnType<typeof seedPersonalUser>>) => ({
            githubPluginConnection: async () => ({
              status: 'connected' as const,
              connection: {
                credentialId: fx.ghCred.id,
                githubUserId: '9001',
                login: 'octo-e32',
                repos: ['acme/ati'],
              },
              memberRepos: [{ repoId: '999', fullName: 'acme/ati', name: 'ati' }],
            }),
          }),
        },
        {
          label: 'unclassified_throw_with_429_message',
          hooks: {
            githubPluginConnection: async () => {
              throw new Error('HTTP 429 transient text must not be inferred from string');
            },
          },
        },
      ] as const) {
        const fx = await seedPersonalUser(`rev-${revCase.label}`);
        const scheduled = await seedSchedule(fx, false, DUE_AT);
        try {
          let sendCount = 0;
          const resolvedHooks = typeof revCase.hooks === 'function' ? revCase.hooks(fx) : revCase.hooks;
          const stack = buildStack(fx, {
            ...resolvedHooks,
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7005' };
            },
          });
          await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 1_000));
          const row = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
          expect(row, revCase.label).toMatchObject({
            status: 'blocked',
            schedule_status: 'paused',
            delivery_started_at: null,
          });
          expect(sendCount, revCase.label).toBe(0);
        } finally {
          await cancelSchedule(scheduled.scheduleId);
        }
      }

      // Abort before claim -> interrupted (even if lookup also returns unavailable)
      {
        const fx = await seedPersonalUser('stage-abort-pre-claim');
        const seeded = await seedScheduleAndRun(fx, false);
        try {
          const controller = new AbortController();
          let ghDown = false;
          let sendCount = 0;
          const stack = buildStack(fx, {
            githubResolverConnection: async () => (ghDown ? unavailableGh : makeHealthyGh(fx)),
            onAfterTrelloRead: async () => {
              ghDown = true;
              controller.abort(new Error('worker shutdown'));
            },
            deliverImpl: async () => {
              sendCount += 1;
              return { externalId: '7006' };
            },
          });
          await expect(
            stack.runner.runGenericDigest(seeded.runId, controller.signal),
          ).rejects.toThrow();
          const row = await readScheduledRunRow(seeded.scheduleId, DUE_AT);
          expect(row).toMatchObject({
            status: 'interrupted',
            schedule_status: 'active',
            delivery_started_at: null,
          });
          expect(sendCount).toBe(0);
        } finally {
          await cancelSchedule(seeded.scheduleId);
        }
      }
    });

    it('unavailable in assertDispatchAuthority after claim -> needs_attention, preserves marker and snapshot, 0 HTTP even after reconcile and tick', async () => {
      await cancelOtherActiveSchedules();
      const fx = await seedPersonalUser('unavail-post-claim');
      const scheduled = await seedSchedule(fx, false, DUE_AT);
      let ghDown = false;
      let deliverCalls = 0;
      let httpHits = 0;

      const tgServer = http.createServer((_req, res) => {
        httpHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { message_id: 9100, chat: { id: -100999888, type: 'supergroup' } },
          }),
        );
      });
      await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
      const tgBaseUrl = `http://127.0.0.1:${(tgServer.address() as any).port}`;

      try {
        const stack = buildStack(fx, {
          githubResolverConnection: async () =>
            ghDown
              ? {
                  status: 'unavailable' as const,
                  teamRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
                  memberRepos: [],
                }
              : {
                  status: 'connected' as const,
                  connection: {
                    credentialId: fx.ghCred.id,
                    githubUserId: '9001',
                    login: 'octo-e32',
                    repos: ['acme/ati'],
                  },
                  memberRepos: [{ repoId: '101', fullName: 'acme/ati', name: 'ati' }],
                },
          deliverImpl: async (input) => {
            deliverCalls += 1;
            ghDown = true;
            await input.assertDispatchAuthority();
            const resp = await fetch(`${tgBaseUrl}/bot123456:e32_bot_token/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: '-100999888', text: input.renderedText }),
            });
            const body = (await resp.json()) as any;
            return { externalId: String(body.result.message_id) };
          },
        });

        await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 1_000));

        expect(deliverCalls).toBe(1);
        expect(httpHits).toBe(0);

        const rowBeforeReconcile = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
        expect(rowBeforeReconcile).toMatchObject({
          status: 'needs_attention',
          dispatched_config_hash: scheduled.hash,
        });
        expect(rowBeforeReconcile?.delivery_started_at).not.toBeNull();
        expect(rowBeforeReconcile?.dispatched_config?.destination?.target?.chatId).toBe('-100999888');

        // Restore provider health, reconcile, and tick again inside the same window -> still 0 HTTP
        ghDown = false;
        await reconcileScheduleRuns(pool);
        await runDueTick(stack.runner, new Date(DUE_AT.getTime() + 60_000));

        expect(deliverCalls).toBe(1);
        expect(httpHits).toBe(0);
        const rowAfterReconcile = await readScheduledRunRow(scheduled.scheduleId, DUE_AT);
        expect(rowAfterReconcile).toMatchObject({
          status: 'needs_attention',
          dispatched_config_hash: scheduled.hash,
        });
        expect(rowAfterReconcile?.delivery_started_at).toEqual(rowBeforeReconcile?.delivery_started_at);
        expect(rowAfterReconcile?.dispatched_config?.destination?.target?.chatId).toBe('-100999888');
      } finally {
        await cancelSchedule(scheduled.scheduleId);
        await new Promise<void>((resolve) => tgServer.close(() => resolve()));
      }
    });
  },
);
