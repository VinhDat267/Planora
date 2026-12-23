import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { encryptCredentials } from '@wap/tool-adapters';
import type {
  CalendarDigestConfig,
  DigestInput,
  ScheduleRecurrence,
  ScheduleResponse,
  ServicePlugin,
  SheetsDigestConfigV2,
} from '@wap/tool-schemas';
import {
  claimGenericDigestDispatch,
} from '../../src/services/schedules/delivery-recovery.js';
import { buildGenericDigestCandidate } from '../../src/services/schedules/generic-digest-candidate.js';
import { createGenericDigestRunner } from '../../src/services/schedules/generic-digest-runner.js';
import {
  clearDigestDeliveryMarker,
  DigestLockLinkageChangedError,
  lockDigestRun,
  lockDigestRunWithContext,
  lockDigestSchedule,
  withDigestLockRetry,
} from '../../src/services/schedules/digest-locks.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import { ScheduleRepo } from '../../src/db/repositories/schedule-repo.js';
import { computeCalendarDigestHash } from '../../src/services/schedules/calendar-digest-candidate.js';
import { createCalendarDigestExecutor } from '../../src/services/schedules/calendar-digest-runner.js';
import { ScheduleRunner } from '../../src/services/schedules/schedule-runner.js';
import { ScheduleConflict, ScheduleService } from '../../src/services/schedules/schedule-service.js';
import { SheetsDigestRunner } from '../../src/services/schedules/sheets-digest-runner.js';
import {
  captureScheduleArtifact,
  guardScheduleArtifact,
  prelockScheduleArtifacts,
  scheduleRegistry,
} from '../../src/services/slack/slack-schedule-lineage.js';
import { certifyScheduleFixture } from '../../src/services/slack/slack-schedule-origin.js';
import { createMigratedSchema } from '../helpers/gmail-test-db.js';
import {
  DIGEST_TEST_ENC_KEY,
  createDigestProviderSpy,
  insertTestSheetsDigestSchedule,
  seedSheetsDigestTenants,
} from '../helpers/sheets-digest-tenant-fixtures.js';

type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
type Person = Awaited<ReturnType<Db['person']>>;

const TEST_TIMEOUT = 15_000;

async function getBackendPid(client: pg.PoolClient): Promise<number> {
  const res = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return res.rows[0]!.pid;
}

async function waitForBlockedBy(
  observer: pg.PoolClient,
  waiterPid: number,
  blockerPid: number,
): Promise<void> {
  await vi.waitFor(
    async () => {
      const res = await observer.query<{ blockers: number[] }>(
        'SELECT pg_blocking_pids($1) AS blockers',
        [waiterPid],
      );
      expect(res.rows[0]?.blockers ?? []).toContain(blockerPid);
    },
    { timeout: 5_000, interval: 15 },
  );
}

/**
 * Returns relation locks stronger than plain AccessShareLock held by `pid`
 * on tables in the current test schema (e.g. RowShareLock from FOR UPDATE).
 */
async function getHeldTableRowLocks(
  observer: pg.PoolClient,
  pid: number,
): Promise<Array<{ table: string; mode: string; granted: boolean }>> {
  const res = await observer.query<{ relname: string; mode: string; granted: boolean }>(
    `SELECT c.relname, l.mode, l.granted
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE l.pid = $1
        AND n.nspname = current_schema()
        AND c.relkind = 'r'
        AND l.locktype = 'relation'
        AND l.mode <> 'AccessShareLock'
      ORDER BY c.relname, l.mode`,
    [pid],
  );
  return res.rows.map((r) => ({ table: r.relname, mode: r.mode, granted: r.granted }));
}

async function getAllActiveLocksForPid(
  observer: pg.PoolClient,
  pid: number,
): Promise<Array<{ locktype: string; table: string | null; mode: string; granted: boolean }>> {
  const res = await observer.query<{
    locktype: string;
    relname: string | null;
    mode: string;
    granted: boolean;
  }>(
    `SELECT l.locktype, c.relname, l.mode, l.granted
       FROM pg_locks l
       LEFT JOIN pg_class c ON c.oid = l.relation
       LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE l.pid = $1
        AND (
          l.locktype IN ('tuple', 'transactionid')
          OR (l.locktype = 'relation' AND n.nspname = current_schema() AND c.relkind = 'r' AND l.mode <> 'AccessShareLock')
        )
      ORDER BY l.locktype, c.relname, l.mode`,
    [pid],
  );
  return res.rows.map((r) => ({
    locktype: r.locktype,
    table: r.relname,
    mode: r.mode,
    granted: r.granted,
  }));
}

async function getTupleLocksForPid(
  observer: pg.PoolClient,
  pid: number,
): Promise<Array<{ mode: string; granted: boolean }>> {
  const res = await observer.query<{ mode: string; granted: boolean }>(
    `SELECT mode, granted
       FROM pg_locks
      WHERE pid = $1
        AND locktype = 'tuple'`,
    [pid],
  );
  return res.rows;
}

async function getConversationTableLocks(
  observer: pg.PoolClient,
  pid: number,
): Promise<Array<{ mode: string; granted: boolean }>> {
  const res = await observer.query<{ mode: string; granted: boolean }>(
    `SELECT l.mode, l.granted
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE l.pid = $1
        AND n.nspname = current_schema()
        AND l.locktype = 'relation'
        AND c.relname = 'conversations'
      ORDER BY l.mode`,
    [pid],
  );
  return res.rows;
}

/**
 * Probes whether a specific row is currently row-locked by another transaction
 * using an immediate `FOR UPDATE NOWAIT` inside a rolled-back probe TX.
 */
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

