import type pg from 'pg';
import type { ScheduleRow, ScheduleScope } from '../../db/repositories/schedule-repo.js';
import { isUuid } from '../../db/repositories/uuid.js';
import type { RunRow } from './run-state.js';

export type DigestWorkspaceMode = 'legacy' | 'personal' | 'organization';

export interface LockedConversationRow {
  id: string;
  user_id: string;
  workspace_id: string | null;
  workspace_mode: DigestWorkspaceMode;
}

export type DigestLockLinkageChangeReason =
  | 'schedule_conversation_changed'
  | 'schedule_owner_mismatch'
  | 'schedule_workspace_mismatch'
  | 'run_schedule_changed'
  | 'run_conversation_missing'
  | 'run_conversation_owner_mismatch'
  | 'run_conversation_workspace_mismatch';

/**
 * Raised when schedule/conversation/run linkage mutates while waiting for H-13
 * row locks. Callers MUST roll back the enclosing transaction before retrying
 * from scratch (or use `withDigestLockRetry`).
 */
export class DigestLockLinkageChangedError extends Error {
  readonly code = 'DIGEST_LOCK_LINKAGE_CHANGED';

  constructor(
    readonly reason: DigestLockLinkageChangeReason,
    message?: string,
  ) {
    super(message ?? `Digest lock linkage changed while acquiring H-13 locks (${reason}).`);
    this.name = 'DigestLockLinkageChangedError';
  }
}

export interface DigestLockOptions {
  /**
   * Uses `FOR UPDATE SKIP LOCKED` wrapped in a PostgreSQL `SAVEPOINT` so that
   * if any row in the H-13 chain is busy or gone, every earlier partial row
   * lock (such as `conversations(schedule.conv_id)`) is rolled back before
   * returning `null`.
   */
  skipLocked?: boolean;
  /**
   * Uses `FOR UPDATE NOWAIT` instead of blocking on contended rows.
   * Mutually exclusive with `skipLocked`.
   */
  nowait?: boolean;
  /**
   * Uses `FOR UPDATE NOWAIT` ONLY on the `schedule_runs` row (Step 4) while
   * keeping blocking `FOR UPDATE` on `conversations(schedule.conv_id)` and
   * `schedules` (Steps 2-3). Mutually exclusive with `skipLocked`.
   * Allows legacy runners to release `c -> s` immediately if another session
   * holds `schedule_runs` directly without blocking `setStatus`.
   */
  runNowait?: boolean;
  /**
   * When locking a run, controls whether `conversations(run.conv_id)` is also
   * locked when non-null and distinct from `schedule.conv_id`. Defaults to `true`.
   */
  lockRunConv?: boolean;
  /**
   * Optional owner filter checked both on the unlocked pre-read (avoiding
   * cross-user lock contention) and re-verified after locking `schedules`.
   */
  userId?: string;
  /**
   * Optional workspace scope filter checked both before and after locking.
   */
  scope?: ScheduleScope;
  /**
   * Optional callback executed strictly AFTER `schedules` is locked and
   * re-verified, and strictly BEFORE `schedule_runs` is locked. Callers can
   * place V1 authority locks (`users -> workspace_members ->
   * service_credentials ORDER BY id ASC`) here to preserve the full global
   * lock order without inversions.
   */
  afterScheduleLock?: (ctx: {
    scheduleConv: LockedConversationRow;
    schedule: ScheduleRow;
  }) => Promise<void>;
}

export interface LockedDigestScheduleContext {
  scheduleConv: LockedConversationRow;
  schedule: ScheduleRow;
  lockedConvIds: readonly string[];
}

export interface LockedDigestRunContext extends LockedDigestScheduleContext {
  run: RunRow;
  runConv: LockedConversationRow | null;
}

type WorkspaceScopedRow = {
  workspace_mode?: string | null;
  workspace_id?: string | null;
};

let savepointSequence = 0;

function normalizeWorkspaceMode(mode: string | null | undefined): DigestWorkspaceMode {
  if (mode === 'organization' || mode === 'personal') return mode;
  return 'legacy';
}

function sameWorkspaceFields(a: WorkspaceScopedRow, b: WorkspaceScopedRow): boolean {
  const modeA = normalizeWorkspaceMode(a.workspace_mode);
  const modeB = normalizeWorkspaceMode(b.workspace_mode);
  const idA = a.workspace_id ?? null;
  const idB = b.workspace_id ?? null;
  if (idA !== idB) return false;
  if (modeA === 'organization' || modeB === 'organization') {
    return modeA === 'organization' && modeB === 'organization' && idA !== null;
  }
  return idA === null;
}

