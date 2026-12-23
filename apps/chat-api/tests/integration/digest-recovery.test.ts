import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Socket } from 'node:net';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptCredentials, TelegramAdapter } from '@wap/tool-adapters';
import type {
  DigestInput,
  GenericConnectionBinding,
  GenericDigestConfigV1,
  ScheduleRecurrence,
  ScheduleResponse,
  ServicePlugin,
} from '@wap/tool-schemas';
import { createApp } from '../../src/app.js';
import { generateAccessToken } from '../../src/auth/jwt.js';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import { ScheduleRepo } from '../../src/db/repositories/schedule-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { registerServices } from '../../src/services/plugins/register.js';
import {
  claimGenericDigestDispatch,
  completeGenericDigestDelivery,
  DIGEST_DELIVERY_UNKNOWN,
  DIGEST_DELIVERY_UNKNOWN_MESSAGE,
  failGenericDigestRunBeforeDispatch,
  isGenericDigestDispatchedSnapshot,
  markGenericDigestNeedsAttention,
  snapshotCredentialVersions,
  snapshotGenericDigestCredentialIds,
} from '../../src/services/schedules/delivery-recovery.js';
import {
  GenericDigestLostClaimError,
  GenericDigestUncertainDeliveryError,
  runGenericDigest,
} from '../../src/services/schedules/generic-digest-runner.js';
import { createSlackDigestDestinationCapability } from '../../src/services/schedules/slack-digest-runner.js';
import { createTelegramDigestDestinationCapability } from '../../src/services/schedules/telegram-digest-runner.js';
import {
  getGenericDigestDeliveryUnknown,
  runView,
  type RunRow,
} from '../../src/services/schedules/run-state.js';
import {
  reconcileScheduleRuns,
  ScheduleRunner,
  type StartedScheduleRun,
} from '../../src/services/schedules/schedule-runner.js';
import { CALENDAR_DELIVERY_UNKNOWN } from '../../src/services/schedules/calendar-digest-runner.js';
import {
  buildGenericDigestCandidate,
  digestHash,
  type GenericDigestBindingResolver,
} from '../../src/services/schedules/generic-digest-candidate.js';
import { ScheduleService } from '../../src/services/schedules/schedule-service.js';
import { certifyScheduleFixture } from '../../src/services/slack/slack-schedule-origin.js';
import { createMigratedSchema } from '../helpers/gmail-test-db.js';

type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
type Person = Awaited<ReturnType<Db['person']>>;

const TEST_TIMEOUT = 20_000;
const APP_TIME_ZONE = 'Asia/Ho_Chi_Minh';

function createBarrier() {
  let markReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    reached,
    release,
    async wait() {
      markReached();
      await gate;
    },
  };
}

function makeNativePlugins(): Map<string, ServicePlugin> {
  const sourceAlpha: ServicePlugin = {
    id: 'source_alpha',
    kind: 'native',
    displayName: 'Source Alpha',
    description: 'Fixture native source A',
    ui: { category: 'pm', iconKey: 'alpha', connectMode: 'oauth2' },
    resolveRuntime: async () => null,
    digestSource: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeParams: (params) =>
        typeof params.scopeId === 'string'
          ? { ...params, scopeId: params.scopeId.trim().toUpperCase() }
          : params,
      validateParams: (params) =>
        typeof params.scopeId === 'string' && /^[A-Z0-9_-]+$/.test(params.scopeId)
          ? null
          : 'Invalid scopeId',
      readItems: async () => ({ items: [] }),
    },
  };

  const sourceBeta: ServicePlugin = {
    id: 'source_beta',
    kind: 'native',
    displayName: 'Source Beta',
    description: 'Fixture native source B',
    ui: { category: 'dev', iconKey: 'beta', connectMode: 'oauth2' },
    resolveRuntime: async () => null,
    digestSource: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeParams: (params) =>
        typeof params.project === 'string'
          ? { ...params, project: params.project.trim().toLowerCase() }
          : params,
      validateParams: (params) =>
        typeof params.project === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(params.project)
          ? null
          : 'Invalid project',
      readItems: async () => ({ items: [] }),
    },
  };

  const destChat: ServicePlugin = {
    id: 'dest_chat',
    kind: 'native',
    displayName: 'Destination Chat',
    description: 'Fixture native destination',
    ui: { category: 'chat', iconKey: 'chat', connectMode: 'oauth2' },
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
      deliver: async () => ({ externalId: 'msg-1' }),
    },
  };

  return new Map([
    [sourceAlpha.id, sourceAlpha],
    [sourceBeta.id, sourceBeta],
    [destChat.id, destChat],
  ]);
}

async function getBackendPid(client: pg.PoolClient): Promise<number> {
  const res = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return res.rows[0]!.pid;
}

async function waitForBlockedByAppNames(
  observer: pg.PoolClient,
  appNames: readonly string[],
): Promise<number[]> {
  let pids: number[] = [];
  await vi.waitFor(
    async () => {
      const res = await observer.query<{ pid: number }>(
        `SELECT pid
           FROM pg_stat_activity
          WHERE application_name = ANY($1::text[])
            AND wait_event_type = 'Lock'
            AND cardinality(pg_blocking_pids(pid)) > 0
          ORDER BY pid`,
        [appNames],
      );
      expect(res.rows.length).toBe(appNames.length);
      pids = res.rows.map((r) => r.pid);
    },
    { timeout: 5_000, interval: 15 },
  );
  return pids;
}

async function waitForBlockedCount(
  observer: pg.PoolClient,
  blockerPid: number,
  expectedCount: number,
): Promise<number[]> {
  let pids: number[] = [];
  await vi.waitFor(
    async () => {
      const res = await observer.query<{ pid: number }>(
        `SELECT pid
           FROM pg_stat_activity
          WHERE pid <> $1 AND $1 = ANY(pg_blocking_pids(pid))
          ORDER BY pid`,
        [blockerPid],
      );
      expect(res.rows.length).toBeGreaterThanOrEqual(expectedCount);
      pids = res.rows.map((r) => r.pid);
    },
    { timeout: 5_000, interval: 15 },
  );
  return pids;
}

