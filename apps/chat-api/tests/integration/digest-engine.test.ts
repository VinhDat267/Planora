import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Socket } from 'node:net';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptCredentials, encryptCredentials, SlackAdapter, TelegramAdapter } from '@wap/tool-adapters';
import type {
  GenericConnectionBinding,
  GenericDigestCandidate,
  GenericDigestConfigV1,
  ScheduleProposalMetadata,
  ScheduleRecurrence,
  ScheduleResponse,
  ServicePlugin,
} from '@wap/tool-schemas';
import {
  buildGenericDigestCandidate,
  digestHash,
  isGenericDigestCandidate,
  resolveGenericDigestCandidate,
  type GenericDigestBindingResolver,
} from '../../src/services/schedules/generic-digest-candidate.js';
import {
  createScheduleRuntime,
  wireServerGenericDigestRuntime,
} from '../../src/config/schedules-runtime.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { TelegramBotClient } from '../../src/services/telegram/bot-client.js';
import { TelegramUpdateRepo } from '../../src/db/repositories/telegram-update-repo.js';
import { createTelegramConnectionLookup } from '../../src/services/telegram/connection-reference.js';
import { listSlackCandidateChannels } from '../../src/services/slack/slack-candidate-channels.js';
import {
  assertGenericDigestLocalAuthorityInTx,
  verifyApprovedGenericDigestLive,
  verifyApprovedGenericDigestScheduleRecord,
  verifyGenericDigestDestinationLive,
  verifyGenericDigestSourceLive,
} from '../../src/services/schedules/generic-digest-authority.js';
import {
  claimGenericDigestDispatch,
  DIGEST_DELIVERY_UNKNOWN,
} from '../../src/services/schedules/delivery-recovery.js';
import {
  createGenericDigestRunner,
  GenericDigestLostClaimError,
  GenericDigestPreDispatchError,
  GenericDigestUncertainDeliveryError,
  runGenericDigest,
  type GenericDigestRunnerDeps,
} from '../../src/services/schedules/generic-digest-runner.js';
import { createSlackDigestDestinationCapability } from '../../src/services/schedules/slack-digest-runner.js';
import { createTelegramDigestDestinationCapability } from '../../src/services/schedules/telegram-digest-runner.js';
import { selectScheduleDigestCandidate } from '../../src/services/schedules/multi-source-digest-candidate.js';
import {
  evaluateTelegramDigestCandidate,
} from '../../src/services/schedules/telegram-digest-candidate.js';
import { ScheduleService } from '../../src/services/schedules/schedule-service.js';
import {
  reconcileScheduleRuns,
  ScheduleRunner,
  type PlanRun,
  type RunToPlan,
  type StartedScheduleRun,
} from '../../src/services/schedules/schedule-runner.js';
import { certifyScheduleFixture } from '../../src/services/slack/slack-schedule-origin.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { registerServices } from '../../src/services/plugins/register.js';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import type { ScheduleRow } from '../../src/db/repositories/schedule-repo.js';
import { createMigratedSchema } from '../helpers/gmail-test-db.js';

const APP_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const NOW = new Date('2026-12-21T01:00:00.000Z'); // 08:00 Asia/Ho_Chi_Minh
const BASE_RECURRENCE: ScheduleRecurrence = {
  type: 'weekly',
  time: '08:00',
  days: [1, 3, 5],
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Phase 5.2 T6: shared approved V1 generic digest authority', () => {
  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
  type Person = Awaited<ReturnType<Db['person']>>;

  let db: Db;
  let alice: Person;
  let bob: Person;

  let readCalls: number;
  let aiCalls: number;
  let sendCalls: number;
  let liveCheckCalls: number;

  let trelloCredId: string;
  let githubCredId: string;
  let slackCredId: string;

  interface LiveFixtureState {
    revokedPlugins: Set<string>;
    bindings: Record<string, GenericConnectionBinding>;
    paramsByPlugin: Record<string, Record<string, unknown>>;
    targetByPlugin: Record<string, Record<string, unknown>>;
    allowedRepos: Set<string>;
    allowedChannels: Set<string>;
  }

  let liveState: LiveFixtureState;
  let registry: PluginRegistry;
  let bindingResolver: GenericDigestBindingResolver;
  let aiSummarizer: (text: string) => Promise<string>;

  function makeNativePlugins(): ServicePlugin[] {
    const trello: ServicePlugin = {
      id: 'trello',
      kind: 'native',
      displayName: 'Trello',
      description: 'Trello digest source',
      ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeParams: (params) =>
          typeof params.boardId === 'string'
            ? { ...params, boardId: params.boardId.trim().toUpperCase() }
            : params,
        validateParams: (params) =>
          typeof params.boardId === 'string' && /^[A-Z0-9_-]+$/.test(params.boardId)
            ? null
            : 'Invalid boardId',
        readItems: async () => {
          readCalls += 1;
          return { items: [{ id: 'card-1', title: 'Ship T6' }] };
        },
      },
    };

    const github: ServicePlugin = {
      id: 'github',
      kind: 'native',
      displayName: 'GitHub',
      description: 'GitHub digest source',
      ui: { category: 'dev', iconKey: 'github', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeParams: (params) =>
          typeof params.repo === 'string'
            ? { ...params, repo: params.repo.trim().toLowerCase() }
            : params,
        validateParams: (params) =>
          typeof params.repo === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(params.repo)
            ? null
            : 'Invalid repo',
        readItems: async () => {
          readCalls += 1;
          return { items: [{ id: 'pr-1', title: 'PR #372' }] };
        },
      },
    };

    const slack: ServicePlugin = {
      id: 'slack',
      kind: 'native',
      displayName: 'Slack',
      description: 'Slack digest destination',
      ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeTarget: (target) =>
          typeof target.channelId === 'string'
            ? { ...target, channelId: target.channelId.trim().toUpperCase() }
            : target,
        validateTarget: (target) =>
          typeof target.channelId === 'string' && /^C[A-Z0-9]+$/.test(target.channelId)
            ? null
            : 'Invalid channelId',
        deliver: async () => {
          sendCalls += 1;
          return { externalId: '1700000000.000100' };
        },
      },
    };

    return [trello, github, slack];
  }

  async function insertServiceCredential(opts: {
    service: string;
    userId: string | null;
    workspaceId?: string | null;
    status?: string;
  }): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
       VALUES ($1, $2, $3, $4, 'fixture-encrypted', $5)`,
      [id, opts.service, opts.userId, opts.workspaceId ?? null, opts.status ?? 'active'],
    );
    return id;
  }

  async function makeOrgWorkspace(owner: Person): Promise<string> {
    const wsId = randomUUID();
    await db.pool.query(
      `INSERT INTO workspaces (id, name, invite_code, created_by)
       VALUES ($1, 'Acme Org', $2, $3)`,
      [wsId, `acme-${wsId.slice(0, 8)}`, owner.id],
    );
    await db.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, status)
       VALUES ($1, $2, 'admin', 'active')`,
      [wsId, owner.id],
    );
    return wsId;
  }

  async function makeConversation(owner: Person, workspaceId: string | null = null): Promise<string> {
    const convId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations (id, user_id, workspace_mode, workspace_id, title)
       VALUES ($1, $2, $3, $4, 'Digest engine conv')`,
      [convId, owner.id, workspaceId ? 'organization' : 'personal', workspaceId],
    );
    return convId;
  }

  function makeScheduleService(): ScheduleService {
    return new ScheduleService({
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      pluginRegistry: registry,
      genericDigestCreateEnabled: true,
      genericDigestBindingResolver: bindingResolver,
      clock: () => NOW,
    });
  }

  async function seedApprovedScheduleVia5A(options: {
    owner?: Person;
    workspaceMode?: 'personal' | 'organization';
    workspaceId?: string | null;
    includeAiSummary?: boolean;
  } = {}): Promise<{
    convId: string;
    scheduleId: string;
    schedule: ScheduleRow;
    config: GenericDigestConfigV1;
    configHash: string;
  }> {
    const owner = options.owner ?? alice;
    const workspaceMode = options.workspaceMode ?? 'personal';
    const workspaceId = options.workspaceId ?? null;
    const convId = await makeConversation(owner, workspaceId);
    const services = ['trello', 'github', 'slack'];
    const requestText = 'Tổng hợp Trello và GitHub gửi lên Slack #eng';
    const proposal: ScheduleResponse = {
      kind: 'schedule',
      action: 'create',
      name: 'Bản tin T6',
      request: requestText,
      recurrence: BASE_RECURRENCE,
      summary: 'Mỗi sáng thứ 2/4/6 gửi báo cáo Trello + GitHub lên Slack.',
    };
    const selection = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      includeAiSummary: options.includeAiSummary ?? true,
      proposal,
      services,
      uniqueServices: services,
      recurrence: BASE_RECURRENCE,
      actor: { userId: owner.id, workspaceMode, workspaceId },
      trustedScope: { workspaceMode, workspaceId },
      current: null,
      timeZone: APP_TIME_ZONE,
      now: NOW,
      legacyFallback: async () => ({ services }),
    });
    expect(isGenericDigestCandidate(selection.digestCandidate)).toBe(true);
    expect(selection.digestCandidate?.canAutoDigest).toBe(true);
    const candidate = selection.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;

    const metadata: ScheduleProposalMetadata = {
      type: 'schedule_proposal',
      proposal,
      scheduleId: null,
      baseVersion: null,
      services: selection.services,
      nextRuns: [],
      previous: null,
      digestCandidate: candidate,
      expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
      timeZone: APP_TIME_ZONE,
    };
    const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', proposal.summary, metadata);

    const svc = makeScheduleService();
    const confirmed = await svc.confirmProposal({
      userId: owner.id,
      convId,
      messageId: msg.id,
      now: NOW,
      scope: { workspaceMode, workspaceId },
      approvalMode: 'auto_digest',
      expectedConfigHash: candidate.configHash,
    });

    const row = (
      await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [confirmed.schedule.id])
    ).rows[0]!;

    // Reset counters after 5A seed
    liveCheckCalls = 0;
    readCalls = 0;
    aiCalls = 0;
    sendCalls = 0;

    return {
      convId,
      scheduleId: row.id,
      schedule: row,
      config: candidate.config,
      configHash: candidate.configHash,
    };
  }

  async function runGuardedPipeline(schedule: ScheduleRow, options: {
    expectedScheduleVersion?: number;
    expectedConfigHash?: string;
    dispatchedSnapshot?: { config: unknown; configHash: string | null };
    plugins?: PluginRegistry | Map<string, ServicePlugin>;
  } = {}) {
    const pluginsLookup =
      options.plugins instanceof PluginRegistry
        ? options.plugins.list()
        : (options.plugins ?? registry.list());

    const live = await verifyApprovedGenericDigestLive({
      db: db.pool,
      userId: schedule.user_id,
      schedule,
      plugins: pluginsLookup,
      bindingResolver,
      expectedScheduleVersion: options.expectedScheduleVersion,
      expectedConfigHash: options.expectedConfigHash,
      dispatchedSnapshot: options.dispatchedSnapshot,
    });
    if (!live.ok) return live;

    // Simulate stage execution only when authority check passes
    const sourceResults = [];
    for (const entry of live.config.sources) {
      const srcCheck = await verifyGenericDigestSourceLive({
        userId: schedule.user_id,
        workspaceMode: live.workspaceMode,
        workspaceId: live.workspaceId,
        entry,
        request: schedule.request,
        services: schedule.services,
        plugins: pluginsLookup,
        bindingResolver,
      });
      if (!srcCheck.ok) return srcCheck;
      const plugin =
        pluginsLookup instanceof Map
          ? pluginsLookup.get(entry.pluginId)
          : pluginsLookup.find((p) => p.id === entry.pluginId);
      sourceResults.push(
        await plugin!.digestSource!.readItems({
          userId: schedule.user_id,
          workspaceMode: live.workspaceMode,
          workspaceId: live.workspaceId,
          entry,
          window: {
            dueAt: new Date(),
            recurrence: schedule.recurrence,
            previousScheduledDueAt: null,
          },
          signal: new AbortController().signal,
        }),
      );
    }

    const destCheck = await verifyGenericDigestDestinationLive({
      userId: schedule.user_id,
      workspaceMode: live.workspaceMode,
      workspaceId: live.workspaceId,
      destination: live.config.destination,
      request: schedule.request,
      services: schedule.services,
      plugins: pluginsLookup,
      bindingResolver,
    });
    if (!destCheck.ok) return destCheck;

    const text = live.config.includeAiSummary ? await aiSummarizer('items') : 'items';
    const destPlugin =
      pluginsLookup instanceof Map
        ? pluginsLookup.get(live.config.destination.pluginId)
        : pluginsLookup.find((p) => p.id === live.config.destination.pluginId);
    await destPlugin!.digestDestination!.deliver({
      userId: schedule.user_id,
      workspaceMode: live.workspaceMode,
      workspaceId: live.workspaceId,
      config: live.config,
      renderedText: text,
      sourceResults,
      signal: new AbortController().signal,
      assertDispatchAuthority: async () => {},
    });
    return live;
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_engine_t6');
    // Test-only isolated schema: allow SQL-seeding invalid/unapproved fixtures (e.g., digest_approved_at IS NULL)
    // to verify fail-closed application-layer authority checks even if DB constraints were bypassed.
    await db.pool.query('ALTER TABLE schedules DROP CONSTRAINT IF EXISTS schedules_kind_digest_check');
  });

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(async () => {
    alice = await db.person('Alice T6');
    bob = await db.person('Bob T6');
    readCalls = 0;
    aiCalls = 0;
    sendCalls = 0;
    liveCheckCalls = 0;

    trelloCredId = await insertServiceCredential({ service: 'trello', userId: alice.id });
    githubCredId = await insertServiceCredential({ service: 'github', userId: alice.id });
    slackCredId = await insertServiceCredential({ service: 'slack', userId: alice.id });

    liveState = {
      revokedPlugins: new Set(),
      bindings: {
        trello: {
          pluginId: 'trello',
          bindingKey: 'native:trello',
          credentialId: trelloCredId,
          identityVersion: 1,
          scopeHash: 'scope-trello-board1',
        },
        github: {
          pluginId: 'github',
          bindingKey: 'native:github',
          credentialId: githubCredId,
          identityVersion: 1,
          scopeHash: 'scope-github-acme-api',
        },
        slack: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: slackCredId,
          identityVersion: 1,
          scopeHash: 'scope-slack-c12345',
        },
      },
      paramsByPlugin: {
        trello: { boardId: 'BOARD1', limit: 10 },
        github: { repo: 'acme/api', state: 'open' },
      },
      targetByPlugin: {
        slack: { channelId: 'C12345' },
      },
      allowedRepos: new Set(['acme/api']),
      allowedChannels: new Set(['C12345']),
    };

    registry = new PluginRegistry();
    for (const p of makeNativePlugins()) {
      registry.register(p);
    }

    aiSummarizer = async (text: string) => {
      aiCalls += 1;
      return `AI summary: ${text}`;
    };

    bindingResolver = {
      async resolveSource(ctx) {
        liveCheckCalls += 1;
        if (liveState.revokedPlugins.has(ctx.plugin.id)) {
          return { ok: false, reason: `Source '${ctx.plugin.id}' permission revoked.` };
        }
        const binding = liveState.bindings[ctx.plugin.id];
        if (!binding) return { ok: false, reason: `No binding for '${ctx.plugin.id}'.` };
        if (ctx.plugin.id === 'github') {
          const repo = String(ctx.existingEntry?.params.repo ?? liveState.paramsByPlugin.github?.repo ?? '');
          if (!liveState.allowedRepos.has(repo)) {
            return { ok: false, reason: `Repository '${repo}' is outside live allowlist.` };
          }
        }
        return { ok: true, binding, params: liveState.paramsByPlugin[ctx.plugin.id] ?? {} };
      },
      async resolveDestination(ctx) {
        liveCheckCalls += 1;
        if (liveState.revokedPlugins.has(ctx.plugin.id)) {
          return { ok: false, reason: `Destination '${ctx.plugin.id}' permission revoked.` };
        }
        const binding = liveState.bindings[ctx.plugin.id];
        if (!binding) return { ok: false, reason: `No binding for '${ctx.plugin.id}'.` };
        const channelId = String(
          ctx.existingDestination?.target.channelId ?? liveState.targetByPlugin.slack?.channelId ?? '',
        );
        if (!liveState.allowedChannels.has(channelId)) {
          return { ok: false, reason: `Channel '${channelId}' is outside live allowlist.` };
        }
        return { ok: true, binding, target: liveState.targetByPlugin[ctx.plugin.id] ?? {} };
      },
    };
  });

  it('T6-1: passes live + in-TX local authority checks for a schedule seeded through 5A propose -> confirm', async () => {
    const seeded = await seedApprovedScheduleVia5A();

    const live = await verifyApprovedGenericDigestLive({
      db: db.pool,
      userId: alice.id,
      schedule: seeded.schedule,
      plugins: registry.list(),
      bindingResolver,
      expectedScheduleVersion: seeded.schedule.version,
      expectedConfigHash: seeded.configHash,
    });
    expect(live.ok).toBe(true);
    if (!live.ok) return;
    expect(live.configHash).toBe(seeded.configHash);
    expect(live.expectedCredentialIds.has(trelloCredId.toLowerCase())).toBe(true);
    expect(live.expectedCredentialIds.has(githubCredId.toLowerCase())).toBe(true);
    expect(live.expectedCredentialIds.has(slackCredId.toLowerCase())).toBe(true);

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const local = await assertGenericDigestLocalAuthorityInTx(client, {
        userId: alice.id,
        workspaceMode: live.workspaceMode,
        workspaceId: live.workspaceId,
        config: live.config,
        expectedCredentialIds: live.expectedCredentialIds,
      });
      expect(local).toEqual({ ok: true });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('T6-2: SQL-seeded invalid fixtures (corrupted config, wrong version, mismatched hash, mutated recurrence, missing approval, old snapshot) fail closed with 0 live checks, 0 reads, 0 AI, 0 sends', async () => {
    const seeded = await seedApprovedScheduleVia5A();

    // 1. Corrupted digest_config
    await db.pool.query(
      `UPDATE schedules SET digest_config = '{"broken": true}'::jsonb WHERE id = $1`,
      [seeded.scheduleId],
    );
    let row = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [seeded.scheduleId])).rows[0]!;
    expect((await runGuardedPipeline(row)).ok).toBe(false);

    // Restore valid config
    await db.pool.query(`UPDATE schedules SET digest_config = $2::jsonb WHERE id = $1`, [
      seeded.scheduleId,
      JSON.stringify(seeded.config),
    ]);

    // 2. Wrong schedule_version
    row = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [seeded.scheduleId])).rows[0]!;
    const wrongVer = await runGuardedPipeline(row, { expectedScheduleVersion: row.version + 1 });
    expect(wrongVer.ok).toBe(false);
    if (!wrongVer.ok) expect(wrongVer.code).toBe('VERSION_MISMATCH');

    // 3. Mismatched digest_config_hash
    await db.pool.query(`UPDATE schedules SET digest_config_hash = $2 WHERE id = $1`, [
      seeded.scheduleId,
      'f'.repeat(64),
    ]);
    row = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [seeded.scheduleId])).rows[0]!;
    const badHash = await runGuardedPipeline(row);
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) expect(badHash.code).toBe('CONFIG_HASH_MISMATCH');

    // Restore hash
    await db.pool.query(`UPDATE schedules SET digest_config_hash = $2 WHERE id = $1`, [
      seeded.scheduleId,
      seeded.configHash,
    ]);

    // 4. Mutated recurrence (not matching approved hash)
    await db.pool.query(
      `UPDATE schedules SET recurrence = '{"type":"daily","time":"09:30"}'::jsonb WHERE id = $1`,
      [seeded.scheduleId],
    );
    row = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [seeded.scheduleId])).rows[0]!;
    const mutatedRec = await runGuardedPipeline(row);
    expect(mutatedRec.ok).toBe(false);
    if (!mutatedRec.ok) expect(mutatedRec.code).toBe('CONFIG_HASH_MISMATCH');

    // Restore recurrence
    await db.pool.query(`UPDATE schedules SET recurrence = $2::jsonb WHERE id = $1`, [
      seeded.scheduleId,
      JSON.stringify(BASE_RECURRENCE),
    ]);

    // 5. digest_approved_at IS NULL
    await db.pool.query(`UPDATE schedules SET digest_approved_at = NULL WHERE id = $1`, [seeded.scheduleId]);
    row = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [seeded.scheduleId])).rows[0]!;
    const noApproval = await runGuardedPipeline(row);
    expect(noApproval.ok).toBe(false);
    if (!noApproval.ok) expect(noApproval.code).toBe('APPROVAL_MISSING');

    // Restore approval
    await db.pool.query(`UPDATE schedules SET digest_approved_at = now() WHERE id = $1`, [seeded.scheduleId]);

    // 6. Mismatched old dispatched snapshot
    row = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [seeded.scheduleId])).rows[0]!;
    const staleSnapshot = {
      ...seeded.config,
      focus: 'Old focus',
    };
    const oldSnapRes = await runGuardedPipeline(row, {
      dispatchedSnapshot: {
        config: staleSnapshot,
        configHash: digestHash(staleSnapshot, BASE_RECURRENCE),
      },
    });
    expect(oldSnapRes.ok).toBe(false);
    if (!oldSnapRes.ok) expect(oldSnapRes.code).toBe('DISPATCH_SNAPSHOT_MISMATCH');

    expect(liveCheckCalls).toBe(0);
    expect(readCalls).toBe(0);
    expect(aiCalls).toBe(0);
    expect(sendCalls).toBe(0);
  });

  it('T6-3: blocks external plugin, empty sources, vanished plugin, changed identityVersion on same credentialId, and 1-of-2 revoked source with 0 reads, 0 AI, 0 sends', async () => {
    const seeded = await seedApprovedScheduleVia5A();

    // 1. External plugin injected into registry
    const extRegistry = new PluginRegistry();
    for (const p of makeNativePlugins()) {
      extRegistry.register(p.id === 'github' ? { ...p, kind: 'external' } : p);
    }
    const extRes = await runGuardedPipeline(seeded.schedule, { plugins: extRegistry });
    expect(extRes.ok).toBe(false);

    // 2. Empty sources via SQL
    const emptyCfg = { ...seeded.config, sources: [] };
    const emptyRecord = verifyApprovedGenericDigestScheduleRecord({
      schedule: { ...seeded.schedule, digest_config: emptyCfg },
      plugins: registry.list(),
    });
    expect(emptyRecord.ok).toBe(false);

    // 3. Vanished plugin (github unregistered)
    const partialRegistry = new PluginRegistry();
    for (const p of makeNativePlugins().filter((p) => p.id !== 'github')) {
      partialRegistry.register(p);
    }
    const vanishedRes = await runGuardedPipeline(seeded.schedule, { plugins: partialRegistry });
    expect(vanishedRes.ok).toBe(false);

    // 4. Changed identityVersion on SAME credentialId
    liveState.bindings.trello = {
      ...liveState.bindings.trello!,
      identityVersion: 2,
    };
    const idChangedRes = await runGuardedPipeline(seeded.schedule);
    expect(idChangedRes.ok).toBe(false);
    // Restore identityVersion
    liveState.bindings.trello = { ...liveState.bindings.trello!, identityVersion: 1 };

    // 5. 1-of-2 revoked source permission (github revoked, trello still valid)
    liveState.revokedPlugins.add('github');
    const oneOfTwoRes = await runGuardedPipeline(seeded.schedule);
    expect(oneOfTwoRes.ok).toBe(false);
    liveState.revokedPlugins.delete('github');

    // 6. Narrowed destination allowlist (never substitutes same-name channel)
    liveState.allowedChannels.clear();
    const destRevokedRes = await runGuardedPipeline(seeded.schedule);
    expect(destRevokedRes.ok).toBe(false);
    liveState.allowedChannels.add('C12345');

    // 7. Aborted AbortSignal short-circuits live checks cleanly with 0 provider calls
    const abortedController = new AbortController();
    abortedController.abort();
    const callsBeforeAbort = liveCheckCalls;
    const abortedLive = await verifyApprovedGenericDigestLive({
      db: db.pool,
      userId: alice.id,
      schedule: seeded.schedule,
      plugins: registry.list(),
      bindingResolver,
      signal: abortedController.signal,
    });
    expect(abortedLive.ok).toBe(false);
    if (!abortedLive.ok) expect(abortedLive.code).toBe('ABORTED');
    const abortedSource = await verifyGenericDigestSourceLive({
      userId: alice.id,
      workspaceMode: 'personal',
      workspaceId: null,
      entry: seeded.config.sources[0]!,
      request: seeded.schedule.request,
      services: seeded.schedule.services,
      plugins: registry.list(),
      bindingResolver,
      signal: abortedController.signal,
    });
    expect(abortedSource.ok).toBe(false);
    if (!abortedSource.ok) expect(abortedSource.code).toBe('ABORTED');
    const abortedDest = await verifyGenericDigestDestinationLive({
      userId: alice.id,
      workspaceMode: 'personal',
      workspaceId: null,
      destination: seeded.config.destination,
      request: seeded.schedule.request,
      services: seeded.schedule.services,
      plugins: registry.list(),
      bindingResolver,
      signal: abortedController.signal,
    });
    expect(abortedDest.ok).toBe(false);
    if (!abortedDest.ok) expect(abortedDest.code).toBe('ABORTED');
    expect(liveCheckCalls).toBe(callsBeforeAbort);

    // 8. Mismatched plugin.id in lookup Map returns PLUGIN_UNAVAILABLE
    const mismatchedMap = new Map<string, ServicePlugin>();
    for (const p of makeNativePlugins()) {
      mismatchedMap.set(p.id, p.id === 'trello' ? { ...p, id: 'wrong_id' } : p);
    }
    const mismatchSource = await verifyGenericDigestSourceLive({
      userId: alice.id,
      workspaceMode: 'personal',
      workspaceId: null,
      entry: seeded.config.sources[0]!,
      request: seeded.schedule.request,
      services: seeded.schedule.services,
      plugins: mismatchedMap,
      bindingResolver,
    });
    expect(mismatchSource.ok).toBe(false);
    if (!mismatchSource.ok) expect(mismatchSource.code).toBe('PLUGIN_UNAVAILABLE');

    expect(readCalls).toBe(0);
    expect(aiCalls).toBe(0);
    expect(sendCalls).toBe(0);
  });

  it('T6-4: rejects cross-service credential spoofing and (NULL, NULL) credential rows in assertGenericDigestLocalAuthorityInTx', async () => {
    const wsId = await makeOrgWorkspace(alice);
    const seeded = await seedApprovedScheduleVia5A({
      owner: alice,
      workspaceMode: 'organization',
      workspaceId: wsId,
    });

    // Mutate trello credential to wrong service ('notion')
    await db.pool.query(`UPDATE service_credentials SET service = 'notion' WHERE id = $1`, [trelloCredId]);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await assertGenericDigestLocalAuthorityInTx(client, {
        userId: alice.id,
        workspaceMode: 'organization',
        workspaceId: wsId,
        config: seeded.config,
        expectedCredentialIds: new Set([trelloCredId, githubCredId, slackCredId]),
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('CREDENTIAL_SERVICE_MISMATCH');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // Restore trello service, set slack row to legacy (user_id = NULL, workspace_id = NULL) -> must be rejected!
    await db.pool.query(`UPDATE service_credentials SET service = 'trello' WHERE id = $1`, [trelloCredId]);
    await db.pool.query(
      `UPDATE service_credentials SET user_id = NULL, workspace_id = NULL WHERE id = $1`,
      [slackCredId],
    );
    const client2 = await db.pool.connect();
    try {
      await client2.query('BEGIN');
      const res = await assertGenericDigestLocalAuthorityInTx(client2, {
        userId: alice.id,
        workspaceMode: 'organization',
        workspaceId: wsId,
        config: seeded.config,
        expectedCredentialIds: new Set([trelloCredId, githubCredId, slackCredId]),
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('CREDENTIAL_SCOPE_MISMATCH');
      await client2.query('ROLLBACK');
    } finally {
      client2.release();
    }

    // Restore slack owner; reassign trello to bob -> alice's schedule must reject bob's credential
    await db.pool.query(`UPDATE service_credentials SET user_id = $2 WHERE id = $1`, [slackCredId, alice.id]);
    await db.pool.query(`UPDATE service_credentials SET user_id = $2 WHERE id = $1`, [trelloCredId, bob.id]);
    const client3 = await db.pool.connect();
    try {
      await client3.query('BEGIN');
      const res = await assertGenericDigestLocalAuthorityInTx(client3, {
        userId: alice.id,
        workspaceMode: 'organization',
        workspaceId: wsId,
        config: seeded.config,
        expectedCredentialIds: new Set([trelloCredId, githubCredId, slackCredId]),
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('CREDENTIAL_SCOPE_MISMATCH');
      await client3.query('ROLLBACK');
    } finally {
      client3.release();
    }
  });

  it('T6-5: narrowed allowlist / revoked credential while waiting behind claim lock fails closed with 0 reads, 0 AI, 0 sends', async () => {
    const seeded = await seedApprovedScheduleVia5A();

    // Live check succeeds BEFORE claim lock
    const live = await verifyApprovedGenericDigestLive({
      db: db.pool,
      userId: alice.id,
      schedule: seeded.schedule,
      plugins: registry.list(),
      bindingResolver,
      expectedScheduleVersion: seeded.schedule.version,
      expectedConfigHash: seeded.configHash,
    });
    expect(live.ok).toBe(true);
    if (!live.ok) return;

    // Seed a planning run
    const runId = randomUUID();
    await db.pool.query(
      `INSERT INTO schedule_runs (id, schedule_id, schedule_version, trigger, due_at, status)
       VALUES ($1, $2, $3, 'scheduled', $4, 'planning')`,
      [runId, seeded.scheduleId, seeded.schedule.version, NOW],
    );

    // Hold conversations FOR UPDATE + service_credentials FOR UPDATE in a concurrent blocker TX
    const blocker = await db.pool.connect();
    const lockAcquired = deferred();
    let allowlistNarrowed = false;
    try {
      const blockerPid = (
        await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0]!.pid;
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [seeded.convId]);
      await blocker.query('SELECT id FROM service_credentials WHERE id = $1 FOR UPDATE', [githubCredId]);
      lockAcquired.resolve();

      // Start claimGenericDigestDispatch — it will block on conversations FOR UPDATE
      const claimPromise = claimGenericDigestDispatch({
        pool: db.pool,
        runId,
        expectedScheduleId: seeded.scheduleId,
        expectedScheduleVersion: seeded.schedule.version,
        expectedConfigHash: seeded.configHash,
        plugins: registry.list(),
        expectedCredentialIds: live.expectedCredentialIds,
        verifyLocalInTx: async () => {
          if (allowlistNarrowed) {
            return { ok: false, reason: 'Allowlist narrowed before claim commit.' };
          }
          return { ok: true };
        },
        now: NOW,
      });

      await lockAcquired.promise;

      // Deterministically wait until PostgreSQL confirms the claim backend is blocked on blockerPid
      const deadline = Date.now() + 3_000;
      let blocked = false;
      while (Date.now() < deadline) {
        const waitRes = await db.pool.query<{ pid: number }>(
          `SELECT pid
             FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> $1
              AND $1 = ANY(pg_blocking_pids(pid))`,
          [blockerPid],
        );
        if ((waitRes.rowCount ?? 0) > 0) {
          blocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(blocked).toBe(true);

      // While claim is waiting behind the lock, revoke credential status and narrow allowlist
      await blocker.query(
        `UPDATE service_credentials SET status = 'reconnect_required' WHERE id = $1`,
        [githubCredId],
      );
      allowlistNarrowed = true;
      await blocker.query('COMMIT');

      const claimRes = await claimPromise;
      expect(claimRes.status).toBe('authority_revoked');

      const runRow = (
        await db.pool.query<{ status: string; delivery_started_at: string | null }>(
          `SELECT status, delivery_started_at::text FROM schedule_runs WHERE id = $1`,
          [runId],
        )
      ).rows[0]!;
      expect(runRow.status).toBe('planning');
      expect(runRow.delivery_started_at).toBeNull();
      expect(readCalls).toBe(0);
      expect(aiCalls).toBe(0);
      expect(sendCalls).toBe(0);
    } finally {
      blocker.release();
    }
  });
});

describe('Phase 5.2 T7: generic-digest-runner multi-source read, render, AI, and delivery', () => {
  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
  type Person = Awaited<ReturnType<Db['person']>>;

  let db: Db;
  let alice: Person;

  let trelloCredId: string;
  let githubCredId: string;
  let slackCredId: string;

  let readOrder: string[];
  let trelloReadCalls: number;
  let githubReadCalls: number;
  let aiCalls: number;
  let deliverCalls: number;
  let lastAiInput: { renderedText: string; focus?: string } | null;
  let lastDeliverInput: { renderedText: string; sourceResultsCount: number } | null;

  let trelloReadImpl: () => Promise<{ items: Array<Record<string, unknown>>; truncated?: boolean; summaryText?: string }>;
  let githubReadImpl: () => Promise<{ items: Array<Record<string, unknown>>; truncated?: boolean; summaryText?: string }>;
  let deliverImpl: (ctx: { renderedText: string; signal: AbortSignal }) => Promise<{ externalId: string; permalink?: string }>;

  let registry: PluginRegistry;
  let bindingResolver: GenericDigestBindingResolver;

  async function insertServiceCredential(opts: {
    service: string;
    userId: string | null;
    workspaceId?: string | null;
    status?: string;
  }): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
       VALUES ($1, $2, $3, $4, 'fixture-encrypted', $5)`,
      [id, opts.service, opts.userId, opts.workspaceId ?? null, opts.status ?? 'active'],
    );
    return id;
  }

  async function makeOrgWorkspace(owner: Person): Promise<string> {
    const wsId = randomUUID();
    await db.pool.query(
      `INSERT INTO workspaces (id, name, invite_code, created_by)
       VALUES ($1, 'Acme Org T7', $2, $3)`,
      [wsId, `acme-t7-${wsId.slice(0, 8)}`, owner.id],
    );
    await db.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, status)
       VALUES ($1, $2, 'admin', 'active')`,
      [wsId, owner.id],
    );
    return wsId;
  }

  async function makeConversation(owner: Person, workspaceId: string | null = null): Promise<string> {
    const convId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations (id, user_id, workspace_mode, workspace_id, title)
       VALUES ($1, $2, $3, $4, 'Digest T7 conv')`,
      [convId, owner.id, workspaceId ? 'organization' : 'personal', workspaceId],
    );
    return convId;
  }

  async function seedApprovedRun(options: {
    workspaceMode?: 'personal' | 'organization';
    workspaceId?: string | null;
    includeAiSummary?: boolean;
    focus?: string;
    withRunConv?: boolean;
  } = {}) {
    const workspaceMode = options.workspaceMode ?? 'personal';
    const workspaceId = options.workspaceId ?? null;
    const convId = await makeConversation(alice, workspaceId);
    const services = ['trello', 'github', 'slack'];
    const proposal: ScheduleResponse = {
      kind: 'schedule',
      action: 'create',
      name: 'Bản tin tuần T7',
      request: 'Tổng hợp Trello và GitHub gửi lên Slack #eng',
      recurrence: BASE_RECURRENCE,
      summary: 'Mỗi sáng thứ 2/4/6 gửi báo cáo Trello + GitHub lên Slack.',
    };

    const selection = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      includeAiSummary: options.includeAiSummary ?? false,
      focus: options.focus,
      proposal,
      services,
      uniqueServices: services,
      recurrence: BASE_RECURRENCE,
      actor: { userId: alice.id, workspaceMode, workspaceId },
      trustedScope: { workspaceMode, workspaceId },
      current: null,
      timeZone: APP_TIME_ZONE,
      now: NOW,
      legacyFallback: async () => ({ services }),
    });
    expect(isGenericDigestCandidate(selection.digestCandidate)).toBe(true);
    expect(selection.digestCandidate?.canAutoDigest).toBe(true);
    const candidate = selection.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;

    const metadata: ScheduleProposalMetadata = {
      type: 'schedule_proposal',
      proposal,
      scheduleId: null,
      baseVersion: null,
      services: selection.services,
      nextRuns: [],
      previous: null,
      digestCandidate: candidate,
      expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
      timeZone: APP_TIME_ZONE,
    };
    const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', proposal.summary, metadata);

    const svc = new ScheduleService({
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      pluginRegistry: registry,
      genericDigestCreateEnabled: true,
      genericDigestBindingResolver: bindingResolver,
      clock: () => NOW,
    });
    const confirmed = await svc.confirmProposal({
      userId: alice.id,
      convId,
      messageId: msg.id,
      now: NOW,
      scope: { workspaceMode, workspaceId },
      approvalMode: 'auto_digest',
      expectedConfigHash: candidate.configHash,
    });

    const runConvId = options.withRunConv ? await makeConversation(alice, workspaceId) : null;
    const runId = randomUUID();
    await db.pool.query(
      `INSERT INTO schedule_runs (id, schedule_id, schedule_version, conv_id, trigger, due_at, status)
       VALUES ($1, $2, $3, $4, 'scheduled', $5, 'planning')`,
      [runId, confirmed.schedule.id, confirmed.schedule.version, runConvId, NOW],
    );

    return {
      convId,
      runConvId,
      scheduleId: confirmed.schedule.id,
      runId,
      config: candidate.config,
      configHash: candidate.configHash,
    };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_engine_t7');
  });

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(async () => {
    alice = await db.person('Alice T7');
    trelloCredId = await insertServiceCredential({ service: 'trello', userId: alice.id });
    githubCredId = await insertServiceCredential({ service: 'github', userId: alice.id });
    slackCredId = await insertServiceCredential({ service: 'slack', userId: alice.id });

    readOrder = [];
    trelloReadCalls = 0;
    githubReadCalls = 0;
    aiCalls = 0;
    deliverCalls = 0;
    lastAiInput = null;
    lastDeliverInput = null;

    trelloReadImpl = async () => ({
      items: [
        { id: 'card-1', title: 'Hoàn thiện T7 runner' },
        { id: 'card-2', title: 'Kiểm tra khóa PG16' },
      ],
    });
    githubReadImpl = async () => ({
      items: [{ id: 'pr-1', title: 'PR #372: Digest runtime' }],
    });
    deliverImpl = async () => ({
      externalId: '1700000000.000777',
      permalink: 'https://slack.example.com/archives/C12345/p1700000000000777',
    });

    registry = new PluginRegistry();
    registry.register({
      id: 'trello',
      kind: 'native',
      displayName: 'Trello',
      description: 'Trello digest source',
      ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeParams: (params) =>
          typeof params.boardId === 'string'
            ? { ...params, boardId: params.boardId.trim().toUpperCase() }
            : params,
        validateParams: (params) =>
          typeof params.boardId === 'string' && /^[A-Z0-9_-]+$/.test(params.boardId)
            ? null
            : 'Invalid boardId',
        readItems: async () => {
          trelloReadCalls += 1;
          readOrder.push('trello');
          return trelloReadImpl();
        },
      },
    });
    registry.register({
      id: 'github',
      kind: 'native',
      displayName: 'GitHub',
      description: 'GitHub digest source',
      ui: { category: 'dev', iconKey: 'github', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeParams: (params) =>
          typeof params.repo === 'string'
            ? { ...params, repo: params.repo.trim().toLowerCase() }
            : params,
        validateParams: (params) =>
          typeof params.repo === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(params.repo)
            ? null
            : 'Invalid repo',
        readItems: async () => {
          githubReadCalls += 1;
          readOrder.push('github');
          return githubReadImpl();
        },
      },
    });
    registry.register({
      id: 'slack',
      kind: 'native',
      displayName: 'Slack',
      description: 'Slack digest destination',
      ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeTarget: (target) =>
          typeof target.channelId === 'string'
            ? { ...target, channelId: target.channelId.trim().toUpperCase() }
            : target,
        validateTarget: (target) =>
          typeof target.channelId === 'string' && /^C[A-Z0-9]+$/.test(target.channelId)
            ? null
            : 'Invalid channelId',
        deliver: async (ctx) => {
          deliverCalls += 1;
          lastDeliverInput = {
            renderedText: ctx.renderedText,
            sourceResultsCount: ctx.sourceResults.length,
          };
          return deliverImpl({ renderedText: ctx.renderedText, signal: ctx.signal });
        },
      },
    });

    bindingResolver = {
      async resolveSource(ctx) {
        if (ctx.plugin.id === 'trello') {
          return {
            ok: true,
            binding: {
              pluginId: 'trello',
              bindingKey: 'native:trello',
              credentialId: trelloCredId,
              identityVersion: 1,
              scopeHash: 'scope-trello-board1',
            },
            params: { boardId: 'BOARD1', limit: 10 },
          };
        }
        if (ctx.plugin.id === 'github') {
          return {
            ok: true,
            binding: {
              pluginId: 'github',
              bindingKey: 'native:github',
              credentialId: githubCredId,
              identityVersion: 1,
              scopeHash: 'scope-github-acme-api',
            },
            params: { repo: 'acme/api', state: 'open' },
          };
        }
        return { ok: false, reason: `Unsupported source ${ctx.plugin.id}` };
      },
      async resolveDestination(ctx) {
        if (ctx.plugin.id === 'slack') {
          return {
            ok: true,
            binding: {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: slackCredId,
              identityVersion: 1,
              scopeHash: 'scope-slack-c12345',
            },
            target: { channelId: 'C12345' },
          };
        }
        return { ok: false, reason: `Unsupported destination ${ctx.plugin.id}` };
      },
    };
  });

  it('T7-1: happy path (includeAiSummary: false) performs 2 reads in exact config.sources order, 0 AI calls, 1 delivery, and persists digest_sent receipt', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: false });
    const runner = createGenericDigestRunner({
      pool: db.pool,
      pluginRegistry: registry,
      bindingResolver,
      summarizeWithAi: async (input) => {
        aiCalls += 1;
        lastAiInput = { renderedText: input.renderedText, focus: input.focus };
        return 'Should not be called';
      },
      now: NOW,
    });

    const receipt = await runner.runGenericDigest(fx.runId, new AbortController().signal);
    expect(receipt).toEqual({
      externalId: '1700000000.000777',
      permalink: 'https://slack.example.com/archives/C12345/p1700000000000777',
    });
    expect(readOrder).toEqual(['trello', 'github']);
    expect(trelloReadCalls).toBe(1);
    expect(githubReadCalls).toBe(1);
    expect(aiCalls).toBe(0);
    expect(deliverCalls).toBe(1);
    expect(lastDeliverInput?.sourceResultsCount).toBe(2);
    expect(lastDeliverInput?.renderedText).toContain('Trello');
    expect(lastDeliverInput?.renderedText).toContain('GitHub');
    expect(lastDeliverInput!.renderedText.indexOf('Trello')).toBeLessThan(
      lastDeliverInput!.renderedText.indexOf('GitHub'),
    );

    const saved = (
      await db.pool.query<{ status: string; delivery: { externalId: string; permalink?: string } | null }>(
        'SELECT status, delivery FROM schedule_runs WHERE id = $1',
        [fx.runId],
      )
    ).rows[0]!;
    expect(saved.status).toBe('digest_sent');
    expect(saved.delivery?.externalId).toBe('1700000000.000777');
    expect(saved.delivery?.permalink).toBe('https://slack.example.com/archives/C12345/p1700000000000777');
  });

  it('T7-2: happy path (includeAiSummary: true) performs 2 reads, 1 AI call with focus + report, and 1 delivery containing AI summary + both sources', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: true, focus: 'Ưu tiên việc quá hạn' });

    const receipt = await runGenericDigest(fx.runId, new AbortController().signal, {
      pool: db.pool,
      pluginRegistry: registry,
      bindingResolver,
      isAiSummaryAllowed: () => true,
      summarizeWithAi: async (input) => {
        aiCalls += 1;
        lastAiInput = { renderedText: input.renderedText, focus: input.focus };
        return 'Điểm nhấn: T7 runner và PR #372 đang tiến triển tốt.';
      },
      now: NOW,
    });

    expect(receipt.externalId).toBe('1700000000.000777');
    expect(readOrder).toEqual(['trello', 'github']);
    expect(aiCalls).toBe(1);
    expect(deliverCalls).toBe(1);
    expect(lastAiInput?.focus).toBe('Ưu tiên việc quá hạn');
    expect(lastAiInput?.renderedText).toContain('Hoàn thiện T7 runner');
    expect(lastAiInput?.renderedText).toContain('PR #372: Digest runtime');
    expect(lastDeliverInput?.renderedText).toContain('Điểm nhấn: T7 runner và PR #372 đang tiến triển tốt.');
    expect(lastDeliverInput?.renderedText).toContain('Trello');
    expect(lastDeliverInput?.renderedText).toContain('GitHub');

    const saved = (
      await db.pool.query<{ status: string; delivery: { externalId: string } | null }>(
        'SELECT status, delivery FROM schedule_runs WHERE id = $1',
        [fx.runId],
      )
    ).rows[0]!;
    expect(saved.status).toBe('digest_sent');
    expect(saved.delivery?.externalId).toBe('1700000000.000777');
  });

  it('T7-3: renders empty source and truncated source explicitly without misleading exact totals', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: false });
    trelloReadImpl = async () => ({ items: [] });
    githubReadImpl = async () => ({
      items: [{ id: 'pr-9', title: 'PR #999: Partial batch' }],
      truncated: true,
    });

    await runGenericDigest(fx.runId, new AbortController().signal, {
      pool: db.pool,
      pluginRegistry: registry,
      bindingResolver,
      now: NOW,
    });

    expect(deliverCalls).toBe(1);
    const text = lastDeliverInput!.renderedText;
    expect(text).toContain('Trello');
    expect(text).toMatch(/Không có dữ liệu|Không có mục/i);
    expect(text).toContain('GitHub');
    expect(text).toContain('PR #999: Partial batch');
    expect(text).toMatch(/giới hạn|chưa đầy đủ|truncated/i);
    expect(text).not.toMatch(/GitHub\s*\(1\)/);
  });

  it('T7-4: source #2 read failure fails the whole run (digest_failed), leaves delivery_started_at null, 0 AI, 0 deliveries', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: true });
    githubReadImpl = async () => {
      throw new Error('GitHub API 503');
    };

    let caught: unknown;
    try {
      await runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async () => {
          aiCalls += 1;
          return 'summary';
        },
        now: NOW,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GenericDigestPreDispatchError);
    expect((caught as GenericDigestPreDispatchError).terminalStatus).toBe('digest_failed');
    expect(trelloReadCalls).toBe(1);
    expect(githubReadCalls).toBe(1);
    expect(aiCalls).toBe(0);
    expect(deliverCalls).toBe(0);

    const saved = (
      await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
        'SELECT status, delivery_started_at::text, delivery FROM schedule_runs WHERE id = $1',
        [fx.runId],
      )
    ).rows[0]!;
    expect(saved.status).toBe('digest_failed');
    expect(saved.delivery_started_at).toBeNull();
    expect(saved.delivery).toBeNull();
  });

  it('T7-5: AI policy denied when includeAiSummary is true stops with blocked, 0 AI calls, 0 deliveries (never downgrades silently)', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: true });

    let caught: unknown;
    try {
      await runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        isAiSummaryAllowed: () => false,
        summarizeWithAi: async () => {
          aiCalls += 1;
          return 'should not run';
        },
        now: NOW,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GenericDigestPreDispatchError);
    expect((caught as GenericDigestPreDispatchError).terminalStatus).toBe('blocked');
    expect(aiCalls).toBe(0);
    expect(deliverCalls).toBe(0);

    const saved = (
      await db.pool.query<{ status: string; delivery_started_at: string | null }>(
        'SELECT status, delivery_started_at::text FROM schedule_runs WHERE id = $1',
        [fx.runId],
      )
    ).rows[0]!;
    expect(saved.status).toBe('blocked');
    expect(saved.delivery_started_at).toBeNull();
  });

  it('T7-6: org membership revocation behind barriers after source #1, after reads (before AI), and after AI (before claim) stops immediately with exact call counts', async () => {
    // (a) Revoked AFTER source #1 finishes -> 0 calls to source #2, 0 AI, 0 deliveries
    {
      const wsId = await makeOrgWorkspace(alice);
      const fx = await seedApprovedRun({
        workspaceMode: 'organization',
        workspaceId: wsId,
        includeAiSummary: true,
      });

      const afterSrc1 = deferred();
      const continueAfterSrc1 = deferred();
      trelloReadImpl = async () => {
        afterSrc1.resolve();
        await continueAfterSrc1.promise;
        return { items: [{ id: 'card-a', title: 'Card A' }] };
      };

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async () => {
          aiCalls += 1;
          return 'ai';
        },
        now: NOW,
      });

      await afterSrc1.promise;
      await db.pool.query(
        `UPDATE workspace_members SET status = 'disabled' WHERE workspace_id = $1 AND user_id = $2`,
        [wsId, alice.id],
      );
      continueAfterSrc1.resolve();

      await expect(runPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'blocked',
      );
      expect(trelloReadCalls).toBe(1);
      expect(githubReadCalls).toBe(0);
      expect(aiCalls).toBe(0);
      expect(deliverCalls).toBe(0);

      const saved = (
        await db.pool.query<{ status: string; delivery_started_at: string | null }>(
          'SELECT status, delivery_started_at::text FROM schedule_runs WHERE id = $1',
          [fx.runId],
        )
      ).rows[0]!;
      expect(saved.status).toBe('blocked');
      expect(saved.delivery_started_at).toBeNull();
    }

    // Reset counters for (b)
    trelloReadCalls = 0;
    githubReadCalls = 0;
    aiCalls = 0;
    deliverCalls = 0;
    trelloReadImpl = async () => ({ items: [{ id: 'card-b', title: 'Card B' }] });

    // (b) Revoked AFTER both sources finish (before AI) -> 0 AI calls, 0 deliveries
    {
      const wsId = await makeOrgWorkspace(alice);
      const fx = await seedApprovedRun({
        workspaceMode: 'organization',
        workspaceId: wsId,
        includeAiSummary: true,
      });

      const afterSrc2 = deferred();
      const continueAfterSrc2 = deferred();
      githubReadImpl = async () => {
        afterSrc2.resolve();
        await continueAfterSrc2.promise;
        return { items: [{ id: 'pr-b', title: 'PR B' }] };
      };

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async () => {
          aiCalls += 1;
          return 'ai';
        },
        now: NOW,
      });

      await afterSrc2.promise;
      await db.pool.query(
        `UPDATE workspace_members SET status = 'disabled' WHERE workspace_id = $1 AND user_id = $2`,
        [wsId, alice.id],
      );
      continueAfterSrc2.resolve();

      await expect(runPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'blocked',
      );
      expect(trelloReadCalls).toBe(1);
      expect(githubReadCalls).toBe(1);
      expect(aiCalls).toBe(0);
      expect(deliverCalls).toBe(0);
    }

    // Reset counters for (c)
    trelloReadCalls = 0;
    githubReadCalls = 0;
    aiCalls = 0;
    deliverCalls = 0;
    githubReadImpl = async () => ({ items: [{ id: 'pr-c', title: 'PR C' }] });

    // (c) Revoked AFTER AI finishes (before claim/deliver) -> 0 deliveries, delivery_started_at = null
    {
      const wsId = await makeOrgWorkspace(alice);
      const fx = await seedApprovedRun({
        workspaceMode: 'organization',
        workspaceId: wsId,
        includeAiSummary: true,
      });

      const inAi = deferred();
      const continueAi = deferred();

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async () => {
          aiCalls += 1;
          inAi.resolve();
          await continueAi.promise;
          return 'AI summary complete';
        },
        now: NOW,
      });

      await inAi.promise;
      await db.pool.query(
        `UPDATE workspace_members SET status = 'disabled' WHERE workspace_id = $1 AND user_id = $2`,
        [wsId, alice.id],
      );
      continueAi.resolve();

      await expect(runPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'blocked',
      );
      expect(trelloReadCalls).toBe(1);
      expect(githubReadCalls).toBe(1);
      expect(aiCalls).toBe(1);
      expect(deliverCalls).toBe(0);

      const saved = (
        await db.pool.query<{ status: string; delivery_started_at: string | null }>(
          'SELECT status, delivery_started_at::text FROM schedule_runs WHERE id = $1',
          [fx.runId],
        )
      ).rows[0]!;
      expect(saved.status).toBe('blocked');
      expect(saved.delivery_started_at).toBeNull();
    }
  });

  it('T7-7: AbortSignal aborting mid-read (before claim) transitions to interrupted with NULL delivery_started_at and 0 deliveries', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: false });
    const controller = new AbortController();
    const inSrc1 = deferred();
    const continueSrc1 = deferred();

    trelloReadImpl = async () => {
      inSrc1.resolve();
      await continueSrc1.promise;
      return { items: [{ id: 'card-1', title: 'Card' }] };
    };

    const runPromise = runGenericDigest(fx.runId, controller.signal, {
      pool: db.pool,
      pluginRegistry: registry,
      bindingResolver,
      now: NOW,
    });

    await inSrc1.promise;
    controller.abort();
    continueSrc1.resolve();

    await expect(runPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'interrupted',
    );
    expect(trelloReadCalls).toBe(1);
    expect(githubReadCalls).toBe(0);
    expect(deliverCalls).toBe(0);

    const saved = (
      await db.pool.query<{ status: string; delivery_started_at: string | null }>(
        'SELECT status, delivery_started_at::text FROM schedule_runs WHERE id = $1',
        [fx.runId],
      )
    ).rows[0]!;
    expect(saved.status).toBe('interrupted');
    expect(saved.delivery_started_at).toBeNull();
  });

  it('T7-8: AbortSignal aborting AFTER claim (while deliver hangs) transitions to needs_attention, preserves marker, emits 1 planning_error, and does 0 retries', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: false, withRunConv: true });
    const controller = new AbortController();
    const inDeliver = deferred();

    deliverImpl = async ({ signal }) => {
      inDeliver.resolve();
      await new Promise<void>((_, reject) => {
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
      return { externalId: 'never' };
    };

    const runPromise = runGenericDigest(fx.runId, controller.signal, {
      pool: db.pool,
      pluginRegistry: registry,
      bindingResolver,
      now: NOW,
    });

    await inDeliver.promise;
    controller.abort();

    let caught: unknown;
    try {
      await runPromise;
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GenericDigestUncertainDeliveryError);
    expect((caught as GenericDigestUncertainDeliveryError).reasonCode).toBe('aborted_after_dispatch');
    expect(deliverCalls).toBe(1);

    const saved = (
      await db.pool.query<{
        status: string;
        delivery_started_at: string | null;
        delivery: unknown;
        error: string | null;
      }>('SELECT status, delivery_started_at::text, delivery, error FROM schedule_runs WHERE id = $1', [fx.runId])
    ).rows[0]!;
    expect(saved.status).toBe('needs_attention');
    expect(saved.delivery_started_at).not.toBeNull();
    expect(saved.delivery).toBeNull();
    expect(saved.error).toContain(DIGEST_DELIVERY_UNKNOWN);

    const msgs = await db.pool.query<{ id: string }>(
      `SELECT id FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`,
      [fx.runConvId],
    );
    expect(msgs.rowCount).toBe(1);

    // Re-running the same runId must fail fast with GenericDigestLostClaimError (0 reads, 0 deliveries)
    trelloReadCalls = 0;
    githubReadCalls = 0;
    deliverCalls = 0;
    await expect(
      runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        now: NOW,
      }),
    ).rejects.toBeInstanceOf(GenericDigestLostClaimError);
    expect(trelloReadCalls).toBe(0);
    expect(githubReadCalls).toBe(0);
    expect(deliverCalls).toBe(0);
  });

  it('T7-9: holds zero open PostgreSQL TX during readItems, summarizeWithAi, and deliver (concurrent locks/pause succeed immediately)', async () => {
    // (a) Concurrent pause during readItems succeeds immediately and blocks subsequent claim
    {
      const fx = await seedApprovedRun({ includeAiSummary: false });
      const inRead = deferred();
      const continueRead = deferred();
      trelloReadImpl = async () => {
        inRead.resolve();
        await continueRead.promise;
        return { items: [{ id: 'c1', title: 'Card 1' }] };
      };

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        now: NOW,
      });

      await inRead.promise;
      // If readItems held a TX locking schedules, this UPDATE would block/hang
      const pauseRes = await db.pool.query(
        `UPDATE schedules SET status = 'paused', next_run_at = NULL, updated_at = now() WHERE id = $1 RETURNING status`,
        [fx.scheduleId],
      );
      expect(pauseRes.rows[0]?.status).toBe('paused');
      continueRead.resolve();

      await expect(runPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'discarded',
      );
      expect(deliverCalls).toBe(0);
    }

    // (b) Concurrent NOWAIT lock on schedule during summarizeWithAi succeeds immediately (zero open TX during AI)
    {
      deliverCalls = 0;
      trelloReadImpl = async () => ({ items: [{ id: 'c-ai', title: 'Card AI' }] });
      const fx = await seedApprovedRun({ includeAiSummary: true });
      const inAi = deferred();
      const continueAi = deferred();

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async () => {
          aiCalls += 1;
          inAi.resolve();
          await continueAi.promise;
          return 'AI summary with zero TX held';
        },
        now: NOW,
      });

      await inAi.promise;
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const lockRes = await client.query<{ id: string }>(
          'SELECT id FROM schedules WHERE id = $1 FOR UPDATE NOWAIT',
          [fx.scheduleId],
        );
        expect(lockRes.rowCount).toBe(1);
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
      continueAi.resolve();

      const receipt = await runPromise;
      expect(receipt.externalId).toBe('1700000000.000777');
      expect(deliverCalls).toBe(1);
    }

    // (c) Concurrent pause during deliver (after claim committed) succeeds immediately and run still finalizes digest_sent
    {
      deliverCalls = 0;
      trelloReadImpl = async () => ({ items: [{ id: 'c2', title: 'Card 2' }] });
      const fx = await seedApprovedRun({ includeAiSummary: false });
      const inDeliver = deferred();
      const continueDeliver = deferred();
      deliverImpl = async () => {
        inDeliver.resolve();
        await continueDeliver.promise;
        return { externalId: '1700000000.000888' };
      };

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        now: NOW,
      });

      await inDeliver.promise;
      const pauseRes = await db.pool.query(
        `UPDATE schedules SET status = 'paused', next_run_at = NULL, updated_at = now() WHERE id = $1 RETURNING status`,
        [fx.scheduleId],
      );
      expect(pauseRes.rows[0]?.status).toBe('paused');
      continueDeliver.resolve();

      const receipt = await runPromise;
      expect(receipt.externalId).toBe('1700000000.000888');
      expect(deliverCalls).toBe(1);

      const saved = (
        await db.pool.query<{ status: string; delivery: { externalId: string } | null }>(
          'SELECT status, delivery FROM schedule_runs WHERE id = $1',
          [fx.runId],
        )
      ).rows[0]!;
      expect(saved.status).toBe('digest_sent');
      expect(saved.delivery?.externalId).toBe('1700000000.000888');
    }
  });

  it('T7-10: does not discard a valid delivery receipt when signal aborts right before deliver() resolves', async () => {
    const fx = await seedApprovedRun({ includeAiSummary: false });
    const controller = new AbortController();
    const inDeliver = deferred();
    const resolveDeliver = deferred();

    deliverImpl = async () => {
      inDeliver.resolve();
      await resolveDeliver.promise;
      return {
        externalId: '1700000000.000999',
        permalink: 'https://slack.example.com/archives/C12345/p1700000000000999',
      };
    };

    const runPromise = runGenericDigest(fx.runId, controller.signal, {
      pool: db.pool,
      pluginRegistry: registry,
      bindingResolver,
      now: NOW,
    });

    await inDeliver.promise;
    controller.abort();
    resolveDeliver.resolve();

    const receipt = await runPromise;
    expect(receipt).toEqual({
      externalId: '1700000000.000999',
      permalink: 'https://slack.example.com/archives/C12345/p1700000000000999',
    });
    expect(deliverCalls).toBe(1);

    const saved = (
      await db.pool.query<{ status: string; delivery: { externalId: string; permalink?: string } | null }>(
        'SELECT status, delivery FROM schedule_runs WHERE id = $1',
        [fx.runId],
      )
    ).rows[0]!;
    expect(saved.status).toBe('digest_sent');
    expect(saved.delivery?.externalId).toBe('1700000000.000999');
  });

  it('T7-11: pausing or editing schedule during readItems stops BEFORE summarizeWithAi (0 AI calls, 0 deliveries) and minimizes AI input', async () => {
    // (a) Pause schedule during source #2 read -> stops before AI with 0 AI calls, 0 deliveries
    {
      const fx = await seedApprovedRun({ includeAiSummary: true });
      const inSrc2 = deferred();
      const continueSrc2 = deferred();
      githubReadImpl = async () => {
        inSrc2.resolve();
        await continueSrc2.promise;
        return { items: [{ id: 'pr-pause', title: 'PR Pause' }] };
      };

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async () => {
          aiCalls += 1;
          return 'must not run';
        },
        now: NOW,
      });

      await inSrc2.promise;
      await db.pool.query(
        `UPDATE schedules SET status = 'paused', next_run_at = NULL, updated_at = now() WHERE id = $1`,
        [fx.scheduleId],
      );
      continueSrc2.resolve();

      await expect(runPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'discarded',
      );
      expect(aiCalls).toBe(0);
      expect(deliverCalls).toBe(0);
    }

    // (b) Bump schedule version during source #2 read -> stops before AI with 0 AI calls, 0 deliveries
    {
      aiCalls = 0;
      deliverCalls = 0;
      const fx = await seedApprovedRun({ includeAiSummary: true });
      const inSrc2 = deferred();
      const continueSrc2 = deferred();
      githubReadImpl = async () => {
        inSrc2.resolve();
        await continueSrc2.promise;
        return { items: [{ id: 'pr-edit', title: 'PR Edit' }] };
      };

      const runPromise = runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async () => {
          aiCalls += 1;
          return 'must not run';
        },
        now: NOW,
      });

      await inSrc2.promise;
      await db.pool.query(
        `UPDATE schedules SET version = version + 1, updated_at = now() WHERE id = $1`,
        [fx.scheduleId],
      );
      continueSrc2.resolve();

      await expect(runPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'discarded',
      );
      expect(aiCalls).toBe(0);
      expect(deliverCalls).toBe(0);
    }

    // (c) Verify summarizeWithAi receives ONLY renderedText, optional focus, and signal (no config/bindings/sourceResults)
    {
      aiCalls = 0;
      deliverCalls = 0;
      githubReadImpl = async () => ({ items: [{ id: 'pr-min', title: 'PR Minimal' }] });
      const fx = await seedApprovedRun({ includeAiSummary: true, focus: 'Chỉ tóm tắt rủi ro' });
      let receivedKeys: string[] = [];

      await runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver,
        summarizeWithAi: async (input) => {
          aiCalls += 1;
          receivedKeys = Object.keys(input).sort();
          return 'Rủi ro thấp.';
        },
        now: NOW,
      });

      expect(aiCalls).toBe(1);
      expect(deliverCalls).toBe(1);
      expect(receivedKeys).toEqual(['focus', 'renderedText', 'signal']);
    }
  });
});