function matchesScheduleScope(row: WorkspaceScopedRow, scope: ScheduleScope): boolean {
  const mode = normalizeWorkspaceMode(row.workspace_mode);
  const workspaceId = row.workspace_id ?? null;
  if (scope.workspaceMode === 'personal') {
    return workspaceId === null && (mode === 'personal' || mode === 'legacy');
  }
  if (scope.workspaceMode === 'organization') {
    return Boolean(scope.workspaceId) && mode === 'organization' && workspaceId === scope.workspaceId;
  }
  if (scope.workspaceMode === 'legacy') {
    return workspaceId === null;
  }
  return true;
}

async function rollbackAndReleaseSavepoint(client: pg.PoolClient, savepoint: string): Promise<void> {
  try {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch {
    // Ignore cleanup errors when the underlying connection/TX already aborted.
  }
}

type LockTarget =
  | { kind: 'schedule'; scheduleId: string }
  | { kind: 'run'; runId: string };

/**
 * Single internal H-13 locking core shared by schedule-only locks, full run
 * locks, and `skipLocked` tick locks.
 *
 * Caller owns the transaction (`BEGIN` / `COMMIT` / `ROLLBACK`) and any
 * upstream source advisory prelocks acquired before row locks.
 *
 * Strict separate-statement lock order (NEVER multi-table `FOR UPDATE OF`):
 *   1. Unlocked ID pre-read
 *   2. `conversations(schedule.conv_id)`
 *   3. `schedules(schedule.id)` (+ linkage, owner & workspace re-verification)
 *   3b. Optional `afterScheduleLock` hook (e.g. `users -> workspace_members -> service_credentials ORDER BY id ASC`)
 *   4. `schedule_runs(run.id)` (+ `run.schedule_id === schedule.id` re-verification)
 *   5. `conversations(run.conv_id)` (skipped when null or equal to `schedule.conv_id`)
 */
async function acquireDigestLocks(
  client: pg.PoolClient,
  target: { kind: 'schedule'; scheduleId: string },
  options?: DigestLockOptions,
): Promise<LockedDigestScheduleContext | null>;
async function acquireDigestLocks(
  client: pg.PoolClient,
  target: { kind: 'run'; runId: string },
  options?: DigestLockOptions,
): Promise<LockedDigestRunContext | null>;
async function acquireDigestLocks(
  client: pg.PoolClient,
  target: LockTarget,
  options?: DigestLockOptions,
): Promise<LockedDigestScheduleContext | LockedDigestRunContext | null> {
  const skipLocked = options?.skipLocked === true;
  const nowait = options?.nowait === true;
  const runNowait = options?.runNowait === true;
  if (skipLocked && (nowait || runNowait)) {
    throw new TypeError(
      'DigestLockOptions.skipLocked cannot be combined with DigestLockOptions.nowait or DigestLockOptions.runNowait.',
    );
  }

  const targetId = target.kind === 'schedule' ? target.scheduleId : target.runId;
  if (!isUuid(targetId)) {
    return null;
  }

  // Step 1: Unlocked pre-read of target IDs (no row locks taken yet).
  let expectedScheduleId: string;
  let expectedScheduleConvId: string;

  if (target.kind === 'schedule') {
    const pre = await client.query<{
      id: string;
      conv_id: string;
      user_id: string;
      workspace_mode: string | null;
      workspace_id: string | null;
    }>(
      'SELECT id, conv_id, user_id, workspace_mode, workspace_id FROM schedules WHERE id = $1',
      [target.scheduleId],
    );
    const row = pre.rows[0];
    if (!row) return null;
    if (options?.userId !== undefined && row.user_id !== options.userId) return null;
    if (options?.scope && !matchesScheduleScope(row, options.scope)) return null;
    expectedScheduleId = row.id;
    expectedScheduleConvId = row.conv_id;
  } else {
    const pre = await client.query<{
      run_id: string;
      schedule_id: string;
      schedule_conv_id: string;
      user_id: string;
      workspace_mode: string | null;
      workspace_id: string | null;
    }>(
      `SELECT r.id AS run_id,
              r.schedule_id,
              s.conv_id AS schedule_conv_id,
              s.user_id,
              s.workspace_mode,
              s.workspace_id
         FROM schedule_runs r
         JOIN schedules s ON s.id = r.schedule_id
        WHERE r.id = $1`,
      [target.runId],
    );
    const row = pre.rows[0];
    if (!row) return null;
    if (options?.userId !== undefined && row.user_id !== options.userId) return null;
    if (options?.scope && !matchesScheduleScope(row, options.scope)) return null;
    expectedScheduleId = row.schedule_id;
    expectedScheduleConvId = row.schedule_conv_id;
  }

  const lockClause = skipLocked
    ? 'FOR UPDATE SKIP LOCKED'
    : nowait
      ? 'FOR UPDATE NOWAIT'
      : 'FOR UPDATE';
  const savepoint = skipLocked ? `sp_digest_lock_${++savepointSequence}` : null;

  if (savepoint) {
    await client.query(`SAVEPOINT ${savepoint}`);
  }

  try {
    // Step 2: Lock conversations(schedule.conv_id) in its own statement.
    const convRes = await client.query<LockedConversationRow>(
      `SELECT id, user_id, workspace_id, workspace_mode
         FROM conversations
        WHERE id = $1
        ${lockClause}`,
      [expectedScheduleConvId],
    );
    const scheduleConv = convRes.rows[0];
    if (!scheduleConv) {
      if (savepoint) {
        await rollbackAndReleaseSavepoint(client, savepoint);
        return null;
      }
      // Distinguish deleted target from a linkage change whose old conversation was removed.
      if (target.kind === 'schedule') {
        const recheck = await client.query<{ conv_id: string }>(
          'SELECT conv_id FROM schedules WHERE id = $1',
          [expectedScheduleId],
        );
        if (recheck.rows[0] && recheck.rows[0].conv_id !== expectedScheduleConvId) {
          throw new DigestLockLinkageChangedError('schedule_conversation_changed');
        }
      } else {
        const recheck = await client.query<{
          schedule_id: string;
          schedule_conv_id: string | null;
        }>(
          `SELECT r.schedule_id, s.conv_id AS schedule_conv_id
             FROM schedule_runs r
             LEFT JOIN schedules s ON s.id = r.schedule_id
            WHERE r.id = $1`,
          [target.runId],
        );
        const current = recheck.rows[0];
        if (current) {
          if (current.schedule_id !== expectedScheduleId) {
            throw new DigestLockLinkageChangedError('run_schedule_changed');
          }
          if (current.schedule_conv_id && current.schedule_conv_id !== expectedScheduleConvId) {
            throw new DigestLockLinkageChangedError('schedule_conversation_changed');
          }
        }
      }
      return null;
    }

    // Step 3: Lock schedules(schedule.id) in its own statement.
    const schedRes = await client.query<ScheduleRow>(
      `SELECT *
         FROM schedules
        WHERE id = $1
        ${lockClause}`,
      [expectedScheduleId],
    );
    const schedule = schedRes.rows[0];
    if (!schedule) {
      if (savepoint) {
        await rollbackAndReleaseSavepoint(client, savepoint);
        return null;
      }
      if (target.kind === 'run') {
        const recheck = await client.query<{ schedule_id: string }>(
          'SELECT schedule_id FROM schedule_runs WHERE id = $1',
          [target.runId],
        );
        if (recheck.rows[0] && recheck.rows[0].schedule_id !== expectedScheduleId) {
          throw new DigestLockLinkageChangedError('run_schedule_changed');
        }
      }
      return null;
    }

    // Re-verify schedule <-> conversation linkage, owner, and workspace after locking.
    if (schedule.conv_id !== scheduleConv.id) {
      throw new DigestLockLinkageChangedError('schedule_conversation_changed');
    }
    if (schedule.user_id !== scheduleConv.user_id) {
      throw new DigestLockLinkageChangedError('schedule_owner_mismatch');
    }
    if (!sameWorkspaceFields(schedule, scheduleConv)) {
      throw new DigestLockLinkageChangedError('schedule_workspace_mismatch');
    }

    if (
      (options?.userId !== undefined && schedule.user_id !== options.userId) ||
      (options?.scope && !matchesScheduleScope(schedule, options.scope))
    ) {
      if (savepoint) {
        await rollbackAndReleaseSavepoint(client, savepoint);
      }
      return null;
    }

    if (options?.afterScheduleLock) {
      await options.afterScheduleLock({ scheduleConv, schedule });
    }

    if (target.kind === 'schedule') {
      if (savepoint) {
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return {
        scheduleConv,
        schedule,
        lockedConvIds: [scheduleConv.id],
      };
    }

    // Step 4: Lock schedule_runs(runId) in its own statement.
    const runLockClause = runNowait ? 'FOR UPDATE NOWAIT' : lockClause;
    const runRes = await client.query<RunRow>(
      `SELECT *
         FROM schedule_runs
        WHERE id = $1
        ${runLockClause}`,
      [target.runId],
    );
    const run = runRes.rows[0];
    if (!run) {
      if (savepoint) {
        await rollbackAndReleaseSavepoint(client, savepoint);
      }
      return null;
    }

    if (run.schedule_id !== schedule.id) {
      throw new DigestLockLinkageChangedError('run_schedule_changed');
    }

    // Step 5: Lock conversations(run.conv_id) strictly AFTER schedule_runs when
    // run.conv_id is non-null and distinct from schedule.conv_id. Using the
    // freshly locked `run.conv_id` automatically handles runs whose conv_id
    // transitioned from NULL -> convB while waiting on Steps 2-4.
    const shouldLockRunConv = options?.lockRunConv ?? true;
    let runConv: LockedConversationRow | null = null;
    const lockedConvIds: string[] = [scheduleConv.id];

    if (run.conv_id && run.conv_id === scheduleConv.id) {
      runConv = scheduleConv;
    } else if (shouldLockRunConv && run.conv_id) {
      const runConvRes = await client.query<LockedConversationRow>(
        `SELECT id, user_id, workspace_id, workspace_mode
           FROM conversations
          WHERE id = $1
          ${lockClause}`,
        [run.conv_id],
      );
      const lockedRunConv = runConvRes.rows[0];
      if (!lockedRunConv) {
        if (savepoint) {
          await rollbackAndReleaseSavepoint(client, savepoint);
          return null;
        }
        throw new DigestLockLinkageChangedError('run_conversation_missing');
      }
      if (lockedRunConv.user_id !== schedule.user_id) {
        throw new DigestLockLinkageChangedError('run_conversation_owner_mismatch');
      }
      if (!sameWorkspaceFields(lockedRunConv, schedule)) {
        throw new DigestLockLinkageChangedError('run_conversation_workspace_mismatch');
      }
      runConv = lockedRunConv;
      lockedConvIds.push(lockedRunConv.id);
    }

    if (savepoint) {
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    }

    return {
      scheduleConv,
      schedule,
      run,
      runConv,
      lockedConvIds,
    };
  } catch (error) {
    if (savepoint) {
      await rollbackAndReleaseSavepoint(client, savepoint);
    }
    throw error;
  }
}

/**
 * Locks the schedule-only H-13 prefix (`conversations(schedule.conv_id) -> schedules`)
 * inside the caller's transaction. Returns `null` if the schedule does not exist,
 * fails the optional owner/scope filter, or is skipped under `skipLocked`.
 */
export async function lockDigestSchedule(
  client: pg.PoolClient,
  scheduleId: string,
  options?: DigestLockOptions,
): Promise<LockedDigestScheduleContext | null> {
  return acquireDigestLocks(client, { kind: 'schedule', scheduleId }, options);
}

/**
 * Locks the full H-13 chain (`conversations(schedule.conv_id) -> schedules ->
 * schedule_runs -> conversations(run.conv_id)`) inside the caller's transaction
 * and returns the locked rows. Returns `null` if the run does not exist or is
 * skipped under `skipLocked`. Throws `DigestLockLinkageChangedError` if linkage
 * mutated while waiting so the caller rolls back before retrying.
 */
export async function lockDigestRunWithContext(
  client: pg.PoolClient,
  runId: string,
  options?: DigestLockOptions,
): Promise<LockedDigestRunContext | null> {
  return acquireDigestLocks(client, { kind: 'run', runId }, options);
}

/**
 * Canonical H-13 entry point locking `conversations(schedule.conv_id) ->
 * schedules -> schedule_runs -> conversations(run.conv_id)` inside the caller's
 * transaction. Resolves cleanly when `runId` is missing; throws
 * `DigestLockLinkageChangedError` if schedule/run linkage changed while waiting.
 */
export async function lockDigestRun(client: pg.PoolClient, runId: string): Promise<void> {
  await lockDigestRunWithContext(client, runId);
}

/**
 * Executes a transactional callback and automatically rolls back + retries from
 * scratch when `DigestLockLinkageChangedError` occurs due to a concurrent
 * linkage change while waiting on H-13 locks.
 */
export async function withDigestLockRetry<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
  options?: { maxAttempts?: number },
): Promise<T> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const client = await pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      if (error instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
        continue;
      }
      throw error;
    } finally {
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(connectionErr);
    }
  }
  throw new DigestLockLinkageChangedError('schedule_conversation_changed');
}