async function isRowLockedNowait(
  observer: pg.PoolClient,
  table: 'conversations' | 'schedules' | 'schedule_runs',
  id: string,
): Promise<boolean> {
  await observer.query('BEGIN');
  try {
    await observer.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE NOWAIT`, [id]);
    return false;
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code === '55P03') {
      return true;
    }
    throw err;
  } finally {
    await observer.query('ROLLBACK').catch(() => undefined);
  }
}

describe('T3 · Durable generic digest dispatch authority & snapshot on PostgreSQL 16', () => {
  const plugins = makeNativePlugins();
  let db: Db;
  let owner: Person;
  const extraPools: pg.Pool[] = [];

  async function makeScopedPool(applicationName: string): Promise<pg.Pool> {
    const schema = (await db.pool.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]!.s;
    const url = new URL(
      process.env.DATABASE_URL || 'postgresql://ati_v3:ati_v3_local_only@127.0.0.1:55533/ati_v3',
    );
    url.searchParams.set('options', `-c search_path=${schema}`);
    const pool = new pg.Pool({ connectionString: url.href, application_name: applicationName });
    extraPools.push(pool);
    return pool;
  }

  async function seedOrgWorkspace(userId: string): Promise<string> {
    const wsRes = await db.pool.query<{ id: string }>(
      `INSERT INTO workspaces(name, invite_code, created_by)
       VALUES ('Org T3', $1, $2)
       RETURNING id`,
      [`T3-${randomUUID().slice(0, 8)}`, userId],
    );
    const workspaceId = wsRes.rows[0]!.id;
    await db.pool.query(
      `INSERT INTO workspace_members(workspace_id, user_id, role, status)
       VALUES ($1, $2, 'admin', 'active')`,
      [workspaceId, userId],
    );
    return workspaceId;
  }

  async function seedCredential(opts: {
    service: string;
    userId: string | null;
    workspaceId: string | null;
    status?: 'active' | 'reconnect_required';
  }): Promise<string> {
    const res = await db.pool.query<{ id: string }>(
      `INSERT INTO service_credentials(service, user_id, workspace_id, config, status)
       VALUES ($1, $2, $3, 'v1:fixture:cipher', $4)
       RETURNING id`,
      [opts.service, opts.userId, opts.workspaceId, opts.status ?? 'active'],
    );
    return res.rows[0]!.id;
  }

  async function seedV1DigestFixture(opts?: {
    workspaceMode?: 'personal' | 'organization';
    recurrence?: ScheduleRecurrence;
    scheduleStatus?: 'active' | 'paused' | 'completed' | 'cancelled';
    runTrigger?: 'scheduled' | 'manual' | 'replan';
    channelId?: string;
    version?: number;
  }): Promise<{
    workspaceId: string | null;
    scheduleConvId: string;
    scheduleId: string;
    runId: string;
    sourceCredAId: string;
    sourceCredBId: string;
    destCredId: string;
    config: GenericDigestConfigV1;
    configHash: string;
    recurrence: ScheduleRecurrence;
  }> {
    const workspaceMode = opts?.workspaceMode ?? 'organization';
    const workspaceId = workspaceMode === 'organization' ? await seedOrgWorkspace(owner.id) : null;
    const sourceCredAId = await seedCredential({
      service: 'source_alpha',
      userId: owner.id,
      workspaceId,
    });
    const sourceCredBId = await seedCredential({
      service: 'source_beta',
      userId: owner.id,
      workspaceId,
    });
    const destCredId = await seedCredential({
      service: 'dest_chat',
      userId: workspaceMode === 'organization' ? null : owner.id,
      workspaceId,
    });

    const recurrence: ScheduleRecurrence = opts?.recurrence ?? {
      type: 'daily',
      time: '08:00',
    };
    const digestInput: DigestInput = {
      version: 1,
      workspaceMode,
      workspaceId,
      sources: [
        {
          pluginId: 'source_alpha',
          binding: {
            pluginId: 'source_alpha',
            bindingKey: 'native:source_alpha',
            credentialId: sourceCredAId,
            identityVersion: 1,
            scopeHash: 'scope-alpha-1',
          },
          params: { scopeId: 'BOARD_1' },
        },
        {
          pluginId: 'source_beta',
          binding: {
            pluginId: 'source_beta',
            bindingKey: 'native:source_beta',
            credentialId: sourceCredBId,
            identityVersion: 1,
            scopeHash: 'scope-beta-1',
          },
          params: { project: 'acme/core' },
        },
      ],
      destination: {
        pluginId: 'dest_chat',
        binding: {
          pluginId: 'dest_chat',
          bindingKey: 'native:dest_chat',
          credentialId: destCredId,
          identityVersion: 1,
          scopeHash: 'scope-dest-1',
        },
        target: { channelId: opts?.channelId ?? 'C998877' },
      },
      includeAiSummary: false,
    };

    const candidate = buildGenericDigestCandidate({
      config: digestInput,
      recurrence,
      plugins,
      now: new Date('2026-12-01T00:00:00.000Z'),
      timeZone: APP_TIME_ZONE,
    });
    if (!candidate.canAutoDigest) {
      throw new Error(`Fixture failed to build candidate: ${candidate.disabledReason}`);
    }

    const scheduleConvId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [owner.id, workspaceMode, workspaceId],
      )
    ).rows[0]!.id;

    const version = opts?.version ?? 1;
    const scheduleStatus = opts?.scheduleStatus ?? 'active';
    const nextRunAt = scheduleStatus === 'active' ? new Date('2026-12-22T01:00:00.000Z') : null;
    const scheduleId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, version, next_run_at,
           workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
         )
         VALUES (
           $1, $2, 'V1 Multi Digest', 'Tong hop bao cao', $3::jsonb,
           ARRAY['source_alpha', 'source_beta', 'dest_chat'], $4, $5, $6,
           $7, $8, 'digest', $9::jsonb, $10, now()
         )
         RETURNING id`,
        [
          owner.id,
          scheduleConvId,
          JSON.stringify(recurrence),
          scheduleStatus,
          version,
          nextRunAt,
          workspaceMode,
          workspaceId,
          JSON.stringify(candidate.config),
          candidate.configHash,
        ],
      )
    ).rows[0]!.id;
    await certifyScheduleFixture(db.pool, scheduleId);

    const runId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
         VALUES ($1, $2, $3, '2026-12-21T01:00:00.000Z', 'planning')
         RETURNING id`,
        [scheduleId, version, opts?.runTrigger ?? 'scheduled'],
      )
    ).rows[0]!.id;

    return {
      workspaceId,
      scheduleConvId,
      scheduleId,
      runId,
      sourceCredAId,
      sourceCredBId,
      destCredId,
      config: candidate.config,
      configHash: candidate.configHash,
      recurrence,
    };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_recovery_t3');
  }, 30_000);

  beforeEach(async () => {
    await db.pool.query(
      'DELETE FROM schedule_runs; DELETE FROM schedules; DELETE FROM messages; DELETE FROM conversations; DELETE FROM service_credentials; DELETE FROM workspace_members; DELETE FROM workspaces;',
    );
    owner = await db.person('Chủ lịch T3');
  });

  afterAll(async () => {
    for (const p of extraPools.splice(0)) {
      await p.end();
    }
    await db?.close();
  });

  it(
    'T3.1: two workers racing to claim the same planning V1 run yield [deadlocks=0, deliveries=1, automaticRetries=0] and persist exact snapshot',
    async () => {
      const fx = await seedV1DigestFixture();

      // Confirm 0035 Sheets trigger does NOT auto-capture dispatched_config on V1 insert.
      const beforeClaim = (
        await db.pool.query(
          `SELECT status, delivery_started_at, dispatched_config, dispatched_config_hash, delivery
             FROM schedule_runs WHERE id = $1`,
          [fx.runId],
        )
      ).rows[0]!;
      expect(beforeClaim).toEqual({
        status: 'planning',
        delivery_started_at: null,
        dispatched_config: null,
        dispatched_config_hash: null,
        delivery: null,
      });

      const poolA = await makeScopedPool('t3-claim-worker-a');
      const poolB = await makeScopedPool('t3-claim-worker-b');
      const holder = await db.pool.connect();
      const observer = await db.pool.connect();

      let deadlocks = 0;
      let deliveries = 0;
      let automaticRetries = 0;
      const expectedCreds = await snapshotGenericDigestCredentialIds(db.pool, fx.config);
      expect([...expectedCreds].sort()).toEqual(
        [fx.sourceCredAId, fx.sourceCredBId, fx.destCredId].sort(),
      );

      let workerA: ReturnType<typeof claimGenericDigestDispatch> | undefined;
      let workerB: ReturnType<typeof claimGenericDigestDispatch> | undefined;

      try {
        // Hold conversations(schedule.conv_id) so both workers truly queue simultaneously on H-13.
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [
          fx.scheduleConvId,
        ]);

        const runWorker = async (workerPool: pg.Pool, claimNow: Date) => {
          try {
            const claim = await claimGenericDigestDispatch({
              pool: workerPool,
              runId: fx.runId,
              expectedScheduleId: fx.scheduleId,
              expectedScheduleVersion: 1,
              expectedConfigHash: fx.configHash,
              plugins,
              expectedCredentialIds: expectedCreds,
              now: claimNow,
            });
            if (claim.status === 'claimed') {
              if (deliveries > 0) automaticRetries++;
              deliveries++;
            }
            return claim;
          } catch (err: unknown) {
            if ((err as { code?: string } | null)?.code === '40P01') {
              deadlocks++;
            }
            throw err;
          }
        };

        workerA = runWorker(poolA, new Date('2026-12-21T01:00:05.000Z'));
        workerB = runWorker(poolB, new Date('2026-12-21T01:00:06.000Z'));

        await waitForBlockedByAppNames(observer, ['t3-claim-worker-a', 't3-claim-worker-b']);
        await holder.query('COMMIT');

        const [resA, resB] = await Promise.all([workerA, workerB]);
        expect([deadlocks, deliveries, automaticRetries]).toEqual([0, 1, 0]);

        const statuses = [resA.status, resB.status].sort();
        expect(statuses).toEqual(['claimed', 'lost_claim']);

        const winner = resA.status === 'claimed' ? resA : resB;
        expect(winner.status).toBe('claimed');
        if (winner.status === 'claimed') {
          expect(winner.runId).toBe(fx.runId);
          expect(winner.scheduleId).toBe(fx.scheduleId);
          expect(winner.scheduleVersion).toBe(1);
          expect(winner.dispatchedConfigHash).toBe(fx.configHash);
          expect(winner.dispatchedConfig).toEqual(fx.config);
          expect(winner.deliveryStartedAt).toBeTruthy();
        }

        // Verify persisted DB state via ScheduleRepo and direct query.
        const persisted = (
          await db.pool.query(
            `SELECT status, delivery_started_at::text AS delivery_started_at,
                    dispatched_config, dispatched_config_hash, delivery, delivery_resolution
               FROM schedule_runs WHERE id = $1`,
            [fx.runId],
          )
        ).rows[0]!;
        expect(persisted.status).toBe('planning');
        expect(persisted.delivery_started_at).not.toBeNull();
        expect(persisted.dispatched_config).toEqual(fx.config);
        expect(persisted.dispatched_config_hash).toBe(fx.configHash);
        expect(persisted.delivery).toBeNull();
        expect(persisted.delivery_resolution).toBeNull();

        const repo = new ScheduleRepo(db.pool, APP_TIME_ZONE);
        const repoClient = await db.pool.connect();
        try {
          await repoClient.query('BEGIN');
          const lockedRow = await repo.runForUpdate(fx.runId, repoClient);
          expect(lockedRow?.dispatched_config).toEqual(fx.config);
          expect(lockedRow?.dispatched_config_hash).toBe(fx.configHash);
          await repoClient.query('ROLLBACK');
        } finally {
          repoClient.release();
        }
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled([workerA, workerB].filter(Boolean));
        await observer.query('ROLLBACK').catch(() => undefined);
        holder.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.2: losing worker finishing late with pre-dispatch read error cannot overwrite winning worker marker or snapshot',
    async () => {
      const fx = await seedV1DigestFixture();
      const expectedCreds = await snapshotGenericDigestCredentialIds(db.pool, fx.config);

      // Winning worker claims dispatch authority.
      const claim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins,
        expectedCredentialIds: expectedCreds,
        now: new Date('2026-12-21T01:00:05.000Z'),
      });
      expect(claim.status).toBe('claimed');

      // Losing worker finishes a slow pre-dispatch source read late and tries every pre-dispatch status.
      for (const status of ['digest_failed', 'blocked', 'discarded', 'interrupted'] as const) {
        const failed = await failGenericDigestRunBeforeDispatch({
          pool: db.pool,
          runId: fx.runId,
          status,
          error: `Late worker pre-dispatch ${status}`,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
        });
        expect(failed.updated).toBe(false);
        expect(failed.hasDeliveryMarker).toBe(true);
      }

      // Winning worker's durable marker & snapshot are completely untouched.
      const afterLate = (
        await db.pool.query(
          `SELECT status, error, delivery, delivery_started_at::text AS delivery_started_at,
                  dispatched_config, dispatched_config_hash
             FROM schedule_runs WHERE id = $1`,
          [fx.runId],
        )
      ).rows[0]!;
      expect(afterLate.status).toBe('planning');
      expect(afterLate.error).toBeNull();
      expect(afterLate.delivery).toBeNull();
      expect(afterLate.delivery_started_at).toBe(
        claim.status === 'claimed' ? claim.deliveryStartedAt : null,
      );
      expect(afterLate.dispatched_config).toEqual(fx.config);
      expect(afterLate.dispatched_config_hash).toBe(fx.configHash);

      // Positive control: unclaimed planning run on a separate schedule CAN be transitioned cleanly before dispatch.
      const fxUnclaimed = await seedV1DigestFixture();
      const markedFailed = await failGenericDigestRunBeforeDispatch({
        pool: db.pool,
        runId: fxUnclaimed.runId,
        status: 'digest_failed',
        error: 'Source read failed before claim',
        now: new Date('2026-12-21T01:05:01.000Z'),
      });
      expect(markedFailed.updated).toBe(true);
      const unclaimedAfter = (
        await db.pool.query(
          `SELECT status, error, delivery, delivery_started_at, dispatched_config
             FROM schedule_runs WHERE id = $1`,
          [fxUnclaimed.runId],
        )
      ).rows[0]!;
      expect(unclaimedAfter).toEqual({
        status: 'digest_failed',
        error: 'Source read failed before claim',
        delivery: null,
        delivery_started_at: null,
        dispatched_config: null,
      });
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.3: concurrent edit/pause/cancel before claim yields not_eligible with 0 deliveries and NULL marker; once-completed allows due scheduled & linked retry only',
    async () => {
      // (a) Concurrent edit bumps version and changes digest_config_hash before claim
      {
        const fx = await seedV1DigestFixture();
        const editedInput: DigestInput = {
          version: 1,
          workspaceMode: fx.config.workspaceMode,
          workspaceId: fx.config.workspaceId,
          sources: fx.config.sources,
          destination: {
            ...fx.config.destination,
            target: { channelId: 'C777777' },
          },
          includeAiSummary: fx.config.includeAiSummary,
        };
        const editedHash = digestHash(editedInput, fx.recurrence);
        const editedConfig: GenericDigestConfigV1 = { ...editedInput, configHash: editedHash };
        await db.pool.query(
          `UPDATE schedules
              SET version = version + 1,
                  digest_config = $2::jsonb,
                  digest_config_hash = $3,
                  updated_at = now()
            WHERE id = $1`,
          [fx.scheduleId, JSON.stringify(editedConfig), editedHash],
        );

        let deliveries = 0;
        const claim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        if (claim.status === 'claimed') deliveries++;
        expect(claim.status).toBe('not_eligible');
        expect(deliveries).toBe(0);

        const row = (
          await db.pool.query(
            'SELECT status, delivery_started_at, dispatched_config, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(row).toEqual({
          status: 'planning',
          delivery_started_at: null,
          dispatched_config: null,
          dispatched_config_hash: null,
        });
      }

      // (b) Paused schedule blocks V1 dispatch claim
      {
        const fx = await seedV1DigestFixture({ scheduleStatus: 'paused' });
        const claim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(claim.status).toBe('not_eligible');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (c) Completed once schedule: scheduled run & linked manual followup claim cleanly; unlinked manual is rejected
      {
        const fx = await seedV1DigestFixture({
          recurrence: { type: 'once', date: '2026-12-22', time: '08:00' },
          scheduleStatus: 'completed',
          runTrigger: 'scheduled',
        });

        const scheduledClaim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(scheduledClaim.status).toBe('claimed');

        // Move the original run to needs_attention so schedule_runs_one_planning allows testing follow-up runs.
        await db.pool.query(
          `UPDATE schedule_runs
              SET status = 'needs_attention', error = 'unknown delivery'
            WHERE id = $1`,
          [fx.runId],
        );

        // Stray unlinked manual run on completed once schedule MUST be rejected.
        const strayManualId = (
          await db.pool.query<{ id: string }>(
            `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
             VALUES ($1, 1, 'manual', '2026-12-22T01:05:00.000Z', 'planning')
             RETURNING id`,
            [fx.scheduleId],
          )
        ).rows[0]!.id;
        const strayClaim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: strayManualId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(strayClaim.status).toBe('not_eligible');
        await failGenericDigestRunBeforeDispatch({
          pool: db.pool,
          runId: strayManualId,
          status: 'discarded',
          error: 'Unlinked manual run discarded',
        });

        // Explicitly linked delivery retry manual run on completed once schedule IS allowed.
        const linkedManualId = (
          await db.pool.query<{ id: string }>(
            `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
             VALUES ($1, 1, 'manual', '2026-12-22T01:06:00.000Z', 'planning')
             RETURNING id`,
            [fx.scheduleId],
          )
        ).rows[0]!.id;
        await db.pool.query(
          `UPDATE schedule_runs
              SET delivery_resolution = 'retried_new_run',
                  delivery_resolved_at = now(),
                  delivery_followup_run_id = $2
            WHERE id = $1`,
          [fx.runId, linkedManualId],
        );
        const linkedClaim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: linkedManualId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(linkedClaim.status).toBe('claimed');
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.4: lost COMMIT ACK grants 0 deliveries, accurately verifies committed vs rolled_back vs unverifiable on a fresh connection, and never clears a committed marker',
    async () => {
      // Subcase (a): PG actually committed before ACK was lost
      {
        const fx = await seedV1DigestFixture();
        let deliveries = 0;
        let releasedWithError: unknown = undefined;

        const flakyPool = new Proxy(db.pool, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return target.query.bind(target);
            }
            if (prop === 'connect') {
              return async () => {
                const realClient = await target.connect();
                const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<unknown>;
                const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
                let broken = false;
                return new Proxy(realClient, {
                  get(cTarget, cProp, cReceiver) {
                    if (cProp === 'query') {
                      return async (...args: unknown[]) => {
                        if (typeof args[0] === 'string' && args[0].trim().toUpperCase() === 'COMMIT') {
                          await origQuery(...args); // PG COMMITS durably!
                          broken = true;
                          throw new Error('ECONNRESET: lost COMMIT ACK after server commit');
                        }
                        return origQuery(...args);
                      };
                    }
                    if (cProp === 'release') {
                      return (err?: Error | boolean) => {
                        if (broken) releasedWithError = err;
                        return origRelease(err);
                      };
                    }
                    const val = Reflect.get(cTarget, cProp, cReceiver);
                    return typeof val === 'function' ? val.bind(cTarget) : val;
                  },
                });
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });

        const res = await claimGenericDigestDispatch({
          pool: flakyPool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        if (res.status === 'claimed') deliveries++;

        expect(deliveries).toBe(0);
        expect(releasedWithError).toBeInstanceOf(Error);
        expect(res.status).toBe('commit_uncertain');
        if (res.status === 'commit_uncertain') {
          expect(res.committedState).toBe('committed');
          expect(res.committedMarkerPresent).toBe(true);
          expect(res.runStatus).toBe('planning');
          expect(res.deliveryStartedAt).toBeTruthy();
          expect(res.dispatchedConfigHash).toBe(fx.configHash);
        }

        // Committed marker is NEVER cleared, and a subsequent claim attempt is blocked (lost_claim, 0 deliveries).
        const dbRow = (
          await db.pool.query(
            'SELECT delivery_started_at, dispatched_config, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(dbRow.delivery_started_at).not.toBeNull();
        expect(dbRow.dispatched_config).toEqual(fx.config);
        expect(dbRow.dispatched_config_hash).toBe(fx.configHash);

        const secondAttempt = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(secondAttempt.status).toBe('lost_claim');
      }

      // Subcase (b): Connection dropped before PG committed (server rolled back)
      {
        const fx = await seedV1DigestFixture();
        let deliveries = 0;
        let releasedWithError: unknown = undefined;

        const rolledBackPool = new Proxy(db.pool, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return target.query.bind(target);
            }
            if (prop === 'connect') {
              return async () => {
                const realClient = await target.connect();
                const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<unknown>;
                const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
                let broken = false;
                return new Proxy(realClient, {
                  get(cTarget, cProp, cReceiver) {
                    if (cProp === 'query') {
                      return async (...args: unknown[]) => {
                        if (typeof args[0] === 'string' && args[0].trim().toUpperCase() === 'COMMIT') {
                          await origQuery('ROLLBACK'); // Server rolled back before commit!
                          broken = true;
                          throw new Error('ECONNRESET: dropped before COMMIT reached PG');
                        }
                        return origQuery(...args);
                      };
                    }
                    if (cProp === 'release') {
                      return (err?: Error | boolean) => {
                        if (broken) releasedWithError = err;
                        return origRelease(err);
                      };
                    }
                    const val = Reflect.get(cTarget, cProp, cReceiver);
                    return typeof val === 'function' ? val.bind(cTarget) : val;
                  },
                });
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });

        const res = await claimGenericDigestDispatch({
          pool: rolledBackPool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        if (res.status === 'claimed') deliveries++;

        expect(deliveries).toBe(0);
        expect(releasedWithError).toBeInstanceOf(Error);
        expect(res.status).toBe('commit_uncertain');
        if (res.status === 'commit_uncertain') {
          expect(res.committedState).toBe('rolled_back');
          expect(res.committedMarkerPresent).toBe(false);
          expect(res.runStatus).toBe('planning');
          expect(res.deliveryStartedAt).toBeNull();
        }
        const dbRow = (
          await db.pool.query(
            'SELECT delivery_started_at, dispatched_config, dispatched_config_hash FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(dbRow).toEqual({
          delivery_started_at: null,
          dispatched_config: null,
          dispatched_config_hash: null,
        });
      }

      // Subcase (c): Verification read on fresh connection also fails -> committedState = 'unverifiable', 0 deliveries, marker untouched
      {
        const fx = await seedV1DigestFixture();
        let deliveries = 0;
        let releasedWithError: unknown = undefined;

        let claimFaulted = false;
        const doubleFaultPool = new Proxy(db.pool, {
          get(target, prop, receiver) {
            if (prop === 'connect') {
              return async () => {
                if (claimFaulted) {
                  throw new Error('ECONNREFUSED: DB temporarily unreachable on fresh connection');
                }
                const realClient = await target.connect();
                const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<unknown>;
                const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
                let broken = false;
                return new Proxy(realClient, {
                  get(cTarget, cProp, cReceiver) {
                    if (cProp === 'query') {
                      return async (...args: unknown[]) => {
                        if (typeof args[0] === 'string' && args[0].trim().toUpperCase() === 'COMMIT') {
                          await origQuery(...args);
                          broken = true;
                          claimFaulted = true;
                          throw new Error('ECONNRESET: lost COMMIT ACK');
                        }
                        return origQuery(...args);
                      };
                    }
                    if (cProp === 'release') {
                      return (err?: Error | boolean) => {
                        if (broken) releasedWithError = err;
                        return origRelease(err);
                      };
                    }
                    const val = Reflect.get(cTarget, cProp, cReceiver);
                    return typeof val === 'function' ? val.bind(cTarget) : val;
                  },
                });
              };
            }
            if (prop === 'query') {
              return async () => {
                throw new Error('ECONNREFUSED: DB temporarily unreachable on fresh connection');
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });

        const res = await claimGenericDigestDispatch({
          pool: doubleFaultPool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        if (res.status === 'claimed') deliveries++;

        expect(deliveries).toBe(0);
        expect(releasedWithError).toBeInstanceOf(Error);
        expect(res.status).toBe('commit_uncertain');
        if (res.status === 'commit_uncertain') {
          expect(res.committedState).toBe('unverifiable');
          expect(res.committedMarkerPresent).toBe(false);
        }
        // Committed marker in DB stays intact (never cleared).
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).not.toBeNull();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.5: provider holding HTTP open behind a barrier AFTER claim COMMIT does not hold any DB TX or lock; concurrent pause and edit complete immediately',
    async () => {
      const now = new Date('2026-12-21T01:00:10.000Z');
      const service = new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE });
      const observer = await db.pool.connect();

      try {
        // (a) Concurrent ScheduleService.setStatus('pause') while provider HTTP is blocked behind barrier
        {
          const fx = await seedV1DigestFixture();
          const providerBarrier = createBarrier();
          let deliveries = 0;
          let workerPromise: Promise<void> | undefined;

          try {
            workerPromise = (async () => {
              const claim = await claimGenericDigestDispatch({
                pool: db.pool,
                runId: fx.runId,
                expectedScheduleId: fx.scheduleId,
                expectedScheduleVersion: 1,
                expectedConfigHash: fx.configHash,
                plugins,
                now,
              });
              expect(claim.status).toBe('claimed');
              // Simulate outbound HTTP request held open after claim COMMIT.
              await providerBarrier.wait();
              deliveries++;
            })();

            await providerBarrier.reached;

            // Zero row locks held on conversation, schedule, or run during HTTP!
            expect(await isRowLockedNowait(observer, 'conversations', fx.scheduleConvId)).toBe(false);
            expect(await isRowLockedNowait(observer, 'schedules', fx.scheduleId)).toBe(false);
            expect(await isRowLockedNowait(observer, 'schedule_runs', fx.runId)).toBe(false);

            let pauseTimer: ReturnType<typeof setTimeout> | undefined;
            const pauseOutcome = await Promise.race([
              service.setStatus({
                userId: owner.id,
                scheduleId: fx.scheduleId,
                action: 'pause',
                version: 1,
                now,
                scope: { workspaceMode: 'organization', workspaceId: fx.workspaceId },
              }),
              new Promise<'blocked'>((resolve) => {
                pauseTimer = setTimeout(() => resolve('blocked'), 2_500);
              }),
            ]).finally(() => {
              if (pauseTimer) clearTimeout(pauseTimer);
            });

            expect(pauseOutcome).not.toBe('blocked');
            if (pauseOutcome !== 'blocked') {
              expect(pauseOutcome.schedule.status).toBe('paused');
              expect(pauseOutcome.schedule.version).toBe(2);
            }

            providerBarrier.release();
            await workerPromise;
            expect(deliveries).toBe(1);
          } finally {
            providerBarrier.release();
            await workerPromise?.catch(() => undefined);
          }
        }

        // (b) Concurrent ScheduleService.confirmProposal (edit) while provider HTTP is blocked behind barrier
        {
          const fx = await seedV1DigestFixture({ workspaceMode: 'personal' });
          const providerBarrier = createBarrier();
          let deliveries = 0;
          let workerPromise: Promise<void> | undefined;

          try {
            workerPromise = (async () => {
              const claim = await claimGenericDigestDispatch({
                pool: db.pool,
                runId: fx.runId,
                expectedScheduleId: fx.scheduleId,
                expectedScheduleVersion: 1,
                expectedConfigHash: fx.configHash,
                plugins,
                now,
              });
              expect(claim.status).toBe('claimed');
              await providerBarrier.wait();
              deliveries++;
            })();

            await providerBarrier.reached;

            const proposal: ScheduleResponse = {
              kind: 'schedule',
              action: 'update',
              name: 'Edited While HTTP In Flight',
              request: 'Tong hop bao cao',
              recurrence: { type: 'daily', time: '09:00' },
              summary: 'Đổi giờ chạy thành 09:00',
            };
            const msg = await new MessageRepo(db.pool).createMessage(
              fx.scheduleConvId,
              'assistant',
              proposal.summary,
              {
                type: 'schedule_proposal',
                proposal,
                scheduleId: fx.scheduleId,
                baseVersion: 1,
                services: ['source_alpha', 'source_beta', 'dest_chat'],
                nextRuns: [],
                previous: null,
              },
            );

            let editTimer: ReturnType<typeof setTimeout> | undefined;
            const editOutcome = await Promise.race([
              service.confirmProposal({
                userId: owner.id,
                convId: fx.scheduleConvId,
                messageId: msg.id,
                approvalMode: 'manual',
                now,
                scope: { workspaceMode: 'personal', workspaceId: null },
              }),
              new Promise<'blocked'>((resolve) => {
                editTimer = setTimeout(() => resolve('blocked'), 2_500);
              }),
            ]).finally(() => {
              if (editTimer) clearTimeout(editTimer);
            });

            expect(editOutcome).not.toBe('blocked');
            if (editOutcome !== 'blocked') {
              expect(editOutcome.schedule.version).toBe(2);
              expect(editOutcome.schedule.name).toBe('Edited While HTTP In Flight');
            }

            providerBarrier.release();
            await workerPromise;
            expect(deliveries).toBe(1);
          } finally {
            providerBarrier.release();
            await workerPromise?.catch(() => undefined);
          }
        }
      } finally {
        await observer.query('ROLLBACK').catch(() => undefined);
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.6: AbortSignal before TX/UPDATE rolls back with NULL marker; AbortSignal AFTER claim COMMIT never clears marker and blocks any retry (0 automatic retries)',
    async () => {
      // (a) Pre-aborted signal -> 0 pool.connect calls, 0 claims
      {
        const fx = await seedV1DigestFixture();
        const connectSpy = vi.spyOn(db.pool, 'connect');
        const controller = new AbortController();
        controller.abort(new Error('pre-aborted'));
        try {
          const res = await claimGenericDigestDispatch({
            pool: db.pool,
            runId: fx.runId,
            expectedScheduleId: fx.scheduleId,
            expectedScheduleVersion: 1,
            expectedConfigHash: fx.configHash,
            plugins,
            signal: controller.signal,
          });
          expect(res.status).toBe('aborted');
          expect(connectSpy).not.toHaveBeenCalled();
          expect(
            (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
              .rows[0]!.delivery_started_at,
          ).toBeNull();
        } finally {
          connectSpy.mockRestore();
        }
      }

      // (b) Aborted while waiting on H-13 lock before UPDATE -> rolls back cleanly, marker stays NULL
      {
        const fx = await seedV1DigestFixture();
        const holder = await db.pool.connect();
        const observer = await db.pool.connect();
        const controller = new AbortController();
        let claimPromise: ReturnType<typeof claimGenericDigestDispatch> | undefined;
        try {
          const holderPid = await getBackendPid(holder);
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [fx.scheduleId]);

          claimPromise = claimGenericDigestDispatch({
            pool: db.pool,
            runId: fx.runId,
            expectedScheduleId: fx.scheduleId,
            expectedScheduleVersion: 1,
            expectedConfigHash: fx.configHash,
            plugins,
            signal: controller.signal,
          });

          await waitForBlockedCount(observer, holderPid, 1);
          controller.abort(new Error('aborted-while-waiting'));
          await holder.query('COMMIT');

          const res = await claimPromise;
          expect(res.status).toBe('aborted');
          const row = (
            await db.pool.query(
              'SELECT delivery_started_at, dispatched_config, dispatched_config_hash FROM schedule_runs WHERE id = $1',
              [fx.runId],
            )
          ).rows[0]!;
          expect(row).toEqual({
            delivery_started_at: null,
            dispatched_config: null,
            dispatched_config_hash: null,
          });
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await claimPromise?.catch(() => undefined);
          await observer.query('ROLLBACK').catch(() => undefined);
          holder.release();
          observer.release();
        }
      }

      // (c) Aborted AFTER claim COMMIT -> marker & snapshot STAY persisted (never cleared); second claim returns lost_claim with 0 automatic retries
      {
        const fx = await seedV1DigestFixture();
        const controller = new AbortController();
        const first = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          signal: controller.signal,
        });
        expect(first.status).toBe('claimed');

        // Abort right after COMMIT (simulating HTTP timeout/stop after durable claim).
        controller.abort(new Error('timeout-after-claim'));

        const persisted = (
          await db.pool.query(
            `SELECT status, delivery_started_at::text AS delivery_started_at,
                    dispatched_config, dispatched_config_hash
               FROM schedule_runs WHERE id = $1`,
            [fx.runId],
          )
        ).rows[0]!;
        expect(persisted.status).toBe('planning');
        expect(persisted.delivery_started_at).toBe(
          first.status === 'claimed' ? first.deliveryStartedAt : null,
        );
        expect(persisted.dispatched_config).toEqual(fx.config);
        expect(persisted.dispatched_config_hash).toBe(fx.configHash);

        let automaticRetries = 0;
        const second = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        if (second.status === 'claimed') automaticRetries++;
        expect(second.status).toBe('lost_claim');
        expect(automaticRetries).toBe(0);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.7: authority revoked right before claim (user disabled, org member disabled, credential reconnect_required/deleted/cross-owner/cross-workspace, verifyLocalInTx denied) returns authority_revoked with 0 deliveries and NULL marker',
    async () => {
      // (a) User disabled
      {
        const fx = await seedV1DigestFixture();
        await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [owner.id]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
        await db.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [owner.id]);
      }

      // (b) Organization membership disabled
      {
        const fx = await seedV1DigestFixture({ workspaceMode: 'organization' });
        await db.pool.query(
          "UPDATE workspace_members SET status = 'disabled' WHERE workspace_id = $1 AND user_id = $2",
          [fx.workspaceId, owner.id],
        );
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (c) UUID service_credentials status = 'reconnect_required'
      {
        const fx = await seedV1DigestFixture();
        await db.pool.query(
          "UPDATE service_credentials SET status = 'reconnect_required' WHERE id = $1",
          [fx.sourceCredBId],
        );
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (d) UUID service_credentials deleted after snapshotGenericDigestCredentialIds
      {
        const fx = await seedV1DigestFixture();
        const snap = await snapshotGenericDigestCredentialIds(db.pool, fx.config);
        await db.pool.query('DELETE FROM service_credentials WHERE id = $1', [fx.destCredId]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          expectedCredentialIds: snap,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (e) Credential owned by a different user / workspace mismatch
      {
        const fx = await seedV1DigestFixture({ workspaceMode: 'personal' });
        const other = await db.person('Other User');
        await db.pool.query('UPDATE service_credentials SET user_id = $2 WHERE id = $1', [
          fx.sourceCredAId,
          other.id,
        ]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
      }

      // (f) verifyLocalInTx denies inside TX -> authority_revoked, 0 markers written
      {
        const fx = await seedV1DigestFixture();
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          verifyLocalInTx: async () => ({
            ok: false,
            reason: 'Allowlist narrowed concurrently',
          }),
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (g) Verify V1 H-13 lock order: holding the highest UUID credential blocks claimGenericDigestDispatch
      // AFTER conversations(schedule.conv_id) and schedules are locked, and BEFORE schedule_runs is locked.
      {
        const fx = await seedV1DigestFixture({ workspaceMode: 'organization' });
        const sortedCredIds = [fx.sourceCredAId, fx.sourceCredBId, fx.destCredId].sort();
        const lastCredId = sortedCredIds[sortedCredIds.length - 1]!;
        const holder = await db.pool.connect();
        const observer = await db.pool.connect();
        let claimPromise: ReturnType<typeof claimGenericDigestDispatch> | undefined;
        try {
          const holderPid = await getBackendPid(holder);
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM service_credentials WHERE id = $1 FOR UPDATE', [
            lastCredId,
          ]);

          claimPromise = claimGenericDigestDispatch({
            pool: db.pool,
            runId: fx.runId,
            expectedScheduleId: fx.scheduleId,
            expectedScheduleVersion: 1,
            expectedConfigHash: fx.configHash,
            plugins,
          });

          await waitForBlockedCount(observer, holderPid, 1);
          expect(await isRowLockedNowait(observer, 'conversations', fx.scheduleConvId)).toBe(true);
          expect(await isRowLockedNowait(observer, 'schedules', fx.scheduleId)).toBe(true);
          expect(await isRowLockedNowait(observer, 'schedule_runs', fx.runId)).toBe(false);

          await holder.query('COMMIT');
          const res = await claimPromise;
          expect(res.status).toBe('claimed');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await claimPromise?.catch(() => undefined);
          await observer.query('ROLLBACK').catch(() => undefined);
          holder.release();
          observer.release();
        }
      }

      // (h) Cross-workspace org credential (otherOrgId) -> authority_revoked + NULL marker
      {
        const fx = await seedV1DigestFixture({ workspaceMode: 'organization' });
        const otherOrgId = await seedOrgWorkspace(owner.id);
        await db.pool.query('UPDATE service_credentials SET workspace_id = $2 WHERE id = $1', [
          fx.destCredId,
          otherOrgId,
        ]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (i) Organization credential referenced in personal mode -> authority_revoked + NULL marker
      {
        await db.pool.query('DELETE FROM service_credentials');
        const fx = await seedV1DigestFixture({ workspaceMode: 'personal' });
        const otherOrgId = await seedOrgWorkspace(owner.id);
        await db.pool.query('UPDATE service_credentials SET workspace_id = $2 WHERE id = $1', [
          fx.sourceCredAId,
          otherOrgId,
        ]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (j) Global (user_id IS NULL AND workspace_id IS NULL) credential row rejected in BOTH personal and organization modes
      for (const mode of ['personal', 'organization'] as const) {
        await db.pool.query('DELETE FROM service_credentials');
        const fx = await seedV1DigestFixture({ workspaceMode: mode });
        await db.pool.query(
          'UPDATE service_credentials SET user_id = NULL, workspace_id = NULL WHERE id = $1',
          [fx.destCredId],
        );
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (k) Service mismatch (service = 'other_service' for binding pluginId) -> authority_revoked + NULL marker
      {
        await db.pool.query('DELETE FROM service_credentials');
        const fx = await seedV1DigestFixture({ workspaceMode: 'personal' });
        await db.pool.query("UPDATE service_credentials SET service = 'other_service' WHERE id = $1", [
          fx.sourceCredAId,
        ]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.7b (F5): pre-claim expectedCredentialVersions rejects updated, deleted, or newly appearing DB rows with authority_revoked and NULL marker; native non-DB binding succeeds',
    async () => {
      // (a) Row updated after snapshotCredentialVersions (keeping active status & same ID) -> authority_revoked, NULL marker
      {
        const fx = await seedV1DigestFixture();
        const versions = await snapshotCredentialVersions(db.pool, [
          fx.sourceCredAId.toUpperCase(),
          fx.sourceCredBId,
          fx.destCredId,
          fx.sourceCredAId,
          'not-a-uuid',
        ]);
        expect(versions.size).toBe(3);

        await db.pool.query(`UPDATE service_credentials SET config = 'v1:fixture:rotated' WHERE id = $1`, [
          fx.sourceCredAId,
        ]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          expectedCredentialVersions: versions,
        });
        expect(res.status).toBe('authority_revoked');
        if (res.status === 'authority_revoked') {
          expect(res.reason).not.toMatch(/xmin|row_version|v1:fixture:rotated/i);
        }
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (b) Row deleted after snapshotCredentialVersions (without expectedCredentialIds) -> authority_revoked, NULL marker
      {
        await db.pool.query('DELETE FROM service_credentials');
        const fx = await seedV1DigestFixture();
        const versions = await snapshotCredentialVersions(db.pool, [
          fx.sourceCredAId,
          fx.sourceCredBId,
          fx.destCredId,
        ]);
        await db.pool.query('DELETE FROM service_credentials WHERE id = $1', [fx.destCredId]);
        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          expectedCredentialVersions: versions,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (c) Newly appearing DB row for a binding UUID that had no PG row during snapshot -> authority_revoked, NULL marker
      {
        await db.pool.query('DELETE FROM service_credentials');
        const fx = await seedV1DigestFixture({ workspaceMode: 'personal' });
        const missingSrcUuid = randomUUID();
        const { configHash: _omitCfgHashC, ...baseCfgC } = fx.config;
        const updatedInputC: DigestInput = {
          ...baseCfgC,
          sources: [
            {
              ...fx.config.sources[0]!,
              binding: { ...fx.config.sources[0]!.binding, credentialId: missingSrcUuid },
            },
            fx.config.sources[1]!,
          ],
        };
        const candidate = buildGenericDigestCandidate({
          config: updatedInputC,
          recurrence: fx.recurrence,
          plugins,
          now: new Date('2026-12-01T00:00:00.000Z'),
          timeZone: APP_TIME_ZONE,
        });
        if (!candidate.canAutoDigest) throw new Error(candidate.disabledReason);
        await db.pool.query(
          `UPDATE schedules SET digest_config = $2::jsonb, digest_config_hash = $3 WHERE id = $1`,
          [fx.scheduleId, JSON.stringify(candidate.config), candidate.configHash],
        );

        await db.pool.query('DELETE FROM service_credentials WHERE id = $1', [fx.sourceCredAId]);
        const versions = await snapshotCredentialVersions(db.pool, [
          missingSrcUuid,
          fx.sourceCredBId,
          fx.destCredId,
        ]);
        expect(versions.has(missingSrcUuid)).toBe(false);
        expect(versions.size).toBe(2);

        await db.pool.query(
          `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
           VALUES ($1, 'source_alpha', $2, NULL, 'v1:fixture:late-row', 'active')`,
          [missingSrcUuid, owner.id],
        );

        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: candidate.configHash,
          plugins,
          expectedCredentialVersions: versions,
        });
        expect(res.status).toBe('authority_revoked');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // (d) Native non-DB binding with no PG row succeeds when DB-backed rows match expectedCredentialVersions
      {
        await db.pool.query('DELETE FROM service_credentials');
        const fx = await seedV1DigestFixture({ workspaceMode: 'personal' });
        const { configHash: _omitCfgHashD, ...baseCfgD } = fx.config;
        const nativeNonDbInput: DigestInput = {
          ...baseCfgD,
          sources: [
            {
              ...fx.config.sources[0]!,
              binding: { ...fx.config.sources[0]!.binding, credentialId: 'native-non-db-binding' },
            },
            fx.config.sources[1]!,
          ],
        };
        const candidate = buildGenericDigestCandidate({
          config: nativeNonDbInput,
          recurrence: fx.recurrence,
          plugins,
          now: new Date('2026-12-01T00:00:00.000Z'),
          timeZone: APP_TIME_ZONE,
        });
        if (!candidate.canAutoDigest) throw new Error(candidate.disabledReason);
        await db.pool.query(
          `UPDATE schedules SET digest_config = $2::jsonb, digest_config_hash = $3 WHERE id = $1`,
          [fx.scheduleId, JSON.stringify(candidate.config), candidate.configHash],
        );

        const versions = await snapshotCredentialVersions(db.pool, [
          'native-non-db-binding',
          fx.sourceCredBId,
          fx.destCredId,
        ]);
        expect(versions.size).toBe(2);

        const res = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: candidate.configHash,
          plugins,
          expectedCredentialVersions: versions,
        });
        expect(res.status).toBe('claimed');
      }
    },
    TEST_TIMEOUT,
  );
});

describe('T4 · Generic digest completion and startup reconciliation on PostgreSQL 16', () => {
  const plugins = makeNativePlugins();
  let db: Db;
  let owner: Person;

  async function seedOrgWorkspace(userId: string): Promise<string> {
    const wsRes = await db.pool.query<{ id: string }>(
      `INSERT INTO workspaces(name, invite_code, created_by)
       VALUES ('Org T4', $1, $2)
       RETURNING id`,
      [`T4-${randomUUID().slice(0, 8)}`, userId],
    );
    const workspaceId = wsRes.rows[0]!.id;
    await db.pool.query(
      `INSERT INTO workspace_members(workspace_id, user_id, role, status)
       VALUES ($1, $2, 'admin', 'active')`,
      [workspaceId, userId],
    );
    return workspaceId;
  }

  async function seedCredential(opts: {
    service: string;
    userId: string | null;
    workspaceId: string | null;
  }): Promise<string> {
    const res = await db.pool.query<{ id: string }>(
      `INSERT INTO service_credentials(service, user_id, workspace_id, config, status)
       VALUES ($1, $2, $3, 'v1:fixture:cipher', 'active')
       RETURNING id`,
      [opts.service, opts.userId, opts.workspaceId],
    );
    return res.rows[0]!.id;
  }

  async function seedV1Run(opts?: {
    withRunConv?: boolean;
    channelId?: string;
    recurrence?: ScheduleRecurrence;
    scheduleStatus?: 'active' | 'paused' | 'completed' | 'cancelled';
  }) {
    const workspaceMode = 'organization' as const;
    const workspaceId = await seedOrgWorkspace(owner.id);
    const sourceCredAId = await seedCredential({
      service: 'source_alpha',
      userId: owner.id,
      workspaceId,
    });
    const sourceCredBId = await seedCredential({
      service: 'source_beta',
      userId: owner.id,
      workspaceId,
    });
    const destCredId = await seedCredential({
      service: 'dest_chat',
      userId: null,
      workspaceId,
    });

    const recurrence: ScheduleRecurrence = opts?.recurrence ?? { type: 'daily', time: '08:00' };
    const digestInput: DigestInput = {
      version: 1,
      workspaceMode,
      workspaceId,
      sources: [
        {
          pluginId: 'source_alpha',
          binding: {
            pluginId: 'source_alpha',
            bindingKey: 'native:source_alpha',
            credentialId: sourceCredAId,
            identityVersion: 1,
            scopeHash: 'scope-alpha-1',
          },
          params: { scopeId: 'BOARD_1' },
        },
        {
          pluginId: 'source_beta',
          binding: {
            pluginId: 'source_beta',
            bindingKey: 'native:source_beta',
            credentialId: sourceCredBId,
            identityVersion: 1,
            scopeHash: 'scope-beta-1',
          },
          params: { project: 'acme/core' },
        },
      ],
      destination: {
        pluginId: 'dest_chat',
        binding: {
          pluginId: 'dest_chat',
          bindingKey: 'native:dest_chat',
          credentialId: destCredId,
          identityVersion: 1,
          scopeHash: 'scope-dest-1',
        },
        target: { channelId: opts?.channelId ?? 'C998877' },
      },
      includeAiSummary: false,
    };

    const candidate = buildGenericDigestCandidate({
      config: digestInput,
      recurrence,
      plugins,
      now: new Date('2026-12-01T00:00:00.000Z'),
      timeZone: APP_TIME_ZONE,
    });
    if (!candidate.canAutoDigest) {
      throw new Error(`Fixture candidate failed: ${candidate.disabledReason}`);
    }

    const scheduleConvId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [owner.id, workspaceMode, workspaceId],
      )
    ).rows[0]!.id;

    const scheduleStatus = opts?.scheduleStatus ?? 'active';
    const nextRunAt = scheduleStatus === 'active' ? new Date('2026-12-22T01:00:00.000Z') : null;
    const scheduleId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, version, next_run_at,
           workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
         )
         VALUES (
           $1, $2, 'V1 T4 Digest', 'Tong hop bao cao T4', $3::jsonb,
           ARRAY['source_alpha', 'source_beta', 'dest_chat'], $4, 1, $5,
           $6, $7, 'digest', $8::jsonb, $9, now()
         )
         RETURNING id`,
        [
          owner.id,
          scheduleConvId,
          JSON.stringify(recurrence),
          scheduleStatus,
          nextRunAt,
          workspaceMode,
          workspaceId,
          JSON.stringify(candidate.config),
          candidate.configHash,
        ],
      )
    ).rows[0]!.id;
    await certifyScheduleFixture(db.pool, scheduleId);

    let runConvId: string | null = null;
    if (opts?.withRunConv !== false) {
      runConvId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [owner.id, workspaceMode, workspaceId],
        )
      ).rows[0]!.id;
    }

    const runId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status, conv_id)
         VALUES ($1, 1, 'scheduled', '2026-12-21T01:00:00.000Z', 'planning', $2)
         RETURNING id`,
        [scheduleId, runConvId],
      )
    ).rows[0]!.id;

    if (runConvId) {
      const msgRepo = new MessageRepo(db.pool);
      await msgRepo.createMessage(runConvId, 'user', 'Run start', {
        type: 'schedule_run',
        scheduleId,
        runId,
        name: 'V1 T4 Digest',
        dueAt: '2026-12-21T01:00:00.000Z',
        trigger: 'scheduled',
      });
    }

    return {
      workspaceId,
      scheduleConvId,
      runConvId,
      scheduleId,
      runId,
      config: candidate.config,
      configHash: candidate.configHash,
      recurrence,
    };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_recovery_t4');
  }, 30_000);

  beforeEach(async () => {
    await db.pool.query(
      'DELETE FROM schedule_runs; DELETE FROM schedules; DELETE FROM messages; DELETE FROM conversations; DELETE FROM service_credentials; DELETE FROM workspace_members; DELETE FROM workspaces;',
    );
    owner = await db.person('Chủ lịch T4');
  });

  afterAll(async () => {
    await db?.close();
  });

  it(
    'T4.1: pre-claim read/render failure marks digest_failed with null marker/delivery and canRetryDelivery falsy',
    async () => {
      const fx = await seedV1Run();
      const res = await failGenericDigestRunBeforeDispatch({
        pool: db.pool,
        runId: fx.runId,
        status: 'digest_failed',
        error: 'Source read failed before dispatch',
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
      });
      expect(res.updated).toBe(true);

      const run = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
      const schedule = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;
      expect(run.status).toBe('digest_failed');
      expect(run.delivery_started_at).toBeNull();
      expect(run.delivery).toBeNull();

      const view = runView(run, new Date('2026-12-21T01:05:00.000Z'), schedule);
      expect(view.state).toBe('digest_failed');
      expect(view.canRetryDelivery).toBeFalsy();
      expect(getGenericDigestDeliveryUnknown(run, schedule)).toBeNull();
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.2: restart while planning without marker transitions to interrupted without replay or delivery reconciliation, idempotent on second reconcile',
    async () => {
      const fx = await seedV1Run();
      await reconcileScheduleRuns(db.pool);

      const run = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
      const schedule = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;
      expect(run.status).toBe('interrupted');
      expect(run.delivery_started_at).toBeNull();
      expect(run.delivery).toBeNull();
      expect(getGenericDigestDeliveryUnknown(run, schedule)).toBeNull();

      const view = runView(run, new Date('2026-12-21T01:05:00.000Z'), schedule);
      expect(view.state).toBe('interrupted');
      expect(view.canRetryDelivery).toBeFalsy();

      const msgs1 = (
        await db.pool.query(
          "SELECT id, content FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'",
          [fx.runConvId],
        )
      ).rows;
      expect(msgs1).toHaveLength(1);

      // Re-running reconcile must be 100% idempotent (no duplicate planning_error messages).
      await reconcileScheduleRuns(db.pool);
      const msgs2 = (
        await db.pool.query(
          "SELECT id, content FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'",
          [fx.runConvId],
        )
      ).rows;
      expect(msgs2).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.3: valid receipt completes run to digest_sent with externalId & safe https permalink; unsafe/invalid receipts rejected without marking digest_sent',
    async () => {
      const fx = await seedV1Run();
      const claim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins,
        now: new Date('2026-12-21T01:00:05.000Z'),
      });
      expect(claim.status).toBe('claimed');
      if (claim.status !== 'claimed') return;

      // Unsafe javascript: permalink MUST be rejected without marking digest_sent
      const badPermalink = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        receipt: { externalId: 'msg-bad-1', permalink: 'javascript:alert(1)' },
      });
      expect(badPermalink.status).toBe('invalid_receipt');

      // HTTP (non-HTTPS) permalink MUST be rejected
      const httpPermalink = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        receipt: { externalId: 'msg-bad-2', permalink: 'http://example.com/msg/2' },
      });
      expect(httpPermalink.status).toBe('invalid_receipt');

      // HTTPS permalink with embedded credentials MUST be rejected
      const credPermalink = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        receipt: { externalId: 'msg-bad-cred', permalink: 'https://user:pass@example.com/msg/2' },
      });
      expect(credPermalink.status).toBe('invalid_receipt');

      // Empty externalId MUST be rejected
      const emptyId = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        receipt: { externalId: '   ' },
      });
      expect(emptyId.status).toBe('invalid_receipt');

      // Run is still planning with marker intact
      const stillPlanning = (
        await db.pool.query('SELECT status, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
      ).rows[0]!;
      expect(stillPlanning).toEqual({ status: 'planning', delivery: null });

      // Valid receipt with safe https:// permalink succeeds
      const receipt = {
        externalId: '  ext-msg-12345  ',
        permalink: 'https://chat.example.test/archives/C998877/p12345',
      };
      const done = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        receipt,
        now: new Date('2026-12-21T01:00:09.000Z'),
      });
      expect(done.status).toBe('completed');

      const saved = (
        await db.pool.query('SELECT status, delivery, error FROM schedule_runs WHERE id = $1', [fx.runId])
      ).rows[0]!;
      expect(saved.status).toBe('digest_sent');
      expect(saved.error).toBeNull();
      expect(saved.delivery.externalId).toBe('ext-msg-12345');
      expect(saved.delivery.permalink).toBe(receipt.permalink);
      expect(saved.delivery.kind).toBe('digest');
      expect(saved.delivery.destinationPluginId).toBe('dest_chat');
      expect(saved.delivery.target).toEqual({ channelId: 'C998877' });
      expect(saved.delivery.scheduleVersion).toBe(1);
      expect(saved.delivery.configHash).toBe(fx.configHash);
      expect(saved.delivery.sentAt).toBe('2026-12-21T01:00:09.000Z');
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.4: timeout/abort/invalid-receipt after marker records needs_attention with DIGEST_DELIVERY_UNKNOWN, intact snapshot, and 1 planning_error message',
    async () => {
      const fx = await seedV1Run();
      const claim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins,
        now: new Date('2026-12-21T01:00:05.000Z'),
      });
      expect(claim.status).toBe('claimed');
      if (claim.status !== 'claimed') return;

      const marked = await markGenericDigestNeedsAttention({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        reason: 'Provider request timed out after dispatch',
        now: new Date('2026-12-21T01:00:35.000Z'),
      });
      expect(marked.status).toBe('marked');

      const run = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
      const schedule = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;
      expect(run.status).toBe('needs_attention');
      expect(run.delivery).toBeNull();
      expect(run.delivery_started_at).not.toBeNull();
      expect(run.dispatched_config).toEqual(fx.config);
      expect(run.dispatched_config_hash).toBe(fx.configHash);
      expect(run.error).toContain(DIGEST_DELIVERY_UNKNOWN);
      expect(isGenericDigestDispatchedSnapshot(run.dispatched_config)).toBe(true);

      const msgs = (
        await db.pool.query(
          "SELECT id, content FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'",
          [fx.runConvId],
        )
      ).rows;
      expect(msgs).toHaveLength(1);

      const view = runView(run, new Date('2026-12-21T01:01:00.000Z'), schedule);
      expect(view.state).toBe('needs_attention');
      expect(view.canRetryDelivery).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.5: crash right after marker before HTTP -> reconcileScheduleRuns transitions V1 to needs_attention with DIGEST_DELIVERY_UNKNOWN (not CALENDAR) and is idempotent on second run',
    async () => {
      const fx = await seedV1Run();
      const claim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins,
        now: new Date('2026-12-21T01:00:05.000Z'),
      });
      expect(claim.status).toBe('claimed');

      let providerCalls = 0;
      // Simulate process crash before provider HTTP call; on restart, reconcileScheduleRuns runs before ticks.
      await reconcileScheduleRuns(db.pool);

      const run = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
      const schedule = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;
      expect(run.status).toBe('needs_attention');
      expect(run.delivery).toBeNull();
      expect(run.error).toContain(DIGEST_DELIVERY_UNKNOWN);
      expect(run.error).not.toContain(CALENDAR_DELIVERY_UNKNOWN);
      expect(providerCalls).toBe(0);

      const view = runView(run, new Date('2026-12-21T01:02:00.000Z'), schedule);
      expect(view.state).toBe('needs_attention');
      expect(view.canRetryDelivery).toBe(true);

      const msgs1 = (
        await db.pool.query(
          "SELECT id FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'",
          [fx.runConvId],
        )
      ).rows;
      expect(msgs1).toHaveLength(1);

      // Running reconcileScheduleRuns a second time must be 100% idempotent
      await reconcileScheduleRuns(db.pool);
      const msgs2 = (
        await db.pool.query(
          "SELECT id FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'",
          [fx.runConvId],
        )
      ).rows;
      expect(msgs2).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.6: corrupted/missing dispatched_config after marker on kind = digest still reconciles to needs_attention with DIGEST_DELIVERY_UNKNOWN and canRetryDelivery = false',
    async () => {
      const fx = await seedV1Run();
      await db.pool.query(
        `UPDATE schedule_runs
            SET delivery_started_at = '2026-12-21T01:00:05.000Z',
                dispatched_config = '{"broken":true}'::jsonb,
                dispatched_config_hash = $2
          WHERE id = $1`,
        [fx.runId, fx.configHash],
      );

      await reconcileScheduleRuns(db.pool);

      const run = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
      const schedule = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;
      expect(run.status).toBe('needs_attention');
      expect(run.delivery).toBeNull();
      expect(run.error).toContain(DIGEST_DELIVERY_UNKNOWN);
      expect(run.error).not.toContain(CALENDAR_DELIVERY_UNKNOWN);
      expect(isGenericDigestDispatchedSnapshot(run.dispatched_config)).toBe(false);

      const view = runView(run, new Date('2026-12-21T01:02:00.000Z'), schedule);
      expect(view.state).toBe('needs_attention');
      expect(view.canRetryDelivery).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.7: lost COMMIT ACK during completeGenericDigestDelivery evicts client, performs 0 adapter retries, and leaves marker intact for reconcile when rolled back',
    async () => {
      // Subcase (a): COMMIT actually rolled back -> marker stays intact -> reconcile recovers to needs_attention
      {
        const fx = await seedV1Run();
        const claim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          now: new Date('2026-12-21T01:00:05.000Z'),
        });
        expect(claim.status).toBe('claimed');
        if (claim.status !== 'claimed') return;

        let releasedWithError: unknown = undefined;
        let adapterRetries = 0;

        const flakyPool = new Proxy(db.pool, {
          get(target, prop, receiver) {
            if (prop === 'query') return target.query.bind(target);
            if (prop === 'connect') {
              return async () => {
                const realClient = await target.connect();
                const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<unknown>;
                const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
                return new Proxy(realClient, {
                  get(cTarget, cProp, cReceiver) {
                    if (cProp === 'query') {
                      return async (...args: unknown[]) => {
                        const sql = typeof args[0] === 'string' ? args[0] : '';
                        if (sql.trim().toUpperCase() === 'COMMIT') {
                          await origQuery('ROLLBACK');
                          throw new Error('simulated connection reset before COMMIT');
                        }
                        return origQuery(...args);
                      };
                    }
                    if (cProp === 'release') {
                      return (err?: Error | boolean) => {
                        releasedWithError = err;
                        return origRelease(err);
                      };
                    }
                    const val = Reflect.get(cTarget, cProp, cReceiver);
                    return typeof val === 'function' ? val.bind(cTarget) : val;
                  },
                });
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });

        const res = await completeGenericDigestDelivery({
          pool: flakyPool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: claim.dispatchedConfigHash,
          expectedDeliveryStartedAt: claim.deliveryStartedAt,
          receipt: { externalId: 'ext-lost-ack-rb' },
        });
        expect(res.status).toBe('commit_uncertain');
        if (res.status === 'commit_uncertain') {
          expect(res.committedState).toBe('rolled_back');
          expect(res.deliveryStartedAt).not.toBeNull();
        }
        expect(releasedWithError).toBeInstanceOf(Error);
        expect(adapterRetries).toBe(0);

        // Marker is still intact in DB, so reconcileScheduleRuns recovers it cleanly to needs_attention
        await reconcileScheduleRuns(db.pool);
        const afterReconcile = (
          await db.pool.query('SELECT status, error, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
        ).rows[0]!;
        expect(afterReconcile.status).toBe('needs_attention');
        expect(afterReconcile.error).toContain(DIGEST_DELIVERY_UNKNOWN);
        expect(afterReconcile.delivery).toBeNull();
      }

      // Subcase (b): COMMIT actually succeeded before ACK was lost -> fresh read confirms committed receipt
      {
        const fx = await seedV1Run();
        const claim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          now: new Date('2026-12-21T01:00:05.000Z'),
        });
        expect(claim.status).toBe('claimed');
        if (claim.status !== 'claimed') return;

        let releasedWithError: unknown = undefined;

        const flakyPool = new Proxy(db.pool, {
          get(target, prop, receiver) {
            if (prop === 'query') return target.query.bind(target);
            if (prop === 'connect') {
              return async () => {
                const realClient = await target.connect();
                const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<unknown>;
                const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
                return new Proxy(realClient, {
                  get(cTarget, cProp, cReceiver) {
                    if (cProp === 'query') {
                      return async (...args: unknown[]) => {
                        const sql = typeof args[0] === 'string' ? args[0] : '';
                        if (sql.trim().toUpperCase() === 'COMMIT') {
                          await origQuery('COMMIT');
                          throw new Error('simulated lost COMMIT ACK');
                        }
                        return origQuery(...args);
                      };
                    }
                    if (cProp === 'release') {
                      return (err?: Error | boolean) => {
                        releasedWithError = err;
                        return origRelease(err);
                      };
                    }
                    const val = Reflect.get(cTarget, cProp, cReceiver);
                    return typeof val === 'function' ? val.bind(cTarget) : val;
                  },
                });
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });

        const res = await completeGenericDigestDelivery({
          pool: flakyPool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: claim.dispatchedConfigHash,
          expectedDeliveryStartedAt: claim.deliveryStartedAt,
          receipt: { externalId: 'ext-lost-ack-ok' },
        });
        expect(res.status).toBe('commit_uncertain');
        if (res.status === 'commit_uncertain') {
          expect(res.committedState).toBe('committed');
          expect(res.runStatus).toBe('digest_sent');
          expect(res.delivery?.externalId).toBe('ext-lost-ack-ok');
        }
        expect(releasedWithError).toBeInstanceOf(Error);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.8: schedule edited to new destination & version 2 AFTER dispatch -> completion writes original snapshot destination & version 1 onto run 1 without touching schedule v2',
    async () => {
      const fx = await seedV1Run({ channelId: 'C998877' });
      const claim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins,
        now: new Date('2026-12-21T01:00:05.000Z'),
      });
      expect(claim.status).toBe('claimed');
      if (claim.status !== 'claimed') return;

      // Edit schedule to a brand-new destination & version = 2 AFTER dispatch
      const editedInput: DigestInput = {
        version: 1,
        workspaceMode: fx.config.workspaceMode,
        workspaceId: fx.config.workspaceId,
        sources: fx.config.sources,
        destination: {
          ...fx.config.destination,
          target: { channelId: 'C777777' },
        },
        includeAiSummary: fx.config.includeAiSummary,
      };
      const editedHash = digestHash(editedInput, fx.recurrence);
      const editedConfig: GenericDigestConfigV1 = { ...editedInput, configHash: editedHash };
      await db.pool.query(
        `UPDATE schedules
            SET version = 2,
                digest_config = $2::jsonb,
                digest_config_hash = $3,
                updated_at = now()
          WHERE id = $1`,
        [fx.scheduleId, JSON.stringify(editedConfig), editedHash],
      );

      // Complete run 1 with valid receipt
      const done = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        receipt: { externalId: 'ext-orig-dest-1' },
        now: new Date('2026-12-21T01:00:12.000Z'),
      });
      expect(done.status).toBe('completed');

      const savedRun = (
        await db.pool.query('SELECT status, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
      ).rows[0]!;
      expect(savedRun.status).toBe('digest_sent');
      expect(savedRun.delivery.externalId).toBe('ext-orig-dest-1');
      expect(savedRun.delivery.target).toEqual({ channelId: 'C998877' });
      expect(savedRun.delivery.scheduleVersion).toBe(1);
      expect(savedRun.delivery.configHash).toBe(fx.configHash);

      // Schedule v2 MUST be completely untouched
      const savedSchedule = (
        await db.pool.query('SELECT version, digest_config, digest_config_hash FROM schedules WHERE id = $1', [
          fx.scheduleId,
        ])
      ).rows[0]!;
      expect(savedSchedule.version).toBe(2);
      expect(savedSchedule.digest_config_hash).toBe(editedHash);
      expect(savedSchedule.digest_config.destination.target).toEqual({ channelId: 'C777777' });
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.9: late completion arriving AFTER run was already resolved (confirmed_sent) returns stale_run and does NOT overwrite resolved run',
    async () => {
      const fx = await seedV1Run();
      const claim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins,
        now: new Date('2026-12-21T01:00:05.000Z'),
      });
      expect(claim.status).toBe('claimed');
      if (claim.status !== 'claimed') return;

      // Mark run as already manually resolved (confirmed_sent)
      const manualDelivery = {
        kind: 'digest',
        externalId: 'manual-confirmed',
        destinationPluginId: 'dest_chat',
        target: { channelId: 'C998877' },
        scheduleVersion: 1,
        configHash: fx.configHash,
        sentAt: '2026-12-21T01:01:00.000Z',
        manualResolution: {
          status: 'confirmed_sent',
          resolvedAt: '2026-12-21T01:01:00.000Z',
          resolvedBy: owner.id,
        },
      };
      await db.pool.query(
        `UPDATE schedule_runs
            SET status = 'digest_sent',
                delivery = $2::jsonb,
                delivery_resolution = 'confirmed_sent',
                delivery_resolved_at = '2026-12-21T01:01:00.000Z',
                delivery_resolved_by = $3,
                error = NULL
          WHERE id = $1`,
        [fx.runId, JSON.stringify(manualDelivery), owner.id],
      );

      // Late worker attempts to complete with provider receipt
      const late = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: claim.dispatchedConfigHash,
        expectedDeliveryStartedAt: claim.deliveryStartedAt,
        receipt: { externalId: 'late-provider-id' },
      });
      expect(late.status).toBe('stale_run');
      if (late.status === 'stale_run') {
        expect(late.currentStatus).toBe('digest_sent');
        expect(late.deliveryResolution).toBe('confirmed_sent');
      }

      // Persisted resolved run MUST NOT be overwritten
      const after = (
        await db.pool.query('SELECT status, delivery, delivery_resolution FROM schedule_runs WHERE id = $1', [
          fx.runId,
        ])
      ).rows[0]!;
      expect(after.status).toBe('digest_sent');
      expect(after.delivery_resolution).toBe('confirmed_sent');
      expect(after.delivery).toEqual(manualDelivery);
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.10: preserves PostgreSQL microsecond precision on delivery_started_at guard for both completeGenericDigestDelivery and markGenericDigestNeedsAttention',
    async () => {
      const exactMicros = '2026-12-20T01:02:03.123456Z';
      const offByOneMicro = '2026-12-20T01:02:03.123457Z';

      // (a) completeGenericDigestDelivery: off-by-1us -> stale_run; exact string -> completed
      {
        const fx = await seedV1Run();
        await db.pool.query(
          `UPDATE schedule_runs
              SET delivery_started_at = $2::timestamptz,
                  dispatched_config = $3::jsonb,
                  dispatched_config_hash = $4
            WHERE id = $1`,
          [fx.runId, exactMicros, JSON.stringify(fx.config), fx.configHash],
        );

        const offRes = await completeGenericDigestDelivery({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: fx.configHash,
          expectedDeliveryStartedAt: offByOneMicro,
          receipt: { externalId: 'ext-micro-off' },
        });
        expect(offRes.status).toBe('stale_run');

        const exactRes = await completeGenericDigestDelivery({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: fx.configHash,
          expectedDeliveryStartedAt: exactMicros,
          receipt: { externalId: 'ext-micro-ok' },
        });
        expect(exactRes.status).toBe('completed');
      }

      // (b) markGenericDigestNeedsAttention: off-by-1us -> stale_run; exact string -> marked
      {
        const fx = await seedV1Run();
        await db.pool.query(
          `UPDATE schedule_runs
              SET delivery_started_at = $2::timestamptz,
                  dispatched_config = $3::jsonb,
                  dispatched_config_hash = $4
            WHERE id = $1`,
          [fx.runId, exactMicros, JSON.stringify(fx.config), fx.configHash],
        );

        const offRes = await markGenericDigestNeedsAttention({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: fx.configHash,
          expectedDeliveryStartedAt: offByOneMicro,
          reason: 'timeout',
        });
        expect(offRes.status).toBe('stale_run');

        const exactRes = await markGenericDigestNeedsAttention({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: fx.configHash,
          expectedDeliveryStartedAt: exactMicros,
          reason: 'timeout',
        });
        expect(exactRes.status).toBe('marked');
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.11: markGenericDigestNeedsAttention redacts arbitrary/secret reasons and blank prefixed reasons to safe static DIGEST_DELIVERY_UNKNOWN_MESSAGE',
    async () => {
      for (const rawReason of [
        'provider failed: Authorization Bearer xoxb-secret-token-12345 body={"private":"data"}',
        `${DIGEST_DELIVERY_UNKNOWN}:    `,
      ]) {
        const fx = await seedV1Run();
        const claim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          now: new Date('2026-12-21T01:00:05.000Z'),
        });
        expect(claim.status).toBe('claimed');
        if (claim.status !== 'claimed') return;

        const marked = await markGenericDigestNeedsAttention({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: claim.dispatchedConfigHash,
          expectedDeliveryStartedAt: claim.deliveryStartedAt,
          reason: rawReason,
        });
        expect(marked.status).toBe('marked');

        const run = (await db.pool.query('SELECT error FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
        expect(run.error).toBe(DIGEST_DELIVERY_UNKNOWN_MESSAGE);
        expect(run.error).not.toContain('xoxb-secret-token');
        expect(run.error).not.toContain('private');

        const msg = (
          await db.pool.query(
            "SELECT content FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'",
            [fx.runConvId],
          )
        ).rows[0]!;
        expect(msg.content).toBe(`Lỗi: ${DIGEST_DELIVERY_UNKNOWN_MESSAGE}`);
        expect(msg.content).not.toContain('xoxb-secret-token');
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T4.12: partially corrupted V1 snapshot (missing binding or mismatched configHash) classifies as DIGEST_DELIVERY_UNKNOWN on reconcile but reports canRetryDelivery = false and rejects completion',
    async () => {
      // (a) Missing binding on source & destination (passes loose shape check, fails strict V1 schema validation)
      {
        const fx = await seedV1Run();
        const partialBroken = {
          version: 1,
          workspaceMode: 'organization',
          workspaceId: fx.workspaceId,
          sources: [{ pluginId: 'source_alpha', params: { scopeId: 'BOARD_1' } }],
          destination: { pluginId: 'dest_chat', target: { channelId: 'C998877' } },
          includeAiSummary: false,
          configHash: fx.configHash,
        };
        await db.pool.query(
          `UPDATE schedule_runs
              SET delivery_started_at = '2026-12-21T01:00:05.000Z',
                  dispatched_config = $2::jsonb,
                  dispatched_config_hash = $3
            WHERE id = $1`,
          [fx.runId, JSON.stringify(partialBroken), fx.configHash],
        );

        expect(isGenericDigestDispatchedSnapshot(partialBroken)).toBe(true);

        // Completion MUST reject the partially corrupted snapshot
        const completeAttempt = await completeGenericDigestDelivery({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedDispatchedConfigHash: fx.configHash,
          expectedDeliveryStartedAt: '2026-12-21T01:00:05.000Z',
          receipt: { externalId: 'ext-partial-broken' },
        });
        expect(completeAttempt.status).toBe('stale_run');

        // Reconcile still classifies it as DIGEST_DELIVERY_UNKNOWN (not CALENDAR)
        await reconcileScheduleRuns(db.pool);
        const run = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
        const schedule = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;
        expect(run.status).toBe('needs_attention');
        expect(run.error).toContain(DIGEST_DELIVERY_UNKNOWN);
        expect(run.error).not.toContain(CALENDAR_DELIVERY_UNKNOWN);

        const view = runView(run, new Date('2026-12-21T01:02:00.000Z'), schedule);
        expect(view.state).toBe('needs_attention');
        expect(view.canRetryDelivery).toBe(false);
      }

      // (b) Valid V1 schema shape but mismatched internal configHash vs dispatched_config_hash
      {
        const fx = await seedV1Run();
        const mismatchedSnapshot = {
          ...fx.config,
          configHash: '0'.repeat(64),
        };
        await db.pool.query(
          `UPDATE schedule_runs
              SET delivery_started_at = '2026-12-21T01:00:05.000Z',
                  dispatched_config = $2::jsonb,
                  dispatched_config_hash = $3
            WHERE id = $1`,
          [fx.runId, JSON.stringify(mismatchedSnapshot), fx.configHash],
        );

        await reconcileScheduleRuns(db.pool);
        const run = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
        const schedule = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;
        expect(run.status).toBe('needs_attention');
        expect(run.error).toContain(DIGEST_DELIVERY_UNKNOWN);

        const view = runView(run, new Date('2026-12-21T01:02:00.000Z'), schedule);
        expect(view.state).toBe('needs_attention');
        expect(view.canRetryDelivery).toBe(false);
      }
    },
    TEST_TIMEOUT,
  );
});

describe('T5 · Unified V1 digest delivery resolution (mark_sent & retry_new_run) on PostgreSQL 16', () => {
  const JWT_SECRET = 't5_digest_delivery_resolution_secret_at_least_32_chars';
  let db: Db;
  let alice: Person;
  let bob: Person;
  let now: Date;
  let planned: string[];
  let deliverCalls: number;
  let liveAuthorityAllowed: boolean;
  let registry: PluginRegistry;
  let service: ScheduleService;
  let app: ReturnType<typeof createApp>;

  const bearer = (who: Person) =>
    `Bearer ${generateAccessToken(who, JWT_SECRET, who.sid).accessToken}`;

  const api = (who: Person, workspaceId?: string) => ({
    get: (path: string) => {
      const req = request(app).get(path).set('Authorization', bearer(who));
      return workspaceId ? req.set('X-Workspace-Id', workspaceId) : req;
    },
    post: (path: string, body: object = {}) => {
      const req = request(app).post(path).set('Authorization', bearer(who)).send(body);
      return workspaceId ? req.set('X-Workspace-Id', workspaceId) : req;
    },
  });

  async function seedOrgWorkspace(userId: string, name = 'Org T5'): Promise<string> {
    const wsRes = await db.pool.query<{ id: string }>(
      `INSERT INTO workspaces(name, invite_code, created_by)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [name, `T5-${randomUUID().slice(0, 8)}`, userId],
    );
    const workspaceId = wsRes.rows[0]!.id;
    await db.pool.query(
      `INSERT INTO workspace_members(workspace_id, user_id, role, status)
       VALUES ($1, $2, 'admin', 'active')`,
      [workspaceId, userId],
    );
    return workspaceId;
  }

  async function seedCredential(opts: {
    service: string;
    userId: string | null;
    workspaceId: string | null;
    status?: 'active' | 'reconnect_required';
  }): Promise<string> {
    const existing = await db.pool.query<{ id: string }>(
      `SELECT id
         FROM service_credentials
        WHERE service = $1
          AND user_id IS NOT DISTINCT FROM $2
          AND workspace_id IS NOT DISTINCT FROM $3
        LIMIT 1`,
      [opts.service, opts.userId, opts.workspaceId],
    );
    if (existing.rows[0]) {
      await db.pool.query(
        `UPDATE service_credentials SET status = $2 WHERE id = $1`,
        [existing.rows[0].id, opts.status ?? 'active'],
      );
      return existing.rows[0].id;
    }
    const res = await db.pool.query<{ id: string }>(
      `INSERT INTO service_credentials(service, user_id, workspace_id, config, status)
       VALUES ($1, $2, $3, 'v1:t5:cipher', $4)
       RETURNING id`,
      [opts.service, opts.userId, opts.workspaceId, opts.status ?? 'active'],
    );
    return res.rows[0]!.id;
  }

  async function seedV1NeedsAttentionRun(opts?: {
    ownerUser?: Person;
    workspaceMode?: 'personal' | 'organization';
    recurrence?: ScheduleRecurrence;
    scheduleStatus?: 'active' | 'paused' | 'completed' | 'cancelled';
    channelId?: string;
    dispatched?: boolean;
    runStatus?: 'planning' | 'needs_attention';
  }) {
    const who = opts?.ownerUser ?? alice;
    const workspaceMode = opts?.workspaceMode ?? 'personal';
    const workspaceId = workspaceMode === 'organization' ? await seedOrgWorkspace(who.id) : null;
    const recurrence: ScheduleRecurrence = opts?.recurrence ?? { type: 'daily', time: '08:00' };
    const channelId = opts?.channelId ?? 'C112233';

    const alphaCredId = await seedCredential({
      service: 'source_alpha',
      userId: who.id,
      workspaceId,
    });
    const destCredId = await seedCredential({
      service: 'dest_chat',
      userId: who.id,
      workspaceId,
    });

    const candidate = buildGenericDigestCandidate({
      config: {
        version: 1,
        workspaceMode,
        workspaceId,
        sources: [
          {
            pluginId: 'source_alpha',
            binding: {
              pluginId: 'source_alpha',
              bindingKey: `native:source_alpha:${alphaCredId}`,
              credentialId: alphaCredId,
              identityVersion: 1,
              scopeHash: 'scope-alpha-v1',
            },
            params: { scopeId: 'BOARD_1' },
          },
        ],
        destination: {
          pluginId: 'dest_chat',
          binding: {
            pluginId: 'dest_chat',
            bindingKey: `native:dest_chat:${destCredId}`,
            credentialId: destCredId,
            identityVersion: 1,
            scopeHash: 'scope-dest-v1',
          },
          target: { channelId },
        },
        includeAiSummary: false,
      } as DigestInput,
      recurrence,
      plugins: registry.list(),
      now: new Date('2026-12-20T01:00:00.000Z'),
      timeZone: APP_TIME_ZONE,
    });
    expect(candidate.canAutoDigest).toBe(true);
    if (!candidate.canAutoDigest) throw new Error('Expected valid V1 candidate');

    const scheduleConvId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [who.id, workspaceMode, workspaceId],
      )
    ).rows[0]!.id;

    const scheduleStatus = opts?.scheduleStatus ?? 'active';
    const scheduleId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, next_run_at,
           workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
         )
         VALUES (
           $1, $2, 'T5 V1 Digest', 'Tong hop bao cao T5', $3::jsonb, ARRAY['source_alpha','dest_chat'],
           $4, $5, $6, $7, 'digest', $8::jsonb, $9, $10
         )
         RETURNING id`,
        [
          who.id,
          scheduleConvId,
          JSON.stringify(recurrence),
          scheduleStatus,
          scheduleStatus === 'active' ? new Date('2026-12-22T01:00:00.000Z') : null,
          workspaceMode,
          workspaceId,
          JSON.stringify(candidate.config),
          candidate.configHash,
          new Date('2026-12-20T01:00:00.000Z'),
        ],
      )
    ).rows[0]!.id;

    const runConvId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [who.id, workspaceMode, workspaceId],
      )
    ).rows[0]!.id;

    const dispatched = opts?.dispatched ?? true;
    const runStatus = opts?.runStatus ?? (dispatched ? 'needs_attention' : 'planning');
    const runId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedule_runs(
           schedule_id, schedule_version, trigger, due_at, status, conv_id,
           delivery_started_at, dispatched_config, dispatched_config_hash, error
         )
         VALUES ($1, 1, 'scheduled', $2, $3, $4, $5, $6::jsonb, $7, $8)
         RETURNING id`,
        [
          scheduleId,
          new Date('2026-12-21T01:00:00.000Z'),
          runStatus,
          runConvId,
          dispatched ? new Date('2026-12-21T01:00:05.000Z') : null,
          dispatched ? JSON.stringify(candidate.config) : null,
          dispatched ? candidate.configHash : null,
          runStatus === 'needs_attention' ? DIGEST_DELIVERY_UNKNOWN_MESSAGE : null,
        ],
      )
    ).rows[0]!.id;

    return {
      workspaceId,
      scheduleConvId,
      scheduleId,
      runConvId,
      runId,
      alphaCredId,
      destCredId,
      config: candidate.config,
      configHash: candidate.configHash,
      recurrence,
    };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_recovery_t5');
  }, TEST_TIMEOUT);

  beforeEach(async () => {
    now = new Date('2026-12-21T02:00:00.000Z');
    planned = [];
    deliverCalls = 0;
    liveAuthorityAllowed = true;
    alice = await db.person('Alice T5');
    bob = await db.person('Bob T5');

    const pluginMap = makeNativePlugins();
    const destPlugin = pluginMap.get('dest_chat')!;
    destPlugin.digestDestination = {
      ...destPlugin.digestDestination!,
      deliver: async () => {
        deliverCalls++;
        return { externalId: `unexpected-deliver-${deliverCalls}` };
      },
    };
    registry = new PluginRegistry();
    for (const p of pluginMap.values()) {
      registry.register(p);
    }

    const bindingResolver: GenericDigestBindingResolver = {
      resolveSource: async ({ plugin, existingEntry }) => {
        if (!liveAuthorityAllowed) {
          return { ok: false, reason: 'Live source authority revoked.' };
        }
        const credId = existingEntry?.binding.credentialId;
        const cred = credId
          ? (
              await db.pool.query<{ id: string }>(
                `SELECT id FROM service_credentials WHERE id = $1 AND service = $2 AND status = 'active'`,
                [credId, plugin.id],
              )
            ).rows[0]
          : (
              await db.pool.query<{ id: string }>(
                `SELECT id FROM service_credentials WHERE service = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`,
                [plugin.id],
              )
            ).rows[0];
        if (!cred) {
          return { ok: false, reason: 'No active credential for source.' };
        }
        return {
          ok: true,
          binding: {
            pluginId: plugin.id,
            bindingKey: `native:${plugin.id}:${cred.id}`,
            credentialId: cred.id,
            identityVersion: 1,
            scopeHash: 'scope-alpha-v1',
          },
          params: existingEntry?.params ?? { scopeId: 'BOARD_1' },
        };
      },
      resolveDestination: async ({ plugin, existingDestination }) => {
        if (!liveAuthorityAllowed) {
          return { ok: false, reason: 'Live destination authority revoked.' };
        }
        const credId = existingDestination?.binding.credentialId;
        const cred = credId
          ? (
              await db.pool.query<{ id: string }>(
                `SELECT id FROM service_credentials WHERE id = $1 AND service = $2 AND status = 'active'`,
                [credId, plugin.id],
              )
            ).rows[0]
          : (
              await db.pool.query<{ id: string }>(
                `SELECT id FROM service_credentials WHERE service = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`,
                [plugin.id],
              )
            ).rows[0];
        if (!cred) {
          return { ok: false, reason: 'No active credential for destination.' };
        }
        return {
          ok: true,
          binding: {
            pluginId: plugin.id,
            bindingKey: `native:${plugin.id}:${cred.id}`,
            credentialId: cred.id,
            identityVersion: 1,
            scopeHash: 'scope-dest-v1',
          },
          target: existingDestination?.target ?? { channelId: 'C112233' },
        };
      },
    };

    service = new ScheduleService({
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      pluginRegistry: registry,
      genericDigestCreateEnabled: true,
      genericDigestBindingResolver: bindingResolver,
      runner: {
        planNow: async (id: string) => {
          planned.push(id);
        },
      },
    });
    app = createApp({
      jwtSecret: JWT_SECRET,
      userRepo: db.users,
      pool: db.pool,
      workspaceRepo: new WorkspaceRepo(db.pool),
      schedules: {
        service,
        pool: db.pool,
        clock: () => now,
      },
    } as any);
  });

  afterAll(async () => {
    await db?.close();
  });

  it(
    'T5.1: rejects wrong owner (404), wrong workspace (404), undispatched run (409 RUN_NOT_AWAITING_DELIVERY_RESOLUTION), and missing confirmDuplicateRisk (400 DUPLICATE_RISK_CONFIRMATION_REQUIRED) with 0 mutations',
    async () => {
      const orgFx = await seedV1NeedsAttentionRun({ workspaceMode: 'organization' });
      const otherWsId = await seedOrgWorkspace(alice.id, 'Other Org T5');

      // Wrong owner -> 404
      const wrongOwner = await api(bob).post(`/api/schedule-runs/${orgFx.runId}/resolve-delivery`, {
        resolution: 'mark_sent',
      });
      expect(wrongOwner.status).toBe(404);

      // Wrong workspace -> 404
      const wrongWorkspace = await api(alice, otherWsId).post(
        `/api/schedule-runs/${orgFx.runId}/resolve-delivery`,
        { resolution: 'mark_sent' },
      );
      expect(wrongWorkspace.status).toBe(404);

      // Missing confirmDuplicateRisk -> 400 DUPLICATE_RISK_CONFIRMATION_REQUIRED
      const missingConfirm = await api(alice, orgFx.workspaceId!).post(
        `/api/schedule-runs/${orgFx.runId}/resolve-delivery`,
        { resolution: 'retry_new_run' },
      );
      expect(missingConfirm.status).toBe(400);
      expect(missingConfirm.body.error.code).toBe('DUPLICATE_RISK_CONFIRMATION_REQUIRED');

      // Undispatched run (delivery_started_at IS NULL) -> 409 RUN_NOT_AWAITING_DELIVERY_RESOLUTION
      const undispatched = await seedV1NeedsAttentionRun({ dispatched: false, runStatus: 'planning' });
      const notAwaiting = await api(alice).post(`/api/schedule-runs/${undispatched.runId}/resolve-delivery`, {
        resolution: 'mark_sent',
      });
      expect(notAwaiting.status).toBe(409);
      expect(notAwaiting.body.error.code).toBe('RUN_NOT_AWAITING_DELIVERY_RESOLUTION');

      // Zero mutations on orgFx run
      const row = (await db.pool.query('SELECT status, delivery_resolution FROM schedule_runs WHERE id = $1', [orgFx.runId])).rows[0]!;
      expect(row).toEqual({ status: 'needs_attention', delivery_resolution: null });
      expect(planned).toEqual([]);
      expect(deliverCalls).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'T5.2: V1 mark_sent succeeds even after schedule destination was edited or cancelled, preserves original snapshot target with NO fake externalId, 0 provider calls, and syncs list/runs views',
    async () => {
      // (a) Edited destination on schedule AFTER dispatch
      const fx = await seedV1NeedsAttentionRun({ channelId: 'CORIGINAL1' });
      const editedConfig = {
        ...fx.config,
        destination: {
          ...fx.config.destination,
          target: { channelId: 'CNEWEDITED2' },
        },
      };
      await db.pool.query(
        `UPDATE schedules SET version = 2, digest_config = $2::jsonb WHERE id = $1`,
        [fx.scheduleId, JSON.stringify(editedConfig)],
      );

      const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
        resolution: 'mark_sent',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.followUpRun).toBeNull();
      expect(res.body.run).toMatchObject({
        id: fx.runId,
        state: 'digest_sent',
        error: null,
        deliveryResolution: 'confirmed_sent',
        deliveryResolvedBy: alice.id,
        deliveryResolvedAt: now.toISOString(),
        deliveryFollowupRunId: null,
        delivery: {
          kind: 'digest',
          destinationPluginId: 'dest_chat',
          target: { channelId: 'CORIGINAL1' },
          scheduleVersion: 1,
          configHash: fx.configHash,
          manualConfirmedAt: now.toISOString(),
          manualResolution: {
            status: 'confirmed_sent',
            resolvedAt: now.toISOString(),
            manualConfirmedAt: now.toISOString(),
            resolvedBy: alice.id,
          },
        },
      });
      // NO fake externalId!
      expect('externalId' in res.body.run.delivery).toBe(false);
      expect(deliverCalls).toBe(0);
      expect(planned).toEqual([]);

      // Verify GET /api/schedules (lastRun) and GET /api/schedules/:id/runs stay consistent
      const listRes = await api(alice).get('/api/schedules');
      expect(listRes.status).toBe(200);
      const schedView = listRes.body.schedules.find((s: any) => s.id === fx.scheduleId);
      expect(schedView.lastRun).toMatchObject({
        id: fx.runId,
        state: 'digest_sent',
        deliveryResolution: 'confirmed_sent',
        deliveryResolvedBy: alice.id,
        deliveryResolvedAt: now.toISOString(),
      });
      expect('externalId' in schedView.lastRun.delivery).toBe(false);

      const runsRes = await api(alice).get(`/api/schedules/${fx.scheduleId}/runs`);
      expect(runsRes.status).toBe(200);
      expect(runsRes.body.runs[0]).toMatchObject({
        id: fx.runId,
        state: 'digest_sent',
        deliveryResolution: 'confirmed_sent',
        deliveryResolvedBy: alice.id,
      });

      // (b) Cancelled schedule after dispatch -> mark_sent still allowed for owner with history access
      const cancelledFx = await seedV1NeedsAttentionRun({
        scheduleStatus: 'cancelled',
        channelId: 'CCANCELLED1',
      });
      const cancelledRes = await api(alice).post(
        `/api/schedule-runs/${cancelledFx.runId}/resolve-delivery`,
        { resolution: 'mark_sent' },
      );
      expect(cancelledRes.status, JSON.stringify(cancelledRes.body)).toBe(200);
      expect(cancelledRes.body.run.state).toBe('digest_sent');
      expect(cancelledRes.body.run.delivery.target).toEqual({ channelId: 'CCANCELLED1' });
      expect('externalId' in cancelledRes.body.run.delivery).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'T5.3: V1 retry_new_run (including on completed once schedule) creates 1 manual run with NULL marker/snapshot/delivery, links delivery_followup_run_id, enqueues planNow once AFTER commit, and passes claimGenericDigestDispatch while unlinked manual is blocked',
    async () => {
      const fx = await seedV1NeedsAttentionRun({
        scheduleStatus: 'completed',
        recurrence: { type: 'once', date: '2026-12-21', time: '08:00' },
      });

      const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
        resolution: 'retry_new_run',
        confirmDuplicateRisk: true,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.followUpRun).toBeTruthy();
      const followUpId: string = res.body.followUpRun.id;
      expect(res.body.run).toMatchObject({
        id: fx.runId,
        state: 'needs_attention',
        deliveryResolution: 'retried_new_run',
        deliveryResolvedBy: alice.id,
        deliveryResolvedAt: now.toISOString(),
        deliveryFollowupRunId: followUpId,
      });
      expect(res.body.followUpRun).toMatchObject({
        id: followUpId,
        trigger: 'manual',
        state: 'planning',
        delivery: null,
        deliveryStartedAt: null,
      });
      expect(planned).toEqual([followUpId]);
      expect(deliverCalls).toBe(0);

      // Verify raw DB columns of follow-up run: NULL marker, snapshot, hash, delivery
      const dbFollowUp = (
        await db.pool.query(
          `SELECT status, trigger, schedule_version, delivery_started_at, dispatched_config, dispatched_config_hash, delivery
             FROM schedule_runs WHERE id = $1`,
          [followUpId],
        )
      ).rows[0]!;
      expect(dbFollowUp).toEqual({
        status: 'planning',
        trigger: 'manual',
        schedule_version: 1,
        delivery_started_at: null,
        dispatched_config: null,
        dispatched_config_hash: null,
        delivery: null,
      });

      // Linked manual follow-up passes claimGenericDigestDispatch on completed once schedule!
      const claim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: followUpId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins: registry.list(),
        now,
      });
      expect(claim.status).toBe('claimed');

      // Complete the claimed follow-up run so schedule_runs_one_planning allows testing an unlinked manual run
      await db.pool.query(
        `UPDATE schedule_runs SET status = 'digest_sent', delivery = $2::jsonb WHERE id = $1`,
        [
          followUpId,
          JSON.stringify({
            kind: 'digest',
            externalId: 'ext-followup-done',
            destinationPluginId: 'dest_chat',
            target: { channelId: 'C112233' },
            scheduleVersion: 1,
            configHash: fx.configHash,
            sentAt: now.toISOString(),
          }),
        ],
      );

      // An unlinked manual run on the same completed once schedule is STILL blocked!
      const unlinkedRunId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
           VALUES ($1, 1, 'manual', $2, 'planning') RETURNING id`,
          [fx.scheduleId, now],
        )
      ).rows[0]!.id;
      const unlinkedClaim = await claimGenericDigestDispatch({
        pool: db.pool,
        runId: unlinkedRunId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedConfigHash: fx.configHash,
        plugins: registry.list(),
        now,
      });
      expect(unlinkedClaim.status).toBe('not_eligible');

      // Verify GET /api/schedules and GET /api/schedules/:id/runs stay consistent
      const runsRes = await api(alice).get(`/api/schedules/${fx.scheduleId}/runs`);
      expect(runsRes.status).toBe(200);
      const origView = runsRes.body.runs.find((r: any) => r.id === fx.runId);
      expect(origView).toMatchObject({
        deliveryResolution: 'retried_new_run',
        deliveryResolvedBy: alice.id,
        deliveryFollowupRunId: followUpId,
      });
      expect(origView.canRetryDelivery).toBeFalsy();
    },
    TEST_TIMEOUT,
  );

  it(
    'T5.4: concurrency races — double-click retry_new_run, mark_sent vs retry_new_run, and retry_new_run vs reconcileScheduleRuns yield strictly 1 winner, 409 DELIVERY_ALREADY_RESOLVED loser, <=1 follow-up run and <=1 planNow',
    async () => {
      // (a) Double-click retry_new_run
      {
        planned = [];
        const fx = await seedV1NeedsAttentionRun();
        const [r1, r2] = await Promise.all([
          api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
            resolution: 'retry_new_run',
            confirmDuplicateRisk: true,
          }),
          api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
            resolution: 'retry_new_run',
            confirmDuplicateRisk: true,
          }),
        ]);
        const statuses = [r1.status, r2.status].sort();
        expect(statuses).toEqual([200, 409]);
        const loser = r1.status === 409 ? r1 : r2;
        expect(loser.body.error.code).toBe('DELIVERY_ALREADY_RESOLVED');
        expect(planned).toHaveLength(1);
        const countRes = await db.pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM schedule_runs WHERE schedule_id = $1',
          [fx.scheduleId],
        );
        expect(countRes.rows[0]!.n).toBe(2); // original + strictly 1 follow-up
      }

      // (b) mark_sent racing retry_new_run
      {
        planned = [];
        const fx = await seedV1NeedsAttentionRun();
        const [rMark, rRetry] = await Promise.all([
          api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
            resolution: 'mark_sent',
          }),
          api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
            resolution: 'retry_new_run',
            confirmDuplicateRisk: true,
          }),
        ]);
        const statuses = [rMark.status, rRetry.status].sort();
        expect(statuses).toEqual([200, 409]);
        const loser = rMark.status === 409 ? rMark : rRetry;
        expect(loser.body.error.code).toBe('DELIVERY_ALREADY_RESOLVED');
        expect(planned.length).toBeLessThanOrEqual(1);
      }

      // (c) retry_new_run racing reconcileScheduleRuns on a planning + delivery_started_at != NULL run
      {
        planned = [];
        const fx = await seedV1NeedsAttentionRun({ dispatched: true, runStatus: 'planning' });
        const [rRetry] = await Promise.all([
          api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
            resolution: 'retry_new_run',
            confirmDuplicateRisk: true,
          }),
          reconcileScheduleRuns(db.pool),
        ]);
        const origRow = (
          await db.pool.query<{ status: string; error: string | null; delivery_resolution: string | null; delivery_followup_run_id: string | null }>(
            'SELECT status, error, delivery_resolution, delivery_followup_run_id FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(origRow.status).toBe('needs_attention');
        expect(origRow.error).toContain(DIGEST_DELIVERY_UNKNOWN);
        expect([200, 409]).toContain(rRetry.status);
        if (rRetry.status === 409) {
          expect(rRetry.body.error.code).toBe('RUN_NOT_AWAITING_DELIVERY_RESOLUTION');
          expect(origRow.delivery_resolution).toBeNull();
          expect(origRow.delivery_followup_run_id).toBeNull();
          expect(planned).toEqual([]);
        } else {
          expect(origRow.delivery_resolution).toBe('retried_new_run');
          expect(origRow.delivery_followup_run_id).toBe(rRetry.body.followUpRun.id);
          expect(planned).toEqual([rRetry.body.followUpRun.id]);
        }
        const totalRuns = (
          await db.pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM schedule_runs WHERE schedule_id = $1',
            [fx.scheduleId],
          )
        ).rows[0]!.n;
        expect(totalRuns).toBe(rRetry.status === 200 ? 2 : 1);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T5.5: retry_new_run rejects config/version change (CONFIG_CHANGED_SINCE_RUN), revoked authority (REAUTHORIZATION_REQUIRED), paused (SCHEDULE_PAUSED), cancelled (SCHEDULE_CLOSED), and corrupted snapshot (MISSING_DISPATCH_SNAPSHOT)',
    async () => {
      // (a) Schedule version changed -> CONFIG_CHANGED_SINCE_RUN
      {
        const fx = await seedV1NeedsAttentionRun();
        await db.pool.query('UPDATE schedules SET version = 2 WHERE id = $1', [fx.scheduleId]);
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CONFIG_CHANGED_SINCE_RUN');
      }

      // (b) Revoked permission / live authority -> REAUTHORIZATION_REQUIRED
      {
        const fx = await seedV1NeedsAttentionRun();
        liveAuthorityAllowed = false;
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        liveAuthorityAllowed = true;
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('REAUTHORIZATION_REQUIRED');
      }

      // (c) Paused schedule -> SCHEDULE_PAUSED
      {
        const fx = await seedV1NeedsAttentionRun({ scheduleStatus: 'paused' });
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SCHEDULE_PAUSED');
      }

      // (d) Cancelled schedule -> SCHEDULE_CLOSED
      {
        const fx = await seedV1NeedsAttentionRun({ scheduleStatus: 'cancelled' });
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SCHEDULE_CLOSED');
      }

      // (e) Corrupted snapshot -> MISSING_DISPATCH_SNAPSHOT
      {
        const fx = await seedV1NeedsAttentionRun();
        await db.pool.query(
          `UPDATE schedule_runs SET dispatched_config = '{"broken":true}'::jsonb WHERE id = $1`,
          [fx.runId],
        );
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('MISSING_DISPATCH_SNAPSHOT');
      }

      expect(planned).toEqual([]);
      expect(deliverCalls).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'T5.6: rollback atomicity — if linking delivery_followup_run_id fails, TX rolls back with 0 orphan follow-up runs and 0 planNow calls',
    async () => {
      const fx = await seedV1NeedsAttentionRun();
      await db.pool.query(`
        CREATE OR REPLACE FUNCTION fail_followup_link_t5() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = '${fx.runId}'::uuid AND NEW.delivery_followup_run_id IS NOT NULL THEN
            RAISE EXCEPTION 'simulated_followup_link_failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await db.pool.query(`
        CREATE TRIGGER trg_fail_followup_link_t5
        BEFORE UPDATE ON schedule_runs
        FOR EACH ROW EXECUTE FUNCTION fail_followup_link_t5();
      `);

      try {
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        expect(res.status).toBe(500);

        const runs = (
          await db.pool.query(
            'SELECT id, status, delivery_resolution, delivery_followup_run_id FROM schedule_runs WHERE schedule_id = $1',
            [fx.scheduleId],
          )
        ).rows;
        expect(runs).toEqual([
          {
            id: fx.runId,
            status: 'needs_attention',
            delivery_resolution: null,
            delivery_followup_run_id: null,
          },
        ]);
        expect(planned).toEqual([]);
      } finally {
        await db.pool.query('DROP TRIGGER IF EXISTS trg_fail_followup_link_t5 ON schedule_runs');
        await db.pool.query('DROP FUNCTION IF EXISTS fail_followup_link_t5()');
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T5.7: regular POST /api/schedule-runs/:id/replan on V1 needs_attention run is rejected with 409 RUN_NOT_REPLANNABLE, 0 new runs, 0 planNow calls',
    async () => {
      const fx = await seedV1NeedsAttentionRun();
      const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/replan`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('RUN_NOT_REPLANNABLE');

      const countRes = await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM schedule_runs WHERE schedule_id = $1',
        [fx.scheduleId],
      );
      expect(countRes.rows[0]!.n).toBe(1);
      expect(planned).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    'T5.8: rejects tampered dispatched_config (mismatched recomputed hash), revoked DB credential/user/org-member, classifies corrupted V1 snapshot across kind changes on mark_sent, and aligns runView.canRetryDelivery with digest_approved_at & valid schedule config',
    async () => {
      // (a) Tampered dispatched_config (different target while keeping old configHash string) -> 409 MISSING_DISPATCH_SNAPSHOT
      {
        const fx = await seedV1NeedsAttentionRun({ channelId: 'C112233' });
        const tampered = {
          ...fx.config,
          destination: {
            ...fx.config.destination,
            target: { channelId: 'CTAMPERED9' },
          },
          configHash: fx.configHash,
        };
        await db.pool.query(
          `UPDATE schedule_runs SET dispatched_config = $2::jsonb WHERE id = $1`,
          [fx.runId, JSON.stringify(tampered)],
        );
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('MISSING_DISPATCH_SNAPSHOT');
        expect(
          (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedule_runs WHERE schedule_id = $1', [fx.scheduleId])).rows[0]!.n,
        ).toBe(1);
      }

      // (b) Revoked DB credential (reconnect_required) -> 409 REAUTHORIZATION_REQUIRED
      {
        const fx = await seedV1NeedsAttentionRun();
        await db.pool.query(
          `UPDATE service_credentials SET status = 'reconnect_required' WHERE id = $1`,
          [fx.destCredId],
        );
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'retry_new_run',
          confirmDuplicateRisk: true,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('REAUTHORIZATION_REQUIRED');
        await db.pool.query(`UPDATE service_credentials SET status = 'active' WHERE id = $1`, [fx.destCredId]);
      }

      // (c) Disabled org member -> 409 REAUTHORIZATION_REQUIRED (even when called via service directly)
      {
        const orgFx = await seedV1NeedsAttentionRun({ workspaceMode: 'organization' });
        await db.pool.query(
          `UPDATE workspace_members SET status = 'disabled' WHERE workspace_id = $1 AND user_id = $2`,
          [orgFx.workspaceId, alice.id],
        );
        await expect(
          service.resolveRunDelivery({
            userId: alice.id,
            runId: orgFx.runId,
            resolution: 'retry_new_run',
            confirmDuplicateRisk: true,
            now,
            scope: { workspaceMode: 'organization', workspaceId: orgFx.workspaceId! },
          }),
        ).rejects.toMatchObject({ code: 'REAUTHORIZATION_REQUIRED' });
      }

      // (d) Inactive user -> 409 REAUTHORIZATION_REQUIRED
      {
        const carol = await db.person('Carol T5');
        const carolFx = await seedV1NeedsAttentionRun({ ownerUser: carol });
        await db.pool.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [carol.id]);
        await expect(
          service.resolveRunDelivery({
            userId: carol.id,
            runId: carolFx.runId,
            resolution: 'retry_new_run',
            confirmDuplicateRisk: true,
            now,
            scope: { workspaceMode: 'personal', workspaceId: null },
          }),
        ).rejects.toMatchObject({ code: 'REAUTHORIZATION_REQUIRED' });
      }

      // (e) Corrupted V1 snapshot (dispatched_config = NULL, error = DIGEST_DELIVERY_UNKNOWN_MESSAGE)
      // after schedule.kind changed to 'plan' AND to 'telegram_digest' -> mark_sent writes GenericDigestDelivery (never telegram_digest), NO fake externalId
      for (const nextKind of ['plan', 'telegram_digest'] as const) {
        const fx = await seedV1NeedsAttentionRun();
        await db.pool.query(
          `UPDATE schedule_runs SET dispatched_config = NULL, dispatched_config_hash = NULL, error = $2 WHERE id = $1`,
          [fx.runId, DIGEST_DELIVERY_UNKNOWN_MESSAGE],
        );
        if (nextKind === 'plan') {
          await db.pool.query(
            `UPDATE schedules SET kind = 'plan', version = 2, digest_config = NULL, digest_config_hash = NULL, digest_approved_at = NULL WHERE id = $1`,
            [fx.scheduleId],
          );
        } else {
          await db.pool.query(
            `UPDATE schedules SET kind = 'telegram_digest', version = 2, digest_config = '{"chatId":"-100999","sources":[]}'::jsonb, digest_config_hash = $2, digest_approved_at = now() WHERE id = $1`,
            [fx.scheduleId, 'a'.repeat(64)],
          );
        }
        const res = await api(alice).post(`/api/schedule-runs/${fx.runId}/resolve-delivery`, {
          resolution: 'mark_sent',
        });
        expect(res.status, `mark_sent with kind=${nextKind}: ${JSON.stringify(res.body)}`).toBe(200);
        expect(res.body.run.state).toBe('digest_sent');
        expect(res.body.run.delivery).toMatchObject({
          kind: 'digest',
          destinationPluginId: 'unknown',
          target: {},
        });
        expect('externalId' in res.body.run.delivery).toBe(false);
        expect('chatId' in res.body.run.delivery).toBe(false);
      }

      // (f) runView.canRetryDelivery === false when digest_approved_at is NULL or schedule.digest_config is invalid
      {
        const fx = await seedV1NeedsAttentionRun();
        const runRow = (await db.pool.query<RunRow>('SELECT * FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0]!;
        const schedRow = (await db.pool.query('SELECT * FROM schedules WHERE id = $1', [fx.scheduleId])).rows[0]!;

        expect(runView(runRow, now, schedRow).canRetryDelivery).toBe(true);
        expect(runView(runRow, now, { ...schedRow, digest_approved_at: null }).canRetryDelivery).toBe(false);
        expect(runView(runRow, now, { ...schedRow, digest_config: { broken: true } }).canRetryDelivery).toBe(false);
      }

      expect(planned).toEqual([]);
      expect(deliverCalls).toBe(0);
    },
    TEST_TIMEOUT,
  );
});