describe('Phase 5.2 T8: Slack and Telegram digest destinations via loopback HTTP', () => {
  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
  type Person = Awaited<ReturnType<Db['person']>>;

  const T8_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const T8_TELEGRAM_BOT_TOKEN = '123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQRR';

  let db: Db;
  let alice: Person;

  async function startLoopbackServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  ): Promise<{ baseUrl: string; close: () => Promise<void> }> {
    const sockets = new Set<Socket>();
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        handler(req, res, body);
      });
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      close: async () => {
        for (const s of sockets) {
          s.destroy();
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('t8_engine');
    alice = await db.person('Alice T8');
  });

  afterAll(async () => {
    await db.close();
  });

  async function seedV1Run(opts: {
    registry: PluginRegistry;
    destPluginId: 'slack' | 'telegram';
    destCredentialId: string;
    destTarget: Record<string, unknown>;
    sourceCredentialId: string;
    sourceItems?: Array<Record<string, unknown>>;
    workspaceMode?: 'personal' | 'organization';
    workspaceId?: string | null;
    bindingResolver?: GenericDigestBindingResolver;
  }): Promise<{
    runId: string;
    scheduleId: string;
    config: GenericDigestConfigV1;
    bindingResolver: GenericDigestBindingResolver;
  }> {
    const workspaceMode = opts.workspaceMode ?? 'personal';
    const workspaceId = workspaceMode === 'organization' ? (opts.workspaceId ?? null) : null;
    const convId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations (id, user_id, workspace_mode, workspace_id, title)
       VALUES ($1, $2, $3, $4, 'T8 Conv')`,
      [convId, alice.id, workspaceMode, workspaceId],
    );

    const sourceBinding: GenericConnectionBinding = {
      pluginId: 'source_t8',
      bindingKey: 'native:source_t8',
      credentialId: opts.sourceCredentialId,
      identityVersion: 1,
    };
    const destBinding: GenericConnectionBinding = {
      pluginId: opts.destPluginId,
      bindingKey: `native:${opts.destPluginId}`,
      credentialId: opts.destCredentialId,
      identityVersion: 1,
    };

    const configBase: Omit<GenericDigestConfigV1, 'configHash'> = {
      version: 1,
      workspaceMode,
      workspaceId,
      sources: [
        {
          pluginId: 'source_t8',
          binding: sourceBinding,
          params: { scopeId: 'MAIN' },
        },
      ],
      destination: {
        pluginId: opts.destPluginId,
        binding: destBinding,
        target: opts.destTarget,
      },
      includeAiSummary: false,
    };
    const configHash = digestHash(configBase, BASE_RECURRENCE);
    const config: GenericDigestConfigV1 = { ...configBase, configHash };

    const scheduleId = randomUUID();
    await db.pool.query(
      `INSERT INTO schedules (
         id, user_id, conv_id, name, request, recurrence, services, status, version, next_run_at,
         workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
       )
       VALUES (
         $1, $2, $3, 'Bản tin T8', 'Gửi báo cáo T8', $4::jsonb, $5::text[], 'active', 1, $8,
         $9, $10, 'digest', $6::jsonb, $7, now()
       )`,
      [
        scheduleId,
        alice.id,
        convId,
        JSON.stringify(BASE_RECURRENCE),
        ['source_t8', opts.destPluginId],
        JSON.stringify(config),
        configHash,
        NOW,
        workspaceMode,
        workspaceId,
      ],
    );

    const runId = randomUUID();
    await db.pool.query(
      `INSERT INTO schedule_runs (
         id, schedule_id, schedule_version, conv_id, due_at, status, trigger
       )
       VALUES ($1, $2, 1, $3, $4, 'planning', 'scheduled')`,
      [runId, scheduleId, convId, NOW],
    );

    const bindingResolver: GenericDigestBindingResolver = opts.bindingResolver ?? {
      resolveSource: async () => ({
        ok: true,
        binding: sourceBinding,
        params: { scopeId: 'MAIN' },
      }),
      resolveDestination: async () => ({
        ok: true,
        binding: destBinding,
        target: opts.destTarget,
      }),
    };

    return { runId, scheduleId, config, bindingResolver };
  }

  function makeSourcePlugin(items: Array<Record<string, unknown>>): ServicePlugin {
    return {
      id: 'source_t8',
      kind: 'native',
      displayName: 'Nguồn T8',
      description: 'Fixture source for T8',
      ui: { category: 'pm', iconKey: 'source_t8', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeParams: (params) => params,
        validateParams: () => null,
        readItems: async () => ({ items }),
      },
    };
  }

  async function insertEncryptedCred(opts: {
    service: string;
    userId: string | null;
    workspaceId?: string | null;
    payload: Record<string, unknown>;
    status?: string;
  }): Promise<string> {
    const id = randomUUID();
    const encrypted = encryptCredentials(opts.payload, T8_ENCRYPTION_KEY);
    await db.pool.query(
      `DELETE FROM service_credentials
        WHERE service = $1
          AND user_id IS NOT DISTINCT FROM $2
          AND workspace_id IS NOT DISTINCT FROM $3`,
      [opts.service, opts.userId, opts.workspaceId ?? null],
    );
    await db.pool.query(
      `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, opts.service, opts.userId, opts.workspaceId ?? null, encrypted, opts.status ?? 'active'],
    );
    return id;
  }

  it('T8-1: registers Slack & Telegram capabilities on existing plugins without duplicate IDs and delivers Slack digest with verified ts + permalink (<= 3500 codepoints)', async () => {
    let postCount = 0;
    let lastPostedText = '';
    const srv = await startLoopbackServer((req, res, body) => {
      if (req.url?.startsWith('/conversations.info')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
        return;
      }
      if (req.url === '/chat.postMessage' && req.method === 'POST') {
        postCount += 1;
        const parsed = JSON.parse(body || '{}');
        lastPostedText = String(parsed.text ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: 'C12345', ts: '1734656400.000100' }));
        return;
      }
      if (req.url?.startsWith('/chat.getPermalink')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, permalink: 'https://team.slack.com/archives/C12345/p1734656400000100' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        baseUrl: srv.baseUrl,
      });
      const telegramCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
      });

      const longItems = Array.from({ length: 20 }, (_, i) => ({
        id: `item-${i}`,
        title: `Mục dài #${i + 1}: ${'🚀'.repeat(110)}`,
      }));
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([
          ['slack', slackCap],
          ['telegram', telegramCap],
        ]),
        extraPlugins: [makeSourcePlugin(longItems)],
      });

      // Verify zero duplicate plugin IDs and capabilities attached directly to existing plugins
      const allIds = registry.list().map((p) => p.id);
      expect(new Set(allIds).size).toBe(allIds.length);
      expect(registry.get('slack')?.digestDestination).toBe(slackCap);
      expect(registry.get('telegram')?.digestDestination).toBe(telegramCap);

      const srcCredId = await insertEncryptedCred({
        service: 'source_t8',
        userId: alice.id,
        payload: { token: 'src-tok' },
      });
      const slackCredId = await insertEncryptedCred({
        service: 'slack',
        userId: alice.id,
        payload: {
          botToken: 'xoxb-t8-valid-token',
          allowedScope: { channels: ['C12345'] },
        },
      });

      const fx = await seedV1Run({
        registry,
        destPluginId: 'slack',
        destCredentialId: slackCredId,
        destTarget: { channelId: 'C12345' },
        sourceCredentialId: srcCredId,
      });

      const receipt = await runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver: fx.bindingResolver,
        now: NOW,
      });

      expect(postCount).toBe(1);
      expect(Array.from(lastPostedText).length).toBeGreaterThan(0);
      expect(Array.from(lastPostedText).length).toBeLessThanOrEqual(3500);
      expect(receipt).toEqual({
        externalId: 'slack:C12345:1734656400.000100',
        permalink: 'https://team.slack.com/archives/C12345/p1734656400000100',
      });

      const saved = (
        await db.pool.query<{ status: string; delivery: { externalId: string; permalink?: string } | null }>(
          'SELECT status, delivery FROM schedule_runs WHERE id = $1',
          [fx.runId],
        )
      ).rows[0]!;
      expect(saved.status).toBe('digest_sent');
      expect(saved.delivery?.externalId).toBe('slack:C12345:1734656400.000100');
      expect(saved.delivery?.permalink).toBe('https://team.slack.com/archives/C12345/p1734656400000100');
    } finally {
      await srv.close();
    }
  });

  it('T8-2: Slack wrong channel, missing ts, or invalid ts enters needs_attention with 0 receipts and 1 HTTP POST each', async () => {
    const cases: Array<{ name: string; responseBody: Record<string, unknown> }> = [
      { name: 'wrong channel', responseBody: { ok: true, channel: 'C99999', ts: '1734656400.000100' } },
      { name: 'missing ts', responseBody: { ok: true, channel: 'C12345' } },
      { name: 'invalid ts', responseBody: { ok: true, channel: 'C12345', ts: 'abc' } },
    ];

    for (const tc of cases) {
      let postCount = 0;
      const srv = await startLoopbackServer((req, res) => {
        if (req.url?.startsWith('/conversations.info')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
          return;
        }
        if (req.url === '/chat.postMessage' && req.method === 'POST') {
          postCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(tc.responseBody));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const slackCap = createSlackDigestDestinationCapability({
          pool: db.pool,
          encryptionKey: T8_ENCRYPTION_KEY,
          baseUrl: srv.baseUrl,
        });
        const registry = registerServices(new PluginRegistry(), {
          digestDestinations: new Map([['slack', slackCap]]),
          extraPlugins: [makeSourcePlugin([{ id: '1', title: `Case ${tc.name}` }])],
        });
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src-tok' },
        });
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-t8-bad-receipt', allowedScope: { channels: ['C12345'] } },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });

        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
          `Slack case '${tc.name}' must throw GenericDigestUncertainDeliveryError`,
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);

        expect(postCount, `Slack case '${tc.name}' HTTP POST count`).toBe(1);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown }>(
            'SELECT status, delivery FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(saved.status, `Slack case '${tc.name}' status`).toBe('needs_attention');
        expect(saved.delivery, `Slack case '${tc.name}' delivery`).toBeNull();
      } finally {
        await srv.close();
      }
    }
  });

  it('T8-3: Slack channel removed from allowedScope or credential revoked before request sends 0 HTTP POSTs', async () => {
    let postCount = 0;
    const srv = await startLoopbackServer((req, res) => {
      if (req.url?.startsWith('/conversations.info')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
        return;
      }
      if (req.url === '/chat.postMessage' && req.method === 'POST') {
        postCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: 'C12345', ts: '1734656400.000100' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        baseUrl: srv.baseUrl,
      });
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([['slack', slackCap]]),
        extraPlugins: [makeSourcePlugin([{ id: '1', title: 'Revoked test' }])],
      });

      // (a) Channel removed from allowedScope
      {
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src-tok' },
        });
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-t8-revoked', allowedScope: { channels: ['C99999'] } },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toThrow();
        expect(postCount).toBe(0);
      }

      // (b) Credential revoked before request
      {
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src-tok' },
        });
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-t8-revoked', allowedScope: { channels: ['C12345'] } },
          status: 'reconnect_required',
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestPreDispatchError);
        expect(postCount).toBe(0);
      }
    } finally {
      await srv.close();
    }
  });

  it('T8-4: Telegram delivers digest through pinned chat and persists externalId telegram:<chatId>:<messageId>', async () => {
    let sendCount = 0;
    const srv = await startLoopbackServer((req, res) => {
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 123456, type: 'private', first_name: 'Alice' } }));
        return;
      }
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
        sendCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { message_id: 42, date: 1734656400, chat: { id: 123456, type: 'private' } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const telegramCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
      });
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([['telegram', telegramCap]]),
        extraPlugins: [makeSourcePlugin([{ id: 'tg-1', title: 'Telegram digest item' }])],
      });

      const srcCredId = await insertEncryptedCred({
        service: 'source_t8',
        userId: alice.id,
        payload: { token: 'src-tok' },
      });
      const tgCredId = await insertEncryptedCred({
        service: 'telegram',
        userId: alice.id,
        payload: {
          telegramUserId: '123456',
          username: 'alice',
          selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
        },
      });
      const fx = await seedV1Run({
        registry,
        destPluginId: 'telegram',
        destCredentialId: tgCredId,
        destTarget: { chatId: '123456' },
        sourceCredentialId: srcCredId,
      });

      const receipt = await runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver: fx.bindingResolver,
        now: NOW,
      });

      expect(sendCount).toBe(1);
      expect(receipt).toEqual({ externalId: 'telegram:123456:42' });

      const saved = (
        await db.pool.query<{ status: string; delivery: { externalId: string } | null }>(
          'SELECT status, delivery FROM schedule_runs WHERE id = $1',
          [fx.runId],
        )
      ).rows[0]!;
      expect(saved.status).toBe('digest_sent');
      expect(saved.delivery?.externalId).toBe('telegram:123456:42');
    } finally {
      await srv.close();
    }
  });

  it('T8-5: Telegram wrong chat.id, message_id=0, message_id=1.5, or missing message_id enters needs_attention with 0 receipts and 1 HTTP POST each', async () => {
    const cases: Array<{ name: string; result: Record<string, unknown> }> = [
      { name: 'wrong chat.id', result: { message_id: 42, date: 1734656400, chat: { id: 999999, type: 'private' } } },
      { name: 'message_id 0', result: { message_id: 0, date: 1734656400, chat: { id: 123456, type: 'private' } } },
      { name: 'non-integer message_id', result: { message_id: 1.5, date: 1734656400, chat: { id: 123456, type: 'private' } } },
      { name: 'missing message_id', result: { date: 1734656400, chat: { id: 123456, type: 'private' } } },
    ];

    for (const tc of cases) {
      let sendCount = 0;
      const srv = await startLoopbackServer((req, res) => {
        if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { id: 123456, type: 'private', first_name: 'Alice' } }));
          return;
        }
        if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
          sendCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: tc.result }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const telegramCap = createTelegramDigestDestinationCapability({
          pool: db.pool,
          encryptionKey: T8_ENCRYPTION_KEY,
          botToken: T8_TELEGRAM_BOT_TOKEN,
          baseUrl: srv.baseUrl,
        });
        const registry = registerServices(new PluginRegistry(), {
          digestDestinations: new Map([['telegram', telegramCap]]),
          extraPlugins: [makeSourcePlugin([{ id: 'tg-bad', title: `Case ${tc.name}` }])],
        });
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src-tok' },
        });
        const tgCredId = await insertEncryptedCred({
          service: 'telegram',
          userId: alice.id,
          payload: {
            telegramUserId: '123456',
            username: 'alice',
            selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
          },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredId,
        });

        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
          `Telegram case '${tc.name}' must throw GenericDigestUncertainDeliveryError`,
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);

        expect(sendCount, `Telegram case '${tc.name}' HTTP POST count`).toBe(1);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown }>(
            'SELECT status, delivery FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(saved.status, `Telegram case '${tc.name}' status`).toBe('needs_attention');
        expect(saved.delivery, `Telegram case '${tc.name}' delivery`).toBeNull();
      } finally {
        await srv.close();
      }
    }
  });

  it('T8-6: Telegram chat removed from selectedChats or credential revoked before request sends 0 HTTP POSTs', async () => {
    let sendCount = 0;
    const srv = await startLoopbackServer((req, res) => {
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 123456, type: 'private', first_name: 'Alice' } }));
        return;
      }
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
        sendCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { message_id: 42, date: 1734656400, chat: { id: 123456, type: 'private' } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const telegramCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
      });
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([['telegram', telegramCap]]),
        extraPlugins: [makeSourcePlugin([{ id: 'tg-rev', title: 'Revoked test' }])],
      });

      // (a) Chat removed from selectedChats
      {
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src-tok' },
        });
        const tgCredId = await insertEncryptedCred({
          service: 'telegram',
          userId: alice.id,
          payload: {
            telegramUserId: '123456',
            username: 'alice',
            selectedChats: [{ chatId: '999999', title: 'Other', type: 'private' }],
          },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredId,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toThrow();
        expect(sendCount).toBe(0);
      }

      // (b) Credential revoked before request
      {
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src-tok' },
        });
        const tgCredId = await insertEncryptedCred({
          service: 'telegram',
          userId: alice.id,
          payload: {
            telegramUserId: '123456',
            username: 'alice',
            selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
          },
          status: 'reconnect_required',
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredId,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestPreDispatchError);
        expect(sendCount).toBe(0);
      }
    } finally {
      await srv.close();
    }
  });

  it('T8-7: Slack (>3500) and Telegram (>4000) fail closed on over-limit or empty text with 0 HTTP POSTs (never split)', async () => {
    let httpCalls = 0;
    const srv = await startLoopbackServer((_req, res) => {
      httpCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        baseUrl: srv.baseUrl,
      });
      const telegramCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
      });

      const dummyConfig = (pluginId: string, target: Record<string, unknown>): GenericDigestConfigV1 => {
        const base: Omit<GenericDigestConfigV1, 'configHash'> = {
          version: 1,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [
            {
              pluginId: 'source_t8',
              binding: { pluginId: 'source_t8', bindingKey: 'native:source_t8', credentialId: randomUUID(), identityVersion: 1 },
              params: {},
            },
          ],
          destination: {
            pluginId,
            binding: { pluginId, bindingKey: `native:${pluginId}`, credentialId: randomUUID(), identityVersion: 1 },
            target,
          },
          includeAiSummary: false,
        };
        return { ...base, configHash: digestHash(base, BASE_RECURRENCE) };
      };

      await expect(
        slackCap.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: dummyConfig('slack', { channelId: 'C12345' }),
          renderedText: 'a'.repeat(3501),
          sourceResults: [],
          signal: new AbortController().signal,
          assertDispatchAuthority: async () => {},
        }),
      ).rejects.toThrow(/3500/);

      await expect(
        slackCap.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: dummyConfig('slack', { channelId: 'C12345' }),
          renderedText: '',
          sourceResults: [],
          signal: new AbortController().signal,
          assertDispatchAuthority: async () => {},
        }),
      ).rejects.toThrow(/3500/);

      await expect(
        telegramCap.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: dummyConfig('telegram', { chatId: '123456' }),
          renderedText: 'b'.repeat(4001),
          sourceResults: [],
          signal: new AbortController().signal,
          assertDispatchAuthority: async () => {},
        }),
      ).rejects.toThrow(/4000/);

      await expect(
        telegramCap.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: dummyConfig('telegram', { chatId: '123456' }),
          renderedText: '   \n\t  ',
          sourceResults: [],
          signal: new AbortController().signal,
          assertDispatchAuthority: async () => {},
        }),
      ).rejects.toThrow(/4000/);

      expect(httpCalls).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it('T8-8: exercises adapterFactory production wiring path for Slack & Telegram (forwards signal) and strips unsafe Slack permalink', async () => {
    let slackPosts = 0;
    let tgPosts = 0;
    let slackAdapterSignal: AbortSignal | undefined;
    let tgAdapterSignal: AbortSignal | undefined;

    const srv = await startLoopbackServer((req, res) => {
      if (req.url?.startsWith('/conversations.info')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
        return;
      }
      if (req.url === '/chat.postMessage' && req.method === 'POST') {
        slackPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: 'C12345', ts: '1734656400.000200' }));
        return;
      }
      if (req.url?.startsWith('/chat.getPermalink')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Credential-bearing URL must be stripped while preserving externalId
        res.end(JSON.stringify({ ok: true, permalink: 'https://user:secret@team.slack.com/archives/C12345/p1734656400000200' }));
        return;
      }
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 123456, type: 'private', first_name: 'Alice' } }));
        return;
      }
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
        tgPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 99, date: 1734656400, chat: { id: 123456, type: 'private' } } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const adapterFactory = {
        getAdapterForService: async (serviceName: string, ctx?: { signal?: AbortSignal }) => {
          if (serviceName === 'slack') {
            slackAdapterSignal = ctx?.signal;
            return new SlackAdapter({
              credentials: { botToken: 'xoxb-factory-tok' },
              allowedScope: { channels: ['C12345'] },
              baseUrl: srv.baseUrl,
            });
          }
          if (serviceName === 'telegram') {
            tgAdapterSignal = ctx?.signal;
            return new TelegramAdapter({
              credentials: { botToken: T8_TELEGRAM_BOT_TOKEN },
              allowedScope: { chats: ['123456'] },
              telegramUserId: '123456',
              baseUrl: srv.baseUrl,
            });
          }
          throw new Error(`Unexpected service ${serviceName}`);
        },
      };

      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        adapterFactory,
      });
      const tgCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        adapterFactory,
      });

      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([
          ['slack', slackCap],
          ['telegram', tgCap],
        ]),
        extraPlugins: [makeSourcePlugin([{ id: '1', title: 'Factory path item' }])],
      });

      // Slack via adapterFactory + credential-bearing permalink stripped
      {
        const srcCredId = await insertEncryptedCred({ service: 'source_t8', userId: alice.id, payload: { token: 'src' } });
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-factory-tok', allowedScope: { channels: ['C12345'] } },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });
        const controller = new AbortController();
        const receipt = await runGenericDigest(fx.runId, controller.signal, {
          pool: db.pool,
          pluginRegistry: registry,
          bindingResolver: fx.bindingResolver,
          now: NOW,
        });
        expect(slackAdapterSignal).toBe(controller.signal);
        expect(slackPosts).toBe(1);
        expect(receipt).toEqual({ externalId: 'slack:C12345:1734656400.000200' });
        expect('permalink' in receipt).toBe(false);
      }

      // Telegram via adapterFactory
      {
        const srcCredId = await insertEncryptedCred({ service: 'source_t8', userId: alice.id, payload: { token: 'src' } });
        const tgCredId = await insertEncryptedCred({
          service: 'telegram',
          userId: alice.id,
          payload: {
            telegramUserId: '123456',
            username: 'alice',
            selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
          },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredId,
        });
        const controller = new AbortController();
        const receipt = await runGenericDigest(fx.runId, controller.signal, {
          pool: db.pool,
          pluginRegistry: registry,
          bindingResolver: fx.bindingResolver,
          now: NOW,
        });
        expect(tgAdapterSignal).toBe(controller.signal);
        expect(tgPosts).toBe(1);
        expect(receipt).toEqual({ externalId: 'telegram:123456:99' });
      }
    } finally {
      await srv.close();
    }
  });

  it('T8-9: mid-flight revocation right before beforeDispatch aborts with 0 HTTP POSTs for both Slack and Telegram', async () => {
    let slackPosts = 0;
    let tgPosts = 0;
    let slackCredIdToRevoke = '';
    let tgCredIdToRevoke = '';

    const srv = await startLoopbackServer((req, res) => {
      if (req.url?.startsWith('/conversations.info')) {
        // Revoke Slack channel in DB AFTER initial check and BEFORE beforeDispatch runs!
        void db.pool
          .query(`UPDATE service_credentials SET config = $2 WHERE id = $1`, [
            slackCredIdToRevoke,
            encryptCredentials({ botToken: 'xoxb-mid', allowedScope: { channels: ['C99999'] } }, T8_ENCRYPTION_KEY),
          ])
          .then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
          });
        return;
      }
      if (req.url === '/chat.postMessage' && req.method === 'POST') {
        slackPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: 'C12345', ts: '1734656400.000300' }));
        return;
      }
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
        // Revoke Telegram chat in DB AFTER initial check and BEFORE beforeDispatch runs!
        void db.pool
          .query(`UPDATE service_credentials SET config = $2 WHERE id = $1`, [
            tgCredIdToRevoke,
            encryptCredentials(
              {
                telegramUserId: '123456',
                username: 'alice',
                selectedChats: [{ chatId: '999999', title: 'Other', type: 'private' }],
              },
              T8_ENCRYPTION_KEY,
            ),
          ])
          .then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { id: 123456, type: 'private', first_name: 'Alice' } }));
          });
        return;
      }
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
        tgPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 77, date: 1734656400, chat: { id: 123456, type: 'private' } } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        baseUrl: srv.baseUrl,
      });
      const tgCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
      });
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([
          ['slack', slackCap],
          ['telegram', tgCap],
        ]),
        extraPlugins: [makeSourcePlugin([{ id: '1', title: 'Mid-flight revoke' }])],
      });

      // Slack mid-flight revocation
      {
        const srcCredId = await insertEncryptedCred({ service: 'source_t8', userId: alice.id, payload: { token: 'src' } });
        slackCredIdToRevoke = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-mid', allowedScope: { channels: ['C12345'] } },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredIdToRevoke,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
        expect(slackPosts).toBe(0);
      }

      // Telegram mid-flight revocation
      {
        const srcCredId = await insertEncryptedCred({ service: 'source_t8', userId: alice.id, payload: { token: 'src' } });
        tgCredIdToRevoke = await insertEncryptedCred({
          service: 'telegram',
          userId: alice.id,
          payload: {
            telegramUserId: '123456',
            username: 'alice',
            selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
          },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'telegram',
          destCredentialId: tgCredIdToRevoke,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredId,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
        expect(tgPosts).toBe(0);
      }
    } finally {
      await srv.close();
    }
  });

  it('T8-9b (F1): revoking source credential during Slack /conversations.info stops with 0 POSTs, delivery=NULL, needs_attention, snapshot preserved, and no DB lock held during HTTP', async () => {
    let slackPosts = 0;
    let revocations = 0;
    let activeRunId = '';
    let srcCredIdToRevoke = '';
    let lockFreeDuringHttp = false;

    const srv = await startLoopbackServer((req, res) => {
      if (req.url?.startsWith('/conversations.info')) {
        void (async () => {
          // Verify no DB row lock is held on schedule_runs while waiting on HTTP.
          const lockClient = await db.pool.connect();
          try {
            await lockClient.query('BEGIN');
            await lockClient.query('SELECT id FROM schedule_runs WHERE id = $1 FOR UPDATE NOWAIT', [activeRunId]);
            lockFreeDuringHttp = true;
            await lockClient.query('ROLLBACK');
          } finally {
            lockClient.release();
          }

          const upd = await db.pool.query(
            `UPDATE service_credentials SET status = 'reconnect_required', status_changed_at = now() WHERE id = $1 AND status = 'active'`,
            [srcCredIdToRevoke],
          );
          revocations += upd.rowCount ?? 0;

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
        })().catch(() => {
          res.writeHead(500);
          res.end();
        });
        return;
      }
      if (req.url === '/chat.postMessage' && req.method === 'POST') {
        slackPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: 'C12345', ts: '1734656400.000401' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        baseUrl: srv.baseUrl,
      });
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([['slack', slackCap]]),
        extraPlugins: [makeSourcePlugin([{ id: '1', title: 'F1 Slack source revoke' }])],
      });
      srcCredIdToRevoke = await insertEncryptedCred({
        service: 'source_t8',
        userId: alice.id,
        payload: { token: 'src' },
      });
      const slackCredId = await insertEncryptedCred({
        service: 'slack',
        userId: alice.id,
        payload: { botToken: 'xoxb-f1', allowedScope: { channels: ['C12345'] } },
      });
      const fx = await seedV1Run({
        registry,
        destPluginId: 'slack',
        destCredentialId: slackCredId,
        destTarget: { channelId: 'C12345' },
        sourceCredentialId: srcCredIdToRevoke,
      });
      activeRunId = fx.runId;

      let thrown: unknown = null;
      try {
        await runGenericDigest(fx.runId, new AbortController().signal, {
          pool: db.pool,
          pluginRegistry: registry,
          bindingResolver: fx.bindingResolver,
          now: NOW,
        });
      } catch (err) {
        thrown = err;
      }

      const saved = (
        await db.pool.query<{
          status: string;
          delivery: unknown;
          delivery_started_at: string | null;
          dispatched_config_hash: string | null;
          dispatched_config: unknown;
        }>(
          `SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config_hash, dispatched_config
             FROM schedule_runs
            WHERE id = $1`,
          [fx.runId],
        )
      ).rows[0]!;

      expect(revocations).toBe(1);
      expect(lockFreeDuringHttp).toBe(true);
      expect(slackPosts, `F1 Slack source revoke (revocations=${revocations}, posts=${slackPosts}, status=${saved.status})`).toBe(0);
      expect(thrown).toBeInstanceOf(GenericDigestUncertainDeliveryError);
      expect(saved.status).toBe('needs_attention');
      expect(saved.delivery).toBeNull();
      expect(saved.delivery_started_at).not.toBeNull();
      expect(saved.dispatched_config_hash).toBe(fx.config.configHash);
      expect(saved.dispatched_config).not.toBeNull();
    } finally {
      await srv.close();
    }
  });

  it('T8-9c (F1): revoking source credential during Telegram getChat and final getChatMember stops with 0 POSTs and preserves snapshot', async () => {
    let tgPosts = 0;
    let revocations = 0;
    let mode: 'getChat' | 'getChatMember' = 'getChat';
    let srcCredIdToRevoke = '';
    let getChatMemberCalls = 0;

    const srv = await startLoopbackServer((req, res) => {
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
        void (async () => {
          if (mode === 'getChat') {
            const upd = await db.pool.query(
              `UPDATE service_credentials SET status = 'reconnect_required', status_changed_at = now() WHERE id = $1 AND status = 'active'`,
              [srcCredIdToRevoke],
            );
            revocations += upd.rowCount ?? 0;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              result:
                mode === 'getChat'
                  ? { id: 123456, type: 'private', first_name: 'Alice' }
                  : { id: -100123456, type: 'supergroup', title: 'Team' },
            }),
          );
        })().catch(() => {
          res.writeHead(500);
          res.end();
        });
        return;
      }
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
        tgPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 88, date: 1734656400, chat: { id: 123456, type: 'private' } } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const tgCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
        botClient: {
          getChatMember: async () => {
            getChatMemberCalls += 1;
            if (mode === 'getChatMember' && getChatMemberCalls >= 2) {
              const upd = await db.pool.query(
                `UPDATE service_credentials SET status = 'reconnect_required', status_changed_at = now() WHERE id = $1 AND status = 'active'`,
                [srcCredIdToRevoke],
              );
              revocations += upd.rowCount ?? 0;
            }
            return true;
          },
        },
      });
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([['telegram', tgCap]]),
        extraPlugins: [makeSourcePlugin([{ id: '1', title: 'F1 TG source revoke' }])],
      });

      // (a) Revoke source during getChat
      {
        mode = 'getChat';
        revocations = 0;
        tgPosts = 0;
        srcCredIdToRevoke = await insertEncryptedCred({ service: 'source_t8', userId: alice.id, payload: { token: 'src' } });
        const tgCredId = await insertEncryptedCred({
          service: 'telegram',
          userId: alice.id,
          payload: {
            telegramUserId: '123456',
            username: 'alice',
            selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
          },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredIdToRevoke,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null; dispatched_config_hash: string | null }>(
            'SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(revocations).toBe(1);
        expect(tgPosts).toBe(0);
        expect(saved.status).toBe('needs_attention');
        expect(saved.delivery).toBeNull();
        expect(saved.delivery_started_at).not.toBeNull();
        expect(saved.dispatched_config_hash).toBe(fx.config.configHash);
      }

      // (b) Revoke source at final getChatMember check (group chat)
      {
        mode = 'getChatMember';
        getChatMemberCalls = 0;
        revocations = 0;
        tgPosts = 0;
        srcCredIdToRevoke = await insertEncryptedCred({ service: 'source_t8', userId: alice.id, payload: { token: 'src' } });
        const tgCredId = await insertEncryptedCred({
          service: 'telegram',
          userId: alice.id,
          payload: {
            telegramUserId: '123456',
            username: 'alice',
            selectedChats: [{ chatId: '-100123456', title: 'Team', type: 'supergroup' }],
          },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '-100123456' },
          sourceCredentialId: srcCredIdToRevoke,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null; dispatched_config_hash: string | null }>(
            'SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(getChatMemberCalls).toBe(2);
        expect(revocations).toBe(1);
        expect(tgPosts).toBe(0);
        expect(saved.status).toBe('needs_attention');
        expect(saved.delivery).toBeNull();
        expect(saved.delivery_started_at).not.toBeNull();
        expect(saved.dispatched_config_hash).toBe(fx.config.configHash);
      }
    } finally {
      await srv.close();
    }
  });

  it('T8-9d (F1): org membership disabled, source allowlist narrowed while active, and AbortSignal cancelled during pre-check all stop with 0 POSTs; valid control sends exactly 1 POST and 1 receipt', async () => {
    let slackPosts = 0;
    let scenario: 'org_member_disabled' | 'scope_narrowed' | 'abort_in_precheck' | 'control' = 'org_member_disabled';
    let targetWsId = '';
    let targetSrcCredId = '';
    let activeController = new AbortController();

    const srv = await startLoopbackServer((req, res) => {
      if (req.url?.startsWith('/conversations.info')) {
        void (async () => {
          if (scenario === 'org_member_disabled') {
            await db.pool.query(
              `UPDATE workspace_members SET status = 'disabled' WHERE workspace_id = $1 AND user_id = $2`,
              [targetWsId, alice.id],
            );
          } else if (scenario === 'scope_narrowed') {
            await db.pool.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1`,
              [
                targetSrcCredId,
                encryptCredentials({ token: 'src', allowedScope: { scopeIds: ['OTHER'] } }, T8_ENCRYPTION_KEY),
              ],
            );
          } else if (scenario === 'abort_in_precheck') {
            activeController.abort(new Error('aborted-during-conversations-info'));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
        })().catch(() => {
          res.writeHead(500);
          res.end();
        });
        return;
      }
      if (req.url === '/chat.postMessage' && req.method === 'POST') {
        slackPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: 'C12345', ts: '1734656400.000501' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        baseUrl: srv.baseUrl,
        includePermalink: false,
      });
      const registry = registerServices(new PluginRegistry(), {
        digestDestinations: new Map([['slack', slackCap]]),
        extraPlugins: [makeSourcePlugin([{ id: '1', title: 'F1 authority cases' }])],
      });

      // (a) Organization workspace membership disabled while both credentials stay active
      {
        scenario = 'org_member_disabled';
        slackPosts = 0;
        const wsId = randomUUID();
        targetWsId = wsId;
        await db.pool.query(
          `INSERT INTO workspaces (id, name, invite_code, created_by) VALUES ($1, 'F1 Org', $2, $3)`,
          [wsId, `f1-${wsId.slice(0, 8)}`, alice.id],
        );
        await db.pool.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`,
          [wsId, alice.id],
        );
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: null,
          workspaceId: wsId,
          payload: { token: 'org-src' },
        });
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: null,
          workspaceId: wsId,
          payload: { botToken: 'xoxb-f1-org', allowedScope: { channels: ['C12345'] } },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
          workspaceMode: 'organization',
          workspaceId: wsId,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown; dispatched_config_hash: string | null }>(
            'SELECT status, delivery, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(slackPosts).toBe(0);
        expect(saved.status).toBe('needs_attention');
        expect(saved.delivery).toBeNull();
        expect(saved.dispatched_config_hash).toBe(fx.config.configHash);
      }

      // (b) Source allowlist narrowed while source credential remains status='active'
      {
        scenario = 'scope_narrowed';
        slackPosts = 0;
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src', allowedScope: { scopeIds: ['MAIN'] } },
        });
        targetSrcCredId = srcCredId;
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-f1-scope', allowedScope: { channels: ['C12345'] } },
        });
        const sourceBinding: GenericConnectionBinding = {
          pluginId: 'source_t8',
          bindingKey: 'native:source_t8',
          credentialId: srcCredId,
          identityVersion: 1,
        };
        const destBinding: GenericConnectionBinding = {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: slackCredId,
          identityVersion: 1,
        };
        const resolver: GenericDigestBindingResolver = {
          resolveSource: async ({ existingEntry }) => {
            const credRow = (
              await db.pool.query<{ config: string; status: string }>(
                'SELECT config, status FROM service_credentials WHERE id = $1',
                [srcCredId],
              )
            ).rows[0];
            if (!credRow || credRow.status !== 'active') {
              return { ok: false, reason: 'Source credential inactive' };
            }
            const dec = decryptCredentials(credRow.config, T8_ENCRYPTION_KEY);
            const scopeIds: string[] = Array.isArray(dec?.allowedScope?.scopeIds) ? dec.allowedScope.scopeIds : [];
            const requestedScope = String(existingEntry?.params?.scopeId ?? 'MAIN');
            if (!scopeIds.includes(requestedScope)) {
              return { ok: false, reason: `Scope '${requestedScope}' removed from source allowlist` };
            }
            return { ok: true, binding: sourceBinding, params: { scopeId: requestedScope } };
          },
          resolveDestination: async () => ({
            ok: true,
            binding: destBinding,
            target: { channelId: 'C12345' },
          }),
        };
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
          bindingResolver: resolver,
        });
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: resolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown; dispatched_config_hash: string | null }>(
            'SELECT status, delivery, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(slackPosts).toBe(0);
        expect(saved.status).toBe('needs_attention');
        expect(saved.delivery).toBeNull();
        expect(saved.dispatched_config_hash).toBe(fx.config.configHash);
      }

      // (c) AbortSignal cancelled during /conversations.info pre-check
      {
        scenario = 'abort_in_precheck';
        slackPosts = 0;
        activeController = new AbortController();
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src' },
        });
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-f1-abort', allowedScope: { channels: ['C12345'] } },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });
        await expect(
          runGenericDigest(fx.runId, activeController.signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown; dispatched_config_hash: string | null }>(
            'SELECT status, delivery, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(slackPosts).toBe(0);
        expect(saved.status).toBe('needs_attention');
        expect(saved.delivery).toBeNull();
        expect(saved.dispatched_config_hash).toBe(fx.config.configHash);
      }

      // (d) Control case: all authorities remain valid -> exactly 1 POST and 1 receipt
      {
        scenario = 'control';
        slackPosts = 0;
        const srcCredId = await insertEncryptedCred({
          service: 'source_t8',
          userId: alice.id,
          payload: { token: 'src' },
        });
        const slackCredId = await insertEncryptedCred({
          service: 'slack',
          userId: alice.id,
          payload: { botToken: 'xoxb-f1-ok', allowedScope: { channels: ['C12345'] } },
        });
        const fx = await seedV1Run({
          registry,
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });
        const receipt = await runGenericDigest(fx.runId, new AbortController().signal, {
          pool: db.pool,
          pluginRegistry: registry,
          bindingResolver: fx.bindingResolver,
          now: NOW,
        });
        const saved = (
          await db.pool.query<{ status: string; delivery: { externalId?: string } | null }>(
            'SELECT status, delivery FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(slackPosts).toBe(1);
        expect(receipt).toEqual({ externalId: 'slack:C12345:1734656400.000501' });
        expect(saved.status).toBe('digest_sent');
        expect(saved.delivery).toMatchObject({
          kind: 'digest',
          destinationPluginId: 'slack',
          externalId: 'slack:C12345:1734656400.000501',
          configHash: fx.config.configHash,
          scheduleVersion: 1,
          target: { channelId: 'C12345' },
        });
      }
    } finally {
      await srv.close();
    }
  });

  it('T8-9e (F1): missing assertDispatchAuthority guard on V1 Slack & Telegram delivery path rejects with 0 HTTP POSTs', async () => {
    let httpCalls = 0;
    const srv = await startLoopbackServer((_req, res) => {
      httpCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const slackCredId = await insertEncryptedCred({
        service: 'slack',
        userId: alice.id,
        payload: { botToken: 'xoxb-no-guard', allowedScope: { channels: ['C12345'] } },
      });
      const tgCredId = await insertEncryptedCred({
        service: 'telegram',
        userId: alice.id,
        payload: {
          telegramUserId: '123456',
          username: 'alice',
          selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
        },
      });
      const slackCap = createSlackDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        baseUrl: srv.baseUrl,
      });
      const tgCap = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
      });

      const makeCfg = (destPluginId: 'slack' | 'telegram', credId: string, target: Record<string, unknown>): GenericDigestConfigV1 => {
        const base: Omit<GenericDigestConfigV1, 'configHash'> = {
          version: 1,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [
            {
              pluginId: 'source_t8',
              binding: { pluginId: 'source_t8', bindingKey: 'native:source_t8', credentialId: randomUUID(), identityVersion: 1 },
              params: {},
            },
          ],
          destination: {
            pluginId: destPluginId,
            binding: { pluginId: destPluginId, bindingKey: `native:${destPluginId}`, credentialId: credId, identityVersion: 1 },
            target,
          },
          includeAiSummary: false,
        };
        return { ...base, configHash: digestHash(base, BASE_RECURRENCE) };
      };

      await expect(
        slackCap.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: makeCfg('slack', slackCredId, { channelId: 'C12345' }),
          renderedText: 'No guard Slack',
          sourceResults: [],
          signal: new AbortController().signal,
        } as any),
      ).rejects.toThrow(/assertDispatchAuthority/i);

      await expect(
        tgCap.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: makeCfg('telegram', tgCredId, { chatId: '123456' }),
          renderedText: 'No guard Telegram',
          sourceResults: [],
          signal: new AbortController().signal,
        } as any),
      ).rejects.toThrow(/assertDispatchAuthority/i);

      expect(httpCalls).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it('T8-9f (F1): injected adapter mock ignoring beforeDispatch still runs assertDispatchAuthority before execute (0 writes on source revoke)', async () => {
    let mockPosts = 0;
    let srcCredIdToRevoke = '';
    const mockFactory = {
      getAdapterForService: async (serviceName: string) => ({
        execute: async (tool: string) => {
          if (tool === 'slack.search_channels') {
            await db.pool.query(
              `UPDATE service_credentials SET status = 'reconnect_required', status_changed_at = now() WHERE id = $1 AND status = 'active'`,
              [srcCredIdToRevoke],
            );
            return [{ id: 'C12345', name: 'eng', isPrivate: false }];
          }
          if (tool === 'slack.send_message' || tool === 'telegram.send_message') {
            // Intentionally ignores options.beforeDispatch!
            mockPosts += 1;
            return serviceName === 'slack'
              ? { channel: 'C12345', ts: '1734656400.000600' }
              : { chatId: '123456', messageId: 101 };
          }
          throw new Error(`Unexpected tool ${tool}`);
        },
      }),
    };

    const slackCap = createSlackDigestDestinationCapability({
      pool: db.pool,
      encryptionKey: T8_ENCRYPTION_KEY,
      adapterFactory: mockFactory,
    });
    const registry = registerServices(new PluginRegistry(), {
      digestDestinations: new Map([['slack', slackCap]]),
      extraPlugins: [makeSourcePlugin([{ id: '1', title: 'Mock adapter guard' }])],
    });

    srcCredIdToRevoke = await insertEncryptedCred({
      service: 'source_t8',
      userId: alice.id,
      payload: { token: 'src' },
    });
    const slackCredId = await insertEncryptedCred({
      service: 'slack',
      userId: alice.id,
      payload: { botToken: 'xoxb-mock', allowedScope: { channels: ['C12345'] } },
    });
    const fx = await seedV1Run({
      registry,
      destPluginId: 'slack',
      destCredentialId: slackCredId,
      destTarget: { channelId: 'C12345' },
      sourceCredentialId: srcCredIdToRevoke,
    });

    await expect(
      runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver: fx.bindingResolver,
        now: NOW,
      }),
    ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);
    expect(mockPosts).toBe(0);
  });

  it('T8-10: Telegram group chat fails closed when botClient is missing or getChatMember returns false (0 HTTP POSTs)', async () => {
    let tgPosts = 0;
    const srv = await startLoopbackServer((req, res) => {
      if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
        tgPosts += 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { id: -100123456, type: 'supergroup', title: 'Team' } }));
    });

    try {
      const tgCredId = await insertEncryptedCred({
        service: 'telegram',
        userId: alice.id,
        payload: {
          telegramUserId: '123456',
          username: 'alice',
          selectedChats: [{ chatId: '-100123456', title: 'Team', type: 'supergroup' }],
        },
      });
      const base: Omit<GenericDigestConfigV1, 'configHash'> = {
        version: 1,
        workspaceMode: 'personal',
        workspaceId: null,
        sources: [
          {
            pluginId: 'source_t8',
            binding: { pluginId: 'source_t8', bindingKey: 'native:source_t8', credentialId: randomUUID(), identityVersion: 1 },
            params: {},
          },
        ],
        destination: {
          pluginId: 'telegram',
          binding: { pluginId: 'telegram', bindingKey: 'native:telegram', credentialId: tgCredId, identityVersion: 1 },
          target: { chatId: '-100123456' },
        },
        includeAiSummary: false,
      };
      const cfg: GenericDigestConfigV1 = { ...base, configHash: digestHash(base, BASE_RECURRENCE) };

      // (a) Missing botClient -> fail closed
      const capNoBot = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
      });
      await expect(
        capNoBot.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: cfg,
          renderedText: 'Group digest',
          sourceResults: [],
          signal: new AbortController().signal,
          assertDispatchAuthority: async () => {},
        }),
      ).rejects.toThrow(/botClient/);

      // (b) botClient.getChatMember returns false -> fail closed
      const capRejected = createTelegramDigestDestinationCapability({
        pool: db.pool,
        encryptionKey: T8_ENCRYPTION_KEY,
        botToken: T8_TELEGRAM_BOT_TOKEN,
        baseUrl: srv.baseUrl,
        botClient: { getChatMember: async () => false },
      });
      await expect(
        capRejected.deliver({
          userId: alice.id,
          workspaceMode: 'personal',
          workspaceId: null,
          config: cfg,
          renderedText: 'Group digest',
          sourceResults: [],
          signal: new AbortController().signal,
          assertDispatchAuthority: async () => {},
        }),
      ).rejects.toThrow(/thành viên/);

      expect(tgPosts).toBe(0);
    } finally {
      await srv.close();
    }
  });
});