/**
 * Shared schedule-status and trigger admission check evaluated strictly under
 * H-13 lock before starting work or claiming dispatch authority.
 *
 * - Version mismatch or `cancelled` is always rejected.
 * - `active` is allowed.
 * - `paused` blocks all automatic `scheduled` runs and all auto-digest runs;
 *   manual-approval `plan` schedules retain existing `manual`/`replan` rules.
 * - `completed` is allowed ONLY for one-off (`recurrence.type === 'once'`)
 *   schedules with matching version for:
 *   - their due `scheduled` run created right before `tick()` advanced the
 *     schedule to `completed`,
 *   - explicit `replan` of a failed/interrupted run, or
 *   - a `manual` follow-up explicitly linked via `delivery_followup_run_id`.
 */
export async function isScheduleRunStatusEligible(
  client: Pick<pg.PoolClient, 'query'>,
  schedule: Pick<ScheduleRow, 'id' | 'status' | 'version' | 'recurrence' | 'kind'>,
  run: Pick<RunRow, 'id' | 'schedule_version' | 'trigger'>,
): Promise<boolean> {
  if (run.schedule_version !== schedule.version) return false;
  if (schedule.status === 'cancelled') return false;
  if (schedule.status === 'active') return true;
  if (schedule.status === 'paused') {
    const isPlanSchedule = !schedule.kind || schedule.kind === 'plan';
    return isPlanSchedule && (run.trigger === 'manual' || run.trigger === 'replan');
  }
  if (schedule.status === 'completed') {
    if (schedule.recurrence?.type !== 'once') return false;
    if (run.trigger === 'scheduled' || run.trigger === 'replan') return true;
    if (run.trigger === 'manual') {
      const linked = await client.query(
        'SELECT 1 FROM schedule_runs WHERE schedule_id = $1 AND delivery_followup_run_id = $2 LIMIT 1',
        [schedule.id, run.id],
      );
      return (linked.rowCount ?? 0) > 0;
    }
    return false;
  }
  return false;
}