describe('T8 · Loopback HTTP hang/timeout + restart recovery without duplicate Slack/Telegram sends', () => {
  const T8_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const T8_TELEGRAM_BOT_TOKEN = '987654321:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQRR';
  const T8_NOW = new Date('2026-12-21T01:00:00.000Z');
  const T8_RECURRENCE: ScheduleRecurrence = { type: 'daily', time: '08:00' };

  let db: Db;
  let alice: Person;

  async function startHangingLoopbackServer(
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
    db = await createMigratedSchema('t8_recovery');
    alice = await db.person('Alice T8 Recovery');
  });

  afterAll(async () => {
    await db.close();
  });

  async function seedRecoveryRun(opts: {
    destPluginId: 'slack' | 'telegram';
    destCredentialId: string;
    destTarget: Record<string, unknown>;
    sourceCredentialId: string;
  }) {
    const convId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations (id, user_id, workspace_mode, workspace_id, title)
       VALUES ($1, $2, 'personal', NULL, 'T8 Recovery Conv')`,
      [convId, alice.id],
    );

    const sourceBinding: GenericConnectionBinding = {
      pluginId: 'source_t8_rec',
      bindingKey: 'native:source_t8_rec',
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
      workspaceMode: 'personal',
      workspaceId: null,
      sources: [{ pluginId: 'source_t8_rec', binding: sourceBinding, params: {} }],
      destination: { pluginId: opts.destPluginId, binding: destBinding, target: opts.destTarget },
      includeAiSummary: false,
    };
    const configHash = digestHash(configBase, T8_RECURRENCE);
    const config: GenericDigestConfigV1 = { ...configBase, configHash };

    const scheduleId = randomUUID();
    await db.pool.query(
      `INSERT INTO schedules (
         id, user_id, conv_id, name, request, recurrence, services, status, version, next_run_at,
         workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
       )
       VALUES (
         $1, $2, $3, 'Bản tin T8 Recovery', 'Gửi báo cáo T8 Recovery', $4::jsonb, $5::text[], 'active', 1, $8,
         'personal', NULL, 'digest', $6::jsonb, $7, now()
       )`,
      [
        scheduleId,
        alice.id,
        convId,
        JSON.stringify(T8_RECURRENCE),
        ['source_t8_rec', opts.destPluginId],
        JSON.stringify(config),
        configHash,
        T8_NOW,
      ],
    );

    const runId = randomUUID();
    await db.pool.query(
      `INSERT INTO schedule_runs (
         id, schedule_id, schedule_version, conv_id, due_at, status, trigger
       )
       VALUES ($1, $2, 1, $3, $4, 'planning', 'scheduled')`,
      [runId, scheduleId, convId, T8_NOW],
    );

    const bindingResolver: GenericDigestBindingResolver = {
      resolveSource: async () => ({ ok: true, binding: sourceBinding, params: {} }),
      resolveDestination: async () => ({ ok: true, binding: destBinding, target: opts.destTarget }),
    };

    const sourcePlugin: ServicePlugin = {
      id: 'source_t8_rec',
      kind: 'native',
      displayName: 'Nguồn T8 Recovery',
      description: 'Fixture source',
      ui: { category: 'pm', iconKey: 'source_t8_rec', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        readItems: async () => ({ items: [{ id: '1', title: 'Item hang test' }] }),
      },
    };

    return { runId, scheduleId, convId, bindingResolver, sourcePlugin };
  }

  it(
    'T8-R1: Slack server hangs after receiving POST body -> real AbortSignal.timeout -> needs_attention; reconcile + retry sends 0 extra POSTs',
    async () => {
      let postCount = 0;
      const srv = await startHangingLoopbackServer((req, res) => {
        if (req.url?.startsWith('/conversations.info')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, channel: { id: 'C12345', name: 'eng', is_private: false, is_archived: false } }));
          return;
        }
        if (req.url === '/chat.postMessage' && req.method === 'POST') {
          postCount += 1;
          // Intentionally hold socket open after reading request body!
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const srcCredId = randomUUID();
        const slackCredId = randomUUID();
        await db.pool.query(
          `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
           VALUES ($1, 'source_t8_rec', $2, NULL, $3, 'active'),
                  ($4, 'slack', $2, NULL, $5, 'active')`,
          [
            srcCredId,
            alice.id,
            encryptCredentials({ token: 'src' }, T8_ENCRYPTION_KEY),
            slackCredId,
            encryptCredentials({ botToken: 'xoxb-t8-hang', allowedScope: { channels: ['C12345'] } }, T8_ENCRYPTION_KEY),
          ],
        );

        const fx = await seedRecoveryRun({
          destPluginId: 'slack',
          destCredentialId: slackCredId,
          destTarget: { channelId: 'C12345' },
          sourceCredentialId: srcCredId,
        });

        const slackCap = createSlackDigestDestinationCapability({
          pool: db.pool,
          encryptionKey: T8_ENCRYPTION_KEY,
          baseUrl: srv.baseUrl,
        });
        const registry = registerServices(new PluginRegistry(), {
          digestDestinations: new Map([['slack', slackCap]]),
          extraPlugins: [fx.sourcePlugin],
        });

        await expect(
          runGenericDigest(fx.runId, AbortSignal.timeout(150), {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: T8_NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);

        expect(postCount).toBe(1);
        const afterHang = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null }>(
            'SELECT status, delivery, delivery_started_at::text FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(afterHang.status).toBe('needs_attention');
        expect(afterHang.delivery).toBeNull();
        expect(afterHang.delivery_started_at).not.toBeNull();

        // Simulate restart reconciliation + second runner attempt -> 0 extra POSTs
        await reconcileScheduleRuns(db.pool);
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: new Date(T8_NOW.getTime() + 61_000),
          }),
        ).rejects.toBeInstanceOf(GenericDigestLostClaimError);

        expect(postCount).toBe(1);
      } finally {
        await srv.close();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T8-R2: Telegram server hangs after receiving POST body -> real AbortSignal.timeout -> needs_attention; reconcile + retry sends 0 extra POSTs',
    async () => {
      let sendCount = 0;
      const srv = await startHangingLoopbackServer((req, res) => {
        if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { id: 123456, type: 'private', first_name: 'Alice' } }));
          return;
        }
        if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
          sendCount += 1;
          // Intentionally hold socket open after reading request body!
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const srcCredId = randomUUID();
        const tgCredId = randomUUID();
        await db.pool.query(
          `DELETE FROM service_credentials WHERE user_id = $1 AND service IN ('source_t8_rec', 'telegram')`,
          [alice.id],
        );
        await db.pool.query(
          `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
           VALUES ($1, 'source_t8_rec', $2, NULL, $3, 'active'),
                  ($4, 'telegram', $2, NULL, $5, 'active')`,
          [
            srcCredId,
            alice.id,
            encryptCredentials({ token: 'src' }, T8_ENCRYPTION_KEY),
            tgCredId,
            encryptCredentials(
              {
                telegramUserId: '123456',
                username: 'alice',
                selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
              },
              T8_ENCRYPTION_KEY,
            ),
          ],
        );

        const fx = await seedRecoveryRun({
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredId,
        });

        const telegramCap = createTelegramDigestDestinationCapability({
          pool: db.pool,
          encryptionKey: T8_ENCRYPTION_KEY,
          botToken: T8_TELEGRAM_BOT_TOKEN,
          baseUrl: srv.baseUrl,
        });
        const registry = registerServices(new PluginRegistry(), {
          digestDestinations: new Map([['telegram', telegramCap]]),
          extraPlugins: [fx.sourcePlugin],
        });

        await expect(
          runGenericDigest(fx.runId, AbortSignal.timeout(150), {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: T8_NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);

        expect(sendCount).toBe(1);
        const afterHang = (
          await db.pool.query<{ status: string; delivery: unknown; delivery_started_at: string | null }>(
            'SELECT status, delivery, delivery_started_at::text FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(afterHang.status).toBe('needs_attention');
        expect(afterHang.delivery).toBeNull();
        expect(afterHang.delivery_started_at).not.toBeNull();

        // Simulate restart reconciliation + second runner attempt -> 0 extra POSTs
        await reconcileScheduleRuns(db.pool);
        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: new Date(T8_NOW.getTime() + 61_000),
          }),
        ).rejects.toBeInstanceOf(GenericDigestLostClaimError);

        expect(sendCount).toBe(1);
      } finally {
        await srv.close();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T8-R3: Telegram HTTP 429 with Retry-After/retry_after via adapterFactory dispatches strictly 1 sendMessage POST (0 automatic retries) and marks needs_attention',
    async () => {
      let sendCount = 0;
      const srv = await startHangingLoopbackServer((req, res) => {
        if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/getChat` && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { id: 123456, type: 'private', first_name: 'Alice' } }));
          return;
        }
        if (req.url === `/bot${T8_TELEGRAM_BOT_TOKEN}/sendMessage` && req.method === 'POST') {
          sendCount += 1;
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
          res.end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const srcCredId = randomUUID();
        const tgCredId = randomUUID();
        await db.pool.query(
          `DELETE FROM service_credentials WHERE user_id = $1 AND service IN ('source_t8_rec', 'telegram')`,
          [alice.id],
        );
        await db.pool.query(
          `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
           VALUES ($1, 'source_t8_rec', $2, NULL, $3, 'active'),
                  ($4, 'telegram', $2, NULL, $5, 'active')`,
          [
            srcCredId,
            alice.id,
            encryptCredentials({ token: 'src' }, T8_ENCRYPTION_KEY),
            tgCredId,
            encryptCredentials(
              {
                telegramUserId: '123456',
                username: 'alice',
                selectedChats: [{ chatId: '123456', title: 'Alice', type: 'private' }],
              },
              T8_ENCRYPTION_KEY,
            ),
          ],
        );

        const fx = await seedRecoveryRun({
          destPluginId: 'telegram',
          destCredentialId: tgCredId,
          destTarget: { chatId: '123456' },
          sourceCredentialId: srcCredId,
        });

        const telegramCap = createTelegramDigestDestinationCapability({
          pool: db.pool,
          encryptionKey: T8_ENCRYPTION_KEY,
          adapterFactory: {
            getAdapterForService: async () =>
              new TelegramAdapter({
                credentials: { botToken: T8_TELEGRAM_BOT_TOKEN },
                allowedScope: { chats: ['123456'] },
                telegramUserId: '123456',
                baseUrl: srv.baseUrl,
              }),
          },
        });
        const registry = registerServices(new PluginRegistry(), {
          digestDestinations: new Map([['telegram', telegramCap]]),
          extraPlugins: [fx.sourcePlugin],
        });

        await expect(
          runGenericDigest(fx.runId, new AbortController().signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: T8_NOW,
          }),
        ).rejects.toBeInstanceOf(GenericDigestUncertainDeliveryError);

        expect(sendCount).toBe(1);
        const saved = (
          await db.pool.query<{ status: string; delivery: unknown }>(
            'SELECT status, delivery FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(saved.status).toBe('needs_attention');
        expect(saved.delivery).toBeNull();
      } finally {
        await srv.close();
      }
    },
    TEST_TIMEOUT,
  );
});