describe('Phase 5.2 T9: persisted schedule kind routing & legacy bridge', () => {
  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
  type Person = Awaited<ReturnType<Db['person']>>;

  let db: Db;
  let alice: Person;
  const runners: ScheduleRunner[] = [];

  beforeAll(async () => {
    // Keep ALL DB CHECK constraints intact (schedules_kind_check, schedules_kind_digest_check).
    db = await createMigratedSchema('digest_engine_t9');
  });

  afterAll(async () => {
    for (const r of runners.splice(0)) {
      await r.stop();
    }
    await db?.close();
  });

  beforeEach(async () => {
    for (const r of runners.splice(0)) {
      await r.stop();
    }
    await db.pool.query('DELETE FROM schedule_runs; DELETE FROM schedules;');
    alice = await db.person('Alice T9');
  });

  async function createConv(workspaceId: string | null = null): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations(id, user_id, workspace_mode, workspace_id, title)
       VALUES($1, $2, $3, $4, 'T9 conv')`,
      [id, alice.id, workspaceId ? 'organization' : 'personal', workspaceId],
    );
    return id;
  }

  async function createPersonalCred(service: string): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
       VALUES($1, $2, $3, NULL, '{}', 'active')`,
      [id, service, alice.id],
    );
    return id;
  }

  async function seedScheduleRow(input: {
    name: string;
    kind: string;
    services: string[];
    dueAtIso: string;
    workspaceMode?: 'personal' | 'organization';
    workspaceId?: string | null;
    digestConfig?: Record<string, unknown> | null;
    digestConfigHash?: string | null;
  }): Promise<ScheduleRow> {
    const convId = await createConv(input.workspaceId ?? null);
    const isPlan = input.kind === 'plan';
    const row = (
      await db.pool.query<ScheduleRow>(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, next_run_at,
           workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
         )
         VALUES($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [
          alice.id,
          convId,
          input.name,
          `Yêu cầu ${input.name}`,
          JSON.stringify(BASE_RECURRENCE),
          input.services,
          input.dueAtIso,
          input.workspaceMode ?? 'personal',
          input.workspaceId ?? null,
          input.kind,
          isPlan ? null : JSON.stringify(input.digestConfig ?? {}),
          isPlan ? null : (input.digestConfigHash ?? 'a'.repeat(64)),
          isPlan ? null : NOW,
        ],
      )
    ).rows[0]!;
    await certifyScheduleFixture(db.pool, row.id);
    return row;
  }

  async function seedOrgJiraFixtures(): Promise<{
    workspaceId: string;
    grantId: string;
    siteId: string;
    atlassianAccountId: string;
  }> {
    const workspaceId = randomUUID();
    const accountId = randomUUID();
    const grantId = randomUUID();
    const siteId = randomUUID();
    const cloudId = `cloud-${randomUUID().slice(0, 8)}`;
    const atlassianAccountId = `atl-${randomUUID().slice(0, 8)}`;

    await db.pool.query(
      `INSERT INTO workspaces(id, name, invite_code, created_by)
       VALUES($1, 'T9 Org', $2, $3)`,
      [workspaceId, `t9-${workspaceId.slice(0, 8)}`, alice.id],
    );
    await db.pool.query(
      `INSERT INTO ati_workspaces(id, slug, status, version, created_by)
       VALUES($1, $2, 'active', 1, $3)`,
      [workspaceId, `t9-${workspaceId.slice(0, 8)}`, alice.id],
    );
    await db.pool.query(
      `INSERT INTO workspace_members(workspace_id, user_id, role, status)
       VALUES($1, $2, 'admin', 'active')`,
      [workspaceId, alice.id],
    );
    await db.pool.query(
      `INSERT INTO ati_workspace_memberships(workspace_id, user_id, role, status)
       VALUES($1, $2, 'admin', 'active')`,
      [workspaceId, alice.id],
    );
    await db.pool.query(
      `INSERT INTO jira_accounts(id, user_id, atlassian_account_id, display_name, status)
       VALUES($1, $2, $3, 'Alice Jira', 'connected')`,
      [accountId, alice.id, atlassianAccountId],
    );
    await db.pool.query(
      `INSERT INTO jira_oauth_grants(id, account_id, scopes, status)
       VALUES($1, $2, '{read:jira-work}', 'active')`,
      [grantId, accountId],
    );
    await db.pool.query(
      `INSERT INTO jira_grant_sites(grant_id, cloud_id, site_url, site_name, product_type)
       VALUES($1, $2, 'https://t9.atlassian.net', 'T9 Jira', 'jira')`,
      [grantId, cloudId],
    );
    await db.pool.query(
      `INSERT INTO ati_workspace_jira_sites(id, workspace_id, cloud_id, site_url, site_name, active, linked_by)
       VALUES($1, $2, $3, 'https://t9.atlassian.net', 'T9 Jira', true, $4)`,
      [siteId, workspaceId, cloudId, alice.id],
    );
    await db.pool.query(
      `INSERT INTO ati_workspace_jira_projects(workspace_id, site_id, cloud_id, numeric_project_id, project_key, project_name, selected)
       VALUES($1, $2, $3, '10001', 'ATI', 'ATI Project', true)`,
      [workspaceId, siteId, cloudId],
    );
    return { workspaceId, grantId, siteId, atlassianAccountId };
  }

  function makeV1Harness(options: {
    onRead?: (signal: AbortSignal) => Promise<{ items: Array<Record<string, unknown>> }>;
    onDeliver?: (signal: AbortSignal) => Promise<{ externalId: string }>;
  } = {}) {
    let readCount = 0;
    let deliverCount = 0;

    const sourcePlugin: ServicePlugin = {
      id: 'trello',
      kind: 'native',
      displayName: 'Trello',
      description: 'Trello V1 source',
      ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeParams: (params) => params,
        validateParams: (params) => (typeof params.boardId === 'string' ? null : 'Invalid boardId'),
        readItems: async (ctx) => {
          readCount += 1;
          if (options.onRead) return options.onRead(ctx.signal);
          return { items: [{ id: 'card-t9', title: 'T9 Card' }] };
        },
      },
    };

    const destPlugin: ServicePlugin = {
      id: 'slack',
      kind: 'native',
      displayName: 'Slack',
      description: 'Slack V1 destination',
      ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        normalizeTarget: (target) => target,
        validateTarget: (target) => (typeof target.channelId === 'string' ? null : 'Invalid channelId'),
        deliver: async (ctx) => {
          deliverCount += 1;
          if (options.onDeliver) return options.onDeliver(ctx.signal);
          return { externalId: '1734656400.000900' };
        },
      },
    };

    const registry = new PluginRegistry();
    registry.register(sourcePlugin);
    registry.register(destPlugin);

    return {
      registry,
      get readCount() {
        return readCount;
      },
      get deliverCount() {
        return deliverCount;
      },
    };
  }

  it('T9-1: routes all 8 legacy digest kinds, 1 V1 digest, and 1 plan cleanly; planner receives ONLY the 1 plan; routes === [legacy, legacy, generic]', async () => {
    const calCredId = await createPersonalCred('mycalendar');
    const ghCredId = await createPersonalCred('github');
    const trCredId = await createPersonalCred('trello');
    const tgCredId = await createPersonalCred('telegram');
    const slackCredId = await createPersonalCred('slack');
    const jiraFx = await seedOrgJiraFixtures();

    // Seed all 8 legacy kinds + 1 V1 digest + 1 plan (10 schedules total)
    const sheetsSched = await seedScheduleRow({
      name: 'Legacy Sheets',
      kind: 'sheets_digest',
      services: ['sheets', 'slack'],
      dueAtIso: '2026-12-21T01:00:00.000Z',
      digestConfig: { spreadsheetId: 'sp-1', sheetName: 'Sheet1', range: 'A1:B5' },
    });
    const calendarSched = await seedScheduleRow({
      name: 'Legacy Calendar',
      kind: 'calendar_digest',
      services: ['calendar', 'slack'],
      dueAtIso: '2026-12-21T01:00:01.000Z',
      digestConfig: { credentialId: calCredId, source: 'mycalendar', version: 1, calendars: [] },
    });
    const githubSched = await seedScheduleRow({
      name: 'Legacy GitHub',
      kind: 'github_digest',
      services: ['github', 'slack'],
      dueAtIso: '2026-12-21T01:00:02.000Z',
      digestConfig: { credentialId: ghCredId, githubUserId: 'gh-1', repos: ['acme/api'] },
    });
    const trelloSched = await seedScheduleRow({
      name: 'Legacy Trello',
      kind: 'trello_digest',
      services: ['trello', 'slack'],
      dueAtIso: '2026-12-21T01:00:03.000Z',
      digestConfig: { credentialId: trCredId, trelloMemberId: 'tm-1', boards: ['BOARD1'] },
    });
    const notionSched = await seedScheduleRow({
      name: 'Legacy Notion',
      kind: 'notion_digest',
      services: ['notion', 'slack'],
      dueAtIso: '2026-12-21T01:00:04.000Z',
      digestConfig: { workspaceId: 'notion-ws-1', databases: [] },
    });
    const myjiraSched = await seedScheduleRow({
      name: 'Legacy MyJira',
      kind: 'myjira_digest',
      services: ['myjira', 'slack'],
      dueAtIso: '2026-12-21T01:00:05.000Z',
      workspaceMode: 'organization',
      workspaceId: jiraFx.workspaceId,
      digestConfig: {
        workspaceId: jiraFx.workspaceId,
        grantId: jiraFx.grantId,
        atlassianAccountId: jiraFx.atlassianAccountId,
        projects: [{ siteId: jiraFx.siteId, projectKey: 'ATI' }],
      },
    });
    const telegramSched = await seedScheduleRow({
      name: 'Legacy Telegram',
      kind: 'telegram_digest',
      services: ['trello', 'telegram'],
      dueAtIso: '2026-12-21T01:00:06.000Z',
      digestConfig: {
        credentialId: tgCredId,
        telegramUserId: '123456',
        chatId: '123456',
        sources: [{ service: 'trello', tool: 'trello.search_cards', args: {} }],
      },
    });
    const slackSched = await seedScheduleRow({
      name: 'Legacy Slack',
      kind: 'slack_digest',
      services: ['trello', 'slack'],
      dueAtIso: '2026-12-21T01:00:07.000Z',
      digestConfig: {
        destination: 'slack',
        slackCredentialId: slackCredId,
        channelId: 'C12345',
        sources: [{ service: 'trello', tool: 'trello.search_cards', args: {} }],
      },
    });

    // V1 generic digest schedule (backed by real T7 runGenericDigest)
    const v1Base: Omit<GenericDigestConfigV1, 'configHash'> = {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      sources: [
        {
          pluginId: 'trello',
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: trCredId,
            identityVersion: 1,
          },
          params: { boardId: 'BOARD1' },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: slackCredId,
          identityVersion: 1,
        },
        target: { channelId: 'C12345' },
      },
      includeAiSummary: false,
    };
    const v1Hash = digestHash(v1Base, BASE_RECURRENCE);
    const v1Config: GenericDigestConfigV1 = { ...v1Base, configHash: v1Hash };
    const v1Sched = await seedScheduleRow({
      name: 'V1 Generic Digest',
      kind: 'digest',
      services: ['trello', 'slack'],
      dueAtIso: '2026-12-21T01:00:08.000Z',
      digestConfig: v1Config as unknown as Record<string, unknown>,
      digestConfigHash: v1Hash,
    });

    const planSched = await seedScheduleRow({
      name: 'Normal Plan',
      kind: 'plan',
      services: ['calendar', 'slack'],
      dueAtIso: '2026-12-21T01:00:09.000Z',
    });

    const harness = makeV1Harness();
    const bindingResolver: GenericDigestBindingResolver = {
      async resolveSource() {
        return {
          ok: true,
          binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: trCredId, identityVersion: 1 },
          params: { boardId: 'BOARD1' },
        };
      },
      async resolveDestination() {
        return {
          ok: true,
          binding: { pluginId: 'slack', bindingKey: 'native:slack', credentialId: slackCredId, identityVersion: 1 },
          target: { channelId: 'C12345' },
        };
      },
    };
    const genericRunner = createGenericDigestRunner({
      pool: db.pool,
      pluginRegistry: harness.registry,
      bindingResolver,
      now: NOW,
    });

    const plannerCalls: RunToPlan[] = [];
    const legacyHits = {
      sheets_digest: 0,
      calendar_digest: 0,
      github_digest: 0,
      trello_digest: 0,
      notion_digest: 0,
      myjira_digest: 0,
      telegram_digest: 0,
      slack_digest: 0,
    };
    const routes: Array<'legacy' | 'generic'> = [];

    const scheduleSvc = new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE });
    const planRunSpy: PlanRun = async (run, convId) => {
      plannerCalls.push(run);
      return {
        async persist(client) {
          const planId = (
            await client.query(
              "INSERT INTO plans(conv_id,plan_json,plan_hash,expires_at) VALUES($1,'{}','h',now()+interval '30 minutes') RETURNING id",
              [convId],
            )
          ).rows[0].id as string;
          return { state: 'planned', planId };
        },
        afterCommit() {},
      };
    };

    const runner = new ScheduleRunner({
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      now: () => new Date('2026-12-21T01:00:30.000Z'),
      planRun: planRunSpy,
      jiraLlmEgressEnabled: true,
      recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
      sheetsDigestRunner: {
        executeDigest: async () => {
          legacyHits.sheets_digest += 1;
          return { status: 'digest_sent', text: 'sheets ok', delivery: { destination: 'slack' } as any };
        },
      } as any,
      runDigest: async () => {
        legacyHits.calendar_digest += 1;
        return { state: 'digest_sent' as const, messageText: 'cal ok', delivery: { destination: 'slack' } as any };
      },
      runGithubDigest: async () => {
        legacyHits.github_digest += 1;
        routes.push('legacy');
        return { state: 'digest_sent', text: 'gh ok', delivery: { destination: 'slack' } as any };
      },
      runTrelloDigest: async () => {
        legacyHits.trello_digest += 1;
        routes.push('legacy');
        return { state: 'digest_sent', text: 'trello ok', delivery: { destination: 'slack' } as any };
      },
      runNotionDigest: async () => {
        legacyHits.notion_digest += 1;
        return { state: 'digest_sent', text: 'notion ok', delivery: { destination: 'slack' } as any };
      },
      runJiraDigest: async () => {
        legacyHits.myjira_digest += 1;
        return { state: 'digest_sent', text: 'jira ok', delivery: { destination: 'slack' } as any };
      },
      executeDigestRun: async () => {
        legacyHits.telegram_digest += 1;
        return { status: 'digest_sent', digestText: 'tg ok', delivery: { destination: 'telegram' } as any };
      },
      executeSlackDigestRun: async () => {
        legacyHits.slack_digest += 1;
        return { status: 'digest_sent', digestText: 'slack ok', delivery: { destination: 'slack' } as any };
      },
      runGenericDigest: async (runId, signal) => {
        routes.push('generic');
        return genericRunner.runGenericDigest(runId, signal);
      },
    });
    runners.push(runner);

    // DUE_PER_TICK is 5, so 2 ticks process all 10 due schedules in due_at order.
    await runner.tick();
    await runner.tick();

    // Planner received ONLY the 1 plan schedule and ZERO digest schedules.
    expect(plannerCalls.map((c) => c.scheduleId)).toEqual([planSched.id]);

    // Every single one of the 8 legacy digest kinds hit its designated legacy runner exactly once.
    expect(legacyHits).toEqual({
      sheets_digest: 1,
      calendar_digest: 1,
      github_digest: 1,
      trello_digest: 1,
      notion_digest: 1,
      myjira_digest: 1,
      telegram_digest: 1,
      slack_digest: 1,
    });

    // Legacy GitHub, legacy Trello, and V1 generic digest routed in exact order.
    expect(routes).toEqual(['legacy', 'legacy', 'generic']);
    expect(harness.readCount).toBe(1);
    expect(harness.deliverCount).toBe(1);

    // Persisted V1 schedule ID, config, hash, version, and history untouched (no transform on read).
    const v1After = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [v1Sched.id])).rows[0]!;
    expect(v1After.id).toBe(v1Sched.id);
    expect(v1After.kind).toBe('digest');
    expect(v1After.version).toBe(v1Sched.version);
    expect(v1After.digest_config).toEqual(v1Config);
    expect(v1After.digest_config_hash).toBe(v1Hash);

    const v1Run = (await db.pool.query('SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1', [v1Sched.id])).rows[0];
    expect(v1Run.status).toBe('digest_sent');
    expect(v1Run.delivery).toMatchObject({ externalId: '1734656400.000900' });

    // Confirm all legacy schedule rows also kept their original ID, kind, version, digest_config, and digest_config_hash.
    for (const s of [sheetsSched, calendarSched, githubSched, trelloSched, notionSched, myjiraSched, telegramSched, slackSched]) {
      const latest = (
        await db.pool.query<ScheduleRow>(
          'SELECT id, kind, version, digest_config, digest_config_hash FROM schedules WHERE id = $1',
          [s.id],
        )
      ).rows[0]!;
      expect(latest).toEqual({
        id: s.id,
        kind: s.kind,
        version: s.version,
        digest_config: s.digest_config,
        digest_config_hash: s.digest_config_hash,
      });
    }
  });

  it('T9-2: fails closed for unknown kind at dispatch boundary and for V1 digest with invalid config or missing runner (0 planner/read/deliver calls)', async () => {
    const trCredId = await createPersonalCred('trello');
    const slackCredId = await createPersonalCred('slack');

    const v1Base: Omit<GenericDigestConfigV1, 'configHash'> = {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      sources: [
        {
          pluginId: 'trello',
          binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: trCredId, identityVersion: 1 },
          params: { boardId: 'BOARD1' },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: { pluginId: 'slack', bindingKey: 'native:slack', credentialId: slackCredId, identityVersion: 1 },
        target: { channelId: 'C12345' },
      },
      includeAiSummary: false,
    };
    const v1Hash = digestHash(v1Base, BASE_RECURRENCE);
    const v1Sched = await seedScheduleRow({
      name: 'V1 Invalid Config Test',
      kind: 'digest',
      services: ['trello', 'slack'],
      dueAtIso: '2026-12-21T01:00:00.000Z',
      digestConfig: { ...v1Base, configHash: v1Hash },
      digestConfigHash: v1Hash,
    });

    let plannerCalls = 0;
    let genericCalls = 0;
    const scheduleSvc = new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE });
    const runner = new ScheduleRunner({
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      now: () => new Date('2026-12-21T01:00:30.000Z'),
      planRun: async () => {
        plannerCalls += 1;
        return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
      },
      recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
      runGenericDigest: async () => {
        genericCalls += 1;
        return { externalId: 'should-never-run' };
      },
    });
    runners.push(runner);

    // (a) Invalid V1 config at dispatch boundary -> fail closed before calling runGenericDigest
    const runConv1 = await createConv();
    const runId1 = (
      await db.pool.query(
        "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id) VALUES($1,1,'manual',$2,'planning',$3) RETURNING id",
        [v1Sched.id, NOW, runConv1],
      )
    ).rows[0].id as string;
    const msgId1 = (
      await db.pool.query(
        "INSERT INTO messages(conv_id,role,content,metadata) VALUES($1,'user','run',$2) RETURNING id",
        [runConv1, JSON.stringify({ type: 'schedule_run', scheduleId: v1Sched.id, runId: runId1, name: v1Sched.name, dueAt: NOW.toISOString(), trigger: 'manual' })],
      )
    ).rows[0].id as string;

    const invalidStarted: StartedScheduleRun = {
      toPlan: {
        runId: runId1,
        scheduleId: v1Sched.id,
        scheduleVersion: 1,
        userId: alice.id,
        name: v1Sched.name,
        request: v1Sched.request,
        dueAt: NOW,
        trigger: 'manual',
        services: v1Sched.services,
        workspaceId: null,
        workspaceMode: 'personal',
        timeZone: APP_TIME_ZONE,
      },
      convId: runConv1,
      messageId: msgId1,
      scheduleRow: v1Sched,
      kind: 'digest',
      recurrence: BASE_RECURRENCE,
      digestConfig: { broken: true },
      digestConfigHash: v1Hash,
    };

    expect(await runner.dispatchStartedRun(runId1, invalidStarted)).toBe('generic');
    expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [runId1])).rows[0].status).toBe('blocked');
    expect(plannerCalls).toBe(0);
    expect(genericCalls).toBe(0);

    // (b) Unknown kind at dispatch boundary (DB CHECK constraint intact) -> fail closed
    const runConv2 = await createConv();
    const runId2 = (
      await db.pool.query(
        "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id) VALUES($1,1,'manual',$2,'planning',$3) RETURNING id",
        [v1Sched.id, NOW, runConv2],
      )
    ).rows[0].id as string;
    const msgId2 = (
      await db.pool.query(
        "INSERT INTO messages(conv_id,role,content,metadata) VALUES($1,'user','run',$2) RETURNING id",
        [runConv2, JSON.stringify({ type: 'schedule_run', scheduleId: v1Sched.id, runId: runId2, name: v1Sched.name, dueAt: NOW.toISOString(), trigger: 'manual' })],
      )
    ).rows[0].id as string;

    expect(
      await runner.dispatchStartedRun(runId2, {
        ...invalidStarted,
        toPlan: { ...invalidStarted.toPlan, runId: runId2 },
        convId: runConv2,
        messageId: msgId2,
        kind: 'unrecognized_digest_v99',
      }),
    ).toBe('unknown');
    expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [runId2])).rows[0].status).toBe('blocked');
    expect(plannerCalls).toBe(0);
    expect(genericCalls).toBe(0);
  });

  it('T9-3: stop() aborts V1 digest while reading (interrupted, 0 deliveries) and while delivering (needs_attention preserved, no duplicate delivery)', async () => {
    const trCredId = await createPersonalCred('trello');
    const slackCredId = await createPersonalCred('slack');

    const v1Base: Omit<GenericDigestConfigV1, 'configHash'> = {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      sources: [
        {
          pluginId: 'trello',
          binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: trCredId, identityVersion: 1 },
          params: { boardId: 'BOARD1' },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: { pluginId: 'slack', bindingKey: 'native:slack', credentialId: slackCredId, identityVersion: 1 },
        target: { channelId: 'C12345' },
      },
      includeAiSummary: false,
    };
    const v1Hash = digestHash(v1Base, BASE_RECURRENCE);
    const v1Config: GenericDigestConfigV1 = { ...v1Base, configHash: v1Hash };
    const v1Sched = await seedScheduleRow({
      name: 'V1 Stop Test',
      kind: 'digest',
      services: ['trello', 'slack'],
      dueAtIso: '2026-12-21T01:00:00.000Z',
      digestConfig: v1Config as unknown as Record<string, unknown>,
      digestConfigHash: v1Hash,
    });

    const bindingResolver: GenericDigestBindingResolver = {
      async resolveSource() {
        return {
          ok: true,
          binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: trCredId, identityVersion: 1 },
          params: { boardId: 'BOARD1' },
        };
      },
      async resolveDestination() {
        return {
          ok: true,
          binding: { pluginId: 'slack', bindingKey: 'native:slack', credentialId: slackCredId, identityVersion: 1 },
          target: { channelId: 'C12345' },
        };
      },
    };
    const scheduleSvc = new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE });

    // (a) stop() while reading
    {
      const readEntered = deferred<void>();
      let readSignalAborted = false;
      const harness = makeV1Harness({
        onRead: (signal) => {
          readEntered.resolve();
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              readSignalAborted = true;
              reject(new Error('aborted'));
            }, { once: true });
          });
        },
      });
      const genericRunner = createGenericDigestRunner({
        pool: db.pool,
        pluginRegistry: harness.registry,
        bindingResolver,
        now: NOW,
      });
      const r = new ScheduleRunner({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => new Date('2026-12-21T01:00:30.000Z'),
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
        runGenericDigest: genericRunner.runGenericDigest,
      });
      runners.push(r);

      const runId = (
        await db.pool.query(
          "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning') RETURNING id",
          [v1Sched.id, NOW],
        )
      ).rows[0].id as string;

      const job = r.planNow(runId);
      await readEntered.promise;
      await r.stop();
      await job;

      expect(readSignalAborted).toBe(true);
      expect(harness.deliverCount).toBe(0);
      const runRow = (await db.pool.query('SELECT status, delivery_started_at FROM schedule_runs WHERE id=$1', [runId])).rows[0];
      expect(runRow.status).toBe('interrupted');
      expect(runRow.delivery_started_at).toBeNull();
    }

    // (b) stop() while delivering (after durable dispatch marker committed)
    {
      const deliverEntered = deferred<void>();
      let deliverSignalAborted = false;
      const harness = makeV1Harness({
        onDeliver: (signal) => {
          deliverEntered.resolve();
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              deliverSignalAborted = true;
              reject(new Error('aborted during deliver'));
            }, { once: true });
          });
        },
      });
      const genericRunner = createGenericDigestRunner({
        pool: db.pool,
        pluginRegistry: harness.registry,
        bindingResolver,
        now: NOW,
      });
      const r = new ScheduleRunner({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => new Date('2026-12-21T01:00:30.000Z'),
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
        runGenericDigest: genericRunner.runGenericDigest,
      });
      runners.push(r);

      const runId = (
        await db.pool.query(
          "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning') RETURNING id",
          [v1Sched.id, NOW],
        )
      ).rows[0].id as string;

      const job = r.planNow(runId);
      await deliverEntered.promise;
      await r.stop();
      await job;

      expect(deliverSignalAborted).toBe(true);
      expect(harness.deliverCount).toBe(1);
      const runRow = (await db.pool.query('SELECT status, delivery_started_at FROM schedule_runs WHERE id=$1', [runId])).rows[0];
      expect(runRow.status).toBe('needs_attention');
      expect(runRow.delivery_started_at).not.toBeNull();
    }
  });

  it('T9-4: handles pre-dispatch stop() race, commit_uncertain best-effort reconcile, and unexpected errors before vs after delivery_started_at', async () => {
    const trCredId = await createPersonalCred('trello');
    const slackCredId = await createPersonalCred('slack');

    const v1Base: Omit<GenericDigestConfigV1, 'configHash'> = {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      sources: [
        {
          pluginId: 'trello',
          binding: { pluginId: 'trello', bindingKey: 'native:trello', credentialId: trCredId, identityVersion: 1 },
          params: { boardId: 'BOARD1' },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: { pluginId: 'slack', bindingKey: 'native:slack', credentialId: slackCredId, identityVersion: 1 },
        target: { channelId: 'C12345' },
      },
      includeAiSummary: false,
    };
    const v1Hash = digestHash(v1Base, BASE_RECURRENCE);
    const v1Config: GenericDigestConfigV1 = { ...v1Base, configHash: v1Hash };
    const v1Sched = await seedScheduleRow({
      name: 'V1 T9-4 Hardening',
      kind: 'digest',
      services: ['trello', 'slack'],
      dueAtIso: '2026-12-21T01:00:00.000Z',
      digestConfig: v1Config as unknown as Record<string, unknown>,
      digestConfigHash: v1Hash,
    });
    const scheduleSvc = new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE });

    const seedManualRun = async (): Promise<{ runId: string; convId: string; msgId: string; started: StartedScheduleRun }> => {
      const runConvId = await createConv();
      const runId = (
        await db.pool.query(
          "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id) VALUES($1,1,'manual',$2,'planning',$3) RETURNING id",
          [v1Sched.id, NOW, runConvId],
        )
      ).rows[0].id as string;
      const msgId = (
        await db.pool.query(
          "INSERT INTO messages(conv_id,role,content,metadata) VALUES($1,'user','run',$2) RETURNING id",
          [runConvId, JSON.stringify({ type: 'schedule_run', scheduleId: v1Sched.id, runId, name: v1Sched.name, dueAt: NOW.toISOString(), trigger: 'manual' })],
        )
      ).rows[0].id as string;
      return {
        runId,
        convId: runConvId,
        msgId,
        started: {
          toPlan: {
            runId,
            scheduleId: v1Sched.id,
            scheduleVersion: 1,
            userId: alice.id,
            name: v1Sched.name,
            request: v1Sched.request,
            dueAt: NOW,
            trigger: 'manual',
            services: v1Sched.services,
            workspaceId: null,
            workspaceMode: 'personal',
            timeZone: APP_TIME_ZONE,
          },
          convId: runConvId,
          messageId: msgId,
          scheduleRow: v1Sched,
          kind: 'digest',
          recurrence: BASE_RECURRENCE,
          digestConfig: v1Config as unknown as Record<string, unknown>,
          digestConfigHash: v1Hash,
        },
      };
    };

    // (a) stop() racing before executeGenericDigestOne starts -> interrupted with 0 reads/deliveries
    {
      let runnerCalls = 0;
      const r = new ScheduleRunner({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => new Date('2026-12-21T01:00:30.000Z'),
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
        runGenericDigest: async () => {
          runnerCalls += 1;
          return { externalId: 'should-never-run' };
        },
      });
      runners.push(r);

      const { runId, convId, started } = await seedManualRun();
      await r.stop();
      await r.dispatchStartedRun(runId, started);

      expect(runnerCalls).toBe(0);
      const runRow = (await db.pool.query('SELECT status, error, delivery_started_at FROM schedule_runs WHERE id=$1', [runId])).rows[0];
      expect(runRow).toMatchObject({
        status: 'interrupted',
        error: 'Máy chủ dừng khi đang lập kế hoạch.',
        delivery_started_at: null,
      });
      const msgs = (await db.pool.query('SELECT role, content, metadata FROM messages WHERE conv_id=$1 ORDER BY created_at, id', [convId])).rows;
      expect(msgs.at(-1)).toMatchObject({ role: 'system', metadata: { type: 'planning_error' } });
    }

    // (b) GenericDigestUncertainDeliveryError with commit_uncertain reconciles planning+delivery_started_at to needs_attention
    {
      const { runId, convId, started } = await seedManualRun();
      const r = new ScheduleRunner({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => new Date('2026-12-21T01:00:30.000Z'),
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
        runGenericDigest: async (id) => {
          await db.pool.query('UPDATE schedule_runs SET delivery_started_at = now() WHERE id = $1', [id]);
          throw new GenericDigestUncertainDeliveryError(
            id,
            'commit_uncertain',
            'Database commit acknowledgement was lost for digest delivery state.',
          );
        },
      });
      runners.push(r);

      await r.dispatchStartedRun(runId, started);

      const runRow = (await db.pool.query('SELECT status, delivery_started_at FROM schedule_runs WHERE id=$1', [runId])).rows[0];
      expect(runRow.status).toBe('needs_attention');
      expect(runRow.delivery_started_at).not.toBeNull();
      const msgs = (await db.pool.query('SELECT role, content, metadata FROM messages WHERE conv_id=$1 ORDER BY created_at, id', [convId])).rows;
      expect(msgs.at(-1)).toMatchObject({ role: 'system', metadata: { type: 'planning_error' } });
    }

    // (c) Unexpected non-typed error BEFORE delivery_started_at -> digest_failed
    {
      const { runId, convId, started } = await seedManualRun();
      const r = new ScheduleRunner({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => new Date('2026-12-21T01:00:30.000Z'),
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
        runGenericDigest: async () => {
          throw new Error('unexpected pre-dispatch crash');
        },
      });
      runners.push(r);

      await r.dispatchStartedRun(runId, started);

      const runRow = (await db.pool.query('SELECT status, delivery_started_at FROM schedule_runs WHERE id=$1', [runId])).rows[0];
      expect(runRow.status).toBe('digest_failed');
      expect(runRow.delivery_started_at).toBeNull();
      const msgs = (await db.pool.query('SELECT role, content, metadata FROM messages WHERE conv_id=$1 ORDER BY created_at, id', [convId])).rows;
      expect(msgs.at(-1)).toMatchObject({ role: 'system', metadata: { type: 'planning_error' } });
    }

    // (d) Unexpected non-typed error AFTER delivery_started_at -> needs_attention (marker preserved)
    {
      const { runId, convId, started } = await seedManualRun();
      const r = new ScheduleRunner({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => new Date('2026-12-21T01:00:30.000Z'),
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => scheduleSvc.recordState(client, row, at),
        runGenericDigest: async (id) => {
          await db.pool.query('UPDATE schedule_runs SET delivery_started_at = now() WHERE id = $1', [id]);
          throw new Error('unexpected post-dispatch crash');
        },
      });
      runners.push(r);

      await r.dispatchStartedRun(runId, started);

      const runRow = (await db.pool.query('SELECT status, delivery_started_at FROM schedule_runs WHERE id=$1', [runId])).rows[0];
      expect(runRow.status).toBe('needs_attention');
      expect(runRow.delivery_started_at).not.toBeNull();
      const msgs = (await db.pool.query('SELECT role, content, metadata FROM messages WHERE conv_id=$1 ORDER BY created_at, id', [convId])).rows;
      expect(msgs.at(-1)).toMatchObject({ role: 'system', metadata: { type: 'planning_error' } });
    }
  });
});