describe('H-13 digest lifecycle lock order on PostgreSQL 16', () => {
  let db: Db;
  let owner: Person;

  async function seedConversation(opts?: {
    userId?: string;
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    workspaceId?: string | null;
  }): Promise<string> {
    const userId = opts?.userId ?? owner.id;
    const workspaceMode = opts?.workspaceMode ?? 'personal';
    const workspaceId = opts?.workspaceId ?? null;
    const res = await db.pool.query<{ id: string }>(
      `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [userId, workspaceMode, workspaceId],
    );
    return res.rows[0]!.id;
  }

  async function seedScheduleAndRun(opts?: {
    userId?: string;
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    workspaceId?: string | null;
    runConvMode?: 'distinct' | 'same' | 'null';
  }): Promise<{
    scheduleConvId: string;
    scheduleId: string;
    runId: string;
    runConvId: string | null;
  }> {
    const userId = opts?.userId ?? owner.id;
    const workspaceMode = opts?.workspaceMode ?? 'personal';
    const workspaceId = opts?.workspaceId ?? null;
    const runConvMode = opts?.runConvMode ?? 'distinct';

    const scheduleConvId = await seedConversation({ userId, workspaceMode, workspaceId });
    const scheduleRes = await db.pool.query<{ id: string }>(
      `INSERT INTO schedules(
         user_id, conv_id, name, request, recurrence, services, status, next_run_at,
         workspace_mode, workspace_id
       )
       VALUES (
         $1, $2, 'Digest H-13', 'Tong hop bao cao', '{"type":"daily","time":"08:00"}'::jsonb,
         ARRAY[]::text[], 'active', now() + interval '1 hour', $3, $4
       )
       RETURNING id`,
      [userId, scheduleConvId, workspaceMode, workspaceId],
    );
    const scheduleId = scheduleRes.rows[0]!.id;

    let runConvId: string | null = null;
    if (runConvMode === 'distinct') {
      runConvId = await seedConversation({ userId, workspaceMode, workspaceId });
    } else if (runConvMode === 'same') {
      runConvId = scheduleConvId;
    }

    const runRes = await db.pool.query<{ id: string }>(
      `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status, conv_id)
       VALUES ($1, 1, 'scheduled', now(), 'planning', $2)
       RETURNING id`,
      [scheduleId, runConvId],
    );
    const runId = runRes.rows[0]!.id;

    return { scheduleConvId, scheduleId, runId, runConvId };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_lock_order');
  }, 30_000);

  beforeEach(async () => {
    await db.pool.query('DELETE FROM schedule_runs; DELETE FROM schedules;');
    owner = await db.person('Chủ lịch H-13');
  });

  afterAll(async () => {
    await db?.close();
  });

  it(
    'Case 1: blocks on conversations(schedule.conv_id) first with zero locks on schedules, schedule_runs, or conversations(run.conv_id)',
    async () => {
      const { scheduleConvId, scheduleId, runId, runConvId } = await seedScheduleAndRun({
        runConvMode: 'distinct',
      });
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: Promise<void> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [
          scheduleConvId,
        ]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRun(clientB, runId);

        await waitForBlockedBy(observer, pidB, pidA);

        const heldByB = await getHeldTableRowLocks(observer, pidB);
        expect(heldByB.map((l) => l.table)).toEqual(['conversations']);
        expect(heldByB.some((l) => l.table === 'schedules')).toBe(false);
        expect(heldByB.some((l) => l.table === 'schedule_runs')).toBe(false);

        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(false);

        await clientA.query('COMMIT');
        await lockBPromise;

        // Now B holds all 4 locks in H-13 order.
        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(true);

        await clientB.query('COMMIT');
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 2: already holds conversations(schedule.conv_id) when blocked on schedules, with zero locks on schedule_runs or conversations(run.conv_id)',
    async () => {
      const { scheduleConvId, scheduleId, runId, runConvId } = await seedScheduleAndRun({
        runConvMode: 'distinct',
      });
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: Promise<void> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [scheduleId]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRun(clientB, runId);

        await waitForBlockedBy(observer, pidB, pidA);

        const heldByB = await getHeldTableRowLocks(observer, pidB);
        expect(heldByB.map((l) => l.table)).toEqual(['conversations', 'schedules']);
        expect(heldByB.some((l) => l.table === 'schedule_runs')).toBe(false);

        // B already locked conversations(schedule.conv_id), and has NOT locked run or run.conv_id.
        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(false);

        await clientA.query('COMMIT');
        await lockBPromise;

        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(true);

        await clientB.query('COMMIT');
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 3: already holds conversations(schedule.conv_id) and schedules when blocked on schedule_runs, with zero lock on conversations(run.conv_id)',
    async () => {
      const { scheduleConvId, scheduleId, runId, runConvId } = await seedScheduleAndRun({
        runConvMode: 'distinct',
      });
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: Promise<void> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM schedule_runs WHERE id = $1 FOR UPDATE', [runId]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRun(clientB, runId);

        await waitForBlockedBy(observer, pidB, pidA);

        const heldByB = await getHeldTableRowLocks(observer, pidB);
        expect(heldByB.map((l) => l.table)).toEqual([
          'conversations',
          'schedule_runs',
          'schedules',
        ]);

        // Prefix locked by B, suffix conversations(run.conv_id) still unlocked.
        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(false);

        await clientA.query('COMMIT');
        await lockBPromise;

        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(true);

        await clientB.query('COMMIT');
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 4: already holds conversations(schedule.conv_id), schedules, and schedule_runs when blocked on conversations(run.conv_id)',
    async () => {
      const { scheduleConvId, scheduleId, runId, runConvId } = await seedScheduleAndRun({
        runConvMode: 'distinct',
      });
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: Promise<void> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [runConvId!]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRun(clientB, runId);

        await waitForBlockedBy(observer, pidB, pidA);

        const heldByB = await getHeldTableRowLocks(observer, pidB);
        expect(heldByB.map((l) => l.table)).toEqual([
          'conversations',
          'schedule_runs',
          'schedules',
        ]);

        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);

        await clientA.query('COMMIT');
        await lockBPromise;

        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(true);

        await clientB.query('COMMIT');
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 5: acquires cleanly without double-lock or deadlock when run.conv_id === schedule.conv_id',
    async () => {
      const { scheduleConvId, scheduleId, runId } = await seedScheduleAndRun({
        runConvMode: 'same',
      });
      const client = await db.pool.connect();
      const observer = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const locked = await lockDigestRunWithContext(client, runId);
        expect(locked).not.toBeNull();
        expect(locked!.scheduleConv.id).toBe(scheduleConvId);
        expect(locked!.schedule.id).toBe(scheduleId);
        expect(locked!.run.id).toBe(runId);
        expect(locked!.runConv?.id).toBe(scheduleConvId);
        expect(locked!.lockedConvIds).toEqual([scheduleConvId]);

        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);

        // Calling lockDigestRun in the same TX is also re-entrant and deadlock-free.
        await expect(lockDigestRun(client, runId)).resolves.toBeUndefined();
        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        client.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 6: locks conversations(schedule.conv_id) -> schedules -> schedule_runs cleanly when run.conv_id IS NULL',
    async () => {
      const { scheduleConvId, scheduleId, runId } = await seedScheduleAndRun({
        runConvMode: 'null',
      });
      const client = await db.pool.connect();
      const observer = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const locked = await lockDigestRunWithContext(client, runId);
        expect(locked).not.toBeNull();
        expect(locked!.scheduleConv.id).toBe(scheduleConvId);
        expect(locked!.schedule.id).toBe(scheduleId);
        expect(locked!.run.id).toBe(runId);
        expect(locked!.run.conv_id).toBeNull();
        expect(locked!.runConv).toBeNull();
        expect(locked!.lockedConvIds).toEqual([scheduleConvId]);

        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);

        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        client.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 7a: locks newly attached conversations(run.conv_id) in valid H-13 order when run.conv_id transitions NULL -> convB while waiting on schedules',
    async () => {
      const { scheduleConvId, scheduleId, runId } = await seedScheduleAndRun({
        runConvMode: 'null',
      });
      const attachedConvId = await seedConversation();
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: ReturnType<typeof lockDigestRunWithContext> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [scheduleId]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRunWithContext(clientB, runId);

        await waitForBlockedBy(observer, pidB, pidA);

        // Attach run.conv_id while B is waiting on schedules.
        await clientA.query('UPDATE schedule_runs SET conv_id = $2 WHERE id = $1', [
          runId,
          attachedConvId,
        ]);
        await clientA.query('COMMIT');

        const locked = await lockBPromise;
        expect(locked).not.toBeNull();
        expect(locked!.run.conv_id).toBe(attachedConvId);
        expect(locked!.runConv?.id).toBe(attachedConvId);
        expect(locked!.lockedConvIds).toEqual([scheduleConvId, attachedConvId]);

        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'conversations', attachedConvId)).toBe(true);

        await clientB.query('COMMIT');
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 7b: throws DigestLockLinkageChangedError when schedule.conv_id moves while waiting, holds zero locks after ROLLBACK, and retries cleanly via withDigestLockRetry',
    async () => {
      const { scheduleConvId: oldConvId, scheduleId, runId, runConvId } = await seedScheduleAndRun({
        runConvMode: 'distinct',
      });
      const movedConvId = await seedConversation();
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: Promise<void> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [oldConvId]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRun(clientB, runId);

        await waitForBlockedBy(observer, pidB, pidA);

        await clientA.query('UPDATE schedules SET conv_id = $2 WHERE id = $1', [
          scheduleId,
          movedConvId,
        ]);
        await clientA.query('COMMIT');

        await expect(lockBPromise).rejects.toMatchObject({
          name: 'DigestLockLinkageChangedError',
          code: 'DIGEST_LOCK_LINKAGE_CHANGED',
          reason: 'schedule_conversation_changed',
        });

        await clientB.query('ROLLBACK');

        // After ROLLBACK, B holds zero row/transaction locks anywhere in pg_locks.
        expect(await getAllActiveLocksForPid(observer, pidB)).toEqual([]);
        expect(await isRowLockedNowait(observer, 'conversations', oldConvId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'conversations', movedConvId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(false);

        // Verify withDigestLockRetry rolls back and retries cleanly on another mid-wait move.
        const thirdConvId = await seedConversation();
        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [movedConvId]);

        let attempts = 0;
        const retryPromise = withDigestLockRetry(db.pool, async (txClient) => {
          attempts++;
          return lockDigestRunWithContext(txClient, runId);
        });

        await vi.waitFor(
          async () => {
            const blocked = await observer.query<{ count: number }>(
              `SELECT count(*)::int AS count
                 FROM pg_stat_activity
                WHERE pid <> $1 AND $1 = ANY(pg_blocking_pids(pid))`,
              [pidA],
            );
            expect(blocked.rows[0]?.count).toBe(1);
          },
          { timeout: 5_000, interval: 15 },
        );

        await clientA.query('UPDATE schedules SET conv_id = $2 WHERE id = $1', [
          scheduleId,
          thirdConvId,
        ]);
        await clientA.query('COMMIT');

        const retried = await retryPromise;
        expect(attempts).toBe(2);
        expect(retried?.scheduleConv.id).toBe(thirdConvId);
        expect(retried?.lockedConvIds).toEqual([thirdConvId, runConvId!]);
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 7c: throws DigestLockLinkageChangedError when run.schedule_id changes while waiting on schedules and leaves zero locks after ROLLBACK',
    async () => {
      const first = await seedScheduleAndRun({ runConvMode: 'distinct' });
      const second = await seedScheduleAndRun({ runConvMode: 'null' });
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: Promise<void> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [
          first.scheduleId,
        ]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRun(clientB, first.runId);

        await waitForBlockedBy(observer, pidB, pidA);

        // Move run to second schedule while B waits on first schedule.
        await clientA.query('DELETE FROM schedule_runs WHERE id = $1', [second.runId]);
        await clientA.query('UPDATE schedule_runs SET schedule_id = $2 WHERE id = $1', [
          first.runId,
          second.scheduleId,
        ]);
        await clientA.query('COMMIT');

        await expect(lockBPromise).rejects.toBeInstanceOf(DigestLockLinkageChangedError);
        await expect(lockBPromise).rejects.toMatchObject({ reason: 'run_schedule_changed' });

        await clientB.query('ROLLBACK');
        expect(await getAllActiveLocksForPid(observer, pidB)).toEqual([]);
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 8: lockDigestSchedule schedule-only mode, skipLocked SAVEPOINT rollback (zero partial locks), and nowait fail-fast',
    async () => {
      const { scheduleConvId, scheduleId, runId, runConvId } = await seedScheduleAndRun({
        runConvMode: 'distinct',
      });
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let scheduleOnlyPromise: ReturnType<typeof lockDigestSchedule> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        // 8a: Schedule-only blocking mode locks conversations(schedule.conv_id) -> schedules only.
        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [scheduleId]);

        await clientB.query('BEGIN');
        scheduleOnlyPromise = lockDigestSchedule(clientB, scheduleId);
        await waitForBlockedBy(observer, pidB, pidA);

        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(false);

        await clientA.query('COMMIT');
        const lockedSched = await scheduleOnlyPromise;
        expect(lockedSched?.schedule.id).toBe(scheduleId);
        expect(lockedSched?.lockedConvIds).toEqual([scheduleConvId]);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(false);
        await clientB.query('COMMIT');

        // 8b: skipLocked when conversations(schedule.conv_id) is busy -> returns null immediately, 0 locks held.
        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [
          scheduleConvId,
        ]);

        await clientB.query('BEGIN');
        const skippedOnConv = await lockDigestSchedule(clientB, scheduleId, { skipLocked: true });
        expect(skippedOnConv).toBeNull();
        expect(await getHeldTableRowLocks(observer, pidB)).toEqual([]);
        expect(await getTupleLocksForPid(observer, pidB)).toEqual([]);
        expect(await getConversationTableLocks(observer, pidB)).toEqual([]);
        await clientB.query('ROLLBACK');
        expect(await getAllActiveLocksForPid(observer, pidB)).toEqual([]);
        await clientA.query('ROLLBACK');

        // 8c: skipLocked when schedules is busy (and conversations is free) -> SAVEPOINT rolls back
        // the partial conversations lock so B holds ZERO locks on conversations inside its open TX.
        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [scheduleId]);

        await clientB.query('BEGIN');
        const skippedOnSched = await lockDigestSchedule(clientB, scheduleId, { skipLocked: true });
        expect(skippedOnSched).toBeNull();
        expect(await getHeldTableRowLocks(observer, pidB)).toEqual([]);
        expect(await getTupleLocksForPid(observer, pidB)).toEqual([]);
        expect(await getConversationTableLocks(observer, pidB)).toEqual([]);
        // Prove empirically that conversations(schedule.conv_id) is NOT locked by B's open TX!
        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(false);
        await expect(
          clientA.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE NOWAIT', [
            scheduleConvId,
          ]),
        ).resolves.toMatchObject({ rowCount: 1 });
        await clientB.query('ROLLBACK');
        expect(await getAllActiveLocksForPid(observer, pidB)).toEqual([]);
        await clientA.query('ROLLBACK');

        // 8d: skipLocked on run when conversations(run.conv_id) is busy -> SAVEPOINT releases
        // conversations(schedule.conv_id), schedules, and schedule_runs in B's open TX.
        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [runConvId!]);

        await clientB.query('BEGIN');
        const skippedOnRunConv = await lockDigestRunWithContext(clientB, runId, {
          skipLocked: true,
        });
        expect(skippedOnRunConv).toBeNull();
        expect(await getHeldTableRowLocks(observer, pidB)).toEqual([]);
        expect(await getTupleLocksForPid(observer, pidB)).toEqual([]);
        expect(await getConversationTableLocks(observer, pidB)).toEqual([]);
        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(false);
        await clientB.query('ROLLBACK');
        expect(await getAllActiveLocksForPid(observer, pidB)).toEqual([]);
        await clientA.query('ROLLBACK');

        // 8e: nowait mode fails fast with 55P03 instead of waiting or deadlocking.
        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [scheduleId]);

        await clientB.query('BEGIN');
        await expect(
          lockDigestRunWithContext(clientB, runId, { nowait: true }),
        ).rejects.toMatchObject({ code: '55P03' });
        await clientB.query('ROLLBACK');
        await clientA.query('ROLLBACK');
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await scheduleOnlyPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'Case 9: composes cleanly with Slack prelockScheduleArtifacts/guardScheduleArtifact before H-13 and V1 users -> workspace_members -> service_credentials ORDER BY id ASC without deadlock',
    async () => {
      // Create an organization workspace + active membership + 2 credentials for V1 authority ordering.
      const wsRes = await db.pool.query<{ id: string }>(
        `INSERT INTO workspaces(name, invite_code, created_by)
         VALUES ('Org H-13', $1, $2)
         RETURNING id`,
        [`H13-${randomUUID().slice(0, 8)}`, owner.id],
      );
      const workspaceId = wsRes.rows[0]!.id;
      await db.pool.query(
        `INSERT INTO workspace_members(workspace_id, user_id, role, status)
         VALUES ($1, $2, 'admin', 'active')`,
        [workspaceId, owner.id],
      );

      const credA = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO service_credentials(service, user_id, workspace_id, config)
           VALUES ('pilot_a', $1, $2, 'v1:test:a')
           RETURNING id`,
          [owner.id, workspaceId],
        )
      ).rows[0]!.id;
      const credB = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO service_credentials(service, user_id, workspace_id, config)
           VALUES ('pilot_b', $1, $2, 'v1:test:b')
           RETURNING id`,
          [owner.id, workspaceId],
        )
      ).rows[0]!.id;
      const orderedCredIds = [credA, credB].sort();

      const { scheduleConvId, scheduleId, runId, runConvId } = await seedScheduleAndRun({
        workspaceMode: 'organization',
        workspaceId,
        runConvMode: 'distinct',
      });
      await certifyScheduleFixture(db.pool, scheduleId);

      // 9a: Concurrent Slack captureScheduleArtifact -> prelockScheduleArtifacts -> lockDigestRunWithContext -> guardScheduleArtifact.
      const registry = scheduleRegistry(db.pool);
      const runWithSlackGuards = async (role: 'run' | 'schedule') => {
        const c = await db.pool.connect();
        try {
          await c.query('BEGIN');
          const schedState = await captureScheduleArtifact(c, registry, 'schedules', scheduleId);
          const runState =
            role === 'run'
              ? await captureScheduleArtifact(c, registry, 'schedule_runs', runId)
              : null;
          await prelockScheduleArtifacts(c, registry, [schedState, runState]);

          if (role === 'run') {
            const locked = await lockDigestRunWithContext(c, runId);
            expect(locked?.schedule.id).toBe(scheduleId);
            expect(locked?.run.id).toBe(runId);
            const gSched = await guardScheduleArtifact(c, registry, schedState!, 'planning', 'UPDATE');
            const gRun = await guardScheduleArtifact(c, registry, runState!, 'planning', 'UPDATE');
            expect(gSched.allowed).toBe(true);
            expect(gRun.allowed).toBe(true);
          } else {
            const locked = await lockDigestSchedule(c, scheduleId);
            expect(locked?.schedule.id).toBe(scheduleId);
            const gSched = await guardScheduleArtifact(c, registry, schedState!, 'planning', 'UPDATE');
            expect(gSched.allowed).toBe(true);
          }

          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          c.release();
        }
      };

      await expect(
        Promise.all([runWithSlackGuards('run'), runWithSlackGuards('schedule')]),
      ).resolves.toHaveLength(2);

      // 9b: V1 authority ordering inside afterScheduleLock:
      // conversations(schedule.conv_id) -> schedules -> users -> workspace_members ->
      // service_credentials ORDER BY id ASC -> schedule_runs -> conversations(run.conv_id).
      const clientA = await db.pool.connect();
      const clientB = await db.pool.connect();
      const observer = await db.pool.connect();
      let lockBPromise: ReturnType<typeof lockDigestRunWithContext> | undefined;
      try {
        const pidA = await getBackendPid(clientA);
        const pidB = await getBackendPid(clientB);

        // Hold the second credential in ascending UUID order.
        await clientA.query('BEGIN');
        await clientA.query('SELECT id FROM service_credentials WHERE id = $1 FOR UPDATE', [
          orderedCredIds[1],
        ]);

        await clientB.query('BEGIN');
        lockBPromise = lockDigestRunWithContext(clientB, runId, {
          afterScheduleLock: async ({ schedule }) => {
            await clientB.query('SELECT status FROM users WHERE id = $1 FOR SHARE', [
              schedule.user_id,
            ]);
            await clientB.query(
              'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE',
              [schedule.workspace_id, schedule.user_id],
            );
            await clientB.query(
              'SELECT id FROM service_credentials WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR SHARE',
              [orderedCredIds],
            );
          },
        });

        await waitForBlockedBy(observer, pidB, pidA);

        // B already locked conversations(schedule.conv_id) and schedules, and has NOT yet locked schedule_runs or conversations(run.conv_id).
        expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedules', scheduleId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(false);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(false);

        await clientA.query('COMMIT');
        const locked = await lockBPromise;
        expect(locked?.schedule.id).toBe(scheduleId);
        expect(locked?.run.id).toBe(runId);
        expect(locked?.runConv?.id).toBe(runConvId);

        expect(await isRowLockedNowait(observer, 'schedule_runs', runId)).toBe(true);
        expect(await isRowLockedNowait(observer, 'conversations', runConvId!)).toBe(true);

        await clientB.query('COMMIT');
      } finally {
        await clientA.query('ROLLBACK').catch(() => undefined);
        await lockBPromise?.catch(() => undefined);
        await clientB.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        clientA.release();
        clientB.release();
        observer.release();
      }
    },
    TEST_TIMEOUT,
  );
});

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

describe('T2 · Serialized schedule mutations, due run creation, and barrier races on PostgreSQL 16', () => {
  const TZ = 'Asia/Ho_Chi_Minh';
  const ENC_KEY = '0123456789abcdef0123456789abcdef';
  let db: Db;
  let owner: Person;
  const runners: ScheduleRunner[] = [];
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

  async function waitForAnyBlockedBy(observer: pg.PoolClient, blockerPid: number): Promise<number> {
    let waiterPid = 0;
    await vi.waitFor(
      async () => {
        const res = await observer.query<{ pid: number }>(
          `SELECT pid
             FROM pg_stat_activity
            WHERE pid <> $1 AND $1 = ANY(pg_blocking_pids(pid))`,
          [blockerPid],
        );
        expect(res.rows.length).toBeGreaterThanOrEqual(1);
        waiterPid = res.rows[0]!.pid;
      },
      { timeout: 5_000, interval: 15 },
    );
    return waiterPid;
  }

  async function seedCalendarCredentials(): Promise<{ calCredId: string }> {
    const creds = new CredentialRepo(db.pool, ENC_KEY);
    const cal = await creds.saveCredentials(
      'mycalendar',
      encryptCredentials(
        {
          refreshToken: 'ref-t2',
          email: 't2@example.test',
          selectedCalendars: [{ id: 'work@example.test', summary: 'Work' }],
          allowedScope: { calendars: ['work@example.test'] },
        },
        ENC_KEY,
      ),
      owner.id,
    );
    await creds.saveCredentials(
      'slack',
      encryptCredentials(
        { botToken: 'xoxb-t2-fixture', allowedScope: { channels: ['C0123456789'] } },
        ENC_KEY,
      ),
      null,
    );
    return { calCredId: cal.id };
  }

  async function seedCalendarDigestSchedule(opts: {
    calCredId: string;
    recurrence: ScheduleRecurrence;
    nextRunAt: Date | null;
    status?: 'active' | 'paused' | 'completed' | 'cancelled';
    name?: string;
  }) {
    const convId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, 'personal', NULL)
         RETURNING id`,
        [owner.id],
      )
    ).rows[0]!.id;
    const config: CalendarDigestConfig = {
      version: 1,
      source: 'mycalendar',
      credentialId: opts.calCredId,
      email: 't2@example.test',
      calendars: [{ id: 'work@example.test', summary: 'Work' }],
      destination: { service: 'slack', channelId: 'C0123456789', channelName: 'general' },
      windowHours: 24,
      includeSummary: false,
    };
    const configHash = computeCalendarDigestHash(config);
    const row = (
      await db.pool.query(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, next_run_at,
           workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
         )
         VALUES (
           $1, $2, $3, 'Gửi lịch họp hôm nay lên Slack #general', $4::jsonb, ARRAY['mycalendar','slack'],
           $5, $6, 'personal', NULL, 'calendar_digest', $7::jsonb, $8, now()
         )
         RETURNING *`,
        [
          owner.id,
          convId,
          opts.name ?? 'Lịch họp T2',
          JSON.stringify(opts.recurrence),
          opts.status ?? 'active',
          opts.nextRunAt,
          JSON.stringify(config),
          configHash,
        ],
      )
    ).rows[0]!;
    await certifyScheduleFixture(db.pool, row.id);
    return { schedule: row, convId, config, configHash };
  }

  async function seedPlanSchedule(opts: {
    recurrence: ScheduleRecurrence;
    nextRunAt: Date | null;
    status?: 'active' | 'paused' | 'completed' | 'cancelled';
    name?: string;
  }) {
    const convId = (
      await db.pool.query<{ id: string }>(
        `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
         VALUES ($1, 'personal', NULL)
         RETURNING id`,
        [owner.id],
      )
    ).rows[0]!.id;
    const row = (
      await db.pool.query(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, next_run_at,
           workspace_mode, workspace_id, kind
         )
         VALUES (
           $1, $2, $3, 'Tạo kế hoạch họp', $4::jsonb, ARRAY['calendar','slack'],
           $5, $6, 'personal', NULL, 'plan'
         )
         RETURNING *`,
        [owner.id, convId, opts.name ?? 'Kế hoạch T2', JSON.stringify(opts.recurrence), opts.status ?? 'active', opts.nextRunAt],
      )
    ).rows[0]!;
    await certifyScheduleFixture(db.pool, row.id);
    return { schedule: row, convId };
  }

  beforeAll(async () => {
    db = await createMigratedSchema('digest_t2_races');
  }, 30_000);

  beforeEach(async () => {
    await db.pool.query('DELETE FROM schedule_runs; DELETE FROM schedules; DELETE FROM service_credentials;');
    owner = await db.person('Chủ lịch T2');
  });

  afterEach(async () => {
    for (const r of runners.splice(0)) {
      await r.stop();
    }
  });

  afterAll(async () => {
    for (const p of extraPools.splice(0)) {
      await p.end();
    }
    await db?.close();
  });

  it(
    'T2.1: concurrent tick vs tick for the same due slot creates strictly 1 run, advances next_run_at once, and hits 0 deadlocks',
    async () => {
      const dueAt = new Date('2026-11-02T01:00:00.000Z');
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { schedule } = await seedPlanSchedule({
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: dueAt,
      });

      const poolA = await makeScopedPool('t2-tick-a');
      const poolB = await makeScopedPool('t2-tick-b');
      const svcA = new ScheduleService({ pool: poolA, timeZone: TZ });
      const svcB = new ScheduleService({ pool: poolB, timeZone: TZ });
      let planCalls = 0;
      const makeRunner = (pool: pg.Pool, svc: ScheduleService) => {
        const r = new ScheduleRunner({
          pool,
          timeZone: TZ,
          now: () => now,
          recordState: (client, row, at) => svc.recordState(client, row, at),
          planRun: async () => {
            planCalls++;
            return {
              persist: async () => ({ state: 'needs_attention' }),
              afterCommit() {},
            };
          },
        });
        runners.push(r);
        return r;
      };

      const runnerA = makeRunner(poolA, svcA);
      const runnerB = makeRunner(poolB, svcB);
      const results = await Promise.allSettled([runnerA.tick(), runnerB.tick()]);
      const deadlocks = results.filter(
        (r) => r.status === 'rejected' && (r.reason as { code?: string })?.code === '40P01',
      );
      expect(deadlocks).toHaveLength(0);
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);

      const runs = (
        await db.pool.query('SELECT id, trigger, status, due_at FROM schedule_runs WHERE schedule_id = $1', [
          schedule.id,
        ])
      ).rows;
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ trigger: 'scheduled', status: 'needs_attention' });
      expect(planCalls).toBe(1);

      const updated = (await db.pool.query('SELECT next_run_at, status FROM schedules WHERE id = $1', [schedule.id]))
        .rows[0]!;
      expect(updated.status).toBe('active');
      expect(new Date(updated.next_run_at).toISOString()).toBe('2026-11-03T01:00:00.000Z');
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.1b (F2/P1-02): recordState failure on once schedule B preserves committed run A, continues to C, and runs B only after error clears',
    async () => {
      const dueA = new Date('2026-11-02T01:00:00.000Z'); // 08:00 VN
      const dueB = new Date('2026-11-02T01:01:00.000Z'); // 08:01 VN
      const dueC = new Date('2026-11-02T01:02:00.000Z'); // 08:02 VN
      const now = new Date('2026-11-02T01:02:10.000Z'); // All 3 due simultaneously within LATE_MS

      const schedA = await seedPlanSchedule({
        name: 'Schedule A (daily 08:00)',
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: dueA,
      });
      const schedB = await seedPlanSchedule({
        name: 'Schedule B (once 08:01)',
        recurrence: { type: 'once', date: '2026-11-02', time: '08:01' },
        nextRunAt: dueB,
      });
      const schedC = await seedPlanSchedule({
        name: 'Schedule C (daily 08:02)',
        recurrence: { type: 'daily', time: '08:02' },
        nextRunAt: dueC,
      });

      const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });
      let failB = true;
      const plannedScheduleIds: string[] = [];
      const runner = new ScheduleRunner({
        pool: db.pool,
        timeZone: TZ,
        now: () => now,
        recordState: async (client, row, at) => {
          if (failB && row.id === schedB.schedule.id && row.status === 'completed') {
            throw new Error('injected recordState failure for B');
          }
          return svc.recordState(client, row, at);
        },
        planRun: async (run) => {
          plannedScheduleIds.push(run.scheduleId);
          return {
            persist: async () => ({ state: 'needs_attention' }),
            afterCommit() {},
          };
        },
      });
      runners.push(runner);

      // Tick #1: B fails inside recordState when transitioning to completed.
      await expect(runner.tick()).rejects.toThrow('injected recordState failure for B');

      const runsAfterTick1 = async (scheduleId: string) =>
        (
          await db.pool.query<{ status: string; conv_id: string | null }>(
            'SELECT status, conv_id FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at, id',
            [scheduleId],
          )
        ).rows;
      const schedAfter = async (scheduleId: string) =>
        (
          await db.pool.query<{ status: string; next_run_at: Date | null }>(
            'SELECT status, next_run_at FROM schedules WHERE id = $1',
            [scheduleId],
          )
        ).rows[0]!;

      // B rolled back cleanly with 0 committed runs and remains active/due.
      expect(await runsAfterTick1(schedB.schedule.id)).toEqual([]);
      const bAfter1 = await schedAfter(schedB.schedule.id);
      expect(bAfter1.status).toBe('active');
      expect(new Date(bAfter1.next_run_at!).toISOString()).toBe(dueB.toISOString());

      // A advanced and MUST have been drained/planned (not stuck at planning with conv_id=NULL).
      const aAfter1 = await schedAfter(schedA.schedule.id);
      expect(new Date(aAfter1.next_run_at!).toISOString()).toBe('2026-11-03T01:00:00.000Z');
      const aRuns1 = await runsAfterTick1(schedA.schedule.id);
      expect(aRuns1).toHaveLength(1);
      expect(aRuns1[0]!.status).toBe('needs_attention');
      expect(aRuns1[0]!.conv_id).not.toBeNull();

      // C was NOT starved by B's failure and ran once.
      const cRuns1 = await runsAfterTick1(schedC.schedule.id);
      expect(cRuns1).toHaveLength(1);
      expect(cRuns1[0]!.status).toBe('needs_attention');
      expect(cRuns1[0]!.conv_id).not.toBeNull();
      expect(plannedScheduleIds).toEqual([schedA.schedule.id, schedC.schedule.id]);

      // Tick #2: clear error for B; B commits and runs once while A and C do not rerun.
      failB = false;
      await expect(runner.tick()).resolves.toBeUndefined();

      expect(plannedScheduleIds).toEqual([schedA.schedule.id, schedC.schedule.id, schedB.schedule.id]);
      const bRuns2 = await runsAfterTick1(schedB.schedule.id);
      expect(bRuns2).toHaveLength(1);
      expect(bRuns2[0]!.status).toBe('needs_attention');
      expect(bRuns2[0]!.conv_id).not.toBeNull();
      expect(await schedAfter(schedB.schedule.id)).toEqual({ status: 'completed', next_run_at: null });
      expect(await runsAfterTick1(schedA.schedule.id)).toHaveLength(1);
      expect(await runsAfterTick1(schedC.schedule.id)).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  function createScheduledInsertCommitFaultPool(
    basePool: pg.Pool,
    opts: {
      mode: 'commit_then_lose_ack' | 'rollback_then_lose_ack';
      onInsertRunId?: (runId: string) => void;
      beforeThrowLostAck?: () => Promise<void>;
      onFault?: () => void;
      onBrokenQuery?: (sql: string) => void;
      onBrokenRelease?: (err: unknown) => void;
    },
  ): pg.Pool {
    let faultTriggered = false;
    return new Proxy(basePool, {
      get(target, prop, receiver) {
        if (prop !== 'connect') {
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        }
        return async () => {
          const realClient = await target.connect();
          const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<any>;
          const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
          let sawScheduledInsert = false;
          let broken = false;

          return new Proxy(realClient, {
            get(cTarget, cProp, cReceiver) {
              if (cProp === 'query') {
                return async (...args: unknown[]) => {
                  const sql = typeof args[0] === 'string' ? args[0] : '';
                  if (broken) {
                    opts.onBrokenQuery?.(sql);
                    throw new Error('ECONNRESET: client connection closed after lost COMMIT ACK');
                  }
                  if (
                    !faultTriggered &&
                    sawScheduledInsert &&
                    sql.trim().toUpperCase() === 'COMMIT'
                  ) {
                    faultTriggered = true;
                    if (opts.mode === 'commit_then_lose_ack') {
                      await origQuery(...args);
                    } else {
                      await origQuery('ROLLBACK');
                    }
                    if (opts.beforeThrowLostAck) {
                      await opts.beforeThrowLostAck();
                    }
                    broken = true;
                    opts.onFault?.();
                    throw new Error('ECONNRESET: lost COMMIT ACK after schedule_runs insert');
                  }
                  const result = await origQuery(...args);
                  if (
                    sql.includes('INSERT INTO schedule_runs') &&
                    sql.includes("'scheduled'") &&
                    Array.isArray(args[1]) &&
                    args[1][3] === 'planning' &&
                    result?.rowCount === 1 &&
                    typeof result.rows?.[0]?.id === 'string'
                  ) {
                    sawScheduledInsert = true;
                    opts.onInsertRunId?.(result.rows[0].id as string);
                  }
                  return result;
                };
              }
              if (cProp === 'release') {
                return (err?: Error | boolean) => {
                  if (broken) {
                    opts.onBrokenRelease?.(err);
                  }
                  return origRelease(err);
                };
              }
              const val = Reflect.get(cTarget, cProp, cReceiver);
              return typeof val === 'function' ? val.bind(cTarget) : val;
            },
          });
        };
      },
    });
  }

  it(
    'T2.1c (F6/P1-02): daily 08:00 schedule recovers committed planning insert after lost COMMIT ACK and executes day 1 and day 2 cleanly',
    async () => {
      let currentNow = new Date('2026-11-02T01:00:10.000Z'); // 08:00:10 VN day 1
      const { schedule } = await seedPlanSchedule({
        name: 'Daily 08:00 Lost ACK',
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: new Date('2026-11-02T01:00:00.000Z'),
      });

      let acksLost = 0;
      let rollbackOnBrokenClient = false;
      let releasedWithError: unknown = undefined;
      const faultyPool = createScheduledInsertCommitFaultPool(db.pool, {
        mode: 'commit_then_lose_ack',
        onFault: () => {
          acksLost++;
        },
        onBrokenQuery: (sql) => {
          if (sql.trim().toUpperCase() === 'ROLLBACK') {
            rollbackOnBrokenClient = true;
          }
        },
        onBrokenRelease: (err) => {
          releasedWithError = err;
        },
      });

      const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });
      let planCalls = 0;
      const plannedDueAts: string[] = [];
      const runner = new ScheduleRunner({
        pool: faultyPool,
        timeZone: TZ,
        now: () => currentNow,
        recordState: (client, row, at) => svc.recordState(client, row, at),
        planRun: async (run) => {
          planCalls++;
          plannedDueAts.push(run.dueAt.toISOString());
          return {
            persist: async () => ({ state: 'needs_attention' }),
            afterCommit() {},
          };
        },
      });
      runners.push(runner);

      // Tick #1: real COMMIT succeeds on PG, client ACK is lost once.
      let tick1Error: unknown = undefined;
      try {
        await runner.tick();
      } catch (err) {
        tick1Error = err;
      }

      const day1Runs = (
        await db.pool.query<{ status: string; conv_id: string | null; due_at: Date }>(
          'SELECT status, conv_id, due_at FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at, id',
          [schedule.id],
        )
      ).rows;
      const schedAfterDay1 = (
        await db.pool.query<{ status: string; next_run_at: Date | null }>(
          'SELECT status, next_run_at FROM schedules WHERE id = $1',
          [schedule.id],
        )
      ).rows[0]!;

      // Advance clock to 08:00 the next day and run tick #2.
      currentNow = new Date('2026-11-03T01:00:10.000Z');
      await runner.tick();

      const allRunsAfterDay2 = (
        await db.pool.query<{ status: string; conv_id: string | null; due_at: Date }>(
          'SELECT status, conv_id, due_at FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at, id',
          [schedule.id],
        )
      ).rows;
      const schedAfterDay2 = (
        await db.pool.query<{ status: string; next_run_at: Date | null }>(
          'SELECT status, next_run_at FROM schedules WHERE id = $1',
          [schedule.id],
        )
      ).rows[0]!;

      expect({
        tick1Error: tick1Error ? String(tick1Error) : null,
        acksLost,
        releasedWithError: releasedWithError instanceof Error,
        rollbackOnBrokenClient,
        planCalls,
        day1RunStatus: day1Runs[0]?.status ?? null,
        day1RunHasConv: day1Runs[0]?.conv_id != null,
        day1NextRunAt: schedAfterDay1.next_run_at?.toISOString() ?? null,
        day2RunCount: allRunsAfterDay2.length,
        day2RunStatuses: allRunsAfterDay2.map((r) => r.status),
        day2NextRunAt: schedAfterDay2.next_run_at?.toISOString() ?? null,
        plannedDueAts,
      }).toEqual({
        tick1Error: null,
        acksLost: 1,
        releasedWithError: true,
        rollbackOnBrokenClient: false,
        planCalls: 2,
        day1RunStatus: 'needs_attention',
        day1RunHasConv: true,
        day1NextRunAt: '2026-11-03T01:00:00.000Z',
        day2RunCount: 2,
        day2RunStatuses: ['needs_attention', 'needs_attention'],
        day2NextRunAt: '2026-11-04T01:00:00.000Z',
        plannedDueAts: ['2026-11-02T01:00:00.000Z', '2026-11-03T01:00:00.000Z'],
      });
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.1d (F6/P1-02): real ROLLBACK before lost COMMIT ACK returns absent with 0 false enqueues, 0 false schedule_updated events, and next tick runs cleanly',
    async () => {
      // Subcase (a): daily schedule rolls back before lost ACK
      {
        const dueAt = new Date('2026-11-02T01:00:00.000Z');
        const now = new Date('2026-11-02T01:00:10.000Z');
        const { schedule } = await seedPlanSchedule({
          name: 'Daily Real Rollback',
          recurrence: { type: 'daily', time: '08:00' },
          nextRunAt: dueAt,
        });

        let acksLost = 0;
        let releasedWithError: unknown = undefined;
        let rollbackOnBrokenClient = false;
        const faultyPool = createScheduledInsertCommitFaultPool(db.pool, {
          mode: 'rollback_then_lose_ack',
          onFault: () => {
            acksLost++;
          },
          onBrokenQuery: (sql) => {
            if (sql.trim().toUpperCase() === 'ROLLBACK') {
              rollbackOnBrokenClient = true;
            }
          },
          onBrokenRelease: (err) => {
            releasedWithError = err;
          },
        });

        const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });
        let planCalls = 0;
        const events: Array<{ convId: string; event: string; payload: unknown }> = [];
        const runner = new ScheduleRunner({
          pool: faultyPool,
          timeZone: TZ,
          now: () => now,
          emit: (convId, event, payload) => {
            events.push({ convId, event, payload });
          },
          recordState: (client, row, at) => svc.recordState(client, row, at),
          planRun: async () => {
            planCalls++;
            return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
          },
        });
        runners.push(runner);

        await expect(runner.tick()).resolves.toBeUndefined();
        expect(acksLost).toBe(1);
        expect(releasedWithError).toBeInstanceOf(Error);
        expect(rollbackOnBrokenClient).toBe(false);
        expect(planCalls).toBe(0);
        expect(events.filter((e) => e.event === 'schedule_updated')).toEqual([]);
        expect(
          (await db.pool.query('SELECT id FROM schedule_runs WHERE schedule_id = $1', [schedule.id])).rowCount,
        ).toBe(0);
        const schedAfter1 = (
          await db.pool.query<{ status: string; next_run_at: Date }>('SELECT status, next_run_at FROM schedules WHERE id = $1', [schedule.id])
        ).rows[0]!;
        expect(schedAfter1.status).toBe('active');
        expect(schedAfter1.next_run_at.toISOString()).toBe(dueAt.toISOString());

        // Next tick claims & runs cleanly once.
        await expect(runner.tick()).resolves.toBeUndefined();
        expect(planCalls).toBe(1);
        expect(
          (await db.pool.query('SELECT status, conv_id FROM schedule_runs WHERE schedule_id = $1', [schedule.id])).rows,
        ).toEqual([{ status: 'needs_attention', conv_id: expect.any(String) }]);
      }

      // Subcase (b): once schedule rolls back before lost ACK -> 0 false schedule_updated state events
      {
        const dueAt = new Date('2026-11-02T01:00:00.000Z');
        const now = new Date('2026-11-02T01:00:10.000Z');
        const { schedule } = await seedPlanSchedule({
          name: 'Once Real Rollback',
          recurrence: { type: 'once', date: '2026-11-02', time: '08:00' },
          nextRunAt: dueAt,
        });

        let acksLost = 0;
        const faultyPool = createScheduledInsertCommitFaultPool(db.pool, {
          mode: 'rollback_then_lose_ack',
          onFault: () => {
            acksLost++;
          },
        });

        const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });
        let planCalls = 0;
        const scheduleEvents: unknown[] = [];
        const runner = new ScheduleRunner({
          pool: faultyPool,
          timeZone: TZ,
          now: () => now,
          emit: (_convId, event, payload) => {
            if (event === 'schedule_updated') scheduleEvents.push(payload);
          },
          recordState: (client, row, at) => svc.recordState(client, row, at),
          planRun: async () => {
            planCalls++;
            return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
          },
        });
        runners.push(runner);

        await expect(runner.tick()).resolves.toBeUndefined();
        expect(acksLost).toBe(1);
        expect(planCalls).toBe(0);
        expect(scheduleEvents).toEqual([]);
        expect(
          (await db.pool.query('SELECT status, next_run_at FROM schedules WHERE id = $1', [schedule.id])).rows[0],
        ).toEqual({ status: 'active', next_run_at: dueAt });

        await expect(runner.tick()).resolves.toBeUndefined();
        expect(planCalls).toBe(1);
        expect(scheduleEvents).toHaveLength(1);
        expect(
          (await db.pool.query('SELECT status, next_run_at FROM schedules WHERE id = $1', [schedule.id])).rows[0],
        ).toEqual({ status: 'completed', next_run_at: null });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.1e (F6/P1-02): once schedule with committed lost ACK advances to completed and recovers its single run via planOne',
    async () => {
      const dueAt = new Date('2026-11-02T01:00:00.000Z');
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { schedule, convId } = await seedPlanSchedule({
        name: 'Once Committed Lost ACK',
        recurrence: { type: 'once', date: '2026-11-02', time: '08:00' },
        nextRunAt: dueAt,
      });

      let acksLost = 0;
      const faultyPool = createScheduledInsertCommitFaultPool(db.pool, {
        mode: 'commit_then_lose_ack',
        onFault: () => {
          acksLost++;
        },
      });

      const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });
      let planCalls = 0;
      const scheduleEvents: Array<{ convId: string; payload: unknown }> = [];
      const runner = new ScheduleRunner({
        pool: faultyPool,
        timeZone: TZ,
        now: () => now,
        emit: (cid, event, payload) => {
          if (event === 'schedule_updated') scheduleEvents.push({ convId: cid, payload });
        },
        recordState: (client, row, at) => svc.recordState(client, row, at),
        planRun: async () => {
          planCalls++;
          return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
        },
      });
      runners.push(runner);

      await expect(runner.tick()).resolves.toBeUndefined();
      expect(acksLost).toBe(1);
      expect(planCalls).toBe(1);
      expect(scheduleEvents).toHaveLength(1);
      expect(scheduleEvents[0]).toMatchObject({
        convId,
        payload: { conversationId: convId, type: 'schedule_state', schedule: { status: 'completed' } },
      });

      const schedAfter = (
        await db.pool.query('SELECT status, next_run_at FROM schedules WHERE id = $1', [schedule.id])
      ).rows[0]!;
      expect(schedAfter).toEqual({ status: 'completed', next_run_at: null });
      const runRows = (
        await db.pool.query('SELECT status, conv_id FROM schedule_runs WHERE schedule_id = $1', [schedule.id])
      ).rows;
      expect(runRows).toEqual([{ status: 'needs_attention', conv_id: expect.any(String) }]);

      // Follow-up tick does NOT re-execute the single run.
      await expect(runner.tick()).resolves.toBeUndefined();
      expect(planCalls).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.1f (F6/P1-02): Worker A rolls back with lost ACK while Worker B wins the same period (runId_B) -> A verifies strictly by runId_A (absent), never runs runId_B, total executions = 1',
    async () => {
      const dueAt = new Date('2026-11-02T01:00:00.000Z');
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { schedule } = await seedPlanSchedule({
        name: 'Race Rollback vs Winner',
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: dueAt,
      });

      const poolA = await makeScopedPool('t2-f6-race-a');
      const poolB = await makeScopedPool('t2-f6-race-b');
      const svcA = new ScheduleService({ pool: poolA, timeZone: TZ });
      const svcB = new ScheduleService({ pool: poolB, timeZone: TZ });

      const aRolledBack = createBarrier();
      let runIdA: string | undefined;
      let aPlanCalls = 0;
      let bPlanCalls = 0;
      const aEvents: unknown[] = [];

      const faultyPoolA = createScheduledInsertCommitFaultPool(poolA, {
        mode: 'rollback_then_lose_ack',
        onInsertRunId: (id) => {
          runIdA = id;
        },
        beforeThrowLostAck: async () => {
          await aRolledBack.wait();
        },
      });

      const runnerA = new ScheduleRunner({
        pool: faultyPoolA,
        timeZone: TZ,
        now: () => now,
        emit: (_cid, event, payload) => {
          if (event === 'schedule_updated') aEvents.push(payload);
        },
        recordState: (client, row, at) => svcA.recordState(client, row, at),
        planRun: async () => {
          aPlanCalls++;
          return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
        },
      });
      const runnerB = new ScheduleRunner({
        pool: poolB,
        timeZone: TZ,
        now: () => now,
        recordState: (client, row, at) => svcB.recordState(client, row, at),
        planRun: async () => {
          bPlanCalls++;
          return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
        },
      });
      runners.push(runnerA, runnerB);

      const tickA = runnerA.tick();
      await aRolledBack.reached;

      // Worker B claims and executes the exact same period while Worker A hasn't thrown/verified yet.
      await runnerB.tick();
      const runsAfterB = (
        await db.pool.query<{ id: string; status: string }>(
          'SELECT id, status FROM schedule_runs WHERE schedule_id = $1',
          [schedule.id],
        )
      ).rows;
      expect(runsAfterB).toHaveLength(1);
      const runIdB = runsAfterB[0]!.id;
      expect(runIdA).toBeDefined();
      expect(runIdB).not.toBe(runIdA);

      aRolledBack.release();
      await expect(tickA).resolves.toBeUndefined();

      expect(aPlanCalls).toBe(0);
      expect(bPlanCalls).toBe(1);
      expect(aPlanCalls + bPlanCalls).toBe(1);
      expect(aEvents).toEqual([]);
      expect(
        (await db.pool.query('SELECT id, status FROM schedule_runs WHERE schedule_id = $1', [schedule.id])).rows,
      ).toEqual([{ id: runIdB, status: 'needs_attention' }]);
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.1g (F6 control / F3 parity): lost COMMIT ACK on dispatch claim (claimGenericDigestDispatch) still yields 0 POSTs from the ACK-losing worker',
    async () => {
      const dueAt = new Date('2026-12-21T01:00:00.000Z');
      const now = new Date('2026-12-21T01:00:10.000Z');
      let posts = 0;
      const plugins = new Map<string, ServicePlugin>([
        [
          'source_alpha',
          {
            id: 'source_alpha',
            kind: 'native',
            displayName: 'Alpha',
            description: 'Alpha',
            ui: { category: 'pm', iconKey: 'alpha', connectMode: 'oauth2' },
            resolveRuntime: async () => null,
            digestSource: {
              supportedWorkspaceModes: ['personal', 'organization'],
              readItems: async () => ({ items: [{ id: '1', title: 'Item 1' }] }),
            },
          },
        ],
        [
          'dest_chat',
          {
            id: 'dest_chat',
            kind: 'native',
            displayName: 'Chat',
            description: 'Chat',
            ui: { category: 'chat', iconKey: 'chat', connectMode: 'oauth2' },
            resolveRuntime: async () => null,
            digestDestination: {
              supportedWorkspaceModes: ['personal', 'organization'],
              deliver: async () => {
                posts++;
                return { externalId: 'should-not-post' };
              },
            },
          },
        ],
      ]);

      const credSrc = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO service_credentials(service, user_id, workspace_id, config)
           VALUES ('source_alpha', $1, NULL, 'v1:test:src') RETURNING id`,
          [owner.id],
        )
      ).rows[0]!.id;
      const credDst = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO service_credentials(service, user_id, workspace_id, config)
           VALUES ('dest_chat', $1, NULL, 'v1:test:dst') RETURNING id`,
          [owner.id],
        )
      ).rows[0]!.id;
      const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
      const sourceBinding = {
        pluginId: 'source_alpha',
        bindingKey: 'native:source_alpha',
        credentialId: credSrc,
        identityVersion: 1,
      };
      const destBinding = {
        pluginId: 'dest_chat',
        bindingKey: 'native:dest_chat',
        credentialId: credDst,
        identityVersion: 1,
      };
      const input: DigestInput = {
        version: 1,
        workspaceMode: 'personal',
        workspaceId: null,
        sources: [
          {
            pluginId: 'source_alpha',
            binding: sourceBinding,
            params: {},
          },
        ],
        destination: {
          pluginId: 'dest_chat',
          binding: destBinding,
          target: { channelId: 'C100' },
        },
        includeAiSummary: false,
      };
      const candidate = buildGenericDigestCandidate({
        config: input,
        recurrence,
        plugins,
        now,
        timeZone: TZ,
      });
      if (!candidate.canAutoDigest) throw new Error(candidate.disabledReason);

      const convId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
           VALUES ($1, 'personal', NULL) RETURNING id`,
          [owner.id],
        )
      ).rows[0]!.id;
      const scheduleId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedules(
             user_id, conv_id, name, request, recurrence, services, status, next_run_at,
             workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
           )
           VALUES (
             $1, $2, 'V1 Claim Lost ACK Control', 'Tong hop', $3::jsonb, ARRAY['source_alpha','dest_chat'],
             'active', $4, 'personal', NULL, 'digest', $5::jsonb, $6, now()
           )
           RETURNING id`,
          [owner.id, convId, JSON.stringify(recurrence), dueAt, JSON.stringify(candidate.config), candidate.configHash],
        )
      ).rows[0]!.id;
      await certifyScheduleFixture(db.pool, scheduleId);

      // Fault ONLY the client committing the dispatch claim UPDATE (delivery_started_at = $4).
      let claimAcksLost = 0;
      let faultTriggered = false;
      const claimFaultPool = new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop !== 'connect') {
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          }
          return async () => {
            const realClient = await target.connect();
            const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<any>;
            const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
            let sawClaimUpdate = false;
            let broken = false;

            return new Proxy(realClient, {
              get(cTarget, cProp, cReceiver) {
                if (cProp === 'query') {
                  return async (...args: unknown[]) => {
                    const sql = typeof args[0] === 'string' ? args[0] : '';
                    if (broken) {
                      throw new Error('ECONNRESET: connection closed after claim COMMIT');
                    }
                    if (!faultTriggered && sawClaimUpdate && sql.trim().toUpperCase() === 'COMMIT') {
                      faultTriggered = true;
                      await origQuery(...args);
                      broken = true;
                      claimAcksLost++;
                      throw new Error('ECONNRESET: lost dispatch claim COMMIT ACK');
                    }
                    const res = await origQuery(...args);
                    if (sql.includes('UPDATE schedule_runs') && sql.includes('SET delivery_started_at =')) {
                      sawClaimUpdate = true;
                    }
                    return res;
                  };
                }
                if (cProp === 'release') {
                  return (err?: Error | boolean) => origRelease(err);
                }
                const val = Reflect.get(cTarget, cProp, cReceiver);
                return typeof val === 'function' ? val.bind(cTarget) : val;
              },
            });
          };
        },
      });

      const genericRunner = createGenericDigestRunner({
        pool: claimFaultPool,
        pluginRegistry: plugins,
        bindingResolver: {
          resolveSource: async () => ({ ok: true, binding: sourceBinding, params: {} }),
          resolveDestination: async () => ({ ok: true, binding: destBinding, target: { channelId: 'C100' } }),
        },
        now: () => now,
      });
      const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });
      const runner = new ScheduleRunner({
        pool: db.pool,
        timeZone: TZ,
        now: () => now,
        runGenericDigest: (runId, signal) => genericRunner.runGenericDigest(runId, signal),
        recordState: (c, row, at) => svc.recordState(c, row, at),
        planRun: async () => {
          throw new Error('unexpected planRun');
        },
      });
      runners.push(runner);

      await expect(runner.tick()).resolves.toBeUndefined();
      expect(claimAcksLost).toBe(1);
      expect(posts).toBe(0);

      const runRow = (
        await db.pool.query(
          'SELECT status, delivery_started_at, delivery FROM schedule_runs WHERE schedule_id = $1',
          [scheduleId],
        )
      ).rows[0]!;
      expect(runRow.status).toBe('needs_attention');
      expect(runRow.delivery_started_at).not.toBeNull();
      expect(runRow.delivery).toBeNull();
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.2: tick skips a locked first due schedule (conv or schedule held) without blocking and still creates the due run for the second schedule',
    async () => {
      const now = new Date('2026-11-02T01:00:30.000Z');
      const s1 = await seedPlanSchedule({
        name: 'First Due',
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: new Date('2026-11-02T01:00:00.000Z'),
      });
      const s2 = await seedPlanSchedule({
        name: 'Second Due',
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: new Date('2026-11-02T01:00:05.000Z'),
      });

      const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });
      const plannedIds: string[] = [];
      const runner = new ScheduleRunner({
        pool: db.pool,
        timeZone: TZ,
        now: () => now,
        recordState: (client, row, at) => svc.recordState(client, row, at),
        planRun: async (run) => {
          plannedIds.push(run.scheduleId);
          return {
            persist: async () => ({ state: 'needs_attention' }),
            afterCommit() {},
          };
        },
      });
      runners.push(runner);

      const holder = await db.pool.connect();
      try {
        // Hold schedules(s1.id) — conversations(s1.convId) is free, proving skipLocked SAVEPOINT rolls back cleanly and advances to s2!
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [s1.schedule.id]);

        let tickGuardTimer: ReturnType<typeof setTimeout> | undefined;
        const tickOutcome = await Promise.race([
          runner.tick().then(() => 'done'),
          new Promise<string>((resolve) => {
            tickGuardTimer = setTimeout(() => resolve('blocked'), 3_000);
          }),
        ]).finally(() => {
          if (tickGuardTimer) clearTimeout(tickGuardTimer);
        });
        expect(tickOutcome).toBe('done');

        // s1 was skipped without blocking and without leaking a lock on s1.convId; s2 ran!
        await expect(
          holder.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE NOWAIT', [s1.convId]),
        ).resolves.toMatchObject({ rowCount: 1 });
        expect(plannedIds).toEqual([s2.schedule.id]);
        expect(
          (await db.pool.query('SELECT id FROM schedule_runs WHERE schedule_id = $1', [s1.schedule.id])).rowCount,
        ).toBe(0);
        expect(
          (await db.pool.query('SELECT status FROM schedule_runs WHERE schedule_id = $1', [s2.schedule.id])).rows,
        ).toEqual([{ status: 'needs_attention' }]);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }

      // After holder releases, next tick picks up s1 cleanly.
      await runner.tick();
      expect(plannedIds).toEqual([s2.schedule.id, s1.schedule.id]);
      expect(
        (await db.pool.query('SELECT status FROM schedule_runs WHERE schedule_id = $1', [s1.schedule.id])).rows,
      ).toEqual([{ status: 'needs_attention' }]);
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.3: claim vs edit in BOTH winning orders has 0 deadlocks and runDigestOne finalizes in strict H-13 order (conversations(schedule.conv_id) -> schedules -> schedule_runs -> conversations(run.conv_id))',
    async () => {
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { calCredId } = await seedCalendarCredentials();
      const service = new ScheduleService({ pool: db.pool, timeZone: TZ, encryptionKey: ENC_KEY });

      const proposeUpdate = async (convId: string, scheduleId: string, baseVersion: number, name: string) => {
        const proposal: ScheduleResponse = {
          kind: 'schedule',
          action: 'update',
          name,
          request: 'Gửi lịch họp hôm nay lên Slack #general',
          recurrence: { type: 'daily', time: '09:00' },
          summary: `Đổi tên thành ${name}`,
        };
        const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', proposal.summary, {
          type: 'schedule_proposal',
          proposal,
          scheduleId,
          baseVersion,
          services: ['mycalendar', 'slack'],
          nextRuns: [],
          previous: null,
        });
        return msg.id;
      };

      // --- Order A: edit wins BEFORE claim -> 0 deliveries, run discarded, 0 deadlocks ---
      {
        const { schedule, convId } = await seedCalendarDigestSchedule({
          calCredId,
          recurrence: { type: 'daily', time: '08:00' },
          nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
        });
        const run = await service.startRun({ scheduleId: schedule.id, trigger: 'manual', userId: owner.id, now });
        const readBarrier = createBarrier();
        let deliveries = 0;

        const executor = createCalendarDigestExecutor({
          pool: db.pool,
          encryptionKey: ENC_KEY,
          timeZone: TZ,
          getAdapter: async (name) => {
            if (name === 'mycalendar') {
              return {
                execute: async () => {
                  await readBarrier.wait();
                  return { events: [] };
                },
              };
            }
            return {
              execute: async () => {
                deliveries++;
                return { ts: '1.1' };
              },
            };
          },
        });
        const runner = new ScheduleRunner({
          pool: db.pool,
          timeZone: TZ,
          now: () => now,
          runDigest: executor,
          planRun: async () => {
            throw new Error('unexpected planRun');
          },
          recordState: (c, r, at) => service.recordState(c, r, at),
        });
        runners.push(runner);

        const running = runner.planNow(run.id);
        await readBarrier.reached;

        const msgId = await proposeUpdate(convId, schedule.id, 1, 'Edited Before Claim');
        const edited = await service.confirmProposal({
          userId: owner.id,
          convId,
          messageId: msgId,
          approvalMode: 'manual',
          now,
        });
        expect(edited.schedule.version).toBe(2);

        readBarrier.release();
        await running;

        expect(deliveries).toBe(0);
        const runRow = (await db.pool.query('SELECT status, delivery_started_at FROM schedule_runs WHERE id = $1', [run.id]))
          .rows[0]!;
        expect(runRow.status).toBe('discarded');
        expect(runRow.delivery_started_at).toBeNull();
      }

      // --- Order B: claim wins BEFORE edit -> 1 delivery, edit succeeds, 0 deadlocks + H-13 finalization proof ---
      {
        const { schedule, convId: scheduleConvId } = await seedCalendarDigestSchedule({
          calCredId,
          recurrence: { type: 'daily', time: '08:00' },
          nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
        });
        const run = await service.startRun({ scheduleId: schedule.id, trigger: 'manual', userId: owner.id, now });
        const sendBarrier = createBarrier();
        const finalizeHoldBarrier = createBarrier();
        let deliveries = 0;

        const executor = createCalendarDigestExecutor({
          pool: db.pool,
          encryptionKey: ENC_KEY,
          timeZone: TZ,
          getAdapter: async (name) => {
            if (name === 'mycalendar') {
              return { execute: async () => ({ events: [] }) };
            }
            return {
              execute: async () => {
                deliveries++;
                await sendBarrier.wait();
                return { ts: '2.2' };
              },
            };
          },
        });
        const runner = new ScheduleRunner({
          pool: db.pool,
          timeZone: TZ,
          now: () => now,
          runDigest: async (input: Parameters<typeof executor>[0], signal: AbortSignal) => {
            const outcome = await executor(input, signal);
            await finalizeHoldBarrier.wait();
            return outcome;
          },
          planRun: async () => {
            throw new Error('unexpected planRun');
          },
          recordState: (c, r, at) => service.recordState(c, r, at),
        });
        runners.push(runner);

        const running = runner.planNow(run.id);
        await sendBarrier.reached;

        // Claim has already durably committed delivery_started_at before outbound send!
        const claimedRow = (
          await db.pool.query('SELECT conv_id, delivery_started_at FROM schedule_runs WHERE id = $1', [run.id])
        ).rows[0]!;
        expect(claimedRow.delivery_started_at).not.toBeNull();
        const runConvId = claimedRow.conv_id as string;
        expect(runConvId).not.toBe(scheduleConvId);

        // Edit succeeds concurrently while delivery is in flight (0 deadlocks).
        const msgId = await proposeUpdate(scheduleConvId, schedule.id, 1, 'Edited After Claim');
        const edited = await service.confirmProposal({
          userId: owner.id,
          convId: scheduleConvId,
          messageId: msgId,
          approvalMode: 'manual',
          now,
        });
        expect(edited.schedule.version).toBe(2);

        sendBarrier.release();
        await finalizeHoldBarrier.reached;

        // Prove runDigestOne finalization obeys H-13:
        // Hold schedules(schedule.id) with Client A, release finalizeHoldBarrier so runDigestOne enters its finalization TX.
        // Under H-13, runDigestOne MUST already hold conversations(schedule.conv_id) when blocked on schedules,
        // and MUST NOT hold conversations(run.conv_id) before schedules!
        const clientA = await db.pool.connect();
        const observer = await db.pool.connect();
        try {
          const pidA = await getBackendPid(clientA);
          await clientA.query('BEGIN');
          await clientA.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [schedule.id]);

          finalizeHoldBarrier.release();
          await waitForAnyBlockedBy(observer, pidA);

          expect(await isRowLockedNowait(observer, 'conversations', scheduleConvId)).toBe(true);
          expect(await isRowLockedNowait(observer, 'conversations', runConvId)).toBe(false);

          await clientA.query('COMMIT');
        } finally {
          await clientA.query('ROLLBACK').catch(() => undefined);
          clientA.release();
          observer.release();
        }

        await running;
        expect(deliveries).toBe(1);
        const finalRun = (await db.pool.query('SELECT status, delivery FROM schedule_runs WHERE id = $1', [run.id]))
          .rows[0]!;
        expect(finalRun.status).toBe('digest_sent');
        expect(finalRun.delivery).toBeTruthy();
        const finalSched = (await db.pool.query('SELECT version, name FROM schedules WHERE id = $1', [schedule.id]))
          .rows[0]!;
        expect(finalSched).toEqual({ version: 2, name: 'Edited After Claim' });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.4: claim vs pause in BOTH winning orders has 0 deadlocks (pause wins -> 0 deliveries; claim wins -> 1 delivery & pause succeeds)',
    async () => {
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { calCredId } = await seedCalendarCredentials();
      const service = new ScheduleService({ pool: db.pool, timeZone: TZ, encryptionKey: ENC_KEY });

      // --- Order A: pause wins before claim ---
      {
        const { schedule } = await seedCalendarDigestSchedule({
          calCredId,
          recurrence: { type: 'daily', time: '08:00' },
          nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
        });
        const run = await service.startRun({ scheduleId: schedule.id, trigger: 'manual', userId: owner.id, now });
        const readBarrier = createBarrier();
        let deliveries = 0;

        const executor = createCalendarDigestExecutor({
          pool: db.pool,
          encryptionKey: ENC_KEY,
          timeZone: TZ,
          getAdapter: async (name) =>
            name === 'mycalendar'
              ? {
                  execute: async () => {
                    await readBarrier.wait();
                    return { events: [] };
                  },
                }
              : {
                  execute: async () => {
                    deliveries++;
                    return { ts: '1.1' };
                  },
                },
        });
        const runner = new ScheduleRunner({
          pool: db.pool,
          timeZone: TZ,
          now: () => now,
          runDigest: executor,
          planRun: async () => {
            throw new Error('unexpected planRun');
          },
          recordState: (c, r, at) => service.recordState(c, r, at),
        });
        runners.push(runner);

        const running = runner.planNow(run.id);
        await readBarrier.reached;

        const paused = await service.setStatus({
          userId: owner.id,
          scheduleId: schedule.id,
          action: 'pause',
          version: 1,
          now,
        });
        expect(paused.schedule.status).toBe('paused');

        readBarrier.release();
        await running;

        expect(deliveries).toBe(0);
        expect(
          (await db.pool.query('SELECT status, delivery_started_at FROM schedule_runs WHERE id = $1', [run.id]))
            .rows[0],
        ).toEqual({ status: 'discarded', delivery_started_at: null });
      }

      // --- Order B: claim wins before pause ---
      {
        const { schedule } = await seedCalendarDigestSchedule({
          calCredId,
          recurrence: { type: 'daily', time: '08:00' },
          nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
        });
        const run = await service.startRun({ scheduleId: schedule.id, trigger: 'manual', userId: owner.id, now });
        const sendBarrier = createBarrier();
        let deliveries = 0;

        const executor = createCalendarDigestExecutor({
          pool: db.pool,
          encryptionKey: ENC_KEY,
          timeZone: TZ,
          getAdapter: async (name) =>
            name === 'mycalendar'
              ? { execute: async () => ({ events: [] }) }
              : {
                  execute: async () => {
                    deliveries++;
                    await sendBarrier.wait();
                    return { ts: '2.2' };
                  },
                },
        });
        const runner = new ScheduleRunner({
          pool: db.pool,
          timeZone: TZ,
          now: () => now,
          runDigest: executor,
          planRun: async () => {
            throw new Error('unexpected planRun');
          },
          recordState: (c, r, at) => service.recordState(c, r, at),
        });
        runners.push(runner);

        const running = runner.planNow(run.id);
        await sendBarrier.reached;

        const paused = await service.setStatus({
          userId: owner.id,
          scheduleId: schedule.id,
          action: 'pause',
          version: 1,
          now,
        });
        expect(paused.schedule.status).toBe('paused');
        expect(paused.schedule.version).toBe(2);

        sendBarrier.release();
        await running;

        expect(deliveries).toBe(1);
        expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id = $1', [run.id])).rows[0]).toEqual({
          status: 'digest_sent',
        });
        expect((await db.pool.query('SELECT status, version FROM schedules WHERE id = $1', [schedule.id])).rows[0])
          .toEqual({ status: 'paused', version: 2 });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.5: stop() cancels cleanly while waiting for a schedule lock (without hanging or executing work) and interrupts active work',
    async () => {
      const now = new Date('2026-11-02T01:00:10.000Z');
      const svc = new ScheduleService({ pool: db.pool, timeZone: TZ });

      // 5a: stop() while planOne is blocked waiting on schedules FOR UPDATE
      {
        const { schedule } = await seedPlanSchedule({
          recurrence: { type: 'daily', time: '08:00' },
          nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
        });
        const run = await svc.startRun({ scheduleId: schedule.id, trigger: 'manual', userId: owner.id, now });
        let planCalls = 0;

        const runnerPool = await makeScopedPool('t2-stop-lock');
        const runner = new ScheduleRunner({
          pool: runnerPool,
          timeZone: TZ,
          now: () => now,
          recordState: (c, r, at) => svc.recordState(c, r, at),
          planRun: async () => {
            planCalls++;
            return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
          },
        });
        runners.push(runner);

        const blocker = await db.pool.connect();
        const observer = await db.pool.connect();
        let planPromise: Promise<void> | undefined;
        try {
          const blockerPid = await getBackendPid(blocker);
          await blocker.query('BEGIN');
          await blocker.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [schedule.id]);

          planPromise = runner.planNow(run.id);
          const waiterPid = await waitForAnyBlockedBy(observer, blockerPid);

          // Call stop() WHILE blocker STILL holds the schedule lock!
          let stopGuardTimer: ReturnType<typeof setTimeout> | undefined;
          const stopResult = await Promise.race([
            runner.stop().then(() => 'stopped'),
            new Promise<string>((resolve) => {
              stopGuardTimer = setTimeout(() => resolve('hung'), 3_000);
            }),
          ]).finally(() => {
            if (stopGuardTimer) clearTimeout(stopGuardTimer);
          });
          expect(stopResult).toBe('stopped');
          expect(planCalls).toBe(0);
          expect(await getAllActiveLocksForPid(observer, waiterPid)).toEqual([]);

          await blocker.query('ROLLBACK');
          await planPromise;
          expect(planCalls).toBe(0);
          const runAfter = (await db.pool.query('SELECT conv_id, delivery_started_at FROM schedule_runs WHERE id = $1', [run.id]))
            .rows[0]!;
          expect(runAfter.conv_id).toBeNull();
          expect(runAfter.delivery_started_at).toBeNull();
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          await planPromise?.catch(() => undefined);
          blocker.release();
          observer.release();
        }
      }

      // 5b: stop() during active planRun work aborts AbortSignal and marks interrupted
      {
        const { schedule } = await seedPlanSchedule({
          recurrence: { type: 'daily', time: '08:00' },
          nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
        });
        const run = await svc.startRun({ scheduleId: schedule.id, trigger: 'manual', userId: owner.id, now });
        const workBarrier = createBarrier();
        let aborted = false;

        const runner = new ScheduleRunner({
          pool: db.pool,
          timeZone: TZ,
          now: () => now,
          recordState: (c, r, at) => svc.recordState(c, r, at),
          planRun: async (_r, _c, signal) => {
            signal.addEventListener('abort', () => {
              aborted = true;
            });
            await workBarrier.wait();
            return { persist: async () => ({ state: 'needs_attention' }), afterCommit() {} };
          },
        });
        runners.push(runner);

        const planPromise = runner.planNow(run.id);
        await workBarrier.reached;
        await runner.stop();
        workBarrier.release();
        await planPromise;

        expect(aborted).toBe(true);
        expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id = $1', [run.id])).rows[0]).toEqual({
          status: 'interrupted',
        });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.6: confirmProposal expiring at decisionAt === expiresAt and decisionAt > expiresAt while blocked behind schedule lock rejects 409 STALE_PROPOSAL with 0 mutations',
    async () => {
      const t0 = new Date('2026-11-02T01:00:00.000Z');
      let currentNow = new Date(t0);
      const service = new ScheduleService({
        pool: db.pool,
        timeZone: TZ,
        clock: () => currentNow,
      });

      const { schedule, convId } = await seedPlanSchedule({
        name: 'Original Name',
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
      });

      for (const offsetMs of [0, 250]) {
        currentNow = new Date(t0);
        const expiresMs = t0.getTime() + 1_500;
        const proposal: ScheduleResponse = {
          kind: 'schedule',
          action: 'update',
          name: `Renamed offset=${offsetMs}`,
          request: 'Updated request',
          recurrence: { type: 'daily', time: '09:00' },
          summary: 'Update schedule',
        };
        const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', proposal.summary, {
          type: 'schedule_proposal',
          proposal,
          scheduleId: schedule.id,
          baseVersion: 1,
          services: ['calendar', 'slack'],
          nextRuns: [],
          previous: null,
          expiresAt: new Date(expiresMs).toISOString(),
        });

        const blocker = await db.pool.connect();
        const observer = await db.pool.connect();
        let confirmPromise: Promise<unknown> | undefined;
        try {
          const blockerPid = await getBackendPid(blocker);
          await blocker.query('BEGIN');
          await blocker.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [schedule.id]);

          confirmPromise = service.confirmProposal({
            userId: owner.id,
            convId,
            messageId: msg.id,
            now: new Date(t0),
            clock: () => currentNow,
          });

          await waitForAnyBlockedBy(observer, blockerPid);
          // Cross exact boundary (offsetMs = 0 -> decisionAt === expiresAt) or past (offsetMs = 250)
          currentNow = new Date(expiresMs + offsetMs);
          await blocker.query('COMMIT');

          await expect(confirmPromise).rejects.toSatisfy(
            (err: unknown) => err instanceof ScheduleConflict && err.code === 'STALE_PROPOSAL',
          );
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          await confirmPromise?.catch(() => undefined);
          blocker.release();
          observer.release();
        }

        const schedAfter = (
          await db.pool.query('SELECT name, version, status, last_proposal_id FROM schedules WHERE id = $1', [
            schedule.id,
          ])
        ).rows[0]!;
        expect(schedAfter).toEqual({
          name: 'Original Name',
          version: 1,
          status: 'active',
          last_proposal_id: null,
        });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.7: once schedule advanced to completed by tick() runs its due scheduled run once; blocks new manual on completed, unlinked manual on completed, cancelled, and automatic dispatch after pause',
    async () => {
      const dueAt = new Date('2026-11-02T01:00:00.000Z');
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { calCredId } = await seedCalendarCredentials();
      const service = new ScheduleService({ pool: db.pool, timeZone: TZ, encryptionKey: ENC_KEY });

      let deliveries = 0;
      const executor = createCalendarDigestExecutor({
        pool: db.pool,
        encryptionKey: ENC_KEY,
        timeZone: TZ,
        getAdapter: async (name) =>
          name === 'mycalendar'
            ? { execute: async () => ({ events: [] }) }
            : {
                execute: async () => {
                  deliveries++;
                  return { ts: `ts-${deliveries}` };
                },
              },
      });
      const runner = new ScheduleRunner({
        pool: db.pool,
        timeZone: TZ,
        now: () => now,
        runDigest: executor,
        planRun: async () => ({
          persist: async () => ({ state: 'needs_attention' }),
          afterCommit() {},
        }),
        recordState: (c, r, at) => service.recordState(c, r, at),
      });
      runners.push(runner);

      // 1. Active once digest schedule -> tick() completes it immediately and runs its due scheduled run once
      const once = await seedCalendarDigestSchedule({
        calCredId,
        recurrence: { type: 'once', date: '2026-11-02', time: '08:00' },
        nextRunAt: dueAt,
      });
      await runner.tick();

      const onceAfter = (
        await db.pool.query('SELECT status, next_run_at, version FROM schedules WHERE id = $1', [once.schedule.id])
      ).rows[0]!;
      expect(onceAfter).toEqual({ status: 'completed', next_run_at: null, version: 1 });
      expect(deliveries).toBe(1);
      const onceRuns = (
        await db.pool.query('SELECT trigger, status FROM schedule_runs WHERE schedule_id = $1', [once.schedule.id])
      ).rows;
      expect(onceRuns).toEqual([{ trigger: 'scheduled', status: 'digest_sent' }]);

      // 2. New manual run on completed schedule is rejected by ScheduleService.startRun
      await expect(
        service.startRun({ scheduleId: once.schedule.id, trigger: 'manual', userId: owner.id, now }),
      ).rejects.toMatchObject({ code: 'SCHEDULE_CLOSED' });

      // 3. Even an unlinked manual planning row on a completed once schedule MUST be discarded (0 deliveries)
      const strayManualRunId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
           VALUES ($1, 1, 'manual', $2, 'planning')
           RETURNING id`,
          [once.schedule.id, now],
        )
      ).rows[0]!.id;
      await runner.planNow(strayManualRunId);
      expect(deliveries).toBe(1);
      expect(
        (await db.pool.query('SELECT status FROM schedule_runs WHERE id = $1', [strayManualRunId])).rows[0]!.status,
      ).toBe('discarded');

      // 4. Cancelled schedule blocks startRun and discards any pending run
      const cancelled = await seedCalendarDigestSchedule({
        calCredId,
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: null,
        status: 'cancelled',
      });
      await expect(
        service.startRun({ scheduleId: cancelled.schedule.id, trigger: 'manual', userId: owner.id, now }),
      ).rejects.toMatchObject({ code: 'SCHEDULE_CLOSED' });
      const cancelledRunId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
           VALUES ($1, 1, 'scheduled', $2, 'planning')
           RETURNING id`,
          [cancelled.schedule.id, now],
        )
      ).rows[0]!.id;
      await runner.planNow(cancelledRunId);
      expect(deliveries).toBe(1);
      expect(
        (await db.pool.query('SELECT status FROM schedule_runs WHERE id = $1', [cancelledRunId])).rows[0]!.status,
      ).toBe('discarded');

      // 5. Paused digest schedule blocks automatic scheduled dispatch (even with matching version!)
      const pausedDigest = await seedCalendarDigestSchedule({
        calCredId,
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: null,
        status: 'paused',
      });
      const pausedRunId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
           VALUES ($1, 1, 'scheduled', $2, 'planning')
           RETURNING id`,
          [pausedDigest.schedule.id, now],
        )
      ).rows[0]!.id;
      await runner.planNow(pausedRunId);
      expect(deliveries).toBe(1);
      expect(
        (await db.pool.query('SELECT status FROM schedule_runs WHERE id = $1', [pausedRunId])).rows[0]!.status,
      ).toBe('discarded');

      // 6. Valid manual run on a paused plan schedule still works (preserving existing manual/replan rule)
      const pausedPlan = await seedPlanSchedule({
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: null,
        status: 'paused',
      });
      const manualPlanRun = await service.startRun({
        scheduleId: pausedPlan.schedule.id,
        trigger: 'manual',
        userId: owner.id,
        now,
      });
      await runner.planNow(manualPlanRun.id);
      expect(
        (await db.pool.query('SELECT status FROM schedule_runs WHERE id = $1', [manualPlanRun.id])).rows[0]!.status,
      ).toBe('needs_attention');
    },
    TEST_TIMEOUT,
  );

  it(
    'T2.8: clearDigestDeliveryMarker refuses to clear a newer worker marker when expectedDeliveryStartedAt mismatches and matchesScheduleScope fails closed on organization without workspaceId',
    async () => {
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { calCredId } = await seedCalendarCredentials();
      const { schedule } = await seedCalendarDigestSchedule({
        calCredId,
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
      });
      const runId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
           VALUES ($1, 1, 'manual', $2, 'planning')
           RETURNING id`,
          [schedule.id, now],
        )
      ).rows[0]!.id;

      // Simulate Worker A's stale timestamp vs Worker B's live committed marker.
      const workerATimestamp = '2026-11-02T01:00:11.123456Z';
      const workerBClaim = (
        await db.pool.query<{ delivery_started_at: string }>(
          `UPDATE schedule_runs
              SET delivery_started_at = clock_timestamp(),
                  dispatched_config = '{"worker":"B"}'::jsonb,
                  dispatched_config_hash = 'hash-worker-b'
            WHERE id = $1
            RETURNING delivery_started_at::text AS delivery_started_at`,
          [runId],
        )
      ).rows[0]!;
      expect(workerBClaim.delivery_started_at).not.toBe(workerATimestamp);

      // Worker A calling clearDigestDeliveryMarker with its own older timestamp MUST NOT wipe Worker B's marker!
      const clearedByA = await clearDigestDeliveryMarker(db.pool, runId, {
        clearDispatchedSnapshot: true,
        expectedDeliveryStartedAt: workerATimestamp,
      });
      expect(clearedByA).toBe(false);

      const rowAfterA = (
        await db.pool.query<{
          delivery_started_at: string | null;
          dispatched_config_hash: string | null;
        }>(
          'SELECT delivery_started_at::text AS delivery_started_at, dispatched_config_hash FROM schedule_runs WHERE id = $1',
          [runId],
        )
      ).rows[0]!;
      expect(rowAfterA.delivery_started_at).toBe(workerBClaim.delivery_started_at);
      expect(rowAfterA.dispatched_config_hash).toBe('hash-worker-b');

      // Worker B calling clearDigestDeliveryMarker with its exact committed microsecond timestamp succeeds.
      const clearedByB = await clearDigestDeliveryMarker(db.pool, runId, {
        clearDispatchedSnapshot: true,
        expectedDeliveryStartedAt: workerBClaim.delivery_started_at,
      });
      expect(clearedByB).toBe(true);

      const rowAfterB = (
        await db.pool.query<{
          delivery_started_at: string | null;
          dispatched_config_hash: string | null;
        }>(
          'SELECT delivery_started_at::text AS delivery_started_at, dispatched_config_hash FROM schedule_runs WHERE id = $1',
          [runId],
        )
      ).rows[0]!;
      expect(rowAfterB.delivery_started_at).toBeNull();
      expect(rowAfterB.dispatched_config_hash).toBeNull();

      // Organization scope without workspaceId MUST fail closed in lockDigestSchedule.
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const missingWsLock = await lockDigestSchedule(client, schedule.id, {
          userId: owner.id,
          scope: { workspaceMode: 'organization', workspaceId: null },
        });
        expect(missingWsLock).toBeNull();
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.a: V1 claimGenericDigestDispatch vs ScheduleService.setStatus(pause) in BOTH orders has 0 deadlocks and enforces durable authority',
    async () => {
      const now = new Date('2026-12-21T01:00:10.000Z');
      const service = new ScheduleService({ pool: db.pool, timeZone: TZ });
      const plugins = new Map<string, ServicePlugin>([
        [
          'source_alpha',
          {
            id: 'source_alpha',
            kind: 'native',
            displayName: 'Alpha',
            description: 'Alpha',
            ui: { category: 'pm', iconKey: 'alpha', connectMode: 'oauth2' },
            resolveRuntime: async () => null,
            digestSource: {
              supportedWorkspaceModes: ['personal', 'organization'],
              readItems: async () => ({ items: [] }),
            },
          },
        ],
        [
          'dest_chat',
          {
            id: 'dest_chat',
            kind: 'native',
            displayName: 'Chat',
            description: 'Chat',
            ui: { category: 'chat', iconKey: 'chat', connectMode: 'oauth2' },
            resolveRuntime: async () => null,
            digestDestination: {
              supportedWorkspaceModes: ['personal', 'organization'],
              deliver: async () => ({ externalId: 'ext-1' }),
            },
          },
        ],
      ]);

      const seedV1 = async () => {
        await db.pool.query(
          "DELETE FROM service_credentials WHERE user_id = $1 AND workspace_id IS NULL AND service IN ('source_alpha', 'dest_chat')",
          [owner.id],
        );
        const credSrc = (
          await db.pool.query<{ id: string }>(
            `INSERT INTO service_credentials(service, user_id, workspace_id, config)
             VALUES ('source_alpha', $1, NULL, 'v1:test:src') RETURNING id`,
            [owner.id],
          )
        ).rows[0]!.id;
        const credDst = (
          await db.pool.query<{ id: string }>(
            `INSERT INTO service_credentials(service, user_id, workspace_id, config)
             VALUES ('dest_chat', $1, NULL, 'v1:test:dst') RETURNING id`,
            [owner.id],
          )
        ).rows[0]!.id;
        const recurrence: ScheduleRecurrence = { type: 'daily', time: '08:00' };
        const input: DigestInput = {
          version: 1,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [
            {
              pluginId: 'source_alpha',
              binding: {
                pluginId: 'source_alpha',
                bindingKey: 'native:source_alpha',
                credentialId: credSrc,
                identityVersion: 1,
              },
              params: {},
            },
          ],
          destination: {
            pluginId: 'dest_chat',
            binding: {
              pluginId: 'dest_chat',
              bindingKey: 'native:dest_chat',
              credentialId: credDst,
              identityVersion: 1,
            },
            target: { channelId: 'C100' },
          },
          includeAiSummary: false,
        };
        const candidate = buildGenericDigestCandidate({
          config: input,
          recurrence,
          plugins,
          now,
          timeZone: TZ,
        });
        if (!candidate.canAutoDigest) throw new Error(candidate.disabledReason);
        const convId = (
          await db.pool.query<{ id: string }>(
            `INSERT INTO conversations(user_id, workspace_mode, workspace_id)
             VALUES ($1, 'personal', NULL) RETURNING id`,
            [owner.id],
          )
        ).rows[0]!.id;
        const scheduleId = (
          await db.pool.query<{ id: string }>(
            `INSERT INTO schedules(
               user_id, conv_id, name, request, recurrence, services, status, next_run_at,
               workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
             )
             VALUES (
               $1, $2, 'V1 Race', 'Tong hop', $3::jsonb, ARRAY['source_alpha','dest_chat'],
               'active', '2026-12-22T01:00:00.000Z', 'personal', NULL, 'digest', $4::jsonb, $5, now()
             )
             RETURNING id`,
            [owner.id, convId, JSON.stringify(recurrence), JSON.stringify(candidate.config), candidate.configHash],
          )
        ).rows[0]!.id;
        await certifyScheduleFixture(db.pool, scheduleId);
        const runId = (
          await db.pool.query<{ id: string }>(
            `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status)
             VALUES ($1, 1, 'scheduled', $2, 'planning') RETURNING id`,
            [scheduleId, now],
          )
        ).rows[0]!.id;
        return { convId, scheduleId, runId, configHash: candidate.configHash };
      };

      // Order 1: pause wins BEFORE claim -> 0 deliveries, NULL marker
      {
        const fx = await seedV1();
        await service.setStatus({
          userId: owner.id,
          scheduleId: fx.scheduleId,
          action: 'pause',
          version: 1,
          now,
          scope: { workspaceMode: 'personal', workspaceId: null },
        });
        const claim = await claimGenericDigestDispatch({
          pool: db.pool,
          runId: fx.runId,
          expectedScheduleId: fx.scheduleId,
          expectedScheduleVersion: 1,
          expectedConfigHash: fx.configHash,
          plugins,
          now,
        });
        expect(claim.status).toBe('not_eligible');
        expect(
          (await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId]))
            .rows[0]!.delivery_started_at,
        ).toBeNull();
      }

      // Order 2: claim wins while pause races concurrently -> 0 deadlocks, 1 delivery, schedule paused cleanly
      {
        const fx = await seedV1();
        const poolClaim = await makeScopedPool('t3a-claim');
        const poolPause = await makeScopedPool('t3a-pause');
        const pauseService = new ScheduleService({ pool: poolPause, timeZone: TZ });

        const holder = await db.pool.connect();
        const observer = await db.pool.connect();
        let claimPromise: ReturnType<typeof claimGenericDigestDispatch> | undefined;
        let pausePromise: ReturnType<ScheduleService['setStatus']> | undefined;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [fx.convId]);

          claimPromise = claimGenericDigestDispatch({
            pool: poolClaim,
            runId: fx.runId,
            expectedScheduleId: fx.scheduleId,
            expectedScheduleVersion: 1,
            expectedConfigHash: fx.configHash,
            plugins,
            now,
          });
          pausePromise = pauseService.setStatus({
            userId: owner.id,
            scheduleId: fx.scheduleId,
            action: 'pause',
            version: 1,
            now,
            scope: { workspaceMode: 'personal', workspaceId: null },
          });

          await vi.waitFor(
            async () => {
              const res = await observer.query<{ count: number }>(
                `SELECT count(*)::int AS count
                   FROM pg_stat_activity
                  WHERE application_name = ANY(ARRAY['t3a-claim', 't3a-pause'])
                    AND wait_event_type = 'Lock'
                    AND cardinality(pg_blocking_pids(pid)) > 0`,
              );
              expect(res.rows[0]?.count).toBe(2);
            },
            { timeout: 5_000, interval: 15 },
          );
          await holder.query('COMMIT');

          const [claimRes, pauseRes] = await Promise.all([claimPromise, pausePromise]);
          expect(pauseRes.schedule.status).toBe('paused');
          expect(['claimed', 'not_eligible']).toContain(claimRes.status);
          const dbRun = (
            await db.pool.query('SELECT delivery_started_at FROM schedule_runs WHERE id = $1', [fx.runId])
          ).rows[0]!;
          if (claimRes.status === 'claimed') {
            expect(dbRun.delivery_started_at).not.toBeNull();
          } else {
            expect(dbRun.delivery_started_at).toBeNull();
          }
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([claimPromise, pausePromise].filter(Boolean));
          await observer.query('ROLLBACK').catch(() => undefined);
          holder.release();
          observer.release();
        }
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.b: two legacy Calendar workers racing on the same planning run yield [deadlocks=0, deliveries=1, automaticRetries=0] and losing worker never corrupts winning worker in-flight marker',
    async () => {
      const now = new Date('2026-11-02T01:00:10.000Z');
      const { calCredId } = await seedCalendarCredentials();
      const service = new ScheduleService({ pool: db.pool, timeZone: TZ, encryptionKey: ENC_KEY });
      const { schedule } = await seedCalendarDigestSchedule({
        calCredId,
        recurrence: { type: 'daily', time: '08:00' },
        nextRunAt: new Date('2026-11-03T01:00:00.000Z'),
      });
      const run = await service.startRun({ scheduleId: schedule.id, trigger: 'manual', userId: owner.id, now });

      const winnerSendBarrier = createBarrier();
      const loserStartBarrier = createBarrier();
      let deadlocks = 0;
      let deliveries = 0;
      let automaticRetries = 0;

      const makeWorker = (pool: pg.Pool, role: 'winner' | 'loser') => {
        const exec = createCalendarDigestExecutor({
          pool,
          encryptionKey: ENC_KEY,
          timeZone: TZ,
          getAdapter: async (name) => {
            if (name === 'mycalendar') {
              return {
                execute: async () => {
                  if (role === 'loser') {
                    await loserStartBarrier.wait();
                  }
                  return { events: [] };
                },
              };
            }
            return {
              execute: async () => {
                if (deliveries > 0) automaticRetries++;
                deliveries++;
                if (role === 'winner') {
                  await winnerSendBarrier.wait();
                }
                return { ts: `1730509210.${deliveries}` };
              },
            };
          },
        });
        const r = new ScheduleRunner({
          pool,
          timeZone: TZ,
          now: () => now,
          runDigest: exec,
          planRun: async () => {
            throw new Error('unexpected planRun');
          },
          recordState: (c, row, at) => service.recordState(c, row, at),
        });
        runners.push(r);
        return r;
      };

      const poolW = await makeScopedPool('t3b-cal-winner');
      const poolL = await makeScopedPool('t3b-cal-loser');
      const winnerRunner = makeWorker(poolW, 'winner');
      const loserRunner = makeWorker(poolL, 'loser');

      let loserPromise: Promise<void> | undefined;
      let winnerPromise: Promise<void> | undefined;
      try {
        // Start both workers concurrently on the same planning runId:
        // 1. Both pass planOne before delivery_started_at is set (simulate duplicate dispatch / two workers).
        loserPromise = loserRunner.planNow(run.id).catch((err) => {
          if ((err as { code?: string })?.code === '40P01') deadlocks++;
          throw err;
        });
        await loserStartBarrier.reached;

        winnerPromise = winnerRunner.planNow(run.id).catch((err) => {
          if ((err as { code?: string })?.code === '40P01') deadlocks++;
          throw err;
        });
        // Winner claims delivery_started_at and enters outbound send (holding behind winnerSendBarrier).
        await winnerSendBarrier.reached;

        // Release loser while winner is STILL in flight: loser loses claim (returns discarded) and finishes runDigestOne!
        loserStartBarrier.release();
        await loserPromise;

        // Winning worker's in-flight run MUST still be 'planning' with non-null delivery_started_at (NOT corrupted to needs_attention/discarded!).
        const midRow = (
          await db.pool.query('SELECT status, delivery_started_at, error FROM schedule_runs WHERE id = $1', [run.id])
        ).rows[0]!;
        expect(midRow.status).toBe('planning');
        expect(midRow.delivery_started_at).not.toBeNull();
        expect(midRow.error).toBeNull();

        // Release winner to finish outbound send and finalize digest_sent.
        winnerSendBarrier.release();
        await winnerPromise;

        expect([deadlocks, deliveries, automaticRetries]).toEqual([0, 1, 0]);
        const finalRow = (
          await db.pool.query('SELECT status, delivery, error FROM schedule_runs WHERE id = $1', [run.id])
        ).rows[0]!;
        expect(finalRow.status).toBe('digest_sent');
        expect(finalRow.delivery).toBeTruthy();
        expect(finalRow.error).toBeNull();
      } finally {
        loserStartBarrier.release();
        winnerSendBarrier.release();
        await Promise.allSettled([loserPromise, winnerPromise].filter(Boolean));
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'T3.c: losing Sheets worker returning digest_failed cannot write planning_error or overwrite winning worker in-flight planning + delivery_started_at row',
    async () => {
      const now = new Date('2026-11-03T01:00:10.000Z');
      const fixtures = await seedSheetsDigestTenants(db, DIGEST_TEST_ENC_KEY);
      await db.pool.query(
        "UPDATE service_credentials SET created_at = '2026-11-01T00:00:00.000Z', status_changed_at = NULL",
      );
      const { personalA } = fixtures;
      const v2Config: SheetsDigestConfigV2 = {
        version: 2,
        workspaceMode: 'personal',
        workspaceId: null,
        source: {
          service: 'mysheets',
          credentialId: personalA.mysheetsCred.id,
          email: personalA.email,
          spreadsheetId: personalA.spreadsheetId,
          spreadsheetTitle: personalA.spreadsheetTitle,
          sheetName: 'KPI Tháng 11',
          tailRows: 20,
        },
        destination: {
          service: 'gmail',
          credentialId: personalA.gmailCred.id,
          senderEmail: personalA.email,
          recipientEmail: personalA.email,
        },
        includeAiSummary: false,
      };
      const sched = await insertTestSheetsDigestSchedule(db.pool, {
        userId: personalA.user.id,
        convId: personalA.conversation.id,
        workspaceMode: 'personal',
        workspaceId: null,
        digestConfig: v2Config as unknown as Record<string, unknown>,
      });
      await certifyScheduleFixture(db.pool, sched.id);

      const service = new ScheduleService({ pool: db.pool, timeZone: TZ, encryptionKey: DIGEST_TEST_ENC_KEY });
      const run = await service.startRun({
        scheduleId: sched.id,
        trigger: 'manual',
        userId: personalA.user.id,
        now,
      });

      const winnerSendBarrier = createBarrier();
      const loserStartBarrier = createBarrier();
      let deadlocks = 0;
      let deliveries = 0;
      let automaticRetries = 0;

      const makeSheetsWorker = (pool: pg.Pool, role: 'winner' | 'loser') => {
        const spy = createDigestProviderSpy({
          onExecute: async (record) => {
            if (record.service === 'mysheets' && role === 'loser') {
              await loserStartBarrier.wait();
              return undefined;
            }
            if (record.service === 'gmail') {
              if (deliveries > 0) automaticRetries++;
              deliveries++;
              if (role === 'winner') {
                await winnerSendBarrier.wait();
              }
              return { id: `gmail-msg-${deliveries}`, threadId: `gmail-th-${deliveries}` };
            }
            return undefined;
          },
        });
        const sheetsRunner = new SheetsDigestRunner({
          pool,
          repo: new ScheduleRepo(pool, TZ),
          credentialRepo: new CredentialRepo(pool, DIGEST_TEST_ENC_KEY),
          messageRepo: new MessageRepo(pool),
          encryptionKey: DIGEST_TEST_ENC_KEY,
          mysheetsEnabled: true,
          v2Mode: 'enforce',
          createAdapter: spy.createAdapter,
        });
        const runner = new ScheduleRunner({
          pool,
          timeZone: TZ,
          now: () => now,
          sheetsDigestRunner: sheetsRunner,
          planRun: async () => {
            throw new Error('unexpected planRun');
          },
          recordState: (c, row, at) => service.recordState(c, row, at),
        });
        runners.push(runner);
        return runner;
      };

      const poolW = await makeScopedPool('t3c-sheets-winner');
      const poolL = await makeScopedPool('t3c-sheets-loser');
      const winnerRunner = makeSheetsWorker(poolW, 'winner');
      const loserRunner = makeSheetsWorker(poolL, 'loser');

      let loserPromise: Promise<void> | undefined;
      let winnerPromise: Promise<void> | undefined;
      try {
        loserPromise = loserRunner.planNow(run.id).catch((err) => {
          if ((err as { code?: string })?.code === '40P01') deadlocks++;
          throw err;
        });
        await loserStartBarrier.reached;

        winnerPromise = winnerRunner.planNow(run.id).catch((err) => {
          if ((err as { code?: string })?.code === '40P01') deadlocks++;
          throw err;
        });
        await winnerSendBarrier.reached;

        // Release loser while winner is still in flight: loser loses claimSheetsDigestDelivery (returns digest_failed without claimedDeliveryStartedAt).
        loserStartBarrier.release();
        await loserPromise;

        // Winning worker's in-flight row MUST still be planning + delivery_started_at non-null, with ZERO planning_error messages!
        const midRow = (
          await db.pool.query(
            'SELECT status, delivery_started_at, error, conv_id FROM schedule_runs WHERE id = $1',
            [run.id],
          )
        ).rows[0]!;
        expect(midRow.status).toBe('planning');
        expect(midRow.delivery_started_at).not.toBeNull();
        expect(midRow.error).toBeNull();

        const planningErrors = await db.pool.query<{ id: string }>(
          `SELECT id FROM messages
            WHERE conv_id = $1
              AND metadata->>'type' = 'planning_error'`,
          [midRow.conv_id ?? personalA.conversation.id],
        );
        expect(planningErrors.rows).toHaveLength(0);

        winnerSendBarrier.release();
        await winnerPromise;

        expect([deadlocks, deliveries, automaticRetries]).toEqual([0, 1, 0]);
        const finalRow = (
          await db.pool.query('SELECT status, delivery, error FROM schedule_runs WHERE id = $1', [run.id])
        ).rows[0]!;
        expect(finalRow.status).toBe('digest_sent');
        expect(finalRow.delivery).toBeTruthy();
        expect(finalRow.error).toBeNull();
      } finally {
        loserStartBarrier.release();
        winnerSendBarrier.release();
        await Promise.allSettled([loserPromise, winnerPromise].filter(Boolean));
      }
    },
    TEST_TIMEOUT,
  );
});
