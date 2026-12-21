import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DigestInput,
  GenericDigestConfigV1,
  ScheduleRecurrence,
  ScheduleResponse,
  ServicePlugin,
} from '@wap/tool-schemas';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import { ScheduleRepo } from '../../src/db/repositories/schedule-repo.js';
import {
  claimGenericDigestDispatch,
  failGenericDigestRunBeforeDispatch,
  snapshotGenericDigestCredentialIds,
} from '../../src/services/schedules/delivery-recovery.js';
import {
  buildGenericDigestCandidate,
  digestHash,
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

        const doubleFaultPool = new Proxy(db.pool, {
          get(target, prop, receiver) {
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
                          await origQuery(...args);
                          broken = true;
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
});