/**
 * Clears `delivery_started_at` (and optionally the dispatched snapshot) after
 * a definite pre-acceptance rejection strictly under H-13 lock and guarded by
 * `status = 'planning' AND delivery_resolution IS NULL`, so a late clear never
 * mutates a finalized or resolved run.
 */
export async function clearDigestDeliveryMarker(
  pool: Pick<pg.Pool, 'query'> & Partial<Pick<pg.Pool, 'connect'>>,
  runId: string,
  options?: { clearDispatchedSnapshot?: boolean; expectedDeliveryStartedAt?: Date | string },
): Promise<boolean> {
  if (!isUuid(runId)) return false;
  const clearSnapshotSql = options?.clearDispatchedSnapshot
    ? ', dispatched_config = NULL, dispatched_config_hash = NULL'
    : '';
  const hasExpectedTs =
    options?.expectedDeliveryStartedAt !== undefined && options?.expectedDeliveryStartedAt !== null;
  if (typeof pool.connect !== 'function') {
    const res = await pool.query(
      `UPDATE schedule_runs
          SET delivery_started_at = NULL${clearSnapshotSql}, updated_at = now()
        WHERE id = $1
          AND status = 'planning'
          AND delivery_resolution IS NULL${hasExpectedTs ? '\n          AND delivery_started_at = $2::timestamptz' : ''}`,
      hasExpectedTs ? [runId, options!.expectedDeliveryStartedAt] : [runId],
    );
    return (res.rowCount ?? 0) > 0;
  }
  return withDigestLockRetry(pool as pg.Pool, async (client) => {
    const locked = await lockDigestRunWithContext(client, runId, { lockRunConv: false });
    if (!locked || locked.run.status !== 'planning' || locked.run.delivery_resolution != null) {
      return false;
    }
    const res = await client.query(
      `UPDATE schedule_runs
          SET delivery_started_at = NULL${clearSnapshotSql}, updated_at = now()
        WHERE id = $1
          AND schedule_id = $2
          AND status = 'planning'
          AND delivery_resolution IS NULL${hasExpectedTs ? '\n          AND delivery_started_at = $3::timestamptz' : ''}`,
      hasExpectedTs
        ? [locked.run.id, locked.schedule.id, options!.expectedDeliveryStartedAt]
        : [locked.run.id, locked.schedule.id],
    );
    return (res.rowCount ?? 0) > 0;
  });
}