describe('Phase 5.2 T10: GENERIC_DIGEST_CREATE_ENABLED=off keeps existing V1 runnable, recoverable, and manageable on same PG DB', () => {
  let db: Awaited<ReturnType<typeof createMigratedSchema>>;
  let alice: Awaited<ReturnType<Awaited<ReturnType<typeof createMigratedSchema>>['person']>>;
  const runners: ScheduleRunner[] = [];

  beforeAll(async () => {
    db = await createMigratedSchema('digest_engine_t10');
    alice = await db.person('t10-alice@example.com');
  });

  afterAll(async () => {
    for (const r of runners) await r.stop().catch(() => {});
    await db?.close();
  });

  it('creates V1 while ON, then runs tick, retry_new_run, edit->refresh->confirm, and pause->reauthorize->confirm->resume via createScheduleRuntime with flag OFF and lazy getters', async () => {
    const fixedNow = new Date('2026-12-21T01:00:30.000Z');
    const deliveredTexts: string[] = [];
    const plannerCalls: string[] = [];

    const trelloCredId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO service_credentials(service, user_id, workspace_id, config, status)
         VALUES ('trello', $1, NULL, '{}'::jsonb, 'active') RETURNING id`,
        [alice.id],
      )
    ).rows[0]!.id;
    const slackCredId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO service_credentials(service, user_id, workspace_id, config, status)
         VALUES ('slack', $1, NULL, '{}'::jsonb, 'active') RETURNING id`,
        [alice.id],
      )
    ).rows[0]!.id;

    const reg = new PluginRegistry();
    reg.register({
      id: 'trello',
      kind: 'native',
      displayName: 'Trello',
      description: 'Trello source',
      ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateParams: () => null,
        readItems: async () => ({
          items: [{ id: 'card-t10', title: 'T10 verified card', url: 'https://trello.com/c/t10' }],
        }),
      },
    });
    reg.register({
      id: 'slack',
      kind: 'native',
      displayName: 'Slack',
      description: 'Slack destination',
      ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateTarget: (t) => (typeof t.channelId === 'string' && t.channelId ? null : 'Missing channelId'),
        deliver: async ({ renderedText }) => {
          deliveredTexts.push(renderedText);
          return { externalId: `1700000000.000${deliveredTexts.length}` };
        },
      },
    });

    const resolver: GenericDigestBindingResolver = {
      async resolveSource() {
        return {
          ok: true,
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: trelloCredId,
            identityVersion: 1,
            scopeHash: 'scope-t10-trello',
          },
          params: { boardId: 'BOARD_T10' },
        };
      },
      async resolveDestination() {
        return {
          ok: true,
          binding: {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: slackCredId,
            identityVersion: 1,
            scopeHash: 'scope-t10-slack',
          },
          target: { channelId: 'C_T10' },
        };
      },
    };

    const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const convId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode) VALUES ($1, 'personal') RETURNING id`,
        [alice.id],
      )
    ).rows[0]!.id;

    const candidate = buildGenericDigestCandidate({
      config: {
        version: 1,
        workspaceMode: 'personal',
        workspaceId: null,
        sources: [
          {
            pluginId: 'trello',
            binding: {
              pluginId: 'trello',
              bindingKey: 'native:trello',
              credentialId: trelloCredId,
              identityVersion: 1,
              scopeHash: 'scope-t10-trello',
            },
            params: { boardId: 'BOARD_T10' },
          },
        ],
        destination: {
          pluginId: 'slack',
          binding: {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: slackCredId,
            identityVersion: 1,
            scopeHash: 'scope-t10-slack',
          },
          target: { channelId: 'C_T10' },
        },
        includeAiSummary: false,
      },
      recurrence,
      plugins: reg.list(),
      now: fixedNow,
      timeZone: APP_TIME_ZONE,
    });
    expect(candidate.canAutoDigest).toBe(true);
    if (!candidate.canAutoDigest) return;

    const proposalMsgId = (
      await new MessageRepo(db.pool).createMessage(convId, 'assistant', 'Tạo lịch T10', {
        type: 'schedule_proposal',
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Lịch T10',
          request: 'Gửi thẻ Trello lên Slack',
          recurrence,
          summary: 'Tạo lịch T10',
        },
        scheduleId: null,
        baseVersion: null,
        services: ['trello', 'slack'],
        nextRuns: [],
        timeZone: APP_TIME_ZONE,
        previous: null,
        digestCandidate: candidate,
        expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
      })
    ).id;

    // 1. Create V1 schedule while flag is ON
    const onRuntime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      genericDigestCreateEnabled: true,
      pluginRegistry: reg,
      genericDigestBindingResolver: resolver,
      now: () => fixedNow,
    })!;
    runners.push(onRuntime.runner);

    const created = await onRuntime.service.confirmProposal({
      userId: alice.id,
      convId,
      messageId: proposalMsgId,
      now: fixedNow,
      approvalMode: 'auto_digest',
      expectedConfigHash: candidate.configHash,
    });
    const scheduleId = created.schedule.id;
    expect(created.schedule.kind).toBe('digest');

    // 2. Instantiate OFF runtime with lazy getters assigned AFTER createScheduleRuntime
    let lateRegistry: PluginRegistry | undefined;
    let lateResolver: GenericDigestBindingResolver | undefined;
    const offRuntime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      genericDigestCreateEnabled: false,
      getPluginRegistry: () => lateRegistry,
      getGenericDigestBindingResolver: () => lateResolver,
      now: () => fixedNow,
      planRun: async (run) => {
        plannerCalls.push(run.scheduleId);
        throw new Error('planner must not be called');
      },
    })!;
    runners.push(offRuntime.runner);
    lateRegistry = reg;
    lateResolver = resolver;

    // 3. Make schedule due and run via tick() -> real runGenericDigest delivers
    await db.pool.query('UPDATE schedules SET next_run_at = $1 WHERE id = $2', ['2026-12-21T01:00:00Z', scheduleId]);
    await offRuntime.runner.tick();
    expect(plannerCalls).toEqual([]);
    expect(deliveredTexts).toHaveLength(1);
    expect(deliveredTexts[0]).toContain('T10 verified card');

    // 4. Uncertain V1 delivery -> retry_new_run executes real runGenericDigest via planNow
    const uncertainConvId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode) VALUES ($1, 'personal') RETURNING id`,
        [alice.id],
      )
    ).rows[0]!.id;
    const uncertainRunId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedule_runs(
           schedule_id, schedule_version, trigger, due_at, status, conv_id,
           delivery_started_at, dispatched_config, dispatched_config_hash, error
         )
         VALUES ($1, $2, 'scheduled', $3, 'needs_attention', $4, $3, $5::jsonb, $6, 'DIGEST_DELIVERY_UNKNOWN: timeout')
         RETURNING id`,
        [scheduleId, created.schedule.version, fixedNow, uncertainConvId, JSON.stringify(candidate.config), candidate.configHash],
      )
    ).rows[0]!.id;

    const resolved = await offRuntime.service.resolveRunDelivery({
      userId: alice.id,
      runId: uncertainRunId,
      resolution: 'retry_new_run',
      confirmDuplicateRisk: true,
      now: fixedNow,
    });
    expect(resolved.followUpRun?.id).toBeTruthy();
    await vi.waitFor(async () => {
      const retryRow = (await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [resolved.followUpRun!.id])).rows[0];
      expect(retryRow?.status).toBe('digest_sent');
    }, { timeout: 5_000, interval: 50 });
    expect(deliveredTexts).toHaveLength(2);
    expect(plannerCalls).toEqual([]);

    // 5. Pause -> reauthorize-preview -> refresh-preview -> confirm -> resume while flag is OFF
    const paused1 = await offRuntime.service.setStatus({
      userId: alice.id,
      scheduleId,
      action: 'pause',
      version: created.schedule.version,
      now: fixedNow,
    });
    const reauth = await offRuntime.service.createReauthorizePreview({
      userId: alice.id,
      scheduleId,
      now: fixedNow,
    });
    const reauthCand = reauth.candidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;
    const refreshed = await offRuntime.service.refreshGenericDigestPreview({
      userId: alice.id,
      convId,
      messageId: reauth.proposalMessageId,
      expectedConfigHash: reauthCand.configHash,
      includeAiSummary: true,
      focus: 'Tóm tắt ngắn',
      now: fixedNow,
    });
    const refreshedCand = refreshed.metadata.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;
    expect(refreshedCand.configHash).not.toBe(candidate.configHash);

    const confirmed = await offRuntime.service.confirmProposal({
      userId: alice.id,
      convId,
      messageId: refreshed.proposalMessageId,
      now: fixedNow,
      approvalMode: 'auto_digest',
      expectedConfigHash: refreshedCand.configHash,
    });
    expect(confirmed.schedule.id).toBe(scheduleId);
    expect((confirmed.schedule.digest as { config?: GenericDigestConfigV1 } | undefined)?.config?.configHash).toBe(refreshedCand.configHash);

    const paused2 = await offRuntime.service.setStatus({
      userId: alice.id,
      scheduleId,
      action: 'pause',
      version: confirmed.schedule.version,
      now: fixedNow,
    });
    expect(paused1.schedule.status).toBe('paused');
    const resumed = await offRuntime.service.setStatus({
      userId: alice.id,
      scheduleId,
      action: 'resume',
      version: paused2.schedule.version,
      now: fixedNow,
    });
    expect(resumed.schedule.status).toBe('active');
    expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(1);
  }, 20_000);
});

describe('F4 · P2-04: real genericDigestBindingResolver end-to-end (Slack & Telegram)', () => {
  const F4_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
  type Person = Awaited<ReturnType<Db['person']>>;

  let db: Db;
  let alice: Person;

  beforeAll(async () => {
    db = await createMigratedSchema('f4_real_resolver_e2e');
    alice = await db.person('F4 Alice');
  });

  afterAll(async () => {
    await db.close();
  });

  async function startMockSlackServer(options: {
    pages: Array<{ channels: Array<{ id: string; name: string; is_private?: boolean; is_member?: boolean }>; nextCursor?: string }>;
    infoById: Record<string, { id: string; name: string; is_archived?: boolean }>;
    posts: Array<{ channel: string; text: string }>;
  }) {
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname.endsWith('/conversations.list')) {
          const cursor = url.searchParams.get('cursor') ?? '';
          const idx = cursor ? Number(cursor.replace('p', '')) : 0;
          const page = options.pages[idx] ?? { channels: [], nextCursor: '' };
          res.end(JSON.stringify({
            ok: true,
            channels: page.channels,
            response_metadata: { next_cursor: page.nextCursor ?? '' },
          }));
          return;
        }
        if (url.pathname.endsWith('/conversations.info')) {
          const chId = url.searchParams.get('channel') ?? '';
          const info = options.infoById[chId];
          if (info) {
            res.end(JSON.stringify({ ok: true, channel: info }));
          } else {
            res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
          }
          return;
        }
        if (url.pathname.endsWith('/chat.postMessage')) {
          const parsed = JSON.parse(body || '{}');
          options.posts.push({ channel: String(parsed.channel), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, channel: parsed.channel, ts: '1700000001.000202' }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  async function startMockTelegramServer(posts: Array<{ chat_id: string; text: string }>) {
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if ((req.url ?? '').includes('/getChat')) {
          const parsed = JSON.parse(body || '{}');
          const id = Number(parsed.chat_id);
          res.end(JSON.stringify({ ok: true, result: { id, type: id < 0 ? 'supergroup' : 'private', title: 'Alpha Ops' } }));
          return;
        }
        if ((req.url ?? '').includes('/sendMessage')) {
          const parsed = JSON.parse(body || '{}');
          const id = Number(parsed.chat_id);
          posts.push({ chat_id: String(parsed.chat_id), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, result: { message_id: 901, date: 1734656400, chat: { id, type: id < 0 ? 'supergroup' : 'private' } } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  function makeNativeSourcePlugin(id = 'trello'): ServicePlugin {
    return {
      id,
      kind: 'native',
      displayName: 'Trello',
      description: 'Native source fixture',
      ui: { category: 'pm', iconKey: id, connectMode: 'oauth2' },
      resolveRuntime: async () => ({
        pluginId: id,
        tools: [],
        bindings: {
          [`native:${id}`]: {
            pluginId: id,
            bindingKey: `native:${id}`,
            credentialId: `cred-${id}-f4`,
            identityVersion: 1,
            scopeHash: `scope-${id}-f4`,
          },
        },
        toolBindings: {},
        createAdapter: async () => {
          throw new Error('not used');
        },
      }),
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateParams: () => null,
        readItems: async () => ({ items: [{ id: 't1', title: 'F4 card item' }] }),
      },
    };
  }

  async function saveProposalMessage(
    convId: string,
    requestText: string,
    services: string[],
    recurrence: ScheduleRecurrence,
    candidate: GenericDigestCandidate,
    now: Date,
  ): Promise<string> {
    const metadata: ScheduleProposalMetadata = {
      type: 'schedule_proposal',
      proposal: {
        kind: 'schedule',
        action: 'create',
        name: 'F4 Digest',
        request: requestText,
        recurrence,
        summary: 'Tóm tắt F4',
      },
      services,
      nextRuns: [],
      timeZone: APP_TIME_ZONE,
      scheduleId: null,
      baseVersion: null,
      previous: null,
      digestCandidate: candidate,
      expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
    };
    const msg = await new MessageRepo(db.pool).createMessage(
      convId,
      'assistant',
      'Xác nhận lịch tổng hợp',
      metadata,
    );
    return msg.id;
  }

  it('Slack preview -> confirm -> tick matches pinned ID, editing changes hash, flag off preserves existing verify, and F1 revokes cleanly', async () => {
    const owner = await db.person('F4 Slack Owner');
    const slackPosts: Array<{ channel: string; text: string }> = [];
    const srv = await startMockSlackServer({
      pages: [
        {
          channels: [
            { id: 'C11111111', name: 'general', is_private: false, is_member: true },
            { id: 'C22222222', name: 'ops', is_private: false, is_member: true },
          ],
        },
      ],
      infoById: {
        C11111111: { id: 'C11111111', name: 'general', is_archived: false },
        C22222222: { id: 'C22222222', name: 'ops', is_archived: false },
      },
      posts: slackPosts,
    });
    try {
      const credId = randomUUID();
      const allowedChannels = ['C11111111', 'C22222222'];
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'slack', $2, NULL, $3, 'active')`,
        [credId, owner.id, encryptCredentials({ botToken: 'xoxb-f4-e2e', allowedScope: { channels: allowedChannels } }, F4_ENC_KEY)],
      );

      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
      });

      const reg = new PluginRegistry();
      reg.register(makeNativeSourcePlugin('trello'));
      reg.register({
        id: 'slack',
        kind: 'native',
        displayName: 'Slack',
        description: 'Slack destination',
        ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'slack',
          tools: [],
          bindings: {
            'native:slack': {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: credId,
              identityVersion: 1,
              scopeHash: 'scope-slack-f4-e2e',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: wired.digestDestinations.get('slack')!,
      });

      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
      const convId = (await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [owner.id, 'personal'])).rows[0].id as string;

      // 1. Preview #general
      const previewGeneral = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello lên #general mỗi sáng',
        services: ['trello', 'slack'],
        recurrence,
        plugins: reg.list(),
        bindingResolver: wired.bindingResolver,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      });
      expect(previewGeneral.canAutoDigest, JSON.stringify(previewGeneral)).toBe(true);
      if (!previewGeneral.canAutoDigest) return;
      expect(previewGeneral.config.destination.target).toEqual({ channelId: 'C11111111' });

      // 2. Editing destination to #ops produces new preview & new configHash
      const previewOps = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Đổi sang gửi bản tin Trello lên #ops mỗi sáng',
        services: ['trello', 'slack'],
        recurrence,
        plugins: reg.list(),
        bindingResolver: wired.bindingResolver,
        existingConfig: previewGeneral.config,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      });
      expect(previewOps.canAutoDigest, JSON.stringify(previewOps)).toBe(true);
      if (!previewOps.canAutoDigest) return;
      expect(previewOps.config.destination.target).toEqual({ channelId: 'C22222222' });
      expect(previewOps.configHash).not.toBe(previewGeneral.configHash);

      // 3. Editing without specifying a destination keeps pinned C11111111 (never silently swaps to another default)
      const editNoDest = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Đổi giờ gửi bản tin Trello mỗi sáng',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '09:00' },
        plugins: reg.list(),
        bindingResolver: wired.bindingResolver,
        existingConfig: previewGeneral.config,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      });
      expect(editNoDest.canAutoDigest, JSON.stringify(editNoDest)).toBe(true);
      if (editNoDest.canAutoDigest) {
        expect(editNoDest.config.destination.target).toEqual({ channelId: 'C11111111' });
      }

      // 4. Confirm previewGeneral and tick -> 1 POST to exact C11111111, snapshot matches preview & hash
      const msgId = await saveProposalMessage(convId, 'Gửi bản tin Trello lên #general mỗi sáng', ['trello', 'slack'], recurrence, previewGeneral, fixedNow);
      const runtime = createScheduleRuntime({
        enabled: true,
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        genericDigestCreateEnabled: true,
        now: () => tickNow,
        getPluginRegistry: () => reg,
        getGenericDigestBindingResolver: () => wired.bindingResolver,
      })!;

      const confirmed = await runtime.service.confirmProposal({
        userId: owner.id,
        convId,
        messageId: msgId,
        now: fixedNow,
        approvalMode: 'auto_digest',
        expectedConfigHash: previewGeneral.configHash,
      });
      await certifyScheduleFixture(db.pool, confirmed.schedule.id);
      await db.pool.query(`UPDATE schedules SET next_run_at = $2 WHERE id = $1`, [confirmed.schedule.id, new Date('2026-12-22T01:00:00.000Z')]);

      await runtime.runner.tick();
      expect(slackPosts).toHaveLength(1);
      expect(slackPosts[0]!.channel).toBe('C11111111');
      const runRow = (await db.pool.query<{ status: string; dispatched_config: GenericDigestConfigV1; dispatched_config_hash: string }>(
        `SELECT status, dispatched_config, dispatched_config_hash FROM schedule_runs WHERE schedule_id = $1`,
        [confirmed.schedule.id],
      )).rows[0]!;
      expect(runRow.status).toBe('digest_sent');
      expect(runRow.dispatched_config_hash).toBe(previewGeneral.configHash);
      expect(runRow.dispatched_config.destination.target).toEqual({ channelId: 'C11111111' });

      // 5. Flag OFF blocks new creation while existing V1 schedule still verifies pinned old target
      const offRuntime = createScheduleRuntime({
        enabled: true,
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        genericDigestCreateEnabled: false,
        now: () => fixedNow,
        getPluginRegistry: () => reg,
        getGenericDigestBindingResolver: () => wired.bindingResolver,
      })!;
      const newConvId = (await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [owner.id, 'personal'])).rows[0].id as string;
      const newMsgId = await saveProposalMessage(newConvId, 'Gửi bản tin Trello lên #ops mỗi sáng', ['trello', 'slack'], recurrence, previewOps, fixedNow);
      await expect(
        offRuntime.service.confirmProposal({
          userId: owner.id,
          convId: newConvId,
          messageId: newMsgId,
          now: fixedNow,
          approvalMode: 'auto_digest',
          expectedConfigHash: previewOps.configHash,
        }),
      ).rejects.toMatchObject({ code: 'DIGEST_NOT_ELIGIBLE' });

      const reauthOk = await offRuntime.service.createReauthorizePreview({
        userId: owner.id,
        scheduleId: confirmed.schedule.id,
        now: fixedNow,
      });
      expect(reauthOk.candidate.canAutoDigest).toBe(true);

      // 6. F1 + real resolver: narrowing allowlist removes C11111111 -> 0 additional POSTs & fails closed
      await db.pool.query(
        `UPDATE service_credentials SET config = $2 WHERE id = $1`,
        [credId, encryptCredentials({ botToken: 'xoxb-f4-e2e', allowedScope: { channels: ['C22222222'] } }, F4_ENC_KEY)],
      );
      await db.pool.query(`UPDATE schedules SET next_run_at = $2 WHERE id = $1`, [confirmed.schedule.id, new Date('2026-12-22T01:00:30.000Z')]);
      await runtime.runner.tick();
      expect(slackPosts).toHaveLength(1); // still 1 total (0 new POSTs)
      await expect(
        offRuntime.service.createReauthorizePreview({
          userId: owner.id,
          scheduleId: confirmed.schedule.id,
          now: fixedNow,
        }),
      ).rejects.toMatchObject({ code: 'REAUTHORIZATION_NOT_READY' });

      await runtime.runner.stop();
      await offRuntime.runner.stop();
    } finally {
      await srv.close();
    }
  }, 20_000);

  it('Telegram preview -> confirm -> tick matches pinned chatId, and changing default chat never swaps approved target', async () => {
    const owner = await db.person('F4 TG Owner');
    const tgPosts: Array<{ chat_id: string; text: string }> = [];
    const tgSrv = await startMockTelegramServer(tgPosts);
    try {
      const credId = randomUUID();
      const chats = [
        { chatId: '700001', title: 'Private', type: 'private' as const },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
      ];
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'telegram', $2, NULL, $3, 'active')`,
        [credId, owner.id, encryptCredentials({ telegramUserId: '700001', username: 'f4tg', selectedChats: chats }, F4_ENC_KEY)],
      );

      let currentChats = [...chats];
      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        telegramBaseUrl: tgSrv.baseUrl,
        telegramBotToken: '123456:f4_tg_e2e_bot_token_12345',
        telegramBotClient: { getChatMember: async () => true },
        telegramConnection: async () => ({
          status: 'connected',
          selectedChats: currentChats,
          connection: {
            credentialId: credId,
            telegramUserId: '700001',
            username: 'f4tg',
            chatIds: currentChats.map((c) => c.chatId).sort(),
          },
        }),
      });

      const reg = new PluginRegistry();
      reg.register(makeNativeSourcePlugin('trello'));
      reg.register({
        id: 'telegram',
        kind: 'native',
        displayName: 'Telegram',
        description: 'Telegram destination',
        ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'telegram',
          tools: [],
          bindings: {
            'native:telegram': {
              pluginId: 'telegram',
              bindingKey: 'native:telegram',
              credentialId: credId,
              identityVersion: 1,
              scopeHash: 'scope-tg-f4-e2e',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: wired.digestDestinations.get('telegram')!,
      });

      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
      const convId = (await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [owner.id, 'personal'])).rows[0].id as string;

      const previewGroup = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
        services: ['trello', 'telegram'],
        recurrence,
        plugins: reg.list(),
        bindingResolver: wired.bindingResolver,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      });
      expect(previewGroup.canAutoDigest, JSON.stringify(previewGroup)).toBe(true);
      if (!previewGroup.canAutoDigest) return;
      expect(previewGroup.config.destination.target).toEqual({ chatId: '-100888999000' });

      const msgId = await saveProposalMessage(convId, 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng', ['trello', 'telegram'], recurrence, previewGroup, fixedNow);
      const runtime = createScheduleRuntime({
        enabled: true,
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        genericDigestCreateEnabled: true,
        now: () => tickNow,
        getPluginRegistry: () => reg,
        getGenericDigestBindingResolver: () => wired.bindingResolver,
      })!;

      const confirmed = await runtime.service.confirmProposal({
        userId: owner.id,
        convId,
        messageId: msgId,
        now: fixedNow,
        approvalMode: 'auto_digest',
        expectedConfigHash: previewGroup.configHash,
      });
      await certifyScheduleFixture(db.pool, confirmed.schedule.id);
      await db.pool.query(`UPDATE schedules SET next_run_at = $2 WHERE id = $1`, [confirmed.schedule.id, new Date('2026-12-22T01:00:00.000Z')]);

      await runtime.runner.tick();
      expect(tgPosts).toHaveLength(1);
      expect(tgPosts[0]!.chat_id).toBe('-100888999000');
      const runRow = (await db.pool.query<{ status: string; dispatched_config: GenericDigestConfigV1; dispatched_config_hash: string }>(
        `SELECT status, dispatched_config, dispatched_config_hash FROM schedule_runs WHERE schedule_id = $1`,
        [confirmed.schedule.id],
      )).rows[0]!;
      expect(runRow.status).toBe('digest_sent');
      expect(runRow.dispatched_config_hash).toBe(previewGroup.configHash);
      expect(runRow.dispatched_config.destination.target).toEqual({ chatId: '-100888999000' });

      // F7 · P2-01 RED check on F4 fixture: unmatched explicit group name MUST fail closed (never fall back to Alpha Ops)
      const unmatchedCreate = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng',
        services: ['trello', 'telegram'],
        recurrence,
        plugins: reg.list(),
        bindingResolver: wired.bindingResolver,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      });
      expect(unmatchedCreate.canAutoDigest, JSON.stringify(unmatchedCreate)).toBe(false);

      const unmatchedEdit = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Đổi sang nhóm Beta Finance',
        services: ['trello', 'telegram'],
        recurrence,
        plugins: reg.list(),
        bindingResolver: wired.bindingResolver,
        existingConfig: previewGroup.config,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      });
      expect(unmatchedEdit.canAutoDigest, JSON.stringify(unmatchedEdit)).toBe(false);
      expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id = $1', [convId])).rows[0]!.n).toBe(1);
      expect(tgPosts).toHaveLength(1);

      // Remove Alpha Ops from selectedChats -> must NOT swap to Private 700001 (0 new POSTs)
      currentChats = [{ chatId: '700001', title: 'Private', type: 'private' }];
      await db.pool.query(
        `UPDATE service_credentials SET config = $2 WHERE id = $1`,
        [credId, encryptCredentials({ telegramUserId: '700001', username: 'f4tg', selectedChats: currentChats }, F4_ENC_KEY)],
      );
      await db.pool.query(`UPDATE schedules SET next_run_at = $2 WHERE id = $1`, [confirmed.schedule.id, new Date('2026-12-22T01:00:30.000Z')]);
      await runtime.runner.tick();
      expect(tgPosts).toHaveLength(1); // still 1 total
      await runtime.runner.stop();
    } finally {
      await tgSrv.close();
    }
  }, 20_000);

  it('rejects out-of-scope IDs, duplicate names, incomplete pagination without exact match, and ambiguous requests; preserves legacy pairs and blocks external connectors', async () => {
    const owner = await db.person('F4 Neg Owner');
    const slackPosts: Array<{ channel: string; text: string }> = [];
    const srv = await startMockSlackServer({
      pages: [
        {
          channels: [
            { id: 'C10000001', name: 'general', is_private: false, is_member: true },
            { id: 'C10000002', name: 'dup', is_private: false, is_member: true },
            { id: 'C10000003', name: 'dup', is_private: true, is_member: true },
          ],
          nextCursor: 'p1',
        },
        {
          channels: [{ id: 'C10000004', name: 'page2-target', is_private: false, is_member: true }],
          nextCursor: '',
        },
      ],
      infoById: {
        C10000001: { id: 'C10000001', name: 'general', is_archived: false },
        C10000002: { id: 'C10000002', name: 'dup', is_archived: false },
        C10000003: { id: 'C10000003', name: 'dup', is_archived: false },
        C10000004: { id: 'C10000004', name: 'page2-target', is_archived: false },
        C99999999: { id: 'C99999999', name: 'secret', is_archived: false },
      },
      posts: slackPosts,
    });
    try {
      const slackCredId = randomUUID();
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'slack', $2, NULL, $3, 'active')`,
        [
          slackCredId,
          owner.id,
          encryptCredentials(
            { botToken: 'xoxb-f4-neg', allowedScope: { channels: ['C10000001', 'C10000002', 'C10000003', 'C10000004'] } },
            F4_ENC_KEY,
          ),
        ],
      );
      const tgCredId = randomUUID();
      const dupTgChats = [
        { chatId: '800001', title: 'Private', type: 'private' as const },
        { chatId: '-100111222333', title: 'Team Chat', type: 'supergroup' as const },
        { chatId: '-100444555666', title: 'Team Chat', type: 'supergroup' as const },
      ];
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'telegram', $2, NULL, $3, 'active')`,
        [tgCredId, owner.id, encryptCredentials({ telegramUserId: '800001', username: 'neg_tg', selectedChats: dupTgChats }, F4_ENC_KEY)],
      );

      // maxPages: 1 forces incomplete pagination before page2-target
      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
        slackMaxPages: 1,
        telegramConnection: async () => ({
          status: 'connected',
          selectedChats: dupTgChats,
          connection: {
            credentialId: tgCredId,
            telegramUserId: '800001',
            username: 'neg_tg',
            chatIds: dupTgChats.map((c) => c.chatId).sort(),
          },
        }),
      });

      const reg = new PluginRegistry();
      reg.register(makeNativeSourcePlugin('trello'));
      reg.register({
        id: 'slack',
        kind: 'native',
        displayName: 'Slack',
        description: 'Slack destination',
        ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'slack',
          tools: [],
          bindings: {
            'native:slack': {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: slackCredId,
              identityVersion: 1,
              scopeHash: 'scope-slack-neg',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: wired.digestDestinations.get('slack')!,
      });
      reg.register({
        id: 'telegram',
        kind: 'native',
        displayName: 'Telegram',
        description: 'Telegram destination',
        ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'telegram',
          tools: [],
          bindings: {
            'native:telegram': {
              pluginId: 'telegram',
              bindingKey: 'native:telegram',
              credentialId: tgCredId,
              identityVersion: 1,
              scopeHash: 'scope-tg-neg',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: wired.digestDestinations.get('telegram')!,
      });
      reg.register({
        id: 'ext_feed',
        kind: 'external',
        displayName: 'External Feed',
        description: 'External',
        ui: { category: 'crm', iconKey: 'crm', connectMode: 'external_connector' },
        resolveRuntime: async () => null,
        digestSource: { readItems: async () => ({ items: [] }) },
      });

      const baseReq = {
        userId: owner.id,
        workspaceMode: 'personal' as const,
        workspaceId: null,
        sourcePluginIds: ['trello'],
        recurrence: { type: 'daily' as const, time: '08:00' },
        plugins: reg.list(),
        bindingResolver: wired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      };

      // Slack negative cases
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'slack', request: 'Gửi vào kênh #C99999999', services: ['trello', 'slack'] })).canAutoDigest).toBe(false);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'slack', request: 'Gửi vào #dup', services: ['trello', 'slack'] })).canAutoDigest).toBe(false);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'slack', request: 'Gửi vào #page2-target', services: ['trello', 'slack'] })).canAutoDigest).toBe(false);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'slack', request: 'Gửi vào #general hoặc #dup', services: ['trello', 'slack'] })).canAutoDigest).toBe(false);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'slack', request: 'Gửi bản tin Trello lên Slack', services: ['trello', 'slack'] })).canAutoDigest).toBe(false);

      // Telegram negative cases
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'telegram', request: 'Gửi vào chat -100999888777', services: ['trello', 'telegram'] })).canAutoDigest).toBe(false);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'telegram', request: 'Gửi vào nhóm Team Chat', services: ['trello', 'telegram'] })).canAutoDigest).toBe(false);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'telegram', request: 'Gửi vào telegram của tôi', services: ['trello', 'telegram'] })).canAutoDigest).toBe(true);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'telegram', request: 'Gửi bản tin Trello qua telegram', services: ['trello', 'telegram'] })).canAutoDigest).toBe(false);
      expect((await resolveGenericDigestCandidate({ ...baseReq, destinationPluginId: 'telegram', request: 'Gửi cho tôi và nhóm Team Chat', services: ['trello', 'telegram'] })).canAutoDigest).toBe(false);

      expect(slackPosts).toHaveLength(0);

      // Legacy pairs (Gmail -> Slack, Notion -> Telegram) preserve legacyFallback (1 call each)
      const proposal: ScheduleResponse = {
        kind: 'schedule',
        action: 'create',
        name: 'Legacy',
        request: 'Gửi bản tin',
        recurrence: { type: 'daily', time: '08:00' },
        summary: 'Legacy',
      };
      for (const pair of [['gmail', 'slack'], ['notion', 'telegram']] as const) {
        let fallbackCalls = 0;
        await selectScheduleDigestCandidate({
          genericDigestCreateEnabled: true,
          pluginRegistry: reg,
          genericDigestBindingResolver: wired.bindingResolver,
          proposal,
          services: [...pair],
          uniqueServices: [...pair],
          recurrence: proposal.recurrence,
          actor: { userId: owner.id, workspaceMode: 'personal', workspaceId: null },
          trustedScope: { workspaceMode: 'personal', workspaceId: null },
          current: null,
          timeZone: APP_TIME_ZONE,
          now: NOW,
          legacyFallback: async () => {
            fallbackCalls += 1;
            return { services: [...pair], digestCandidate: { canAutoDigest: false, disabledReason: 'legacy' } };
          },
        });
        expect(fallbackCalls).toBe(1);
      }

      // External connector blocked (0 legacyFallback calls)
      let extFallbackCalls = 0;
      const extRes = await selectScheduleDigestCandidate({
        genericDigestCreateEnabled: true,
        pluginRegistry: reg,
        genericDigestBindingResolver: wired.bindingResolver,
        proposal,
        services: ['ext_feed', 'slack'],
        uniqueServices: ['ext_feed', 'slack'],
        recurrence: proposal.recurrence,
        actor: { userId: owner.id, workspaceMode: 'personal', workspaceId: null },
        trustedScope: { workspaceMode: 'personal', workspaceId: null },
        current: null,
        timeZone: APP_TIME_ZONE,
        now: NOW,
        legacyFallback: async () => {
          extFallbackCalls += 1;
          return { services: ['ext_feed', 'slack'] };
        },
      });
      expect(extFallbackCalls).toBe(0);
      expect(extRes.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: false });
    } finally {
      await srv.close();
    }
  }, 20_000);

  it('tightens Slack & Telegram fail-closed checks: truncated page-1 match, cursor cycle, #DEV2 name, CABCDEFGH ID, lowercase allowlist, strict personal ownership, adapter-mode name refusal, ambiguous conflicts, Telegram edit/mismatch, and restricted getChatMember', async () => {
    const owner = await db.person('F4 Strict Owner');
    const slackPosts: Array<{ channel: string; text: string }> = [];
    const srv = await startMockSlackServer({
      pages: [
        {
          channels: [
            { id: 'C10000001', name: 'general', is_private: false, is_member: true },
            { id: 'C10000002', name: 'ops', is_private: false, is_member: true },
            { id: 'C10000003', name: 'DEV2', is_private: false, is_member: true },
            { id: 'CABCDEFGH', name: 'alpha-letters', is_private: false, is_member: true },
            { id: 'C10000004', name: 'lower-test', is_private: false, is_member: true },
          ],
          nextCursor: 'p1',
        },
        {
          channels: [{ id: 'C10000005', name: 'page2-extra', is_private: false, is_member: true }],
          nextCursor: '',
        },
      ],
      infoById: {
        C10000001: { id: 'C10000001', name: 'general', is_archived: false },
        C10000002: { id: 'C10000002', name: 'ops', is_archived: false },
        C10000003: { id: 'C10000003', name: 'DEV2', is_archived: false },
        CABCDEFGH: { id: 'CABCDEFGH', name: 'alpha-letters', is_archived: false },
        C10000004: { id: 'C10000004', name: 'lower-test', is_archived: false },
      },
      posts: slackPosts,
    });

    // Cursor cycle server for seenCursors guard
    const cycleServer = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ok: true,
        channels: [{ id: 'C10000002', name: 'ops', is_private: false, is_member: true }],
        response_metadata: { next_cursor: 'loop-cursor' },
      }));
    });
    await new Promise<void>((resolve) => cycleServer.listen(0, '127.0.0.1', resolve));
    const cycleBaseUrl = `http://127.0.0.1:${(cycleServer.address() as { port: number }).port}`;

    // Telegram getChatMember mock returning kicked / left / restricted-without-is_member / restricted-is_member=true
    let tgMemberPayload: Record<string, unknown> = { status: 'kicked' };
    const tgPosts: Array<{ chat_id: string; text: string }> = [];
    const tgMemberServer = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if ((req.url ?? '').includes('/getChatMember')) {
          res.end(JSON.stringify({ ok: true, result: tgMemberPayload }));
          return;
        }
        if ((req.url ?? '').includes('/sendMessage')) {
          const parsed = JSON.parse(body || '{}');
          tgPosts.push({ chat_id: String(parsed.chat_id), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, result: { message_id: 99, date: 1734656400, chat: { id: Number(parsed.chat_id) } } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, description: 'not_found' }));
      });
    });
    await new Promise<void>((resolve) => tgMemberServer.listen(0, '127.0.0.1', resolve));
    const tgMemberBaseUrl = `http://127.0.0.1:${(tgMemberServer.address() as { port: number }).port}`;

    try {
      // 1. Cursor cycle returns truncated: true and fails closed on name lookup
      const cycleRes = await listSlackCandidateChannels('xoxb-cycle', globalThis.fetch, cycleBaseUrl, AbortSignal.timeout(5_000), 5);
      expect(cycleRes.ok).toBe(true);
      if (cycleRes.ok) expect(cycleRes.truncated).toBe(true);

      // 2. Personal Slack credential with valid IDs + lowercase ID 'c10000004' (must NOT match 'C10000004')
      const slackCredId = randomUUID();
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'slack', $2, NULL, $3, 'active')`,
        [
          slackCredId,
          owner.id,
          encryptCredentials(
            { botToken: 'xoxb-f4-strict', allowedScope: { channels: ['C10000001', 'C10000002', 'C10000003', 'CABCDEFGH', 'c10000004'] } },
            F4_ENC_KEY,
          ),
        ],
      );

      // Shared legacy Slack credential (user_id NULL, workspace_id NULL) MUST be rejected in personal mode
      const sharedSlackCredId = randomUUID();
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'slack', NULL, NULL, $2, 'active')`,
        [
          sharedSlackCredId,
          encryptCredentials({ botToken: 'xoxb-shared', allowedScope: { channels: ['C10000001'] } }, F4_ENC_KEY),
        ],
      );

      const tgCredId = randomUUID();
      const tgChats = [
        { chatId: '900001', title: 'Private', type: 'private' as const },
        { chatId: '-100777888999', title: 'Alpha Ops', type: 'supergroup' as const },
        { chatId: '-100666555444', title: 'Beta Ops', type: 'supergroup' as const },
      ];
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'telegram', $2, NULL, $3, 'active')`,
        [tgCredId, owner.id, encryptCredentials({ telegramUserId: '900001', username: 'strict_tg', selectedChats: tgChats }, F4_ENC_KEY)],
      );

      const makeReg = (destCapSlack: any, destCapTg: any, sCredId: string = slackCredId, tCredId: string = tgCredId) => {
        const reg = new PluginRegistry();
        reg.register(makeNativeSourcePlugin('trello'));
        reg.register({
          id: 'slack',
          kind: 'native',
          displayName: 'Slack',
          description: 'Slack destination',
          ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
          resolveRuntime: async () => ({
            pluginId: 'slack',
            tools: [],
            bindings: {
              'native:slack': {
                pluginId: 'slack',
                bindingKey: 'native:slack',
                credentialId: sCredId,
                identityVersion: 1,
                scopeHash: `scope-sl-${sCredId}`,
              },
            },
            toolBindings: {},
            createAdapter: async () => { throw new Error('not used'); },
          }),
          digestDestination: destCapSlack,
        });
        reg.register({
          id: 'telegram',
          kind: 'native',
          displayName: 'Telegram',
          description: 'Telegram destination',
          ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
          resolveRuntime: async () => ({
            pluginId: 'telegram',
            tools: [],
            bindings: {
              'native:telegram': {
                pluginId: 'telegram',
                bindingKey: 'native:telegram',
                credentialId: tCredId,
                identityVersion: 1,
                scopeHash: `scope-tg-${tCredId}`,
              },
            },
            toolBindings: {},
            createAdapter: async () => { throw new Error('not used'); },
          }),
          digestDestination: destCapTg,
        });
        return reg;
      };

      // Full pagination wiring (maxPages default)
      const fullWired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
        telegramConnection: async () => ({
          status: 'connected',
          selectedChats: tgChats,
          connection: {
            credentialId: tgCredId,
            telegramUserId: '900001',
            username: 'strict_tg',
            chatIds: tgChats.map((c) => c.chatId).sort(),
          },
        }),
      });
      const fullReg = makeReg(fullWired.digestDestinations.get('slack')!, fullWired.digestDestinations.get('telegram')!);

      // #DEV2 resolves by NAME (not falsely treated as ID)
      const dev2Res = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello vào #DEV2',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: fullWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(dev2Res.canAutoDigest, JSON.stringify(dev2Res)).toBe(true);
      if (dev2Res.canAutoDigest) expect(dev2Res.config.destination.target).toEqual({ channelId: 'C10000003' });

      // All-letter Slack ID CABCDEFGH resolves by exact ID
      const allLetterRes = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello vào kênh CABCDEFGH',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: fullWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(allLetterRes.canAutoDigest, JSON.stringify(allLetterRes)).toBe(true);
      if (allLetterRes.canAutoDigest) expect(allLetterRes.config.destination.target).toEqual({ channelId: 'CABCDEFGH' });

      // Lowercase allowlist entry 'c10000004' must NOT match 'C10000004'
      const lowerIdRes = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello vào kênh C10000004',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: fullWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(lowerIdRes.canAutoDigest).toBe(false);

      // Shared legacy Slack credential (user_id NULL, workspace_id NULL) MUST fail in personal mode
      const sharedReg = makeReg(fullWired.digestDestinations.get('slack')!, fullWired.digestDestinations.get('telegram')!, sharedSlackCredId);
      const sharedRes = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello vào #general',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: sharedReg.list(),
        bindingResolver: fullWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(sharedRes.canAutoDigest).toBe(false);

      // Truncated pagination (maxPages: 1) MUST reject even a page-1 #ops match!
      const truncWired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
        slackMaxPages: 1,
      });
      const truncPage1Ops = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello vào #ops',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: truncWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(truncPage1Ops.canAutoDigest).toBe(false);

      // Cursor cycle server MUST reject #ops name lookup
      const cycleWired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        slackBaseUrl: cycleBaseUrl,
        slackFetchFn: globalThis.fetch,
      });
      const cycleNameRes = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello vào #ops',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: cycleWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(cycleNameRes.canAutoDigest).toBe(false);

      // Adapter-mode Slack name lookup MUST fail closed (never trusts pre-filtered searchChannels)
      const adapterWired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        adapterFactory: {
          getAdapterForService: async () => ({
            execute: async () => [{ id: 'C10000002', name: 'ops' }],
          }),
        },
      });
      const adapterNameRes = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello vào #ops',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: adapterWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(adapterNameRes.canAutoDigest).toBe(false);

      // Ambiguous Slack unhashed & mixed hints
      for (const reqText of [
        'Gửi vào kênh general hoặc kênh ops',
        'kênh C11111111 và #ops',
      ]) {
        const res = await resolveGenericDigestCandidate({
          userId: owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['trello'],
          destinationPluginId: 'slack',
          request: reqText,
          services: ['trello', 'slack'],
          recurrence: { type: 'daily', time: '08:00' },
          plugins: fullReg.list(),
          bindingResolver: fullWired.bindingResolver,
          includeAiSummary: false,
          timeZone: APP_TIME_ZONE,
        });
        expect(res.canAutoDigest, reqText).toBe(false);
      }

      // Ambiguous Telegram conflicts across dimensions
      for (const reqText of [
        'Gửi vào chat -100777888999 và nhóm Alpha Ops',
        'Gửi vào chat -100111 và nhóm Alpha Ops',
        'Gửi cho tôi vào nhóm Không Tồn Tại',
      ]) {
        const res = await resolveGenericDigestCandidate({
          userId: owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['trello'],
          destinationPluginId: 'telegram',
          request: reqText,
          services: ['trello', 'telegram'],
          recurrence: { type: 'daily', time: '08:00' },
          plugins: fullReg.list(),
          bindingResolver: fullWired.bindingResolver,
          includeAiSummary: false,
          timeZone: APP_TIME_ZONE,
        });
        expect(res.canAutoDigest, reqText).toBe(false);
      }

      // Telegram non-UUID credentialId MUST fail closed when pool is provided
      const badTgCredReg = makeReg(fullWired.digestDestinations.get('slack')!, fullWired.digestDestinations.get('telegram')!, slackCredId, 'non-uuid-tg');
      const badTgCredRes = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi vào telegram của tôi',
        services: ['trello', 'telegram'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: badTgCredReg.list(),
        bindingResolver: fullWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(badTgCredRes.canAutoDigest).toBe(false);

      // Telegram edit -> new configHash; edit without hint preserves pinned chatId
      const tgAlpha = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops',
        services: ['trello', 'telegram'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: fullWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(tgAlpha.canAutoDigest, JSON.stringify(tgAlpha)).toBe(true);
      if (tgAlpha.canAutoDigest) {
        const tgBeta = await resolveGenericDigestCandidate({
          userId: owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['trello'],
          destinationPluginId: 'telegram',
          request: 'Đổi sang nhóm Beta Ops',
          services: ['trello', 'telegram'],
          recurrence: { type: 'daily', time: '08:00' },
          plugins: fullReg.list(),
          bindingResolver: fullWired.bindingResolver,
          existingConfig: tgAlpha.config,
          includeAiSummary: false,
          timeZone: APP_TIME_ZONE,
        });
        expect(tgBeta.canAutoDigest, JSON.stringify(tgBeta)).toBe(true);
        if (tgBeta.canAutoDigest) {
          expect(tgBeta.config.destination.target).toEqual({ chatId: '-100666555444' });
          expect(tgBeta.configHash).not.toBe(tgAlpha.configHash);
        }

        const tgEditTime = await resolveGenericDigestCandidate({
          userId: owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['trello'],
          destinationPluginId: 'telegram',
          request: 'Đổi giờ gửi bản tin Trello mỗi sáng',
          services: ['trello', 'telegram'],
          recurrence: { type: 'daily', time: '09:30' },
          plugins: fullReg.list(),
          bindingResolver: fullWired.bindingResolver,
          existingConfig: tgAlpha.config,
          includeAiSummary: false,
          timeZone: APP_TIME_ZONE,
        });
        expect(tgEditTime.canAutoDigest, JSON.stringify(tgEditTime)).toBe(true);
        if (tgEditTime.canAutoDigest) {
          expect(tgEditTime.config.destination.target).toEqual({ chatId: '-100777888999' });
        }
      }

      // Telegram org/personal mismatch rejected
      const tgOrgRes = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'organization',
        workspaceId: randomUUID(),
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi vào nhóm Alpha Ops',
        services: ['trello', 'telegram'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: fullWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(tgOrgRes.canAutoDigest).toBe(false);

      // Telegram getChatMember: kicked, left, and restricted WITHOUT is_member MUST fail closed (0 POSTs)
      const botClient = new TelegramBotClient(
        {
          botToken: '123456:f4_member_bot_token_12345',
          botUsername: 'f4_test_bot',
          callbackUrl: 'http://127.0.0.1/callback',
          deepLinkBaseUrl: 'https://t.me',
          apiBaseUrl: tgMemberBaseUrl,
        },
        globalThis.fetch,
        new TelegramUpdateRepo(db.pool),
      );
      const tgLookup = createTelegramConnectionLookup({
        credentialRepo: {
          getPersonalConnectionStatus: async () => ({
            id: tgCredId,
            status: 'active',
            config: encryptCredentials(
              {
                telegramUserId: '900001',
                username: 'strict_tg',
                selectedChats: [{ chatId: '-100777888999', title: 'Alpha Ops', type: 'supergroup' }],
              },
              F4_ENC_KEY,
            ),
          }),
        } as any,
        encryptionKey: F4_ENC_KEY,
        botClient,
      });
      const memberWired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F4_ENC_KEY,
        telegramConnection: tgLookup,
      });
      for (const payload of [
        { status: 'kicked' },
        { status: 'left' },
        { status: 'restricted' },
        { status: 'restricted', is_member: false },
      ]) {
        tgMemberPayload = payload;
        const memberRes = await resolveGenericDigestCandidate({
          userId: owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['trello'],
          destinationPluginId: 'telegram',
          request: 'Gửi vào nhóm Alpha Ops',
          services: ['trello', 'telegram'],
          recurrence: { type: 'daily', time: '08:00' },
          plugins: fullReg.list(),
          bindingResolver: memberWired.bindingResolver,
          includeAiSummary: false,
          timeZone: APP_TIME_ZONE,
        });
        expect(memberRes.canAutoDigest, JSON.stringify(payload)).toBe(false);
      }

      // restricted WITH is_member: true succeeds
      tgMemberPayload = { status: 'restricted', is_member: true };
      const restrictedMemberOk = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi vào nhóm Alpha Ops',
        services: ['trello', 'telegram'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: fullReg.list(),
        bindingResolver: memberWired.bindingResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(restrictedMemberOk.canAutoDigest, JSON.stringify(restrictedMemberOk)).toBe(true);

      expect(slackPosts).toHaveLength(0);
      expect(tgPosts).toHaveLength(0);
    } finally {
      await srv.close();
      await new Promise<void>((resolve) => cycleServer.close(() => resolve()));
      await new Promise<void>((resolve) => tgMemberServer.close(() => resolve()));
    }
  }, 20_000);
});

describe('F5 · P1-01: reject credential changes during final digest verification', () => {
  const F5_ENC_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;

  let db: Db;
  let f5SourcePosts: number | undefined;
  let f5DestinationPosts: number | undefined;

  beforeAll(async () => {
    db = await createMigratedSchema('f5_cred_version_e2e');
  });

  afterAll(async () => {
    await db.close();
  });

  function hashScope(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  }

  async function startF5MockSlackServer(options: {
    posts: Array<{ channel: string; text: string }>;
    getActiveScheduleId: () => string;
    onPreClaimInfo?: (preClaimCallIndex: number) => Promise<void>;
    onPostClaimInfo?: (postClaimCallIndex: number) => Promise<void>;
  }) {
    let preClaimInfoCalls = 0;
    let postClaimInfoCalls = 0;
    const infoById: Record<string, { id: string; name: string; is_archived: boolean }> = {
      C11111111: { id: 'C11111111', name: 'general', is_archived: false },
      C22222222: { id: 'C22222222', name: 'ops', is_archived: false },
    };
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname.endsWith('/conversations.list')) {
          res.end(JSON.stringify({
            ok: true,
            channels: [
              { id: 'C11111111', name: 'general', is_private: false, is_member: true },
              { id: 'C22222222', name: 'ops', is_private: false, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          }));
          return;
        }
        if (url.pathname.endsWith('/conversations.info')) {
          void (async () => {
            try {
              const chId = url.searchParams.get('channel') ?? '';
              const activeScheduleId = options.getActiveScheduleId();
              if (activeScheduleId) {
                const claimedRes = await db.pool.query<{ n: number }>(
                  `SELECT count(*)::int AS n
                     FROM schedule_runs
                    WHERE schedule_id = $1
                      AND delivery_started_at IS NOT NULL`,
                  [activeScheduleId],
                );
                if ((claimedRes.rows[0]?.n ?? 0) > 0) {
                  postClaimInfoCalls += 1;
                  if (options.onPostClaimInfo) {
                    await options.onPostClaimInfo(postClaimInfoCalls);
                  }
                } else {
                  preClaimInfoCalls += 1;
                  if (options.onPreClaimInfo) {
                    await options.onPreClaimInfo(preClaimInfoCalls);
                  }
                }
              }
              const info = infoById[chId];
              if (info) {
                res.end(JSON.stringify({ ok: true, channel: info }));
              } else {
                res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
              }
            } catch (err) {
              res.statusCode = 500;
              res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
            }
          })();
          return;
        }
        if (url.pathname.endsWith('/chat.postMessage')) {
          const parsed = JSON.parse(body || '{}');
          options.posts.push({ channel: String(parsed.channel), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, channel: parsed.channel, ts: '1700000001.000555' }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      getPreClaimInfoCalls: () => preClaimInfoCalls,
      resetPreClaimInfoCalls: () => {
        preClaimInfoCalls = 0;
      },
      getPostClaimInfoCalls: () => postClaimInfoCalls,
      resetPostClaimInfoCalls: () => {
        postClaimInfoCalls = 0;
      },
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  function makeLivePgRegistry(
    wired: ReturnType<typeof wireServerGenericDigestRuntime>,
    options: { sampleTitle?: string; workspaceId?: string | null } = {},
  ): PluginRegistry {
    const sampleTitle = options.sampleTitle ?? 'F5 card item';
    const expectedWorkspaceId = options.workspaceId ?? null;
    const reg = new PluginRegistry();
    reg.register({
      id: 'trello',
      kind: 'native',
      displayName: 'Trello',
      description: 'Live PG-backed Trello source',
      ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
      resolveRuntime: async (ctx) => {
        const res = await db.pool.query<{ id: string; config: string }>(
          `SELECT id, config
             FROM service_credentials
            WHERE service = 'trello'
              AND user_id = $1
              AND workspace_id IS NOT DISTINCT FROM $2
              AND status = 'active'
            ORDER BY created_at DESC
            LIMIT 1`,
          [ctx.userId, expectedWorkspaceId],
        );
        const row = res.rows[0];
        if (!row) return null;
        const dec = decryptCredentials(row.config, F5_ENC_KEY);
        const boards = Array.isArray(dec?.allowedScope?.boards)
          ? dec.allowedScope.boards.map((b: unknown) => String(b)).sort()
          : [];
        return {
          pluginId: 'trello',
          tools: [],
          bindings: {
            'native:trello': {
              pluginId: 'trello',
              bindingKey: 'native:trello',
              credentialId: row.id,
              identityVersion: 1,
              scopeHash: hashScope({ boards }),
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        };
      },
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateParams: () => null,
        readItems: async () => ({ items: [{ id: 'card-f5', title: sampleTitle }] }),
      },
    });
    reg.register({
      id: 'slack',
      kind: 'native',
      displayName: 'Slack',
      description: 'Live PG-backed Slack destination',
      ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
      resolveRuntime: async (ctx) => {
        const res = await db.pool.query<{ id: string; config: string }>(
          `SELECT id, config
             FROM service_credentials
            WHERE service = 'slack'
              AND ($2::uuid IS NULL AND user_id = $1 AND workspace_id IS NULL
                   OR $2::uuid IS NOT NULL AND user_id IS NULL AND workspace_id = $2::uuid)
              AND status = 'active'
            ORDER BY created_at DESC
            LIMIT 1`,
          [ctx.userId, expectedWorkspaceId],
        );
        const row = res.rows[0];
        if (!row) return null;
        const dec = decryptCredentials(row.config, F5_ENC_KEY);
        const channels = Array.isArray(dec?.allowedScope?.channels)
          ? dec.allowedScope.channels.map((c: unknown) => String(c)).sort()
          : [];
        return {
          pluginId: 'slack',
          tools: [],
          bindings: {
            'native:slack': {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: row.id,
              identityVersion: 1,
              scopeHash: hashScope({ channels }),
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        };
      },
      digestDestination: wired.digestDestinations.get('slack')!,
    });
    return reg;
  }

  async function seedAndConfirmF5SlackSchedule(opts: {
    label: string;
    boards: string[];
    channels: string[];
    wired: ReturnType<typeof wireServerGenericDigestRuntime>;
    reg: PluginRegistry;
    fixedNow: Date;
    tickNow: Date;
    includeAiSummary?: boolean;
    isGenericDigestAiSummaryAllowed?: GenericDigestRunnerDeps['isAiSummaryAllowed'];
    summarizeGenericDigestWithAi?: GenericDigestRunnerDeps['summarizeWithAi'];
    workspaceMode?: 'personal' | 'organization';
    workspaceId?: string | null;
  }) {
    const owner = await db.person(opts.label);
    const workspaceMode = opts.workspaceMode ?? 'personal';
    const workspaceId = workspaceMode === 'organization' ? (opts.workspaceId ?? null) : null;
    if (workspaceMode === 'organization' && workspaceId) {
      await db.pool.query(
        `INSERT INTO workspace_members(workspace_id, user_id, role, status)
         VALUES ($1, $2, 'member', 'active')
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET status = 'active'`,
        [workspaceId, owner.id],
      );
    }
    const srcCredId = randomUUID();
    const slackCredId = randomUUID();
    await db.pool.query(
      `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
       VALUES ($1, 'trello', $2, $3, $4, 'active')`,
      [
        srcCredId,
        owner.id,
        workspaceId,
        encryptCredentials({ accessToken: 't-f5', allowedScope: { boards: opts.boards } }, F5_ENC_KEY),
      ],
    );
    await db.pool.query(
      `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
       VALUES ($1, 'slack', $2, $3, $4, 'active')`,
      [
        slackCredId,
        workspaceMode === 'organization' ? null : owner.id,
        workspaceId,
        encryptCredentials({ botToken: 'xoxb-f5', allowedScope: { channels: opts.channels } }, F5_ENC_KEY),
      ],
    );

    const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const convId = (
      await db.pool.query(
        'INSERT INTO conversations(user_id, workspace_mode, workspace_id) VALUES($1, $2, $3) RETURNING id',
        [owner.id, workspaceMode, workspaceId],
      )
    ).rows[0].id as string;

    const preview = await resolveGenericDigestCandidate({
      userId: owner.id,
      workspaceMode,
      workspaceId,
      sourcePluginIds: ['trello'],
      destinationPluginId: 'slack',
      request: 'Gửi bản tin Trello lên #general mỗi sáng',
      services: ['trello', 'slack'],
      recurrence,
      plugins: opts.reg.list(),
      bindingResolver: opts.wired.bindingResolver,
      includeAiSummary: opts.includeAiSummary ?? false,
      now: opts.fixedNow,
      timeZone: APP_TIME_ZONE,
    });
    expect(preview.canAutoDigest, JSON.stringify(preview)).toBe(true);
    if (!preview.canAutoDigest) {
      throw new Error('Expected auto-digest preview');
    }

    const metadata: ScheduleProposalMetadata = {
      type: 'schedule_proposal',
      proposal: {
        kind: 'schedule',
        action: 'create',
        name: `F5 ${opts.label}`,
        request: 'Gửi bản tin Trello lên #general mỗi sáng',
        recurrence,
        summary: 'Tóm tắt F5',
      },
      services: ['trello', 'slack'],
      nextRuns: [],
      timeZone: APP_TIME_ZONE,
      scheduleId: null,
      baseVersion: null,
      previous: null,
      digestCandidate: preview,
      expiresAt: new Date(opts.fixedNow.getTime() + 15 * 60_000).toISOString(),
    };
    const msg = await new MessageRepo(db.pool).createMessage(
      convId,
      'assistant',
      'Xác nhận lịch tổng hợp',
      metadata,
    );

    const runtime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      genericDigestCreateEnabled: true,
      now: () => opts.tickNow,
      getPluginRegistry: () => opts.reg,
      getGenericDigestBindingResolver: () => opts.wired.bindingResolver,
      ...(opts.isGenericDigestAiSummaryAllowed
        ? { isGenericDigestAiSummaryAllowed: opts.isGenericDigestAiSummaryAllowed }
        : {}),
      ...(opts.summarizeGenericDigestWithAi
        ? { summarizeGenericDigestWithAi: opts.summarizeGenericDigestWithAi }
        : {}),
    })!;

    const confirmed = await runtime.service.confirmProposal({
      userId: owner.id,
      convId,
      messageId: msg.id,
      now: opts.fixedNow,
      approvalMode: 'auto_digest',
      expectedConfigHash: preview.configHash,
    });
    await certifyScheduleFixture(db.pool, confirmed.schedule.id);
    await db.pool.query(`UPDATE schedules SET next_run_at = $2 WHERE id = $1`, [
      confirmed.schedule.id,
      new Date('2026-12-22T01:00:00.000Z'),
    ]);

    return {
      owner,
      convId,
      srcCredId,
      slackCredId,
      scheduleId: confirmed.schedule.id,
      preview,
      runtime,
    };
  }

  it('rejects source credential scope change during 2nd post-claim conversations.info (while 1st-call F1 control already stops)', async () => {
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const posts: Array<{ channel: string; text: string }> = [];
    let activeScheduleId = '';
    let handler: ((callIdx: number) => Promise<void>) | undefined;

    const srv = await startF5MockSlackServer({
      posts,
      getActiveScheduleId: () => activeScheduleId,
      onPostClaimInfo: async (idx) => {
        if (handler) await handler(idx);
      },
    });

    try {
      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F5_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
      });
      const reg = makeLivePgRegistry(wired);

      // Control (F1): source credential scope changes on 1st post-claim conversations.info -> already caught before POST
      activeScheduleId = '';
      handler = undefined;
      let controlBarrierRan = 0;
      let controlUpdateRows = 0;
      const controlFx = await seedAndConfirmF5SlackSchedule({
        label: 'F5 Control 1st Call',
        boards: ['ALPHA'],
        channels: ['C11111111'],
        wired,
        reg,
        fixedNow,
        tickNow,
      });
      try {
        srv.resetPostClaimInfoCalls();
        activeScheduleId = controlFx.scheduleId;
        handler = async (callIdx) => {
          if (callIdx !== 1) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [
                controlFx.srcCredId,
                encryptCredentials({ accessToken: 't-f5', allowedScope: { boards: ['BETA'] } }, F5_ENC_KEY),
              ],
            );
            controlUpdateRows = upd.rowCount ?? 0;
            await tx.query('COMMIT');
            controlBarrierRan += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };
        await controlFx.runtime.runner.tick();
        expect(controlBarrierRan).toBe(1);
        expect(controlUpdateRows).toBe(1);
        expect(posts).toHaveLength(0);
        const controlRun = (
          await db.pool.query<{ status: string }>(
            'SELECT status FROM schedule_runs WHERE schedule_id = $1',
            [controlFx.scheduleId],
          )
        ).rows[0]!;
        expect(controlRun.status).toBe('needs_attention');
      } finally {
        await controlFx.runtime.runner.stop();
      }

      // Target bug (F5): source credential scope changes ALPHA -> BETA during 2nd post-claim conversations.info
      activeScheduleId = '';
      handler = undefined;
      let sourceBarrierRan = 0;
      let sourceUpdateRows = 0;
      let noLockHeldDuringHttp = false;
      const sourceFx = await seedAndConfirmF5SlackSchedule({
        label: 'F5 Source 2nd Call',
        boards: ['ALPHA'],
        channels: ['C11111111'],
        wired,
        reg,
        fixedNow,
        tickNow,
      });
      try {
        srv.resetPostClaimInfoCalls();
        activeScheduleId = sourceFx.scheduleId;
        handler = async (callIdx) => {
          if (callIdx !== 2) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            await tx.query(
              `SELECT id FROM schedule_runs WHERE schedule_id = $1 FOR UPDATE NOWAIT`,
              [sourceFx.scheduleId],
            );
            await tx.query(
              `SELECT id FROM service_credentials WHERE id = ANY($1::uuid[]) FOR UPDATE NOWAIT`,
              [[sourceFx.srcCredId, sourceFx.slackCredId]],
            );
            noLockHeldDuringHttp = true;
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [
                sourceFx.srcCredId,
                encryptCredentials({ accessToken: 't-f5', allowedScope: { boards: ['BETA'] } }, F5_ENC_KEY),
              ],
            );
            sourceUpdateRows = upd.rowCount ?? 0;
            await tx.query('COMMIT');
            sourceBarrierRan += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };

        await sourceFx.runtime.runner.tick();
        const sourceRun = (
          await db.pool.query<{
            status: string;
            delivery: unknown;
            delivery_started_at: string | null;
            dispatched_config_hash: string | null;
            dispatched_config: unknown;
          }>(
            `SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config_hash, dispatched_config
               FROM schedule_runs
              WHERE schedule_id = $1`,
            [sourceFx.scheduleId],
          )
        ).rows[0]!;

        expect(sourceBarrierRan).toBe(1);
        expect(sourceUpdateRows).toBe(1);
        expect(noLockHeldDuringHttp).toBe(true);
        f5SourcePosts = posts.length;
        expect(posts, `status=${sourceRun.status}`).toHaveLength(0);
        expect(sourceRun.status).toBe('needs_attention');
        expect(sourceRun.delivery).toBeNull();
        expect(sourceRun.delivery_started_at).not.toBeNull();
        expect(sourceRun.dispatched_config_hash).toBe(sourceFx.preview.configHash);
        expect(sourceRun.dispatched_config).not.toBeNull();

        await sourceFx.runtime.runner.stop();
        await reconcileScheduleRuns(db.pool);
        const restarted = createScheduleRuntime({
          enabled: true,
          pool: db.pool,
          timeZone: APP_TIME_ZONE,
          genericDigestCreateEnabled: true,
          now: () => tickNow,
          getPluginRegistry: () => reg,
          getGenericDigestBindingResolver: () => wired.bindingResolver,
        })!;
        try {
          await restarted.runner.tick();
          expect(posts).toHaveLength(0);
        } finally {
          await restarted.runner.stop();
        }
      } finally {
        await sourceFx.runtime.runner.stop();
      }
    } finally {
      await srv.close();
    }
  }, 20_000);

  it('rejects Slack destination allowlist narrowing during 2nd post-claim conversations.info', async () => {
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const posts: Array<{ channel: string; text: string }> = [];
    let activeScheduleId = '';
    let destBarrierRan = 0;
    let destUpdateRows = 0;
    let noLockHeldDuringHttp = false;

    const srv = await startF5MockSlackServer({
      posts,
      getActiveScheduleId: () => activeScheduleId,
      onPostClaimInfo: async (callIdx) => {
        if (callIdx !== 2) return;
        const tx = await db.pool.connect();
        try {
          await tx.query('BEGIN');
          await tx.query(
            `SELECT id FROM schedule_runs WHERE schedule_id = $1 FOR UPDATE NOWAIT`,
            [activeScheduleId],
          );
          await tx.query(
            `SELECT id FROM service_credentials WHERE id = ANY($1::uuid[]) FOR UPDATE NOWAIT`,
            [[destFx.srcCredId, destFx.slackCredId]],
          );
          noLockHeldDuringHttp = true;
          const upd = await tx.query(
            `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
            [
              destFx.slackCredId,
              encryptCredentials({ botToken: 'xoxb-f5', allowedScope: { channels: ['C22222222'] } }, F5_ENC_KEY),
            ],
          );
          destUpdateRows = upd.rowCount ?? 0;
          await tx.query('COMMIT');
          destBarrierRan += 1;
        } finally {
          await tx.query('ROLLBACK').catch(() => undefined);
          tx.release();
        }
      },
    });

    const wired = wireServerGenericDigestRuntime({
      pool: db.pool,
      encryptionKey: F5_ENC_KEY,
      slackBaseUrl: srv.baseUrl,
      slackFetchFn: globalThis.fetch,
    });
    const reg = makeLivePgRegistry(wired);
    const destFx = await seedAndConfirmF5SlackSchedule({
      label: 'F5 Dest 2nd Call',
      boards: ['ALPHA'],
      channels: ['C11111111'],
      wired,
      reg,
      fixedNow,
      tickNow,
    });
    activeScheduleId = destFx.scheduleId;

    try {
      try {
        await destFx.runtime.runner.tick();
        const destRun = (
          await db.pool.query<{
            status: string;
            delivery: unknown;
            delivery_started_at: string | null;
            dispatched_config_hash: string | null;
            dispatched_config: unknown;
          }>(
            `SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config_hash, dispatched_config
               FROM schedule_runs
              WHERE schedule_id = $1`,
            [destFx.scheduleId],
          )
        ).rows[0]!;

        expect(destBarrierRan).toBe(1);
        expect(destUpdateRows).toBe(1);
        expect(noLockHeldDuringHttp).toBe(true);
        f5DestinationPosts = posts.length;
        expect(posts, `status=${destRun.status}`).toHaveLength(0);
        expect(destRun.status).toBe('needs_attention');
        expect(destRun.delivery).toBeNull();
        expect(destRun.delivery_started_at).not.toBeNull();
        expect(destRun.dispatched_config_hash).toBe(destFx.preview.configHash);
        expect(destRun.dispatched_config).not.toBeNull();

        await destFx.runtime.runner.stop();
        await reconcileScheduleRuns(db.pool);
        const restarted = createScheduleRuntime({
          enabled: true,
          pool: db.pool,
          timeZone: APP_TIME_ZONE,
          genericDigestCreateEnabled: true,
          now: () => tickNow,
          getPluginRegistry: () => reg,
          getGenericDigestBindingResolver: () => wired.bindingResolver,
        })!;
        try {
          await restarted.runner.tick();
          expect(posts).toHaveLength(0);
        } finally {
          await restarted.runner.stop();
        }
      } finally {
        await destFx.runtime.runner.stop();
      }
    } finally {
      await srv.close();
    }
  }, 20_000);

  it('rejects token-only refresh on in-schedule credential, allows unrelated credential updates, and passes valid control ([0, 0, 1])', async () => {
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const posts: Array<{ channel: string; text: string }> = [];
    let activeScheduleId = '';
    let handler: ((callIdx: number) => Promise<void>) | undefined;

    const srv = await startF5MockSlackServer({
      posts,
      getActiveScheduleId: () => activeScheduleId,
      onPostClaimInfo: async (idx) => {
        if (handler) await handler(idx);
      },
    });

    try {
      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F5_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
      });
      const reg = makeLivePgRegistry(wired);

      // (a) Token-only refresh UPDATE on an in-schedule credential during 2nd conversations.info -> 0 POSTs, needs_attention
      activeScheduleId = '';
      handler = undefined;
      let tokenBarrierRan = 0;
      const tokenFx = await seedAndConfirmF5SlackSchedule({
        label: 'F5 Token Refresh',
        boards: ['ALPHA'],
        channels: ['C11111111'],
        wired,
        reg,
        fixedNow,
        tickNow,
      });
      try {
        srv.resetPostClaimInfoCalls();
        activeScheduleId = tokenFx.scheduleId;
        handler = async (callIdx) => {
          if (callIdx !== 2) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [
                tokenFx.srcCredId,
                encryptCredentials({ accessToken: 't-f5-rotated-only', allowedScope: { boards: ['ALPHA'] } }, F5_ENC_KEY),
              ],
            );
            expect(upd.rowCount).toBe(1);
            await tx.query('COMMIT');
            tokenBarrierRan += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };
        await tokenFx.runtime.runner.tick();
        const tokenRun = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null; error: string | null }>(
            'SELECT status, delivery, delivery_started_at::text AS delivery_started_at, error FROM schedule_runs WHERE schedule_id = $1',
            [tokenFx.scheduleId],
          )
        ).rows[0]!;
        expect(tokenBarrierRan).toBe(1);
        expect(posts).toHaveLength(0);
        expect(tokenRun.status).toBe('needs_attention');
        expect(tokenRun.delivery).toBeNull();
        expect(tokenRun.delivery_started_at).not.toBeNull();
        expect(String(tokenRun.error ?? '')).not.toContain('t-f5-rotated-only');
        expect(String(tokenRun.error ?? '')).not.toContain('row_version');
        expect(String(tokenRun.error ?? '')).not.toContain('xmin');
      } finally {
        await tokenFx.runtime.runner.stop();
      }

      // (b) UPDATE on an unrelated credential outside the schedule -> NOT blocked (1 POST, digest_sent)
      posts.length = 0;
      activeScheduleId = '';
      handler = undefined;
      let unrelatedBarrierRan = 0;
      const unrelatedFx = await seedAndConfirmF5SlackSchedule({
        label: 'F5 Unrelated Cred Update',
        boards: ['ALPHA'],
        channels: ['C11111111'],
        wired,
        reg,
        fixedNow,
        tickNow,
      });
      const unrelatedCredId = randomUUID();
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'github', $2, NULL, $3, 'active')`,
        [unrelatedCredId, unrelatedFx.owner.id, encryptCredentials({ accessToken: 'gh-unused-1' }, F5_ENC_KEY)],
      );
      try {
        srv.resetPostClaimInfoCalls();
        activeScheduleId = unrelatedFx.scheduleId;
        handler = async (callIdx) => {
          if (callIdx !== 2) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [unrelatedCredId, encryptCredentials({ accessToken: 'gh-unused-2' }, F5_ENC_KEY)],
            );
            expect(upd.rowCount).toBe(1);
            await tx.query('COMMIT');
            unrelatedBarrierRan += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };
        await unrelatedFx.runtime.runner.tick();
        const unrelatedRun = (
          await db.pool.query<{ status: string; delivery: { externalId?: string } | null }>(
            'SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1',
            [unrelatedFx.scheduleId],
          )
        ).rows[0]!;
        expect(unrelatedBarrierRan).toBe(1);
        expect(posts).toHaveLength(1);
        expect(unrelatedRun.status).toBe('digest_sent');
        expect(unrelatedRun.delivery?.externalId).toBe('slack:C11111111:1700000001.000555');
      } finally {
        await unrelatedFx.runtime.runner.stop();
      }

      // (c) Valid control -> 1 POST, 1 valid receipt, no DB row lock held while HTTP waits
      posts.length = 0;
      activeScheduleId = '';
      handler = undefined;
      let validBarrierRan = 0;
      let validNoLockHeld = false;
      const validFx = await seedAndConfirmF5SlackSchedule({
        label: 'F5 Valid Control',
        boards: ['ALPHA'],
        channels: ['C11111111'],
        wired,
        reg,
        fixedNow,
        tickNow,
      });
      try {
        srv.resetPostClaimInfoCalls();
        activeScheduleId = validFx.scheduleId;
        handler = async (callIdx) => {
          if (callIdx !== 2) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            await tx.query(
              `SELECT id FROM schedule_runs WHERE schedule_id = $1 FOR UPDATE NOWAIT`,
              [validFx.scheduleId],
            );
            await tx.query(
              `SELECT id FROM service_credentials WHERE id = ANY($1::uuid[]) FOR UPDATE NOWAIT`,
              [[validFx.srcCredId, validFx.slackCredId]],
            );
            validNoLockHeld = true;
            await tx.query('ROLLBACK');
            validBarrierRan += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };
        await validFx.runtime.runner.tick();
        const validRun = (
          await db.pool.query<{ status: string; delivery: { externalId?: string; configHash?: string; target?: { channelId?: string } } | null }>(
            'SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1',
            [validFx.scheduleId],
          )
        ).rows[0]!;
        const validPosts = posts.length;
        expect(validBarrierRan).toBe(1);
        expect(validNoLockHeld).toBe(true);
        expect(validPosts).toBe(1);
        expect(validRun.status).toBe('digest_sent');
        expect(validRun.delivery).toMatchObject({
          externalId: 'slack:C11111111:1700000001.000555',
          configHash: validFx.preview.configHash,
          target: { channelId: 'C11111111' },
        });
        if (f5SourcePosts !== undefined && f5DestinationPosts !== undefined) {
          expect([f5SourcePosts, f5DestinationPosts, validPosts]).toEqual([0, 0, 1]);
        }
      } finally {
        await validFx.runtime.runner.stop();
      }
    } finally {
      await srv.close();
    }
  }, 25_000);

  it('Telegram control: rejects source or Telegram credential updates during final group check (getChatMember) and blocks pre-claim version mismatch with NULL marker', async () => {
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const tgPosts: Array<{ chat_id: string; text: string }> = [];

    const tgSrv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if ((req.url ?? '').includes('/getChat')) {
          const parsed = JSON.parse(body || '{}');
          const id = Number(parsed.chat_id);
          res.end(JSON.stringify({ ok: true, result: { id, type: id < 0 ? 'supergroup' : 'private', title: 'Alpha Ops' } }));
          return;
        }
        if ((req.url ?? '').includes('/sendMessage')) {
          const parsed = JSON.parse(body || '{}');
          tgPosts.push({ chat_id: String(parsed.chat_id), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, result: { message_id: 905, date: 1734656400, chat: { id: Number(parsed.chat_id), type: 'supergroup' } } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      });
    });
    await new Promise<void>((resolve) => tgSrv.listen(0, '127.0.0.1', resolve));
    const tgBaseUrl = `http://127.0.0.1:${(tgSrv.address() as { port: number }).port}`;

    try {
      let activeScheduleId = '';
      let preClaimMemberCalls = 0;
      let postClaimMemberCalls = 0;
      let onPreClaimMember: ((callIdx: number) => Promise<void>) | undefined;
      let onPostClaimMember: ((callIdx: number) => Promise<void>) | undefined;

      const botClient = {
        getChatMember: async () => {
          if (activeScheduleId) {
            const claimedRes = await db.pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM schedule_runs WHERE schedule_id = $1 AND delivery_started_at IS NOT NULL`,
              [activeScheduleId],
            );
            if ((claimedRes.rows[0]?.n ?? 0) > 0) {
              postClaimMemberCalls += 1;
              if (onPostClaimMember) {
                await onPostClaimMember(postClaimMemberCalls);
              }
            } else {
              preClaimMemberCalls += 1;
              if (onPreClaimMember) {
                await onPreClaimMember(preClaimMemberCalls);
              }
            }
          }
          return true;
        },
      };

      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F5_ENC_KEY,
        telegramBaseUrl: tgBaseUrl,
        telegramBotToken: '123456:f5_tg_e2e_bot_token_12345',
        telegramBotClient: botClient,
        telegramConnection: createTelegramConnectionLookup({
          credentialRepo: new CredentialRepo(db.pool, F5_ENC_KEY),
          encryptionKey: F5_ENC_KEY,
          botClient,
        }),
      });

      const reg = new PluginRegistry();
      const baseReg = makeLivePgRegistry(wired);
      reg.register(baseReg.get('trello')!);
      reg.register({
        id: 'telegram',
        kind: 'native',
        displayName: 'Telegram',
        description: 'Live PG-backed Telegram destination',
        ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
        resolveRuntime: async (ctx) => {
          const res = await db.pool.query<{ id: string; config: string }>(
            `SELECT id, config
               FROM service_credentials
              WHERE service = 'telegram'
                AND user_id = $1
                AND workspace_id IS NULL
                AND status = 'active'
              ORDER BY created_at DESC
              LIMIT 1`,
            [ctx.userId],
          );
          const row = res.rows[0];
          if (!row) return null;
          const dec = decryptCredentials(row.config, F5_ENC_KEY);
          const chatIds = Array.isArray(dec?.selectedChats)
            ? dec.selectedChats.map((c: any) => String(c?.chatId ?? '')).sort()
            : [];
          return {
            pluginId: 'telegram',
            tools: [],
            bindings: {
              'native:telegram': {
                pluginId: 'telegram',
                bindingKey: 'native:telegram',
                credentialId: row.id,
                identityVersion: 1,
                scopeHash: hashScope({ chatIds }),
              },
            },
            toolBindings: {},
            createAdapter: async () => {
              throw new Error('not used');
            },
          };
        },
        digestDestination: wired.digestDestinations.get('telegram')!,
      });

      const seedTgSchedule = async (label: string) => {
        const owner = await db.person(label);
        const srcCredId = randomUUID();
        const tgCredId = randomUUID();
        const chats = [
          { chatId: '700001', title: 'Private', type: 'private' as const },
          { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
        ];
        await db.pool.query(
          `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
           VALUES ($1, 'trello', $2, NULL, $3, 'active')`,
          [srcCredId, owner.id, encryptCredentials({ accessToken: 't-f5-tg', allowedScope: { boards: ['ALPHA'] } }, F5_ENC_KEY)],
        );
        await db.pool.query(
          `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
           VALUES ($1, 'telegram', $2, NULL, $3, 'active')`,
          [tgCredId, owner.id, encryptCredentials({ telegramUserId: '700001', username: 'f5tg', selectedChats: chats }, F5_ENC_KEY)],
        );

        const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
        const convId = (
          await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [owner.id, 'personal'])
        ).rows[0].id as string;
        const preview = await resolveGenericDigestCandidate({
          userId: owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          sourcePluginIds: ['trello'],
          destinationPluginId: 'telegram',
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
          services: ['trello', 'telegram'],
          recurrence,
          plugins: reg.list(),
          bindingResolver: wired.bindingResolver,
          includeAiSummary: false,
          now: fixedNow,
          timeZone: APP_TIME_ZONE,
        });
        expect(preview.canAutoDigest, JSON.stringify(preview)).toBe(true);
        if (!preview.canAutoDigest) throw new Error('Expected TG auto preview');

        const metadata: ScheduleProposalMetadata = {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'create',
            name: `F5 TG ${label}`,
            request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
            recurrence,
            summary: 'Tóm tắt F5 TG',
          },
          services: ['trello', 'telegram'],
          nextRuns: [],
          timeZone: APP_TIME_ZONE,
          scheduleId: null,
          baseVersion: null,
          previous: null,
          digestCandidate: preview,
          expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
        };
        const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', 'Xác nhận', metadata);
        const runtime = createScheduleRuntime({
          enabled: true,
          pool: db.pool,
          timeZone: APP_TIME_ZONE,
          genericDigestCreateEnabled: true,
          now: () => tickNow,
          getPluginRegistry: () => reg,
          getGenericDigestBindingResolver: () => wired.bindingResolver,
        })!;
        const confirmed = await runtime.service.confirmProposal({
          userId: owner.id,
          convId,
          messageId: msg.id,
          now: fixedNow,
          approvalMode: 'auto_digest',
          expectedConfigHash: preview.configHash,
        });
        await certifyScheduleFixture(db.pool, confirmed.schedule.id);
        await db.pool.query(`UPDATE schedules SET next_run_at = $2 WHERE id = $1`, [
          confirmed.schedule.id,
          new Date('2026-12-22T01:00:00.000Z'),
        ]);
        return { owner, srcCredId, tgCredId, scheduleId: confirmed.schedule.id, preview, runtime };
      };

      // (a) Telegram credential updated during final getChatMember check inside assertDispatchAuthority (3rd post-claim getChatMember)
      activeScheduleId = '';
      onPostClaimMember = undefined;
      const tgFx1 = await seedTgSchedule('TG Dest Update');
      let tgBarrier1 = 0;
      try {
        postClaimMemberCalls = 0;
        activeScheduleId = tgFx1.scheduleId;
        onPostClaimMember = async (callIdx) => {
          if (callIdx !== 3) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [
                tgFx1.tgCredId,
                encryptCredentials(
                  {
                    telegramUserId: '700001',
                    username: 'f5tg',
                    selectedChats: [{ chatId: '700001', title: 'Private', type: 'private' }],
                  },
                  F5_ENC_KEY,
                ),
              ],
            );
            expect(upd.rowCount).toBe(1);
            await tx.query('COMMIT');
            tgBarrier1 += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };
        await tgFx1.runtime.runner.tick();
        const run1 = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null; dispatched_config_hash: string | null; dispatched_config: unknown }>(
            'SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config_hash, dispatched_config FROM schedule_runs WHERE schedule_id = $1',
            [tgFx1.scheduleId],
          )
        ).rows[0]!;
        expect(tgBarrier1).toBe(1);
        expect(tgPosts).toHaveLength(0);
        expect(run1.status).toBe('needs_attention');
        expect(run1.delivery).toBeNull();
        expect(run1.delivery_started_at).not.toBeNull();
        expect(run1.dispatched_config_hash).toBe(tgFx1.preview.configHash);
        expect(run1.dispatched_config).not.toBeNull();
      } finally {
        await tgFx1.runtime.runner.stop();
      }

      // (b) Source credential updated during final getChatMember check inside assertDispatchAuthority (3rd post-claim getChatMember)
      activeScheduleId = '';
      onPostClaimMember = undefined;
      const tgFx2 = await seedTgSchedule('TG Source Update');
      let tgBarrier2 = 0;
      try {
        postClaimMemberCalls = 0;
        activeScheduleId = tgFx2.scheduleId;
        onPostClaimMember = async (callIdx) => {
          if (callIdx !== 3) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [tgFx2.srcCredId, encryptCredentials({ accessToken: 't-f5-tg', allowedScope: { boards: ['BETA'] } }, F5_ENC_KEY)],
            );
            expect(upd.rowCount).toBe(1);
            await tx.query('COMMIT');
            tgBarrier2 += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };
        await tgFx2.runtime.runner.tick();
        const run2 = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null; dispatched_config_hash: string | null }>(
            'SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config_hash FROM schedule_runs WHERE schedule_id = $1',
            [tgFx2.scheduleId],
          )
        ).rows[0]!;
        expect(tgBarrier2).toBe(1);
        expect(tgPosts).toHaveLength(0);
        expect(run2.status).toBe('needs_attention');
        expect(run2.delivery).toBeNull();
        expect(run2.delivery_started_at).not.toBeNull();
        expect(run2.dispatched_config_hash).toBe(tgFx2.preview.configHash);
      } finally {
        await tgFx2.runtime.runner.stop();
      }

      // (c) Valid Telegram group control -> 1 POST to -100888999000, digest_sent
      activeScheduleId = '';
      onPreClaimMember = undefined;
      onPostClaimMember = undefined;
      const tgFxValid = await seedTgSchedule('TG Valid Control');
      try {
        preClaimMemberCalls = 0;
        postClaimMemberCalls = 0;
        activeScheduleId = tgFxValid.scheduleId;
        await tgFxValid.runtime.runner.tick();
        const runValid = (
          await db.pool.query<{ status: string; delivery: { externalId?: string } | null }>(
            'SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1',
            [tgFxValid.scheduleId],
          )
        ).rows[0]!;
        expect(tgPosts).toHaveLength(1);
        expect(tgPosts[0]!.chat_id).toBe('-100888999000');
        expect(runValid.status).toBe('digest_sent');
        expect(runValid.delivery?.externalId).toBe('telegram:-100888999000:905');
      } finally {
        await tgFxValid.runtime.runner.stop();
      }

      // (d) Pre-claim credential update during liveBeforeClaim getChatMember -> authority_revoked -> blocked, delivery_started_at = NULL, 0 POSTs
      activeScheduleId = '';
      onPreClaimMember = undefined;
      onPostClaimMember = undefined;
      const tgFxPre = await seedTgSchedule('TG Pre-Claim Update');
      let tgPreBarrier = 0;
      try {
        preClaimMemberCalls = 0;
        postClaimMemberCalls = 0;
        activeScheduleId = tgFxPre.scheduleId;
        onPreClaimMember = async (callIdx) => {
          if (callIdx !== 2) return;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [
                tgFxPre.tgCredId,
                encryptCredentials(
                  {
                    telegramUserId: '700001',
                    username: 'f5tg',
                    selectedChats: [{ chatId: '700001', title: 'Private', type: 'private' }],
                  },
                  F5_ENC_KEY,
                ),
              ],
            );
            expect(upd.rowCount).toBe(1);
            await tx.query('COMMIT');
            tgPreBarrier += 1;
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        };
        await tgFxPre.runtime.runner.tick();
        const runPre = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null; dispatched_config: unknown }>(
            'SELECT status, delivery, delivery_started_at::text AS delivery_started_at, dispatched_config FROM schedule_runs WHERE schedule_id = $1',
            [tgFxPre.scheduleId],
          )
        ).rows[0]!;
        expect(tgPreBarrier).toBe(1);
        expect(tgPosts).toHaveLength(1); // still only the valid control POST
        expect(runPre.status).toBe('blocked');
        expect(runPre.delivery).toBeNull();
        expect(runPre.delivery_started_at).toBeNull();
        expect(runPre.dispatched_config).toBeNull();
      } finally {
        await tgFxPre.runtime.runner.stop();
      }
    } finally {
      await new Promise<void>((resolve) => tgSrv.close(() => resolve()));
    }
  }, 25_000);

  describe('F8 · P1: revalidate digest permissions before AI summarization', () => {
    it('blocks AI call when source scope narrows ALPHA -> BETA during pre-AI Slack conversations.info', async () => {
      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const alphaSample = 'ALPHA board confidential card';
      const slackPosts: Array<{ channel: string; text: string }> = [];
      let activeScheduleId = '';
      let enteredAiPhase = false;
      let barrierRan = false;
      let updates = 0;
      let aiCalls = 0;
      let receivedOldData = false;

      const srv = await startF5MockSlackServer({
        posts: slackPosts,
        getActiveScheduleId: () => activeScheduleId,
        onPreClaimInfo: async () => {
          if (!enteredAiPhase || barrierRan) return;
          barrierRan = true;
          const tx = await db.pool.connect();
          try {
            await tx.query('BEGIN');
            const upd = await tx.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [
                fx.srcCredId,
                encryptCredentials({ accessToken: 't-f5', allowedScope: { boards: ['BETA'] } }, F5_ENC_KEY),
              ],
            );
            updates = upd.rowCount ?? 0;
            await tx.query('COMMIT');
          } finally {
            await tx.query('ROLLBACK').catch(() => undefined);
            tx.release();
          }
        },
      });

      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F5_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
      });
      const reg = makeLivePgRegistry(wired, { sampleTitle: alphaSample });
      const fx = await seedAndConfirmF5SlackSchedule({
        label: 'F8 Source Narrow Pre-AI',
        boards: ['ALPHA'],
        channels: ['C11111111'],
        wired,
        reg,
        fixedNow,
        tickNow,
        includeAiSummary: true,
        isGenericDigestAiSummaryAllowed: () => {
          enteredAiPhase = true;
          return true;
        },
        summarizeGenericDigestWithAi: async (input) => {
          aiCalls += 1;
          if (input.renderedText.includes(alphaSample)) {
            receivedOldData = true;
          }
          return 'Tóm tắt AI không được phép chạy';
        },
      });
      activeScheduleId = fx.scheduleId;

      try {
        try {
          await fx.runtime.runner.tick();
          const saved = (
            await db.pool.query<{
              status: string;
              delivery_started_at: string | null;
              delivery: unknown;
            }>(
              `SELECT status, delivery_started_at::text AS delivery_started_at, delivery
                 FROM schedule_runs
                WHERE schedule_id = $1`,
              [fx.scheduleId],
            )
          ).rows[0]!;

          expect(enteredAiPhase).toBe(true);
          expect(barrierRan).toBe(true);
          expect(updates).toBe(1);
          expect([aiCalls, receivedOldData, slackPosts.length]).toEqual([0, false, 0]);
          expect(saved).toMatchObject({ status: 'blocked', delivery_started_at: null, delivery: null });
        } finally {
          await fx.runtime.runner.stop();
        }
      } finally {
        await srv.close();
      }
    }, 20_000);

    function createBoundedDeferred() {
      let resolve!: () => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return {
        promise,
        resolve,
        reject,
        wait: (ms = 5_000, label = 'barrier timeout') =>
          new Promise<void>((res, rej) => {
            const timer = setTimeout(() => rej(new Error(label)), ms);
            promise.then(
              () => {
                clearTimeout(timer);
                res();
              },
              (err) => {
                clearTimeout(timer);
                rej(err);
              },
            );
          }),
      };
    }

    async function waitUntil(
      predicate: () => Promise<boolean>,
      timeoutMs = 5_000,
      label = 'waitUntil timeout',
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(label);
    }

    async function seedPlanningRun(scheduleId: string, version = 1): Promise<string> {
      const res = await db.pool.query<{ id: string }>(
        `INSERT INTO schedule_runs (schedule_id, schedule_version, trigger, due_at, status)
         VALUES ($1, $2, 'scheduled', $3, 'planning')
         RETURNING id`,
        [scheduleId, version, new Date('2026-12-22T01:00:00.000Z')],
      );
      return res.rows[0]!.id;
    }

    it('blocks AI call when destination scope narrows, credential is deleted, or org membership is disabled during pre-AI check', async () => {
      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const alphaSample = 'ALPHA board private payload';
      const slackPosts: Array<{ channel: string; text: string }> = [];
      let activeScheduleId = '';
      let enteredAiPhase = false;
      let onInfoAction: (() => Promise<void>) | undefined;

      const srv = await startF5MockSlackServer({
        posts: slackPosts,
        getActiveScheduleId: () => activeScheduleId,
        onPreClaimInfo: async () => {
          if (!enteredAiPhase || !onInfoAction) return;
          const action = onInfoAction;
          onInfoAction = undefined;
          await action();
        },
      });

      try {
        const wired = wireServerGenericDigestRuntime({
          pool: db.pool,
          encryptionKey: F5_ENC_KEY,
          slackBaseUrl: srv.baseUrl,
          slackFetchFn: globalThis.fetch,
        });

        // (a) Destination Slack allowlist narrowed C11111111 -> C22222222 during pre-AI conversations.info
        {
          let aiCalls = 0;
          let updates = 0;
          enteredAiPhase = false;
          const reg = makeLivePgRegistry(wired, { sampleTitle: alphaSample });
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Dest Narrow Pre-AI',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            isGenericDigestAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'should not run';
            },
          });
          activeScheduleId = fx.scheduleId;
          onInfoAction = async () => {
            const tx = await db.pool.connect();
            try {
              await tx.query('BEGIN');
              const upd = await tx.query(
                `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
                [
                  fx.slackCredId,
                  encryptCredentials({ botToken: 'xoxb-f5', allowedScope: { channels: ['C22222222'] } }, F5_ENC_KEY),
                ],
              );
              updates = upd.rowCount ?? 0;
              await tx.query('COMMIT');
            } finally {
              await tx.query('ROLLBACK').catch(() => undefined);
              tx.release();
            }
          };
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
                `SELECT status, delivery_started_at::text AS delivery_started_at, delivery
                   FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect(updates).toBe(1);
            expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
            expect(saved).toMatchObject({ status: 'blocked', delivery_started_at: null, delivery: null });
          } finally {
            await fx.runtime.runner.stop();
          }
        }

        // (b) Source credential deleted during pre-AI conversations.info
        {
          let aiCalls = 0;
          let deleted = 0;
          enteredAiPhase = false;
          const reg = makeLivePgRegistry(wired, { sampleTitle: alphaSample });
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Cred Deleted Pre-AI',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            isGenericDigestAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'should not run';
            },
          });
          activeScheduleId = fx.scheduleId;
          onInfoAction = async () => {
            const del = await db.pool.query(`DELETE FROM service_credentials WHERE id = $1`, [fx.srcCredId]);
            deleted = del.rowCount ?? 0;
          };
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
                `SELECT status, delivery_started_at::text AS delivery_started_at, delivery
                   FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect(deleted).toBe(1);
            expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
            expect(saved).toMatchObject({ status: 'blocked', delivery_started_at: null, delivery: null });
          } finally {
            await fx.runtime.runner.stop();
          }
        }

        // (c) Organization membership disabled during pre-AI conversations.info
        {
          const wsId = randomUUID();
          const wsCreator = await db.person('F8 Org Creator');
          await db.pool.query(
            `INSERT INTO workspaces (id, name, invite_code, created_by) VALUES ($1, 'F8 Org', $2, $3)`,
            [wsId, `f8-${wsId.slice(0, 8)}`, wsCreator.id],
          );
          let aiCalls = 0;
          let disabled = 0;
          enteredAiPhase = false;
          const reg = makeLivePgRegistry(wired, { sampleTitle: alphaSample, workspaceId: wsId });
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Org Member Disabled Pre-AI',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            workspaceMode: 'organization',
            workspaceId: wsId,
            isGenericDigestAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'should not run';
            },
          });
          activeScheduleId = fx.scheduleId;
          onInfoAction = async () => {
            const upd = await db.pool.query(
              `UPDATE workspace_members SET status = 'disabled' WHERE workspace_id = $1 AND user_id = $2`,
              [wsId, fx.owner.id],
            );
            disabled = upd.rowCount ?? 0;
          };
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
                `SELECT status, delivery_started_at::text AS delivery_started_at, delivery
                   FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect(disabled).toBe(1);
            expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
            expect(saved).toMatchObject({ status: 'blocked', delivery_started_at: null, delivery: null });
          } finally {
            await fx.runtime.runner.stop();
          }
        }
      } finally {
        await srv.close();
      }
    }, 25_000);

    it('blocks AI when permission changes while waiting on final lock, and stops before AI if DB verification fails', async () => {
      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const alphaSample = 'ALPHA locked payload';
      const slackPosts: Array<{ channel: string; text: string }> = [];
      let activeScheduleId = '';
      let enteredAiPhase = false;
      const leftPreAiHttp = createBoundedDeferred();

      const srv = await startF5MockSlackServer({
        posts: slackPosts,
        getActiveScheduleId: () => activeScheduleId,
        onPreClaimInfo: async () => {
          if (enteredAiPhase) {
            leftPreAiHttp.resolve();
          }
        },
      });

      try {
        const wired = wireServerGenericDigestRuntime({
          pool: db.pool,
          encryptionKey: F5_ENC_KEY,
          slackBaseUrl: srv.baseUrl,
          slackFetchFn: globalThis.fetch,
        });

        // (a) Credential updated while checkBeforeAi is waiting on service_credentials FOR SHARE
        {
          let aiCalls = 0;
          const reg = makeLivePgRegistry(wired, { sampleTitle: alphaSample });
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Lock Wait Narrow',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
          });
          await fx.runtime.runner.stop();
          const runId = await seedPlanningRun(fx.scheduleId, 1);
          activeScheduleId = fx.scheduleId;

          const locker = await db.pool.connect();
          try {
            await locker.query('BEGIN');
            await locker.query(`SELECT id FROM service_credentials WHERE id = $1 FOR UPDATE`, [fx.srcCredId]);

            const runPromise = runGenericDigest(runId, new AbortController().signal, {
              pool: db.pool,
              pluginRegistry: reg,
              bindingResolver: wired.bindingResolver,
              isAiSummaryAllowed: () => {
                enteredAiPhase = true;
                return true;
              },
              summarizeWithAi: async () => {
                aiCalls += 1;
                return 'must not run';
              },
              now: tickNow,
            });

            await leftPreAiHttp.wait(5_000, 'Timed out waiting for pre-AI Slack verification');
            await waitUntil(async () => {
              const res = await db.pool.query<{ n: number }>(
                `SELECT count(*)::int AS n
                   FROM pg_stat_activity
                  WHERE datname = current_database()
                    AND pid <> pg_backend_pid()
                    AND wait_event_type = 'Lock'
                    AND query ILIKE '%FROM service_credentials%'
                    AND query ILIKE '%FOR SHARE%'`,
              );
              return (res.rows[0]?.n ?? 0) > 0;
            }, 5_000, 'Timed out waiting for checkBeforeAi to block on service_credentials lock');

            const upd = await locker.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [
                fx.srcCredId,
                encryptCredentials({ accessToken: 't-f5', allowedScope: { boards: ['BETA'] } }, F5_ENC_KEY),
              ],
            );
            expect(upd.rowCount).toBe(1);
            await locker.query('COMMIT');

            await expect(runPromise).rejects.toSatisfy(
              (err: unknown) => err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'blocked',
            );
            const saved = (
              await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
                `SELECT status, delivery_started_at::text AS delivery_started_at, delivery FROM schedule_runs WHERE id = $1`,
                [runId],
              )
            ).rows[0]!;
            expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
            expect(saved).toMatchObject({ status: 'blocked', delivery_started_at: null, delivery: null });
          } finally {
            await locker.query('ROLLBACK').catch(() => undefined);
            locker.release();
          }
        }

        // (b) DB verification failure inside checkBeforeAi stops BEFORE AI (0 AI calls, 0 POSTs)
        {
          enteredAiPhase = false;
          let aiCalls = 0;
          const reg = makeLivePgRegistry(wired, { sampleTitle: alphaSample });
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 DB Unverifiable',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
          });
          await fx.runtime.runner.stop();
          const runId = await seedPlanningRun(fx.scheduleId, 1);
          activeScheduleId = fx.scheduleId;

          await expect(
            runGenericDigest(runId, new AbortController().signal, {
              pool: db.pool,
              pluginRegistry: reg,
              bindingResolver: wired.bindingResolver,
              isAiSummaryAllowed: () => {
                enteredAiPhase = true;
                return true;
              },
              verifyLocalInTx: async () => {
                throw new Error('simulated DB read failure during checkBeforeAi');
              },
              summarizeWithAi: async () => {
                aiCalls += 1;
                return 'must not run';
              },
              now: tickNow,
            }),
          ).rejects.toThrow('simulated DB read failure during checkBeforeAi');

          expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
        }
      } finally {
        await srv.close();
      }
    }, 25_000);

    it('throws GenericDigestLostClaimError with 0 AI calls and does not overwrite Worker B when Worker B claims before A final pre-AI check', async () => {
      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const slackPosts: Array<{ channel: string; text: string }> = [];
      let activeScheduleId = '';
      let enteredAiPhase = false;
      let barrierRan = false;
      let workerBClaimedAt = '';
      let workerBAiCalls = 0;
      let workerAAiCalls = 0;

      const srv = await startF5MockSlackServer({
        posts: slackPosts,
        getActiveScheduleId: () => activeScheduleId,
        onPreClaimInfo: async () => {
          if (!enteredAiPhase || barrierRan) return;
          barrierRan = true;
          const workerBClaim = await claimGenericDigestDispatch({
            pool: db.pool,
            runId,
            expectedScheduleId: fx.scheduleId,
            expectedScheduleVersion: 1,
            expectedConfigHash: fx.preview.configHash,
            plugins: reg.list(),
            now: new Date('2026-12-22T01:01:05.000Z'),
          });
          expect(workerBClaim.status).toBe('claimed');
          if (workerBClaim.status === 'claimed') {
            workerBClaimedAt = workerBClaim.deliveryStartedAt;
          }
          workerBAiCalls += 0;
        },
      });

      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: F5_ENC_KEY,
        slackBaseUrl: srv.baseUrl,
        slackFetchFn: globalThis.fetch,
      });
      const reg = makeLivePgRegistry(wired, { sampleTitle: 'ALPHA race card' });
      const fx = await seedAndConfirmF5SlackSchedule({
        label: 'F8 Worker B Wins Claim',
        boards: ['ALPHA'],
        channels: ['C11111111'],
        wired,
        reg,
        fixedNow,
        tickNow,
        includeAiSummary: true,
      });
      await fx.runtime.runner.stop();
      const runId = await seedPlanningRun(fx.scheduleId, 1);
      activeScheduleId = fx.scheduleId;

      try {
        await expect(
          runGenericDigest(runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: reg,
            bindingResolver: wired.bindingResolver,
            isAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeWithAi: async () => {
              workerAAiCalls += 1;
              return 'worker A must not run AI';
            },
            now: tickNow,
          }),
        ).rejects.toBeInstanceOf(GenericDigestLostClaimError);

        const saved = (
          await db.pool.query<{
            status: string;
            delivery_started_at: string | null;
            dispatched_config_hash: string | null;
            error: string | null;
          }>(
            `SELECT status, delivery_started_at::text AS delivery_started_at, dispatched_config_hash, error
               FROM schedule_runs WHERE id = $1`,
            [runId],
          )
        ).rows[0]!;

        expect(barrierRan).toBe(true);
        expect([workerAAiCalls, workerBAiCalls, slackPosts.length]).toEqual([0, 0, 0]);
        expect(saved.status).toBe('planning');
        expect(saved.delivery_started_at).toBe(workerBClaimedAt);
        expect(saved.dispatched_config_hash).toBe(fx.preview.configHash);
        expect(saved.error).toBeNull();
      } finally {
        await srv.close();
      }
    }, 20_000);

    it('handles AbortSignal before AI (interrupted), policy denial (blocked), and schedule pause/version change (discarded)', async () => {
      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const slackPosts: Array<{ channel: string; text: string }> = [];
      let activeScheduleId = '';
      let enteredAiPhase = false;
      let onInfoAction: (() => Promise<void>) | undefined;

      const srv = await startF5MockSlackServer({
        posts: slackPosts,
        getActiveScheduleId: () => activeScheduleId,
        onPreClaimInfo: async () => {
          if (!enteredAiPhase || !onInfoAction) return;
          const action = onInfoAction;
          onInfoAction = undefined;
          await action();
        },
      });

      try {
        const wired = wireServerGenericDigestRuntime({
          pool: db.pool,
          encryptionKey: F5_ENC_KEY,
          slackBaseUrl: srv.baseUrl,
          slackFetchFn: globalThis.fetch,
        });
        const reg = makeLivePgRegistry(wired, { sampleTitle: 'ALPHA state card' });

        // (a) AbortSignal aborted during pre-AI verification -> interrupted, 0 AI, 0 POSTs
        {
          enteredAiPhase = false;
          let aiCalls = 0;
          const controller = new AbortController();
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Abort Before AI',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
          });
          await fx.runtime.runner.stop();
          const runId = await seedPlanningRun(fx.scheduleId, 1);
          activeScheduleId = fx.scheduleId;
          onInfoAction = async () => {
            controller.abort(new Error('operator cancelled before AI'));
          };

          await expect(
            runGenericDigest(runId, controller.signal, {
              pool: db.pool,
              pluginRegistry: reg,
              bindingResolver: wired.bindingResolver,
              isAiSummaryAllowed: () => {
                enteredAiPhase = true;
                return true;
              },
              summarizeWithAi: async () => {
                aiCalls += 1;
                return 'must not run';
              },
              now: tickNow,
            }),
          ).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof GenericDigestPreDispatchError && err.terminalStatus === 'interrupted',
          );
          const saved = (
            await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
              `SELECT status, delivery_started_at::text AS delivery_started_at, delivery FROM schedule_runs WHERE id = $1`,
              [runId],
            )
          ).rows[0]!;
          expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
          expect(saved).toMatchObject({ status: 'interrupted', delivery_started_at: null, delivery: null });
        }

        // (b) AI enabled but policy denies -> blocked, 0 AI, 0 POSTs
        {
          enteredAiPhase = false;
          let aiCalls = 0;
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Policy Denied',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            isGenericDigestAiSummaryAllowed: () => false,
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'must not run';
            },
          });
          activeScheduleId = fx.scheduleId;
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
                `SELECT status, delivery_started_at::text AS delivery_started_at, delivery FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
            expect(saved).toMatchObject({ status: 'blocked', delivery_started_at: null, delivery: null });
          } finally {
            await fx.runtime.runner.stop();
          }
        }

        // (c) Schedule paused during pre-AI check -> discarded, 0 AI, 0 POSTs
        {
          enteredAiPhase = false;
          let aiCalls = 0;
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Schedule Paused Pre-AI',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            isGenericDigestAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'must not run';
            },
          });
          activeScheduleId = fx.scheduleId;
          onInfoAction = async () => {
            await db.pool.query(
              `UPDATE schedules SET status = 'paused', next_run_at = NULL, pause_reason = 'user_paused' WHERE id = $1`,
              [fx.scheduleId],
            );
          };
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown; error: string | null }>(
                `SELECT status, delivery_started_at::text AS delivery_started_at, delivery, error FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
            expect(saved, `error=${saved.error}`).toMatchObject({ status: 'discarded', delivery_started_at: null, delivery: null });
          } finally {
            await fx.runtime.runner.stop();
          }
        }

        // (d) Schedule version bumped during pre-AI check -> discarded, 0 AI, 0 POSTs
        {
          enteredAiPhase = false;
          let aiCalls = 0;
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 Schedule Version Pre-AI',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            isGenericDigestAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'must not run';
            },
          });
          activeScheduleId = fx.scheduleId;
          onInfoAction = async () => {
            await db.pool.query(`UPDATE schedules SET version = version + 1 WHERE id = $1`, [fx.scheduleId]);
          };
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown; error: string | null }>(
                `SELECT status, delivery_started_at::text AS delivery_started_at, delivery, error FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect([aiCalls, slackPosts.length]).toEqual([0, 0]);
            expect(saved, `error=${saved.error}`).toMatchObject({ status: 'discarded', delivery_started_at: null, delivery: null });
          } finally {
            await fx.runtime.runner.stop();
          }
        }
      } finally {
        await srv.close();
      }
    }, 25_000);

    it('delivers AI-off ([0, 1]), AI-on with NOWAIT lock probe ([1, 1]), and AI-on with unrelated credential update ([1, 1])', async () => {
      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const slackPosts: Array<{ channel: string; text: string }> = [];
      let activeScheduleId = '';
      let enteredAiPhase = false;
      let onInfoAction: (() => Promise<void>) | undefined;

      const srv = await startF5MockSlackServer({
        posts: slackPosts,
        getActiveScheduleId: () => activeScheduleId,
        onPreClaimInfo: async () => {
          if (!enteredAiPhase || !onInfoAction) return;
          const action = onInfoAction;
          onInfoAction = undefined;
          await action();
        },
      });

      try {
        const wired = wireServerGenericDigestRuntime({
          pool: db.pool,
          encryptionKey: F5_ENC_KEY,
          slackBaseUrl: srv.baseUrl,
          slackFetchFn: globalThis.fetch,
        });
        const reg = makeLivePgRegistry(wired, { sampleTitle: 'ALPHA allowed item' });

        // (a) AI off and valid -> 0 AI, 1 POST, digest_sent
        {
          let aiCalls = 0;
          slackPosts.length = 0;
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 AI Off Valid',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: false,
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'must not run';
            },
          });
          activeScheduleId = fx.scheduleId;
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery: { externalId?: string } | null }>(
                `SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect([aiCalls, slackPosts.length]).toEqual([0, 1]);
            expect(saved.status).toBe('digest_sent');
            expect(saved.delivery?.externalId).toBe('slack:C11111111:1700000001.000555');
          } finally {
            await fx.runtime.runner.stop();
          }
        }

        // (b) AI on and valid -> prove NO DB TX/lock held while AI waits via FOR UPDATE NOWAIT probe -> 1 AI, 1 POST, digest_sent
        {
          let aiCalls = 0;
          let noLockHeldDuringAi = false;
          slackPosts.length = 0;
          enteredAiPhase = false;
          const aiEntered = createBoundedDeferred();
          const aiRelease = createBoundedDeferred();

          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 AI On Valid NOWAIT',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            isGenericDigestAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              aiEntered.resolve();
              await aiRelease.wait(5_000, 'Timed out waiting for AI fixture release');
              return 'Tóm tắt hợp lệ F8';
            },
          });
          activeScheduleId = fx.scheduleId;
          try {
            const tickPromise = fx.runtime.runner.tick();
            await aiEntered.wait(5_000, 'Timed out waiting to enter AI fixture');

            const probe = await db.pool.connect();
            try {
              await probe.query('BEGIN');
              await probe.query(
                `SELECT id FROM conversations WHERE id = $1 FOR UPDATE NOWAIT`,
                [fx.convId],
              );
              await probe.query(
                `SELECT id FROM schedules WHERE id = $1 FOR UPDATE NOWAIT`,
                [fx.scheduleId],
              );
              await probe.query(
                `SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT`,
                [fx.owner.id],
              );
              await probe.query(
                `SELECT id FROM service_credentials WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE NOWAIT`,
                [[fx.srcCredId, fx.slackCredId]],
              );
              await probe.query(
                `SELECT id FROM schedule_runs WHERE schedule_id = $1 FOR UPDATE NOWAIT`,
                [fx.scheduleId],
              );
              noLockHeldDuringAi = true;
              await probe.query('ROLLBACK');
            } finally {
              await probe.query('ROLLBACK').catch(() => undefined);
              probe.release();
              aiRelease.resolve();
            }

            await tickPromise;
            const saved = (
              await db.pool.query<{ status: string; delivery: { externalId?: string } | null }>(
                `SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect(noLockHeldDuringAi).toBe(true);
            expect([aiCalls, slackPosts.length]).toEqual([1, 1]);
            expect(slackPosts[0]!.text).toContain('Tóm tắt hợp lệ F8');
            expect(saved.status).toBe('digest_sent');
            expect(saved.delivery?.externalId).toBe('slack:C11111111:1700000001.000555');
          } finally {
            aiRelease.resolve();
            await fx.runtime.runner.stop();
          }
        }

        // (c) AI on, only unrelated credential outside schedule updated during pre-AI check -> 1 AI, 1 POST, digest_sent
        {
          let aiCalls = 0;
          let unrelatedUpdates = 0;
          slackPosts.length = 0;
          enteredAiPhase = false;
          const fx = await seedAndConfirmF5SlackSchedule({
            label: 'F8 AI On Unrelated Cred',
            boards: ['ALPHA'],
            channels: ['C11111111'],
            wired,
            reg,
            fixedNow,
            tickNow,
            includeAiSummary: true,
            isGenericDigestAiSummaryAllowed: () => {
              enteredAiPhase = true;
              return true;
            },
            summarizeGenericDigestWithAi: async () => {
              aiCalls += 1;
              return 'Tóm tắt hợp lệ dù credential khác đổi';
            },
          });
          const unrelatedCredId = randomUUID();
          await db.pool.query(
            `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
             VALUES ($1, 'github', $2, NULL, $3, 'active')`,
            [unrelatedCredId, fx.owner.id, encryptCredentials({ accessToken: 'gh-f8-1' }, F5_ENC_KEY)],
          );
          activeScheduleId = fx.scheduleId;
          onInfoAction = async () => {
            const upd = await db.pool.query(
              `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
              [unrelatedCredId, encryptCredentials({ accessToken: 'gh-f8-2' }, F5_ENC_KEY)],
            );
            unrelatedUpdates = upd.rowCount ?? 0;
          };
          try {
            await fx.runtime.runner.tick();
            const saved = (
              await db.pool.query<{ status: string; delivery: { externalId?: string } | null }>(
                `SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1`,
                [fx.scheduleId],
              )
            ).rows[0]!;
            expect(unrelatedUpdates).toBe(1);
            expect([aiCalls, slackPosts.length]).toEqual([1, 1]);
            expect(saved.status).toBe('digest_sent');
            expect(saved.delivery?.externalId).toBe('slack:C11111111:1700000001.000555');
          } finally {
            await fx.runtime.runner.stop();
          }
        }
      } finally {
        await srv.close();
      }
    }, 25_000);

    it('stops before destination POST when permission is revoked after AI starts and before claim (1 AI, 0 POSTs)', async () => {
      const fixedNow = new Date('2026-12-22T00:59:00.000Z');
      const tickNow = new Date('2026-12-22T01:01:00.000Z');
      const slackPosts: Array<{ channel: string; text: string }> = [];
      let activeScheduleId = '';
      let aiCalls = 0;
      let updates = 0;
      const aiEntered = createBoundedDeferred();
      const aiRelease = createBoundedDeferred();

      const srv = await startF5MockSlackServer({
        posts: slackPosts,
        getActiveScheduleId: () => activeScheduleId,
      });

      try {
        const wired = wireServerGenericDigestRuntime({
          pool: db.pool,
          encryptionKey: F5_ENC_KEY,
          slackBaseUrl: srv.baseUrl,
          slackFetchFn: globalThis.fetch,
        });
        const reg = makeLivePgRegistry(wired, { sampleTitle: 'ALPHA post-AI revoke card' });
        const fx = await seedAndConfirmF5SlackSchedule({
          label: 'F8 Revoke After AI Start',
          boards: ['ALPHA'],
          channels: ['C11111111'],
          wired,
          reg,
          fixedNow,
          tickNow,
          includeAiSummary: true,
          isGenericDigestAiSummaryAllowed: () => true,
          summarizeGenericDigestWithAi: async () => {
            aiCalls += 1;
            aiEntered.resolve();
            await aiRelease.wait(5_000, 'Timed out waiting to release post-AI revoke fixture');
            return 'Báo cáo AI không được phép gửi đi';
          },
        });
        activeScheduleId = fx.scheduleId;

        try {
          const tickPromise = fx.runtime.runner.tick();
          await aiEntered.wait(5_000, 'Timed out waiting for AI fixture to start');
          const upd = await db.pool.query(
            `UPDATE service_credentials SET config = $2 WHERE id = $1 AND status = 'active'`,
            [
              fx.srcCredId,
              encryptCredentials({ accessToken: 't-f5', allowedScope: { boards: ['BETA'] } }, F5_ENC_KEY),
            ],
          );
          updates = upd.rowCount ?? 0;
          aiRelease.resolve();
          await tickPromise;

          const saved = (
            await db.pool.query<{ status: string; delivery_started_at: string | null; delivery: unknown }>(
              `SELECT status, delivery_started_at::text AS delivery_started_at, delivery
                 FROM schedule_runs WHERE schedule_id = $1`,
              [fx.scheduleId],
            )
          ).rows[0]!;
          expect(updates).toBe(1);
          expect([aiCalls, slackPosts.length]).toEqual([1, 0]);
          expect(saved).toMatchObject({ status: 'blocked', delivery_started_at: null, delivery: null });
        } finally {
          aiRelease.resolve();
          await fx.runtime.runner.stop();
        }
      } finally {
        await srv.close();
      }
    }, 20_000);
  });
});

describe('F7 · P2-01: reject unmatched explicit Telegram digest group names', () => {
  const F7_ENC_KEY = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
  let db: Db;

  beforeAll(async () => {
    db = await createMigratedSchema('f7_tg_group_intent_e2e');
  });

  afterAll(async () => {
    await db.close();
  });

  async function setupF7Env(
    chats: Array<{ chatId: string; title: string; type: 'private' | 'group' | 'supergroup' }>,
  ) {
    const owner = await db.person('F7 Owner');
    const tgPosts: Array<{ chat_id: string; text: string }> = [];
    const tgSrv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if ((req.url ?? '').includes('/getChat')) {
          const parsed = JSON.parse(body || '{}');
          const id = Number(parsed.chat_id);
          res.end(JSON.stringify({ ok: true, result: { id, type: id < 0 ? 'supergroup' : 'private', title: 'Alpha Ops' } }));
          return;
        }
        if ((req.url ?? '').includes('/sendMessage')) {
          const parsed = JSON.parse(body || '{}');
          tgPosts.push({ chat_id: String(parsed.chat_id), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, result: { message_id: 950 + tgPosts.length, date: 1734656400, chat: { id: Number(parsed.chat_id), type: 'supergroup' } } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      });
    });
    await new Promise<void>((resolve) => tgSrv.listen(0, '127.0.0.1', resolve));
    const tgBaseUrl = `http://127.0.0.1:${(tgSrv.address() as { port: number }).port}`;

    const credId = randomUUID();
    await db.pool.query(
      `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
       VALUES ($1, 'telegram', $2, NULL, $3, 'active')`,
      [credId, owner.id, encryptCredentials({ telegramUserId: '700001', username: 'f7tg', selectedChats: chats }, F7_ENC_KEY)],
    );

    let currentChats = [...chats];
    const wired = wireServerGenericDigestRuntime({
      pool: db.pool,
      encryptionKey: F7_ENC_KEY,
      telegramBaseUrl: tgBaseUrl,
      telegramBotToken: '123456:f7_tg_e2e_bot_token_12345',
      telegramBotClient: { getChatMember: async () => true },
      telegramConnection: async () => ({
        status: 'connected',
        selectedChats: currentChats,
        connection: {
          credentialId: credId,
          telegramUserId: '700001',
          username: 'f7tg',
          chatIds: currentChats.map((c) => c.chatId).sort(),
        },
      }),
    });

    const reg = new PluginRegistry();
    reg.register({
      id: 'trello',
      kind: 'native',
      displayName: 'Trello',
      description: 'Trello source',
      ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
      resolveRuntime: async () => ({
        pluginId: 'trello',
        tools: [],
        bindings: {
          'native:trello': {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: 'cred-trello-f7',
            identityVersion: 1,
            scopeHash: 'scope-trello-f7',
          },
        },
        toolBindings: {},
        createAdapter: async () => { throw new Error('not used'); },
      }),
      digestSource: {
        supportedWorkspaceModes: ['personal'],
        validateParams: () => null,
        readItems: async () => ({ items: [{ id: 'c1', title: 'F7 Card' }] }),
      },
    });
    reg.register({
      id: 'telegram',
      kind: 'native',
      displayName: 'Telegram',
      description: 'Telegram destination',
      ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
      resolveRuntime: async () => ({
        pluginId: 'telegram',
        tools: [],
        bindings: {
          'native:telegram': {
            pluginId: 'telegram',
            bindingKey: 'native:telegram',
            credentialId: credId,
            identityVersion: 1,
            scopeHash: 'scope-tg-f7',
          },
        },
        toolBindings: {},
        createAdapter: async () => { throw new Error('not used'); },
      }),
      digestDestination: wired.digestDestinations.get('telegram')!,
    });

    return {
      owner,
      credId,
      tgPosts,
      reg,
      wired,
      setChats: (next: typeof chats) => { currentChats = [...next]; },
      close: () => new Promise<void>((resolve) => tgSrv.close(() => resolve())),
    };
  }

  it('covers full F7 matrix: unmatched group names, partial matches, source-name collision, quoted names, ID/name conflicts, generic group cue, edit flows, and legacy parity', async () => {
    const singleGroupChats = [
      { chatId: '700001', title: 'Private', type: 'private' as const },
      { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
    ];
    const env = await setupF7Env(singleGroupChats);
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const runtime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      genericDigestCreateEnabled: true,
      now: () => tickNow,
      getPluginRegistry: () => env.reg,
      getGenericDigestBindingResolver: () => env.wired.bindingResolver,
    })!;

    try {
      const baseReq = {
        userId: env.owner.id,
        workspaceMode: 'personal' as const,
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        services: ['trello', 'telegram'],
        recurrence,
        plugins: env.reg.list(),
        bindingResolver: env.wired.bindingResolver,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      };

      // Row 1, 3, 4, 6 (mismatch/partial/source-name/ID+name conflict/cues/cutoffs) -> ALL must reject (canAutoDigest=false)
      for (const badRequest of [
        'Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng',
        'Gửi bản tin Trello vào nhóm Alpha Ops EU mỗi sáng',
        'Tổng hợp dự án Alpha Ops gửi vào nhóm Beta Finance',
        'Gửi bản tin Trello vào nhóm Beta Finance (-100888999000)',
        'Gửi bản tin Trello vào nhóm -100888999000 (Beta Finance)',
        'Gửi bản tin Trello vào nhóm -100888999000 tên Beta Finance',
        'Gửi bản tin Trello vào nhóm chatId -100888999000 (Beta Finance)',
        'Gửi bản tin Trello lên nhóm Beta Finance mỗi sáng',
        'Đổi nhóm Beta Finance',
        'Chuyển nhóm Beta Finance',
        'Gửi bản tin Trello vào Telegram nhóm Beta Finance',
        'Gửi bản tin Trello qua Telegram, nhóm Beta Finance',
        'Gửi bản tin Trello (nhóm Beta Finance)',
        'Gửi bản tin Trello vào nhóm; Beta Finance',
        'Gửi bản tin Trello vào nhóm, Beta Finance',
        'Gửi bản tin Trello vào nhóm. Beta Finance',
        'Gửi bản tin Trello vào nhóm mỗi sáng tên Beta Finance',
        'Gửi bản tin Trello vào nhóm Alpha Ops Báo Cáo',
        'Gửi bản tin Trello vào nhóm Alpha Ops (Daily)',
        'Gửi bản tin Trello vào nhóm Alpha Ops 24h',
        'Gửi bản tin Trello vào nhóm Alpha Ops, EU',
        'Gửi bản tin Trello vào nhóm Alpha Ops. Finance',
        'Gửi bản tin Trello vào nhóm Alpha Ops Thứ 2',
        'Gửi bản tin Trello vào nhóm Báo Cáo Hàng Tuần',
        'Gửi bản tin Trello vào nhóm Alpha Lực Lượng',
        'Gửi bản tin Trello vào nhóm Telegram Ops',
        'Gửi bản tin Trello vào nhóm La Liga',
        'Gửi bản tin Trello vào nhóm Tên Lửa',
        'Gửi bản tin Trello vào nhóm "Alpha Ops" EU',
        'Gửi bản tin vào nhóm Alpha Ops (700001)',
        'Gửi bản tin vào nhóm "Alpha Ops" (700001)',
        'Gửi bản tin vào nhóm Alpha Ops (20260)',
        'Đổi sang tên nhóm Beta Finance',
        'Chuyển sang tên nhóm Beta Finance',
        'Cập nhật nhóm Beta Finance',
        'Sửa nhóm Beta Finance',
        'Gửi bản tin Trello(nhóm Beta Finance)',
        "Gửi bản tin Trello vào nhóm 'O'Reilly Ops'",
        'Gửi vào chat -100888999000 và nhóm Alpha Ops',
        'Gửi cho tôi vào nhóm Không Tồn Tại',
      ]) {
        const res = await resolveGenericDigestCandidate({ ...baseReq, request: badRequest });
        expect(res.canAutoDigest, `${badRequest} -> ${JSON.stringify(res)}`).toBe(false);
      }

      // Confirming a blocked proposal cannot create an auto_digest schedule or send any POST
      const blockedSelection = await selectScheduleDigestCandidate({
        genericDigestCreateEnabled: true,
        pluginRegistry: env.reg,
        genericDigestBindingResolver: env.wired.bindingResolver,
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Blocked Beta Finance',
          request: 'Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng',
          recurrence,
          summary: 'Blocked',
        },
        services: ['trello', 'telegram'],
        uniqueServices: ['trello', 'telegram'],
        recurrence,
        actor: { userId: env.owner.id, workspaceMode: 'personal', workspaceId: null },
        trustedScope: { workspaceMode: 'personal', workspaceId: null },
        current: null,
        timeZone: APP_TIME_ZONE,
        now: fixedNow,
        legacyFallback: async () => ({ services: ['trello', 'telegram'] }),
      });
      expect(blockedSelection.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: false });
      const blockedConvId = (
        await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [env.owner.id, 'personal'])
      ).rows[0].id as string;
      const blockedMsg = await new MessageRepo(db.pool).createMessage(blockedConvId, 'assistant', 'Blocked', {
        type: 'schedule_proposal',
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Blocked Beta Finance',
          request: 'Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng',
          recurrence,
          summary: 'Blocked',
        },
        services: ['trello', 'telegram'],
        nextRuns: [],
        timeZone: APP_TIME_ZONE,
        scheduleId: null,
        baseVersion: null,
        previous: null,
        digestCandidate: blockedSelection.digestCandidate,
        expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
      } satisfies ScheduleProposalMetadata);
      await expect(
        runtime.service.confirmProposal({
          userId: env.owner.id,
          convId: blockedConvId,
          messageId: blockedMsg.id,
          now: fixedNow,
          approvalMode: 'auto_digest',
          expectedConfigHash: '0'.repeat(64),
        }),
      ).rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });
      expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id = $1', [blockedConvId])).rows[0]!.n).toBe(0);
      expect(env.tgPosts).toHaveLength(0);

      // Row 5: Curly quotes around group name -> selects -100888999000
      const quoted = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm “Alpha Ops” mỗi sáng',
      });
      expect(quoted.canAutoDigest, JSON.stringify(quoted)).toBe(true);
      if (quoted.canAutoDigest) {
        expect(quoted.config.destination.target).toEqual({ chatId: '-100888999000' });
      }

      // Row 6 valid: matching explicit ID + name -> selects -100888999000
      const matchingIdAndName = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000)',
      });
      expect(matchingIdAndName.canAutoDigest, JSON.stringify(matchingIdAndName)).toBe(true);
      if (matchingIdAndName.canAutoDigest) {
        expect(matchingIdAndName.config.destination.target).toEqual({ chatId: '-100888999000' });
      }

      // Row 7a: Generic "gửi vào nhóm Telegram" with 1 allowed group -> selects -100888999000
      const genericGroup = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello gửi vào nhóm Telegram',
      });
      expect(genericGroup.canAutoDigest, JSON.stringify(genericGroup)).toBe(true);
      if (!genericGroup.canAutoDigest) return;
      expect(genericGroup.config.destination.target).toEqual({ chatId: '-100888999000' });

      // Row 2: Edit pinned Alpha Ops with unmatched group across all destination cues -> blocked
      for (const badEditRequest of [
        'Đổi sang nhóm Beta Finance',
        'Đổi nhóm Beta Finance',
        'Chuyển nhóm Beta Finance',
        'Đổi thành nhóm Beta Finance',
        'Gửi lên nhóm Beta Finance',
        'Gửi về nhóm Beta Finance',
        'Đổi sang Telegram nhóm Beta Finance',
        'Đổi sang tên nhóm Beta Finance',
        'Chuyển sang tên nhóm Beta Finance',
        'Cập nhật nhóm Beta Finance',
        'Sửa nhóm Beta Finance',
        'Gửi qua Telegram, nhóm Beta Finance',
        'Gửi (nhóm Beta Finance)',
      ]) {
        const rejectedEdit = await resolveGenericDigestCandidate({
          ...baseReq,
          request: badEditRequest,
          existingConfig: genericGroup.config,
        });
        expect(rejectedEdit.canAutoDigest, `${badEditRequest} -> ${JSON.stringify(rejectedEdit)}`).toBe(false);
      }

      // Row 7b: Edit time only while default chat list order changes (e.g. Beta Ops added first) -> keeps pinned -100888999000
      const multiChats = [
        { chatId: '-100999111222', title: 'Beta Ops', type: 'supergroup' as const },
        ...singleGroupChats,
      ];
      env.setChats(multiChats);
      const editTimeOnly = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Đổi giờ gửi bản tin Trello lúc 9h sáng',
        recurrence: { type: 'daily', time: '09:00' },
        existingConfig: genericGroup.config,
      });
      expect(editTimeOnly.canAutoDigest, JSON.stringify(editTimeOnly)).toBe(true);
      if (editTimeOnly.canAutoDigest) {
        expect(editTimeOnly.config.destination.target).toEqual({ chatId: '-100888999000' });
      }

      // Row 7c: Valid edit to 'Đổi sang nhóm Beta Ops' produces new configHash requiring re-approval
      const validEdit = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Đổi sang nhóm Beta Ops',
        existingConfig: genericGroup.config,
      });
      expect(validEdit.canAutoDigest, JSON.stringify(validEdit)).toBe(true);
      if (validEdit.canAutoDigest) {
        expect(validEdit.config.destination.target).toEqual({ chatId: '-100999111222' });
        expect(validEdit.configHash).not.toBe(genericGroup.configHash);
      }

      // Legacy evaluateTelegramDigestCandidate remains untouched
      const legacy = evaluateTelegramDigestCandidate({
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Legacy',
          request: 'Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng',
          recurrence,
          summary: 'Legacy',
        },
        services: ['trello', 'telegram'],
        timeZone: APP_TIME_ZONE,
        telegramLookup: {
          status: 'connected',
          selectedChats: singleGroupChats,
          connection: {
            credentialId: env.credId,
            telegramUserId: '700001',
            username: 'f7tg',
            chatIds: singleGroupChats.map((c) => c.chatId),
          },
        },
      });
      expect(legacy.canAutoDigest).toBe(true);
      expect(legacy.config?.chatId).toBe('-100888999000');

      // Row 6 duplicate title: two groups named 'Alpha Ops' -> blocked
      env.setChats([
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' },
        { chatId: '-100888999001', title: 'Alpha Ops', type: 'supergroup' },
      ]);
      const dupTitleRes = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
      });
      expect(dupTitleRes.canAutoDigest, JSON.stringify(dupTitleRes)).toBe(false);
    } finally {
      await runtime.runner.stop();
      await env.close();
    }
  }, 20_000);

  it('F9 · P2: selects full group name containing schedule word and rejects unmatched long name when only short prefix exists', async () => {
    const shortFirst = [
      { chatId: '700001', title: 'Private', type: 'private' as const },
      { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
      { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
    ];
    const longFirst = [
      { chatId: '700001', title: 'Private', type: 'private' as const },
      { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
      { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
    ];
    const env = await setupF7Env(shortFirst);
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const runtime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      genericDigestCreateEnabled: true,
      now: () => tickNow,
      getPluginRegistry: () => env.reg,
      getGenericDigestBindingResolver: () => env.wired.bindingResolver,
    })!;

    try {
      const baseReq = {
        userId: env.owner.id,
        workspaceMode: 'personal' as const,
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        services: ['trello', 'telegram'],
        recurrence,
        plugins: env.reg.list(),
        bindingResolver: env.wired.bindingResolver,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      };

      const shortGroup = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
      });
      expect(shortGroup.canAutoDigest, JSON.stringify(shortGroup)).toBe(true);
      if (!shortGroup.canAutoDigest) return;
      expect(shortGroup.config.destination.target).toEqual({ chatId: '-100888999000' });

      let longGroupPreview: Extract<typeof shortGroup, { canAutoDigest: true }> | undefined;
      for (const [label, chats] of [
        ['shortFirst', shortFirst],
        ['longFirst', longFirst],
      ] as const) {
        env.setChats([...chats]);
        const preview = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
        });
        expect(preview.canAutoDigest, `${label} create: ${JSON.stringify(preview)}`).toBe(true);
        if (preview.canAutoDigest) {
          expect(preview.config.destination.target, `${label} create target`).toEqual({ chatId: '-100997711222' });
          longGroupPreview = preview;
        }

        const quotedLong = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm “Alpha Ops daily report” lúc 8h',
        });
        expect(quotedLong.canAutoDigest, `${label} quoted: ${JSON.stringify(quotedLong)}`).toBe(true);
        if (quotedLong.canAutoDigest) {
          expect(quotedLong.config.destination.target, `${label} quoted target`).toEqual({ chatId: '-100997711222' });
        }

        const shortStillWorks = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
        });
        expect(shortStillWorks.canAutoDigest, `${label} short: ${JSON.stringify(shortStillWorks)}`).toBe(true);
        if (shortStillWorks.canAutoDigest) {
          expect(shortStillWorks.config.destination.target, `${label} short target`).toEqual({ chatId: '-100888999000' });
        }

        const edited = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
          existingConfig: shortGroup.config,
        });
        expect(edited.canAutoDigest, `${label} edit: ${JSON.stringify(edited)}`).toBe(true);
        if (edited.canAutoDigest) {
          expect(edited.config.destination.target, `${label} edit target`).toEqual({ chatId: '-100997711222' });
          expect(edited.configHash, `${label} edit hash`).not.toBe(shortGroup.configHash);
        }

        const matchingLongId = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report (-100997711222)',
        });
        expect(matchingLongId.canAutoDigest, `${label} matching long id: ${JSON.stringify(matchingLongId)}`).toBe(true);
        if (matchingLongId.canAutoDigest) {
          expect(matchingLongId.config.destination.target).toEqual({ chatId: '-100997711222' });
        }

        const conflicting = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report (-100888999000)',
        });
        expect(conflicting.canAutoDigest, `${label} conflict: ${JSON.stringify(conflicting)}`).toBe(false);

        for (const trailingBad of [
          'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng và Beta Finance mỗi tối',
          'Gửi bản tin Trello đến nhóm Alpha Ops mỗi sáng, trừ nhóm Alpha Ops',
          'Gửi bản tin Trello vào chat -100888999000 mỗi sáng và Beta Finance mỗi tối',
          'Gửi bản tin Trello vào chat -100888999000 mỗi sáng, trừ Alpha Ops',
          'Gửi bản tin Trello vào chat -100888999000abc mỗi sáng và Beta Finance mỗi tối',
          'Gửi bản tin Trello vào chat id 700001abc mỗi sáng và Beta Finance mỗi tối',
          'Gửi bản tin Trello vào chatId-100888999000',
          'Gửi bản tin Trello vào nhóm -100888999000 mỗi sáng, trừ Alpha Ops',
          'Gửi bản tin Trello vào nhóm -100888999000 Alpha Ops mỗi sáng và Beta Finance mỗi tối',
          'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000) mỗi sáng và Beta Finance mỗi tối',
        ]) {
          const badCreate = await resolveGenericDigestCandidate({ ...baseReq, request: trailingBad });
          expect(badCreate.canAutoDigest, `${label} create ${trailingBad}: ${JSON.stringify(badCreate)}`).toBe(false);
          const badEdit = await resolveGenericDigestCandidate({
            ...baseReq,
            request: trailingBad,
            existingConfig: shortGroup.config,
          });
          expect(badEdit.canAutoDigest, `${label} edit ${trailingBad}: ${JSON.stringify(badEdit)}`).toBe(false);
        }
      }

      // Edit time only keeps pinned long group ID; verify ignores request text changes while ID remains allowed
      if (longGroupPreview) {
        env.setChats([...shortFirst]);
        const editTimeOnly = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Đổi giờ gửi lúc 9h sáng',
          recurrence: { type: 'daily', time: '09:00' },
          existingConfig: longGroupPreview.config,
        });
        expect(editTimeOnly.canAutoDigest, JSON.stringify(editTimeOnly)).toBe(true);
        if (editTimeOnly.canAutoDigest) {
          expect(editTimeOnly.config.destination.target).toEqual({ chatId: '-100997711222' });
          expect(editTimeOnly.configHash).not.toBe(longGroupPreview.configHash);
        }

        const tgPlugin = env.reg.get('telegram')!;
        const verifyRes = await env.wired.bindingResolver!.resolveDestination({
          userId: env.owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          plugin: tgPlugin,
          purpose: 'verify',
          services: ['trello', 'telegram'],
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
          existingDestination: longGroupPreview.config.destination,
        });
        expect(verifyRes).toEqual({
          ok: true,
          binding: longGroupPreview.config.destination.binding,
          target: { chatId: '-100997711222' },
        });
      }

      // Valid edit from short -> long requires approval under the new configHash (old hash rejected)
      env.setChats([...shortFirst]);
      const convId = (
        await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [env.owner.id, 'personal'])
      ).rows[0].id as string;
      const editCandidate = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
        existingConfig: shortGroup.config,
      });
      expect(editCandidate.canAutoDigest).toBe(true);
      if (editCandidate.canAutoDigest) {
        const editMsg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', 'Edit', {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'create',
            name: 'Long Group',
            request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
            recurrence,
            summary: 'Edit',
          },
          services: ['trello', 'telegram'],
          nextRuns: [],
          timeZone: APP_TIME_ZONE,
          scheduleId: null,
          baseVersion: null,
          previous: null,
          digestCandidate: editCandidate,
          expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
        } satisfies ScheduleProposalMetadata);
        await expect(
          runtime.service.confirmProposal({
            userId: env.owner.id,
            convId,
            messageId: editMsg.id,
            now: fixedNow,
            approvalMode: 'auto_digest',
            expectedConfigHash: shortGroup.configHash,
          }),
        ).rejects.toMatchObject({ code: 'DIGEST_PREVIEW_CHANGED' });
        expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id = $1', [convId])).rows[0]!.n).toBe(0);
        expect(env.tgPosts).toHaveLength(0);
      }

      // Only short group exists: long name must be rejected on create & edit, confirming creates 0 schedules and sends 0 POSTs
      env.setChats([
        { chatId: '700001', title: 'Private', type: 'private' as const },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
      ]);
      const unmatched = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
      });
      expect(unmatched.canAutoDigest, `only short exists create: ${JSON.stringify(unmatched)}`).toBe(false);
      const unmatchedEdit = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
        existingConfig: shortGroup.config,
      });
      expect(unmatchedEdit.canAutoDigest, `only short exists edit: ${JSON.stringify(unmatchedEdit)}`).toBe(false);
      const unmatchedWithId = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report (-100888999000)',
      });
      expect(unmatchedWithId.canAutoDigest, `only short exists id conflict: ${JSON.stringify(unmatchedWithId)}`).toBe(false);

      const blockedMsg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', 'Blocked F9', {
        type: 'schedule_proposal',
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Blocked F9 Long Name',
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
          recurrence,
          summary: 'Blocked',
        },
        services: ['trello', 'telegram'],
        nextRuns: [],
        timeZone: APP_TIME_ZONE,
        scheduleId: null,
        baseVersion: null,
        previous: null,
        digestCandidate: unmatched,
        expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
      } satisfies ScheduleProposalMetadata);
      await expect(
        runtime.service.confirmProposal({
          userId: env.owner.id,
          convId,
          messageId: blockedMsg.id,
          now: fixedNow,
          approvalMode: 'auto_digest',
          expectedConfigHash: '0'.repeat(64),
        }),
      ).rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });
      expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id = $1', [convId])).rows[0]!.n).toBe(0);
      expect(env.tgPosts).toHaveLength(0);

      // Both 'Alpha Ops' and 'Alpha Ops daily' exist -> unquoted 'Alpha Ops daily' is ambiguous, quoted selects 'Alpha Ops daily'
      env.setChats([
        { chatId: '700001', title: 'Private', type: 'private' as const },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
        { chatId: '-100997722333', title: 'Alpha Ops daily', type: 'supergroup' as const },
      ]);
      const ambigDaily = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily',
      });
      expect(ambigDaily.canAutoDigest, `ambig daily: ${JSON.stringify(ambigDaily)}`).toBe(false);
      const ambigDailySchedule = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily mỗi sáng',
      });
      expect(ambigDailySchedule.canAutoDigest, `ambig daily schedule: ${JSON.stringify(ambigDailySchedule)}`).toBe(false);
      const quotedDaily = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm “Alpha Ops daily” mỗi sáng',
      });
      expect(quotedDaily.canAutoDigest, `quoted daily: ${JSON.stringify(quotedDaily)}`).toBe(true);
      if (quotedDaily.canAutoDigest) {
        expect(quotedDaily.config.destination.target).toEqual({ chatId: '-100997722333' });
      }
    } finally {
      await runtime.runner.stop();
      await env.close();
    }
  }, 25_000);

  it('F10 · P2: rejects glued and malformed Telegram chatIds across create/edit and single-group fallback without mutating pinned schedule', async () => {
    const shortFirst = [
      { chatId: '700001', title: 'Private', type: 'private' as const },
      { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
      { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
    ];
    const longFirst = [
      { chatId: '700001', title: 'Private', type: 'private' as const },
      { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
      { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
    ];
    const onlyA = [{ chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const }];

    const env = await setupF7Env(shortFirst);
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const runtime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      genericDigestCreateEnabled: true,
      now: () => tickNow,
      getPluginRegistry: () => env.reg,
      getGenericDigestBindingResolver: () => env.wired.bindingResolver,
    })!;

    try {
      const tgPlugin = env.reg.get('telegram')!;
      const baseReq = {
        userId: env.owner.id,
        workspaceMode: 'personal' as const,
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        services: ['trello', 'telegram'],
        recurrence,
        plugins: env.reg.list(),
        bindingResolver: env.wired.bindingResolver,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      };

      const createConv = async () =>
        (
          await db.pool.query(
            'INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id',
            [env.owner.id, 'personal'],
          )
        ).rows[0].id as string;

      const assertBlockedCreateConfirm = async (
        convId: string,
        label: string,
        requestText: string,
        existingConfig?: GenericDigestConfigV1,
      ) => {
        const resolverRes = await env.wired.bindingResolver!.resolveDestination({
          userId: env.owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          plugin: tgPlugin,
          purpose: 'select',
          services: ['trello', 'telegram'],
          request: requestText,
          ...(existingConfig ? { existingDestination: existingConfig.destination } : {}),
        });
        expect(resolverRes, `${label} resolver`).toMatchObject({ ok: false });

        const preview = await resolveGenericDigestCandidate({
          ...baseReq,
          request: requestText,
          ...(existingConfig ? { existingConfig } : {}),
        });
        expect(preview, `${label} preview`).toMatchObject({ canAutoDigest: false });

        const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', `Blocked ${label}`, {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'create',
            name: `Blocked ${label}`,
            request: requestText,
            recurrence,
            summary: 'Blocked F10',
          },
          services: ['trello', 'telegram'],
          nextRuns: [],
          timeZone: APP_TIME_ZONE,
          scheduleId: null,
          baseVersion: null,
          previous: null,
          digestCandidate: preview,
          expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
        } satisfies ScheduleProposalMetadata);
        await expect(
          runtime.service.confirmProposal({
            userId: env.owner.id,
            convId,
            messageId: msg.id,
            now: fixedNow,
            approvalMode: 'auto_digest',
            expectedConfigHash: '0'.repeat(64),
          }),
          `${label} confirm`,
        ).rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });
      };

      // Seed valid control previews and confirm schedule pinned to A
      const previewA = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000)',
      });
      expect(previewA.canAutoDigest, JSON.stringify(previewA)).toBe(true);
      if (!previewA.canAutoDigest) return;
      expect(previewA.config.destination.target).toEqual({ chatId: '-100888999000' });

      const previewB = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng',
      });
      expect(previewB.canAutoDigest, JSON.stringify(previewB)).toBe(true);
      if (!previewB.canAutoDigest) return;
      expect(previewB.config.destination.target).toEqual({ chatId: '-100997711222' });

      const seedConvId = await createConv();
      const seedMsg = await new MessageRepo(db.pool).createMessage(seedConvId, 'assistant', 'Seed A', {
        type: 'schedule_proposal',
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Pinned Alpha Ops',
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000)',
          recurrence,
          summary: 'Seed A',
        },
        services: ['trello', 'telegram'],
        nextRuns: [],
        timeZone: APP_TIME_ZONE,
        scheduleId: null,
        baseVersion: null,
        previous: null,
        digestCandidate: previewA,
        expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
      } satisfies ScheduleProposalMetadata);
      const createdA = await runtime.service.confirmProposal({
        userId: env.owner.id,
        convId: seedConvId,
        messageId: seedMsg.id,
        now: fixedNow,
        approvalMode: 'auto_digest',
        expectedConfigHash: previewA.configHash,
      });
      const pinnedBefore = (
        await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [createdA.schedule.id])
      ).rows[0]!;

      const assertBlockedEditPreservesA = async (convId: string, label: string, requestText: string) => {
        const resolverRes = await env.wired.bindingResolver!.resolveDestination({
          userId: env.owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          plugin: tgPlugin,
          purpose: 'select',
          services: ['trello', 'telegram'],
          request: requestText,
          existingDestination: (pinnedBefore.digest_config as GenericDigestConfigV1).destination,
        });
        expect(resolverRes, `${label} edit resolver`).toMatchObject({ ok: false });

        const preview = await resolveGenericDigestCandidate({
          ...baseReq,
          request: requestText,
          existingConfig: pinnedBefore.digest_config as GenericDigestConfigV1,
        });
        expect(preview, `${label} edit preview`).toMatchObject({ canAutoDigest: false });

        const editMsg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', `Blocked edit ${label}`, {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'update',
            name: 'Pinned Alpha Ops',
            request: requestText,
            recurrence,
            summary: 'Blocked F10 edit',
          },
          services: ['trello', 'telegram'],
          nextRuns: [],
          timeZone: APP_TIME_ZONE,
          scheduleId: pinnedBefore.id,
          baseVersion: pinnedBefore.version,
          previous: null,
          digestCandidate: preview,
          expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
        } satisfies ScheduleProposalMetadata);
        await expect(
          runtime.service.confirmProposal({
            userId: env.owner.id,
            convId,
            messageId: editMsg.id,
            now: fixedNow,
            approvalMode: 'auto_digest',
            expectedConfigHash: pinnedBefore.digest_config_hash!,
          }),
          `${label} edit confirm`,
        ).rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });

        const pinnedAfter = (
          await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [pinnedBefore.id])
        ).rows[0]!;
        expect((pinnedAfter.digest_config as GenericDigestConfigV1).destination.target).toEqual(
          (pinnedBefore.digest_config as GenericDigestConfigV1).destination.target,
        );
        expect(pinnedAfter.digest_config_hash).toBe(pinnedBefore.digest_config_hash);
        expect(pinnedAfter.version).toBe(pinnedBefore.version);
      };

      const testConvId = await createConv();
      for (const [label, chats] of [
        ['A-B', shortFirst],
        ['B-A', longFirst],
      ] as const) {
        env.setChats([...chats]);

        // Valid controls for A and B
        const leadA = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm -100888999000 (Alpha Ops)',
        });
        expect(leadA.canAutoDigest, `${label} leadA`).toBe(true);
        if (leadA.canAutoDigest) {
          expect(leadA.config.destination.target).toEqual({ chatId: '-100888999000' });
        }

        const withIdB = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report (-100997711222)',
        });
        expect(withIdB.canAutoDigest, `${label} withIdB`).toBe(true);
        if (withIdB.canAutoDigest) {
          expect(withIdB.config.destination.target).toEqual({ chatId: '-100997711222' });
        }

        const ticketCode = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Tổng hợp thẻ OPS-12345 vào nhóm Alpha Ops mỗi sáng',
        });
        expect(ticketCode.canAutoDigest, `${label} OPS-12345`).toBe(true);
        if (ticketCode.canAutoDigest) {
          expect(ticketCode.config.destination.target).toEqual({ chatId: '-100888999000' });
        }

        const keepB = await resolveGenericDigestCandidate({
          ...baseReq,
          request: 'Đổi giờ gửi lúc 9h sáng',
          recurrence: { type: 'daily', time: '09:00' },
          existingConfig: previewB.config,
        });
        expect(keepB.canAutoDigest, `${label} keepB`).toBe(true);
        if (keepB.canAutoDigest) {
          expect(keepB.config.destination.target).toEqual({ chatId: '-100997711222' });
        }

        // Glued and spaced conflicting ID cases must both be blocked on create and edit
        await assertBlockedCreateConfirm(testConvId, `${label}-glued-A`, 'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222 mỗi sáng');
        await assertBlockedEditPreservesA(testConvId, `${label}-glued-A`, 'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222 mỗi sáng');

        await assertBlockedCreateConfirm(testConvId, `${label}-glued-A-nosched`, 'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222');
        await assertBlockedEditPreservesA(testConvId, `${label}-glued-A-nosched`, 'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222');

        await assertBlockedCreateConfirm(testConvId, `${label}-spaced-A`, 'Gửi bản tin Trello vào nhóm Alpha Ops -100997711222');
        await assertBlockedEditPreservesA(testConvId, `${label}-spaced-A`, 'Gửi bản tin Trello vào nhóm Alpha Ops -100997711222');

        await assertBlockedCreateConfirm(testConvId, `${label}-paren-A`, 'Gửi bản tin Trello vào nhóm Alpha Ops (-100997711222)');
        await assertBlockedCreateConfirm(testConvId, `${label}-glued-B`, 'Gửi bản tin Trello vào nhóm Alpha Ops daily report-100888999000');
        await assertBlockedCreateConfirm(testConvId, `${label}-chatid-glued`, 'Gửi bản tin Trello vào chatId-100888999000');
        await assertBlockedCreateConfirm(testConvId, `${label}-chat-trailing`, 'Gửi bản tin Trello vào chat -100888999000abc');
      }

      // Single-group A: malformed destination ID must NOT fall back to sole group A or existing pinned A
      env.setChats([...onlyA]);
      const singleConvId = await createConv();
      await assertBlockedCreateConfirm(singleConvId, 'single-malformed-id', 'Gửi bản tin Trello vào -100997711222abc mỗi sáng');
      await assertBlockedEditPreservesA(singleConvId, 'single-malformed-id', 'Gửi bản tin Trello vào -100997711222abc mỗi sáng');
      await assertBlockedCreateConfirm(singleConvId, 'single-chatid-glued', 'Gửi bản tin Trello vào chatId-100888999000');
      await assertBlockedEditPreservesA(singleConvId, 'single-chatid-glued', 'Gửi bản tin Trello vào chatId-100888999000');
      await assertBlockedCreateConfirm(singleConvId, 'single-chat-trailing', 'Gửi bản tin Trello vào chat -100888999000abc');
      await assertBlockedEditPreservesA(singleConvId, 'single-chat-trailing', 'Gửi bản tin Trello vào chat -100888999000abc');
      await assertBlockedCreateConfirm(singleConvId, 'single-glued-A', 'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222 mỗi sáng');
      await assertBlockedEditPreservesA(singleConvId, 'single-glued-A', 'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222 mỗi sáng');
      await assertBlockedCreateConfirm(singleConvId, 'single-labeled-double-minus', 'Gửi bản tin Trello vào chatId: --100888999000');
      await assertBlockedEditPreservesA(singleConvId, 'single-labeled-double-minus', 'Gửi bản tin Trello vào chatId: --100888999000');
      await assertBlockedCreateConfirm(singleConvId, 'single-labeled-glued-double-minus', 'Gửi bản tin Trello vào chatId--100888999000');
      await assertBlockedEditPreservesA(singleConvId, 'single-labeled-glued-double-minus', 'Gửi bản tin Trello vào chatId--100888999000');
      await assertBlockedCreateConfirm(singleConvId, 'single-chat-double-minus', 'Gửi bản tin Trello vào chat --100888999000');
      await assertBlockedEditPreservesA(singleConvId, 'single-chat-double-minus', 'Gửi bản tin Trello vào chat --100888999000');
      await assertBlockedCreateConfirm(singleConvId, 'single-labeled-positive-double-minus', 'Gửi bản tin Trello vào chatId: --700001');
      await assertBlockedEditPreservesA(singleConvId, 'single-labeled-positive-double-minus', 'Gửi bản tin Trello vào chatId: --700001');
      await assertBlockedCreateConfirm(singleConvId, 'single-combining-mark', 'Gửi bản tin Trello vào -100997711222\u0301 mỗi sáng');
      await assertBlockedEditPreservesA(singleConvId, 'single-combining-mark', 'Gửi bản tin Trello vào -100997711222\u0301 mỗi sáng');

      // 0 new schedules created in test conversations and 0 Telegram POSTs sent
      const newCount = (
        await db.pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM schedules WHERE conv_id = ANY($1::uuid[])',
          [[testConvId, singleConvId]],
        )
      ).rows[0]!.n;
      expect(newCount).toBe(0);
      expect(env.tgPosts).toHaveLength(0);
    } finally {
      await runtime.runner.stop();
      await env.close();
    }
  }, 25_000);

  it.each([
    {
      scenario: 'F12 malformed ID and F13 quoted title',
      badRequest: 'Gửi bản tin Trello vào chatId: -100 997 711 222 mỗi sáng',
      initialRequest: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng',
      editRequest: 'Gửi bản tin Trello vào nhóm “OPS-12345” (-100222333444) mỗi sáng',
      target: { chatId: '-100222333444', title: 'OPS-12345', type: 'supergroup' as const },
    },
    {
      scenario: 'F14 chat_id and F15 source time window',
      badRequest: 'Gửi bản tin Trello vào chat_id: -100 222 333 444 mỗi sáng',
      initialRequest: 'Tổng hợp lượt chat 24h qua vào nhóm Alpha Ops mỗi sáng',
      editRequest: 'Tổng hợp chat 7 ngày qua vào chat_id: 700001 mỗi sáng',
      target: { chatId: '700001', title: 'Private', type: 'private' as const },
    },
  ])('$scenario: rejects malformed IDs and pins the approved edit', async ({ badRequest, initialRequest, editRequest, target }) => {
    const alpha = { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const };
    const env = await setupF7Env([alpha]);
    const now = new Date('2026-12-22T00:59:00.000Z');
    const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const runtime = createScheduleRuntime({
      enabled: true, pool: db.pool, timeZone: APP_TIME_ZONE, genericDigestCreateEnabled: true,
      now: () => now, getPluginRegistry: () => env.reg,
      getGenericDigestBindingResolver: () => env.wired.bindingResolver,
    })!;
    try {
      const baseReq = {
        userId: env.owner.id, workspaceMode: 'personal' as const, workspaceId: null,
        sourcePluginIds: ['trello'], destinationPluginId: 'telegram', services: ['trello', 'telegram'],
        recurrence, plugins: env.reg.list(), bindingResolver: env.wired.bindingResolver,
        includeAiSummary: false, now, timeZone: APP_TIME_ZONE,
      };
      const convId = (await db.pool.query(
        'INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id',
        [env.owner.id, 'personal'],
      )).rows[0].id as string;
      const makeProposal = async (request: string, candidate: Awaited<ReturnType<typeof resolveGenericDigestCandidate>>, existing?: ScheduleRow) =>
        new MessageRepo(db.pool).createMessage(convId, 'assistant', request, {
          type: 'schedule_proposal',
          proposal: { kind: 'schedule', action: existing ? 'update' : 'create', name: 'Telegram digest', request, recurrence, summary: request },
          services: ['trello', 'telegram'], nextRuns: [], timeZone: APP_TIME_ZONE,
          scheduleId: existing?.id ?? null, baseVersion: existing?.version ?? null, previous: null,
          digestCandidate: candidate, expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
        } satisfies ScheduleProposalMetadata);
      const confirm = (messageId: string, expectedConfigHash: string) => runtime.service.confirmProposal({
        userId: env.owner.id, convId, messageId, now, approvalMode: 'auto_digest', expectedConfigHash,
      });
      const bad = await resolveGenericDigestCandidate({ ...baseReq, request: badRequest });
      const badMsg = await makeProposal(badRequest, bad);
      await expect(confirm(badMsg.id, bad.canAutoDigest ? bad.configHash : '0'.repeat(64)))
        .rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });
      expect(bad.canAutoDigest).toBe(false);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);

      const initial = await resolveGenericDigestCandidate({ ...baseReq, request: initialRequest });
      if (!initial.canAutoDigest) throw new Error(JSON.stringify(initial));
      expect(initial.config.destination.target).toEqual({ chatId: alpha.chatId });
      const initialMsg = await makeProposal(initialRequest, initial);
      const created = await confirm(initialMsg.id, initial.configHash);
      const pinned = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id=$1', [created.schedule.id])).rows[0]!;
      env.setChats([alpha, target]);

      for (const request of [badRequest, 'Gửi bản tin Trello vào chatId: abc', 'Gửi bản tin Trello vào nhóm “OPS-12345” (-100888999000)']) {
        const candidate = await resolveGenericDigestCandidate({ ...baseReq, request, existingConfig: initial.config });
        const msg = await makeProposal(request, candidate, pinned);
        await expect(confirm(msg.id, candidate.canAutoDigest ? candidate.configHash : pinned.digest_config_hash!))
          .rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });
        expect(candidate.canAutoDigest).toBe(false);
        const row = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id=$1', [pinned.id])).rows[0]!;
        expect(row.digest_config_hash).toBe(pinned.digest_config_hash);
        expect(row.version).toBe(pinned.version);
      }
      const edited = await resolveGenericDigestCandidate({ ...baseReq, request: editRequest, existingConfig: initial.config });
      if (!edited.canAutoDigest) throw new Error(JSON.stringify(edited));
      expect(edited.config.destination.target).toEqual({ chatId: target.chatId });
      expect(edited.configHash).not.toBe(initial.configHash);
      const editMsg = await makeProposal(editRequest, edited, pinned);
      await expect(confirm(editMsg.id, initial.configHash)).rejects.toMatchObject({ code: 'DIGEST_PREVIEW_CHANGED' });
      await confirm(editMsg.id, edited.configHash);
      const updated = (await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id=$1', [pinned.id])).rows[0]!;
      expect((updated.digest_config as GenericDigestConfigV1).destination.target).toEqual({ chatId: target.chatId });
      expect(updated.digest_config_hash).toBe(edited.configHash);
      expect(env.tgPosts).toHaveLength(0);
    } finally {
      await runtime.runner.stop();
      await env.close();
    }
  }, 20_000);

  it('F11 · P2: requires explicit Telegram group names for ambiguous placeholders across preview, confirm, edit, and verify', async () => {
    const baseChats = [
      { chatId: '700001', title: 'Private', type: 'private' as const },
      { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
      { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
      { chatId: '-100111111111', title: 'Bất kỳ', type: 'supergroup' as const },
      { chatId: '-100111111112', title: 'Nào đó', type: 'supergroup' as const },
      { chatId: '-100111111113', title: 'TBD', type: 'supergroup' as const },
      { chatId: '-100111111114', title: 'Any', type: 'supergroup' as const },
      { chatId: '-100111111115', title: 'Unknown', type: 'supergroup' as const },
      { chatId: '-100111111116', title: 'Any Team', type: 'supergroup' as const },
    ];
    const env = await setupF7Env(baseChats);
    const fixedNow = new Date('2026-12-22T00:59:00.000Z');
    const tickNow = new Date('2026-12-22T01:01:00.000Z');
    const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const runtime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      genericDigestCreateEnabled: true,
      now: () => tickNow,
      getPluginRegistry: () => env.reg,
      getGenericDigestBindingResolver: () => env.wired.bindingResolver,
    })!;

    try {
      const tgPlugin = env.reg.get('telegram')!;
      const baseReq = {
        userId: env.owner.id,
        workspaceMode: 'personal' as const,
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        services: ['trello', 'telegram'],
        recurrence,
        plugins: env.reg.list(),
        bindingResolver: env.wired.bindingResolver,
        includeAiSummary: false,
        now: fixedNow,
        timeZone: APP_TIME_ZONE,
      };
      const createConv = async () =>
        (
          await db.pool.query(
            'INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id',
            [env.owner.id, 'personal'],
          )
        ).rows[0].id as string;

      // Seed pinned schedule A (-100888999000)
      const previewA = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000)',
      });
      expect(previewA.canAutoDigest, JSON.stringify(previewA)).toBe(true);
      if (!previewA.canAutoDigest) return;

      const seedConvId = await createConv();
      const seedMsg = await new MessageRepo(db.pool).createMessage(seedConvId, 'assistant', 'Seed A F11', {
        type: 'schedule_proposal',
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Pinned Alpha Ops F11',
          request: 'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000)',
          recurrence,
          summary: 'Seed A F11',
        },
        services: ['trello', 'telegram'],
        nextRuns: [],
        timeZone: APP_TIME_ZONE,
        scheduleId: null,
        baseVersion: null,
        previous: null,
        digestCandidate: previewA,
        expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
      } satisfies ScheduleProposalMetadata);
      const createdA = await runtime.service.confirmProposal({
        userId: env.owner.id,
        convId: seedConvId,
        messageId: seedMsg.id,
        now: fixedNow,
        approvalMode: 'auto_digest',
        expectedConfigHash: previewA.configHash,
      });
      const pinnedBefore = (
        await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [createdA.schedule.id])
      ).rows[0]!;

      const blockedConvId = await createConv();
      const assertBlockedCreateAndEdit = async (label: string, requestText: string) => {
        const createResolver = await env.wired.bindingResolver!.resolveDestination({
          userId: env.owner.id,
          workspaceMode: 'personal',
          workspaceId: null,
          plugin: tgPlugin,
          purpose: 'select',
          services: ['trello', 'telegram'],
          request: requestText,
        });
        expect(createResolver, `${label} create resolver`).toMatchObject({ ok: false });

        const createPreview = await resolveGenericDigestCandidate({
          ...baseReq,
          request: requestText,
        });
        expect(createPreview, `${label} create preview`).toMatchObject({ canAutoDigest: false });

        const createMsg = await new MessageRepo(db.pool).createMessage(blockedConvId, 'assistant', `Blocked ${label}`, {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'create',
            name: `Blocked ${label}`,
            request: requestText,
            recurrence,
            summary: 'Blocked F11 create',
          },
          services: ['trello', 'telegram'],
          nextRuns: [],
          timeZone: APP_TIME_ZONE,
          scheduleId: null,
          baseVersion: null,
          previous: null,
          digestCandidate: createPreview,
          expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
        } satisfies ScheduleProposalMetadata);
        await expect(
          runtime.service.confirmProposal({
            userId: env.owner.id,
            convId: blockedConvId,
            messageId: createMsg.id,
            now: fixedNow,
            approvalMode: 'auto_digest',
            expectedConfigHash: '0'.repeat(64),
          }),
          `${label} create confirm`,
        ).rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });

        const editPreview = await resolveGenericDigestCandidate({
          ...baseReq,
          request: requestText,
          existingConfig: pinnedBefore.digest_config as GenericDigestConfigV1,
        });
        expect(editPreview, `${label} edit preview`).toMatchObject({ canAutoDigest: false });

        const editMsg = await new MessageRepo(db.pool).createMessage(blockedConvId, 'assistant', `Blocked edit ${label}`, {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'update',
            name: 'Pinned Alpha Ops F11',
            request: requestText,
            recurrence,
            summary: 'Blocked F11 edit',
          },
          services: ['trello', 'telegram'],
          nextRuns: [],
          timeZone: APP_TIME_ZONE,
          scheduleId: pinnedBefore.id,
          baseVersion: pinnedBefore.version,
          previous: null,
          digestCandidate: editPreview,
          expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
        } satisfies ScheduleProposalMetadata);
        await expect(
          runtime.service.confirmProposal({
            userId: env.owner.id,
            convId: blockedConvId,
            messageId: editMsg.id,
            now: fixedNow,
            approvalMode: 'auto_digest',
            expectedConfigHash: pinnedBefore.digest_config_hash!,
          }),
          `${label} edit confirm`,
        ).rejects.toMatchObject({ code: 'AUTO_DIGEST_NOT_ALLOWED' });

        const pinnedAfter = (
          await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [pinnedBefore.id])
        ).rows[0]!;
        expect((pinnedAfter.digest_config as GenericDigestConfigV1).destination.target).toEqual({
          chatId: '-100888999000',
        });
        expect(pinnedAfter.digest_config_hash).toBe(pinnedBefore.digest_config_hash);
        expect(pinnedAfter.version).toBe(pinnedBefore.version);
      };

      // Unquoted placeholder group names must be rejected on create and edit
      const blockedRequests: Array<[string, string]> = [
        ['bat-ky-schedule', 'Gửi bản tin Trello vào nhóm bất kỳ mỗi sáng'],
        ['bat-ky-spaces', 'Gửi bản tin Trello vào nhóm BAT   KY mỗi sáng'],
        ['nao-do', 'Gửi bản tin Trello vào nhóm Nào đó mỗi sáng'],
        ['tbd', 'Gửi bản tin Trello vào nhóm TBD'],
        ['any', 'Gửi bản tin Trello vào nhóm Any mỗi sáng'],
        ['unknown', 'Gửi bản tin Trello vào nhóm Unknown mỗi sáng'],
        ['quoted-mismatch-id', 'Gửi bản tin Trello vào nhóm “Bất kỳ” (-100888999000)'],
        ['quoted-second-dest', 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng và Beta Finance mỗi tối'],
        ['quoted-unclosed', 'Gửi bản tin Trello vào nhóm “Bất kỳ mỗi sáng'],
      ];
      for (const [label, reqText] of blockedRequests) {
        await assertBlockedCreateAndEdit(label, reqText);
      }

      // Single-group account named "Bất kỳ": unquoted still blocked, quoted and explicit ID allowed
      env.setChats([{ chatId: '-100111111111', title: 'Bất kỳ', type: 'supergroup' as const }]);
      await assertBlockedCreateAndEdit('single-bat-ky', 'Gửi bản tin Trello vào nhóm bất kỳ mỗi sáng');
      const singleQuoted = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng',
      });
      expect(singleQuoted.canAutoDigest, JSON.stringify(singleQuoted)).toBe(true);
      if (singleQuoted.canAutoDigest) {
        expect(singleQuoted.config.destination.target).toEqual({ chatId: '-100111111111' });
      }

      // Duplicate normalized placeholder titles ("Bất kỳ" and "Bat Ky") blocked even when quoted
      env.setChats([
        { chatId: '700001', title: 'Private', type: 'private' as const },
        { chatId: '-100111111111', title: 'Bất kỳ', type: 'supergroup' as const },
        { chatId: '-100222222222', title: 'Bat Ky', type: 'supergroup' as const },
      ]);
      await assertBlockedCreateAndEdit('dup-quoted', 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng');

      // Full multi-group controls: quoted placeholder, explicit ID, and full title "Any Team"
      env.setChats([...baseChats]);
      const quotedPreview = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng',
      });
      expect(quotedPreview.canAutoDigest, JSON.stringify(quotedPreview)).toBe(true);
      if (quotedPreview.canAutoDigest) {
        expect(quotedPreview.config.destination.target).toEqual({ chatId: '-100111111111' });
      }

      const idPreview = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm -100111111111',
      });
      expect(idPreview.canAutoDigest, JSON.stringify(idPreview)).toBe(true);
      if (idPreview.canAutoDigest) {
        expect(idPreview.config.destination.target).toEqual({ chatId: '-100111111111' });
      }

      const anyTeamPreview = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm Any Team mỗi sáng',
      });
      expect(anyTeamPreview.canAutoDigest, JSON.stringify(anyTeamPreview)).toBe(true);
      if (anyTeamPreview.canAutoDigest) {
        expect(anyTeamPreview.config.destination.target).toEqual({ chatId: '-100111111116' });
      }

      // Edit from pinned A -> “Bất kỳ” produces new target & new hash and requires reapproval
      const editToQuoted = await resolveGenericDigestCandidate({
        ...baseReq,
        request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng',
        existingConfig: pinnedBefore.digest_config as GenericDigestConfigV1,
      });
      expect(editToQuoted.canAutoDigest, JSON.stringify(editToQuoted)).toBe(true);
      if (!editToQuoted.canAutoDigest) return;
      expect(editToQuoted.config.destination.target).toEqual({ chatId: '-100111111111' });
      expect(editToQuoted.configHash).not.toBe(pinnedBefore.digest_config_hash);

      const editConvId = await createConv();
      const editMsg = await new MessageRepo(db.pool).createMessage(editConvId, 'assistant', 'Edit A -> Quoted', {
        type: 'schedule_proposal',
        proposal: {
          kind: 'schedule',
          action: 'update',
          name: 'Pinned Alpha Ops F11',
          request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng',
          recurrence,
          summary: 'Edit target to quoted placeholder',
        },
        services: ['trello', 'telegram'],
        nextRuns: [],
        timeZone: APP_TIME_ZONE,
        scheduleId: pinnedBefore.id,
        baseVersion: pinnedBefore.version,
        previous: null,
        digestCandidate: editToQuoted,
        expiresAt: new Date(fixedNow.getTime() + 15 * 60_000).toISOString(),
      } satisfies ScheduleProposalMetadata);
      await expect(
        runtime.service.confirmProposal({
          userId: env.owner.id,
          convId: editConvId,
          messageId: editMsg.id,
          now: fixedNow,
          approvalMode: 'auto_digest',
          expectedConfigHash: pinnedBefore.digest_config_hash!,
        }),
      ).rejects.toMatchObject({ code: 'DIGEST_PREVIEW_CHANGED' });

      // Verify pinned A with ambiguous text: keeps A when authorized, blocks when A loses access
      const verifyAuthorized = await env.wired.bindingResolver!.resolveDestination({
        userId: env.owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        plugin: tgPlugin,
        purpose: 'verify',
        services: ['trello', 'telegram'],
        request: 'Gửi bản tin Trello vào nhóm bất kỳ mỗi sáng',
        existingDestination: (pinnedBefore.digest_config as GenericDigestConfigV1).destination,
      });
      expect(verifyAuthorized).toEqual({
        ok: true,
        binding: (pinnedBefore.digest_config as GenericDigestConfigV1).destination.binding,
        target: { chatId: '-100888999000' },
      });

      env.setChats(baseChats.filter((c) => c.chatId !== '-100888999000'));
      const verifyRevoked = await env.wired.bindingResolver!.resolveDestination({
        userId: env.owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        plugin: tgPlugin,
        purpose: 'verify',
        services: ['trello', 'telegram'],
        request: 'Gửi bản tin Trello vào nhóm bất kỳ mỗi sáng',
        existingDestination: (pinnedBefore.digest_config as GenericDigestConfigV1).destination,
      });
      expect(verifyRevoked).toMatchObject({ ok: false });

      // Pinned A stayed unchanged, 0 schedules created in blocked/edit conversations, 0 Telegram POSTs
      const pinnedFinal = (
        await db.pool.query<ScheduleRow>('SELECT * FROM schedules WHERE id = $1', [pinnedBefore.id])
      ).rows[0]!;
      expect((pinnedFinal.digest_config as GenericDigestConfigV1).destination.target).toEqual({
        chatId: '-100888999000',
      });
      expect(pinnedFinal.digest_config_hash).toBe(pinnedBefore.digest_config_hash);
      expect(pinnedFinal.version).toBe(pinnedBefore.version);
      const newCount = (
        await db.pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM schedules WHERE conv_id = ANY($1::uuid[])',
          [[blockedConvId, editConvId]],
        )
      ).rows[0]!.n;
      expect(newCount).toBe(0);
      expect(env.tgPosts).toHaveLength(0);
    } finally {
      await runtime.runner.stop();
      await env.close();
    }
  }, 25_000);
});