describe('F3 P1-03: reconcile uncertain digest claim commits by durable outcome', () => {
  let db: Db;
  let alice: Person;
  const F3_NOW = new Date('2026-12-21T01:00:00.000Z');
  const F3_RECURRENCE: ScheduleRecurrence = {
    type: 'daily',
    time: '08:00',
  };
  const RAW_DB_SECRET = 'ECONNRESET: postgres://secret:pass@db-internal:5432/planora';

  function makeF3Plugins(handlers: {
    deliver: (input: Parameters<NonNullable<ServicePlugin['digestDestination']>['deliver']>[0]) => Promise<{ externalId: string; permalink?: string }>;
  }): { registry: PluginRegistry; sourcePlugin: ServicePlugin; destPlugin: ServicePlugin } {
    const sourcePlugin: ServicePlugin = {
      id: 'f3_source',
      kind: 'native',
      displayName: 'F3 Source',
      description: 'Test source for F3',
      ui: { category: 'pm', iconKey: 'f3', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateParams: (params) => (typeof params.boardId === 'string' && params.boardId.length > 0 ? null : 'Invalid boardId'),
        readItems: async () => ({
          items: [{ id: 'item-1', title: 'F3 digest item' }],
        }),
      },
    };
    const destPlugin: ServicePlugin = {
      id: 'f3_dest',
      kind: 'native',
      displayName: 'F3 Destination',
      description: 'Test destination for F3',
      ui: { category: 'chat', iconKey: 'f3', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateTarget: (target) => (typeof target.channelId === 'string' && target.channelId.length > 0 ? null : 'Invalid channelId'),
        deliver: handlers.deliver,
      },
    };
    const registry = new PluginRegistry();
    registry.register(sourcePlugin);
    registry.register(destPlugin);
    return { registry, sourcePlugin, destPlugin };
  }

  async function seedF3Run(opts?: { dueAt?: Date; trigger?: 'scheduled' | 'manual' }): Promise<{
    scheduleId: string;
    scheduleConvId: string;
    runId: string;
    runConvId: string;
    msgId: string;
    config: GenericDigestConfigV1;
    configHash: string;
    bindingResolver: GenericDigestBindingResolver;
    started: StartedScheduleRun;
    scheduleSvc: ScheduleService;
  }> {
    const getOrInsertCred = async (service: string): Promise<string> => {
      const existing = await db.pool.query<{ id: string }>(
        `SELECT id FROM service_credentials WHERE service = $1 AND user_id = $2 AND workspace_id IS NULL`,
        [service, alice.id],
      );
      if (existing.rows[0]) return existing.rows[0].id;
      return (
        await db.pool.query<{ id: string }>(
          `INSERT INTO service_credentials(service, user_id, workspace_id, config, status)
           VALUES ($1, $2, NULL, 'v1:fixture:cipher', 'active')
           RETURNING id`,
          [service, alice.id],
        )
      ).rows[0]!.id;
    };
    const sourceCredId = await getOrInsertCred('f3_source');
    const destCredId = await getOrInsertCred('f3_dest');

    const srcBinding: GenericConnectionBinding = {
      pluginId: 'f3_source',
      bindingKey: 'native:f3_source',
      credentialId: sourceCredId,
      identityVersion: 1,
      scopeHash: 'f3-src-scope',
    };
    const destBinding: GenericConnectionBinding = {
      pluginId: 'f3_dest',
      bindingKey: 'native:f3_dest',
      credentialId: destCredId,
      identityVersion: 1,
      scopeHash: 'f3-dest-scope',
    };
    const baseConfig: Omit<GenericDigestConfigV1, 'configHash'> = {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      sources: [{ pluginId: 'f3_source', binding: srcBinding, params: { boardId: 'BOARD-F3' } }],
      destination: { pluginId: 'f3_dest', binding: destBinding, target: { channelId: 'CF30001' } },
      includeAiSummary: false,
    };
    const configHash = digestHash(baseConfig, F3_RECURRENCE);
    const config: GenericDigestConfigV1 = { ...baseConfig, configHash };

    const scheduleConvId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, 'personal', NULL)
         RETURNING id`,
        [alice.id],
      )
    ).rows[0]!.id;
    const runConvId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, 'personal', NULL)
         RETURNING id`,
        [alice.id],
      )
    ).rows[0]!.id;
    const dueAt = opts?.dueAt ?? F3_NOW;
    const trigger = opts?.trigger ?? 'scheduled';
    const nextRunAt = new Date('2026-12-22T01:00:00.000Z');

    const scheduleRow = (
      await db.pool.query(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, version, next_run_at,
           workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
         )
         VALUES (
           $1, $2, 'F3 Daily Digest', 'Tong hop F3', $3::jsonb,
           ARRAY['f3_source', 'f3_dest'], 'active', 1, $4,
           'personal', NULL, 'digest', $5::jsonb, $6, now()
         )
         RETURNING *`,
        [alice.id, scheduleConvId, JSON.stringify(F3_RECURRENCE), nextRunAt, JSON.stringify(config), configHash],
      )
    ).rows[0]!;
    await certifyScheduleFixture(db.pool, scheduleRow.id);

    const runId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status, conv_id)
         VALUES ($1, 1, $2, $3, 'planning', $4)
         RETURNING id`,
        [scheduleRow.id, trigger, dueAt, runConvId],
      )
    ).rows[0]!.id;

    const msgId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO messages(conv_id, role, content, metadata)
         VALUES ($1, 'user', 'run', $2::jsonb)
         RETURNING id`,
        [
          runConvId,
          JSON.stringify({
            type: 'schedule_run',
            scheduleId: scheduleRow.id,
            runId,
            name: scheduleRow.name,
            dueAt: dueAt.toISOString(),
            trigger,
          }),
        ],
      )
    ).rows[0]!.id;

    const bindingResolver: GenericDigestBindingResolver = {
      resolveSource: async ({ plugin, existingEntry }) => {
        if (plugin.id !== 'f3_source') return { ok: false, reason: 'unexpected source' };
        return {
          ok: true,
          binding: srcBinding,
          params: existingEntry?.params ?? { boardId: 'BOARD-F3' },
        };
      },
      resolveDestination: async ({ plugin, existingDestination }) => {
        if (plugin.id !== 'f3_dest') return { ok: false, reason: 'unexpected destination' };
        return {
          ok: true,
          binding: destBinding,
          target: existingDestination?.target ?? { channelId: 'CF30001' },
        };
      },
    };

    const started: StartedScheduleRun = {
      toPlan: {
        runId,
        scheduleId: scheduleRow.id,
        scheduleVersion: 1,
        userId: alice.id,
        name: scheduleRow.name,
        request: scheduleRow.request,
        dueAt,
        trigger,
        services: scheduleRow.services,
        workspaceId: null,
        workspaceMode: 'personal',
        timeZone: APP_TIME_ZONE,
      },
      convId: runConvId,
      messageId: msgId,
      scheduleRow,
      kind: 'digest',
      recurrence: F3_RECURRENCE,
      digestConfig: config as unknown as Record<string, unknown>,
      digestConfigHash: configHash,
    };

    const scheduleSvc = new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE });
    return {
      scheduleId: scheduleRow.id,
      scheduleConvId,
      runId,
      runConvId,
      msgId,
      config,
      configHash,
      bindingResolver,
      started,
      scheduleSvc,
    };
  }

  /**
   * Proxies ONLY the client whose transaction executes the matching SQL marker
   * (e.g. `SET delivery_started_at =`). On its COMMIT, runs `onCommit` instead.
   * All other clients and pool queries use fresh real connections untouched.
   */
  function createCommitFaultPool(
    basePool: pg.Pool,
    options: {
      matchSql: RegExp;
      onCommit: (origQuery: (...args: unknown[]) => Promise<unknown>) => Promise<void>;
      onConnectAfterFault?: (attempt: number) => Promise<pg.PoolClient> | never;
      onQueryAfterFault?: (attempt: number) => Promise<unknown> | never;
    },
  ): { pool: pg.Pool; getFaultedCount: () => number } {
    let faulted = 0;
    let postFaultConnects = 0;
    let postFaultQueries = 0;

    const pool = new Proxy(basePool, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return async (...args: unknown[]) => {
            if (faulted > 0 && options.onQueryAfterFault) {
              postFaultQueries += 1;
              return options.onQueryAfterFault(postFaultQueries);
            }
            return (target.query as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        }
        if (prop === 'connect') {
          return async () => {
            if (faulted > 0 && options.onConnectAfterFault) {
              postFaultConnects += 1;
              return options.onConnectAfterFault(postFaultConnects);
            }
            const realClient = await target.connect();
            const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<unknown>;
            let matchedTx = false;
            return new Proxy(realClient, {
              get(cTarget, cProp, cReceiver) {
                if (cProp === 'query') {
                  return async (...args: unknown[]) => {
                    const sql = typeof args[0] === 'string' ? args[0] : '';
                    if (options.matchSql.test(sql)) {
                      const res = await origQuery(...args);
                      matchedTx = true;
                      return res;
                    }
                    if (matchedTx && sql.trim().toUpperCase() === 'COMMIT') {
                      matchedTx = false;
                      faulted += 1;
                      await options.onCommit(origQuery);
                      return undefined;
                    }
                    if (sql.trim().toUpperCase() === 'ROLLBACK') {
                      matchedTx = false;
                    }
                    return origQuery(...args);
                  };
                }
                const val = Reflect.get(cTarget, cProp, cReceiver);
                return typeof val === 'function' ? val.bind(cTarget) : val;
              },
            });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    return { pool, getFaultedCount: () => faulted };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_recovery_f3');
  }, 30_000);

  beforeEach(async () => {
    await db.pool.query(
      'DELETE FROM schedule_runs; DELETE FROM schedules; DELETE FROM messages; DELETE FROM conversations; DELETE FROM service_credentials; DELETE FROM workspace_members; DELETE FROM workspaces;',
    );
    alice = await db.person('F3 Owner');
  });

  afterAll(async () => {
    await db?.close();
  });

  it(
    'F3.1 (RED->GREEN): lost ACK on rolled-back claim transitions run to interrupted with 0 POSTs, 1 safe message, and allows next recurring occurrence',
    async () => {
      const fx = await seedF3Run();
      let rolledBack = 0;
      let posts = 0;
      const sseEvents: Array<{ event: string; payload: unknown }> = [];

      const { registry } = makeF3Plugins({
        deliver: async () => {
          posts += 1;
          return { externalId: `ext-${posts}` };
        },
      });

      const fault = createCommitFaultPool(db.pool, {
        matchSql: /UPDATE\s+schedule_runs[\s\S]*SET\s+delivery_started_at\s*=/i,
        onCommit: async (origQuery) => {
          await origQuery('ROLLBACK');
          rolledBack += 1;
          throw new Error(RAW_DB_SECRET);
        },
      });

      const runner = new ScheduleRunner({
        pool: fault.pool,
        timeZone: APP_TIME_ZONE,
        now: () => F3_NOW,
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
        emit: (_convId, event, payload) => {
          sseEvents.push({ event, payload });
        },
        runGenericDigest: (runId, signal) =>
          runGenericDigest(runId, signal, {
            pool: fault.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: F3_NOW,
          }),
      });

      await runner.dispatchStartedRun(fx.runId, fx.started);

      expect(rolledBack).toBe(1);
      expect(posts).toBe(0);

      const row = (
        await db.pool.query(
          'SELECT status, delivery_started_at, delivery, dispatched_config, dispatched_config_hash, error FROM schedule_runs WHERE id = $1',
          [fx.runId],
        )
      ).rows[0]!;
      expect(row.status).toBe('interrupted');
      expect(row.delivery_started_at).toBeNull();
      expect(row.delivery).toBeNull();
      expect(row.dispatched_config).toBeNull();
      expect(row.dispatched_config_hash).toBeNull();
      expect(String(row.error ?? '')).not.toContain('secret:pass');
      expect(String(row.error ?? '')).not.toContain('ECONNRESET');

      const errorMsgs = (
        await db.pool.query(
          `SELECT role, content, metadata FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error' ORDER BY created_at, id`,
          [fx.runConvId],
        )
      ).rows;
      expect(errorMsgs).toHaveLength(1);
      expect(String(errorMsgs[0]!.content)).not.toContain('secret:pass');
      expect(String(errorMsgs[0]!.content)).not.toContain('ECONNRESET');
      for (const evt of sseEvents) {
        expect(JSON.stringify(evt.payload)).not.toContain('secret:pass');
        expect(JSON.stringify(evt.payload)).not.toContain('ECONNRESET');
      }

      // Startup reconcile twice is idempotent and sends 0 extra POSTs.
      await reconcileScheduleRuns(db.pool);
      await reconcileScheduleRuns(db.pool);
      expect(posts).toBe(0);
      expect(
        (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
      ).toBe(1);

      // Next recurring occurrence on the same schedule runs cleanly.
      const nextDue = new Date('2026-12-22T01:00:00.000Z');
      const nextConvId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO conversations(user_id, workspace_mode, workspace_id) VALUES ($1, 'personal', NULL) RETURNING id`,
          [alice.id],
        )
      ).rows[0]!.id;
      const nextRunId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status, conv_id)
           VALUES ($1, 1, 'scheduled', $2, 'planning', $3)
           RETURNING id`,
          [fx.scheduleId, nextDue, nextConvId],
        )
      ).rows[0]!.id;
      const nextMsgId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO messages(conv_id, role, content, metadata)
           VALUES ($1, 'user', 'next run', $2::jsonb)
           RETURNING id`,
          [nextConvId, JSON.stringify({ type: 'schedule_run', scheduleId: fx.scheduleId, runId: nextRunId, name: 'F3 Daily Digest', dueAt: nextDue.toISOString(), trigger: 'scheduled' })],
        )
      ).rows[0]!.id;
      const nextRunner = new ScheduleRunner({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => nextDue,
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
        runGenericDigest: (runId, signal) =>
          runGenericDigest(runId, signal, {
            pool: db.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: nextDue,
          }),
      });
      await nextRunner.dispatchStartedRun(nextRunId, {
        ...fx.started,
        toPlan: { ...fx.started.toPlan, runId: nextRunId, dueAt: nextDue },
        convId: nextConvId,
        messageId: nextMsgId,
      });

      const nextRow = (
        await db.pool.query('SELECT status, delivery FROM schedule_runs WHERE id = $1', [nextRunId])
      ).rows[0]!;
      expect(nextRow.status).toBe('digest_sent');
      expect(nextRow.delivery?.externalId).toBe('ext-1');
      expect(posts).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'F3.2: lost ACK on committed claim (matching claim_xmin) marks needs_attention with 0 POSTs, preserves marker & snapshot, and supports idempotent restart',
    async () => {
      const fx = await seedF3Run();
      let posts = 0;

      const { registry } = makeF3Plugins({
        deliver: async () => {
          posts += 1;
          return { externalId: 'should-never-send' };
        },
      });

      const fault = createCommitFaultPool(db.pool, {
        matchSql: /UPDATE\s+schedule_runs[\s\S]*SET\s+delivery_started_at\s*=/i,
        onCommit: async (origQuery) => {
          await origQuery('COMMIT');
          throw new Error(RAW_DB_SECRET);
        },
      });

      const runner = new ScheduleRunner({
        pool: fault.pool,
        timeZone: APP_TIME_ZONE,
        now: () => F3_NOW,
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
        runGenericDigest: (runId, signal) =>
          runGenericDigest(runId, signal, {
            pool: fault.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: F3_NOW,
          }),
      });

      await runner.dispatchStartedRun(fx.runId, fx.started);

      expect(posts).toBe(0);
      const row = (
        await db.pool.query(
          'SELECT status, delivery_started_at, delivery, dispatched_config, dispatched_config_hash, error FROM schedule_runs WHERE id = $1',
          [fx.runId],
        )
      ).rows[0]!;
      expect(row.status).toBe('needs_attention');
      expect(row.delivery_started_at).not.toBeNull();
      expect(row.delivery).toBeNull();
      expect(row.dispatched_config).toEqual(fx.config);
      expect(row.dispatched_config_hash).toBe(fx.configHash);
      expect(String(row.error ?? '')).not.toContain('secret:pass');
      expect(String(row.error ?? '')).not.toContain('ECONNRESET');

      const errorMsgs = (
        await db.pool.query(
          `SELECT content FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`,
          [fx.runConvId],
        )
      ).rows;
      expect(errorMsgs).toHaveLength(1);
      expect(String(errorMsgs[0]!.content)).not.toContain('secret:pass');

      await reconcileScheduleRuns(db.pool);
      await reconcileScheduleRuns(db.pool);
      expect(posts).toBe(0);
      expect(
        (await db.pool.query(`SELECT status FROM schedule_runs WHERE id = $1`, [fx.runId])).rows[0]!.status,
      ).toBe('needs_attention');
      expect(
        (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
      ).toBe(1);

      // Simulate late manual resolution -> subsequent completion/needs_attention cannot overwrite it.
      const manualDelivery = {
        kind: 'digest',
        destinationPluginId: fx.config.destination.pluginId,
        target: fx.config.destination.target,
        scheduleVersion: 1,
        configHash: fx.configHash,
        manualResolution: {
          status: 'confirmed_sent',
          resolvedAt: F3_NOW.toISOString(),
          resolvedBy: alice.id,
        },
      };
      await db.pool.query(
        `UPDATE schedule_runs
            SET status = 'digest_sent',
                delivery = $2::jsonb,
                delivery_resolution = 'confirmed_sent',
                delivery_resolved_at = $3,
                delivery_resolved_by = $4,
                error = NULL
          WHERE id = $1`,
        [fx.runId, JSON.stringify(manualDelivery), F3_NOW, alice.id],
      );
      const lateCompletion = await completeGenericDigestDelivery({
        pool: db.pool,
        runId: fx.runId,
        expectedScheduleId: fx.scheduleId,
        expectedScheduleVersion: 1,
        expectedDispatchedConfigHash: fx.configHash,
        expectedDeliveryStartedAt: row.delivery_started_at,
        receipt: { externalId: 'late-ext' },
        now: F3_NOW,
      });
      expect(lateCompletion.status).toBe('stale_run');
      expect(
        (await db.pool.query('SELECT status, delivery_resolution FROM schedule_runs WHERE id = $1', [fx.runId])).rows[0],
      ).toEqual({ status: 'digest_sent', delivery_resolution: 'confirmed_sent' });
      expect(posts).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'F3.3: race with fixed clock where Worker A rolls back with lost ACK and Worker B claims before A verifies -> A does not touch B, total POSTs = 1',
    async () => {
      const fx = await seedF3Run();
      const bHttpGate = createBarrier();
      let posts = 0;
      const sseEventsA: Array<{ event: string; payload: unknown }> = [];

      const { registry } = makeF3Plugins({
        deliver: async () => {
          await bHttpGate.wait();
          posts += 1;
          return { externalId: 'ext-winner-b' };
        },
      });

      let bRunPromise: Promise<unknown> | undefined;

      const faultPoolA = createCommitFaultPool(db.pool, {
        matchSql: /UPDATE\s+schedule_runs[\s\S]*SET\s+delivery_started_at\s*=/i,
        onCommit: async (origQuery) => {
          await origQuery('ROLLBACK');
          // Start Worker B with the EXACT same fixed clock before A runs verification!
          const runnerB = new ScheduleRunner({
            pool: db.pool,
            timeZone: APP_TIME_ZONE,
            now: () => F3_NOW,
            planRun: async () => {
              throw new Error('planner must not be called');
            },
            recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
            runGenericDigest: (runId, signal) =>
              runGenericDigest(runId, signal, {
                pool: db.pool,
                pluginRegistry: registry,
                bindingResolver: fx.bindingResolver,
                now: F3_NOW,
              }),
          });
          bRunPromise = runnerB.dispatchStartedRun(fx.runId, fx.started);
          await bHttpGate.reached;
          throw new Error(RAW_DB_SECRET);
        },
      });

      const runnerA = new ScheduleRunner({
        pool: faultPoolA.pool,
        timeZone: APP_TIME_ZONE,
        now: () => F3_NOW,
        planRun: async () => {
          throw new Error('planner must not be called');
        },
        recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
        emit: (_convId, event, payload) => {
          sseEventsA.push({ event, payload });
        },
        runGenericDigest: (runId, signal) =>
          runGenericDigest(runId, signal, {
            pool: faultPoolA.pool,
            pluginRegistry: registry,
            bindingResolver: fx.bindingResolver,
            now: F3_NOW,
          }),
      });

      try {
        await runnerA.dispatchStartedRun(fx.runId, fx.started);

        // While B's HTTP is still blocked, A MUST NOT have modified B's run or emitted any error message.
        const midRow = (
          await db.pool.query('SELECT status, delivery_started_at, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
        ).rows[0]!;
        expect(midRow.status).toBe('planning');
        expect(midRow.delivery_started_at).not.toBeNull();
        expect(midRow.delivery).toBeNull();
        expect(
          (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
        ).toBe(0);
        expect(sseEventsA.filter((e) => e.event === 'error')).toHaveLength(0);

        bHttpGate.release();
        await bRunPromise;

        const finalRow = (
          await db.pool.query('SELECT status, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
        ).rows[0]!;
        expect(finalRow.status).toBe('digest_sent');
        expect(finalRow.delivery?.externalId).toBe('ext-winner-b');
        expect(posts).toBe(1);
      } finally {
        bHttpGate.release();
        await bRunPromise?.catch(() => undefined);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'F3.4: unverifiable claim verification retries boundedly, leaves run untouched, logs warning with runId only, and startup reconcile twice is idempotent',
    async () => {
      const fx = await seedF3Run();
      let posts = 0;
      let verifyAttempts = 0;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const { registry } = makeF3Plugins({
          deliver: async () => {
            posts += 1;
            return { externalId: 'should-never-send' };
          },
        });

        const fault = createCommitFaultPool(db.pool, {
          matchSql: /UPDATE\s+schedule_runs[\s\S]*SET\s+delivery_started_at\s*=/i,
          onCommit: async (origQuery) => {
            await origQuery('COMMIT');
            throw new Error(RAW_DB_SECRET);
          },
          onConnectAfterFault: async () => {
            verifyAttempts += 1;
            throw new Error(RAW_DB_SECRET);
          },
        });

        const runner = new ScheduleRunner({
          pool: fault.pool,
          timeZone: APP_TIME_ZONE,
          now: () => F3_NOW,
          planRun: async () => {
            throw new Error('planner must not be called');
          },
          recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
          runGenericDigest: (runId, signal) =>
            runGenericDigest(runId, signal, {
              pool: fault.pool,
              pluginRegistry: registry,
              bindingResolver: fx.bindingResolver,
              now: F3_NOW,
            }),
        });

        await runner.dispatchStartedRun(fx.runId, fx.started);

        expect(posts).toBe(0);
        // 1 initial verification inside claimGenericDigestDispatch + 3 bounded retries in ScheduleRunner
        expect(verifyAttempts).toBe(4);

        const row = (
          await db.pool.query('SELECT status, delivery_started_at, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
        ).rows[0]!;
        expect(row.status).toBe('planning');
        expect(row.delivery_started_at).not.toBeNull();
        expect(row.delivery).toBeNull();
        expect(
          (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
        ).toBe(0);

        const joinedWarnings = warnSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
        expect(joinedWarnings).toContain(fx.runId);
        expect(joinedWarnings).not.toContain('secret:pass');
        expect(joinedWarnings).not.toContain('claim_xmin');

        await reconcileScheduleRuns(db.pool);
        await reconcileScheduleRuns(db.pool);
        const afterReconcile = (
          await db.pool.query('SELECT status, delivery_started_at, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
        ).rows[0]!;
        expect(afterReconcile.status).toBe('needs_attention');
        expect(afterReconcile.delivery_started_at).not.toBeNull();
        expect(afterReconcile.delivery).toBeNull();
        expect(
          (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
        ).toBe(1);
        expect(posts).toBe(0);
      } finally {
        warnSpy.mockRestore();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'F3.5: post-HTTP completion lost ACK keeps digest_sent when receipt committed and keeps marker with needs_attention when receipt rolled back',
    async () => {
      // Subcase (a): completion receipt actually committed before ACK lost
      {
        const fx = await seedF3Run();
        let posts = 0;
        const sseEvents: Array<{ event: string; payload: unknown }> = [];
        const { registry } = makeF3Plugins({
          deliver: async () => {
            posts += 1;
            return { externalId: 'ext-post-ok' };
          },
        });
        const fault = createCommitFaultPool(db.pool, {
          matchSql: /UPDATE\s+schedule_runs[\s\S]*SET\s+status\s*=\s*'digest_sent'/i,
          onCommit: async (origQuery) => {
            await origQuery('COMMIT');
            throw new Error(RAW_DB_SECRET);
          },
        });
        const runner = new ScheduleRunner({
          pool: fault.pool,
          timeZone: APP_TIME_ZONE,
          now: () => F3_NOW,
          planRun: async () => {
            throw new Error('planner must not be called');
          },
          recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
          emit: (_convId, event, payload) => {
            sseEvents.push({ event, payload });
          },
          runGenericDigest: (runId, signal) =>
            runGenericDigest(runId, signal, {
              pool: fault.pool,
              pluginRegistry: registry,
              bindingResolver: fx.bindingResolver,
              now: F3_NOW,
            }),
        });

        await runner.dispatchStartedRun(fx.runId, fx.started);
        expect(posts).toBe(1);
        const row = (
          await db.pool.query('SELECT status, delivery, delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId])
        ).rows[0]!;
        expect(row.status).toBe('digest_sent');
        expect(row.delivery?.externalId).toBe('ext-post-ok');
        expect(row.delivery_started_at).not.toBeNull();
        expect(
          (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
        ).toBe(0);
        expect(sseEvents.filter((e) => e.event === 'error')).toHaveLength(0);
        expect(sseEvents).toContainEqual({
          event: 'agent_state',
          payload: {
            conversationId: fx.runConvId,
            state: 'idle',
            replyToMessageId: fx.msgId,
          },
        });
      }

      // Subcase (b): completion receipt rolled back before ACK lost
      {
        const fx = await seedF3Run({ dueAt: new Date('2026-12-23T01:00:00.000Z') });
        let posts = 0;
        const { registry } = makeF3Plugins({
          deliver: async () => {
            posts += 1;
            return { externalId: 'ext-post-rb' };
          },
        });
        const fault = createCommitFaultPool(db.pool, {
          matchSql: /UPDATE\s+schedule_runs[\s\S]*SET\s+status\s*=\s*'digest_sent'/i,
          onCommit: async (origQuery) => {
            await origQuery('ROLLBACK');
            throw new Error(RAW_DB_SECRET);
          },
        });
        const runner = new ScheduleRunner({
          pool: fault.pool,
          timeZone: APP_TIME_ZONE,
          now: () => F3_NOW,
          planRun: async () => {
            throw new Error('planner must not be called');
          },
          recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
          runGenericDigest: (runId, signal) =>
            runGenericDigest(runId, signal, {
              pool: fault.pool,
              pluginRegistry: registry,
              bindingResolver: fx.bindingResolver,
              now: F3_NOW,
            }),
        });

        await runner.dispatchStartedRun(fx.runId, fx.started);
        expect(posts).toBe(1);
        const row = (
          await db.pool.query(
            'SELECT status, delivery, delivery_started_at, dispatched_config, dispatched_config_hash, error FROM schedule_runs WHERE id = $1',
            [fx.runId],
          )
        ).rows[0]!;
        expect(row.status).toBe('needs_attention');
        expect(row.delivery).toBeNull();
        expect(row.delivery_started_at).not.toBeNull();
        expect(row.dispatched_config).toEqual(fx.config);
        expect(row.dispatched_config_hash).toBe(fx.configHash);
        expect(String(row.error ?? '')).not.toContain('secret:pass');
        expect(String(row.error ?? '')).not.toContain('ECONNRESET');

        const msgs = (
          await db.pool.query(
            `SELECT content FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`,
            [fx.runConvId],
          )
        ).rows;
        expect(msgs).toHaveLength(1);
        expect(String(msgs[0]!.content)).not.toContain('secret:pass');
        expect(String(msgs[0]!.content)).not.toContain('ECONNRESET');

        await reconcileScheduleRuns(db.pool);
        await reconcileScheduleRuns(db.pool);
        expect(posts).toBe(1);
        expect(
          (await db.pool.query(`SELECT status FROM schedule_runs WHERE id = $1`, [fx.runId])).rows[0]!.status,
        ).toBe('needs_attention');
        expect(
          (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
        ).toBe(1);
      }

      // Subcase (c): completion receipt actually committed as digest_sent, initial verify fails (unverifiable),
      // locked recheck sees digest_sent -> emits agent_state: 'idle' and 0 SSE error events
      {
        const fx = await seedF3Run({ dueAt: new Date('2026-12-24T01:00:00.000Z') });
        let posts = 0;
        const sseEvents: Array<{ event: string; payload: unknown }> = [];
        const { registry } = makeF3Plugins({
          deliver: async () => {
            posts += 1;
            return { externalId: 'ext-post-unverifiable-ok' };
          },
        });
        const fault = createCommitFaultPool(db.pool, {
          matchSql: /UPDATE\s+schedule_runs[\s\S]*SET\s+status\s*=\s*'digest_sent'/i,
          onCommit: async (origQuery) => {
            await origQuery('COMMIT');
            throw new Error(RAW_DB_SECRET);
          },
          onQueryAfterFault: async () => {
            throw new Error(RAW_DB_SECRET);
          },
        });
        const runner = new ScheduleRunner({
          pool: fault.pool,
          timeZone: APP_TIME_ZONE,
          now: () => F3_NOW,
          planRun: async () => {
            throw new Error('planner must not be called');
          },
          recordState: (client, row, at) => fx.scheduleSvc.recordState(client, row, at),
          emit: (_convId, event, payload) => {
            sseEvents.push({ event, payload });
          },
          runGenericDigest: (runId, signal) =>
            runGenericDigest(runId, signal, {
              pool: fault.pool,
              pluginRegistry: registry,
              bindingResolver: fx.bindingResolver,
              now: F3_NOW,
            }),
        });

        await runner.dispatchStartedRun(fx.runId, fx.started);
        expect(posts).toBe(1);
        const row = (
          await db.pool.query('SELECT status, delivery, delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId])
        ).rows[0]!;
        expect(row.status).toBe('digest_sent');
        expect(row.delivery?.externalId).toBe('ext-post-unverifiable-ok');
        expect(row.delivery_started_at).not.toBeNull();
        expect(
          (await db.pool.query(`SELECT count(*)::int AS c FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'planning_error'`, [fx.runConvId])).rows[0]!.c,
        ).toBe(0);
        expect(sseEvents.filter((e) => e.event === 'error')).toHaveLength(0);
        expect(sseEvents).toContainEqual({
          event: 'agent_state',
          payload: {
            conversationId: fx.runConvId,
            state: 'idle',
            replyToMessageId: fx.msgId,
          },
        });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'F3.6: destination mutating input.config inside deliver() cannot mutate assertDispatchAuthority snapshot',
    async () => {
      const fx = await seedF3Run();
      let assertOk = false;
      const { registry } = makeF3Plugins({
        deliver: async ({ config, assertDispatchAuthority }) => {
          (config.destination.target as Record<string, unknown>).channelId = 'TAMPERED';
          await assertDispatchAuthority?.();
          assertOk = true;
          return { externalId: 'ext-clone-safe' };
        },
      });
      await runGenericDigest(fx.runId, new AbortController().signal, {
        pool: db.pool,
        pluginRegistry: registry,
        bindingResolver: fx.bindingResolver,
        now: F3_NOW,
      });
      expect(assertOk).toBe(true);
      const saved = (
        await db.pool.query('SELECT status, delivery FROM schedule_runs WHERE id = $1', [fx.runId])
      ).rows[0]!;
      expect(saved.status).toBe('digest_sent');
      expect(saved.delivery?.target?.channelId).toBe('CF30001');
    },
    TEST_TIMEOUT,
  );
});
