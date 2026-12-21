import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  digestHash,
  isGenericDigestCandidate,
  type GenericDigestBindingResolver,
} from '../../src/services/schedules/generic-digest-candidate.js';
import {
  assertGenericDigestLocalAuthorityInTx,
  verifyApprovedGenericDigestLive,
  verifyApprovedGenericDigestScheduleRecord,
  verifyGenericDigestDestinationLive,
  verifyGenericDigestSourceLive,
} from '../../src/services/schedules/generic-digest-authority.js';
import { claimGenericDigestDispatch } from '../../src/services/schedules/delivery-recovery.js';
import { selectScheduleDigestCandidate } from '../../src/services/schedules/multi-source-digest-candidate.js';
import { ScheduleService } from '../../src/services/schedules/schedule-service.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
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
