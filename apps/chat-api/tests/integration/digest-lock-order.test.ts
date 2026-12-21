import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import {
  DigestLockLinkageChangedError,
  lockDigestRun,
  lockDigestRunWithContext,
  lockDigestSchedule,
  withDigestLockRetry,
} from '../../src/services/schedules/digest-locks.js';
import {
  captureScheduleArtifact,
  guardScheduleArtifact,
  prelockScheduleArtifacts,
  scheduleRegistry,
} from '../../src/services/slack/slack-schedule-lineage.js';
import { certifyScheduleFixture } from '../../src/services/slack/slack-schedule-origin.js';
import { createMigratedSchema } from '../helpers/gmail-test-db.js';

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
