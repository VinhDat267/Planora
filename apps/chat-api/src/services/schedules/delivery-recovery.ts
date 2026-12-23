import type pg from 'pg';
import {
  validateGenericDigestConfigV1,
  type DeliveryReceipt,
  type DigestPluginLookup,
  type GenericDigestConfigV1,
} from '@wap/tool-schemas';
import { MessageRepo } from '../../db/repositories/message-repo.js';
import type { ScheduleRow, ScheduleScope } from '../../db/repositories/schedule-repo.js';
import { isUuid } from '../../db/repositories/uuid.js';
import {
  DigestLockLinkageChangedError,
  isScheduleRunStatusEligible,
  lockDigestRunWithContext,
  withDigestLockRetry,
} from './digest-locks.js';
import {
  assertGenericDigestLocalAuthorityInTx,
  extractGenericDigestCredentialIds,
  lockGenericDigestCredentialsInTx,
  snapshotCredentialVersions,
  snapshotGenericDigestCredentialIds,
  verifyApprovedGenericDigestScheduleRecord,
  verifyLockedGenericDigestCredentials,
  type LockedGenericDigestCredentialRow,
  type VerifyGenericDigestLocalInTxFn,
} from './generic-digest-authority.js';
import { digestHash, HEX_SHA256_RE } from './generic-digest-candidate.js';
import { DIGEST_DELIVERY_UNKNOWN, DIGEST_DELIVERY_UNKNOWN_MESSAGE } from './digest-constants.js';
import {
  isGenericDigestDispatchedSnapshot,
  isValidGenericDigestSnapshotForRetry,
  matchesDispatchedDigestConfig,
  type GenericDigestDelivery,
  type RunRow,
} from './run-state.js';

export {
  DIGEST_DELIVERY_UNKNOWN,
  DIGEST_DELIVERY_UNKNOWN_MESSAGE,
  extractGenericDigestCredentialIds,
  isGenericDigestDispatchedSnapshot,
  snapshotCredentialVersions,
  snapshotGenericDigestCredentialIds,
  type GenericDigestDelivery,
  type VerifyGenericDigestLocalInTxFn,
};

export interface ClaimGenericDigestDispatchInput {
  pool: pg.Pool;
  runId: string;
  expectedScheduleId: string;
  expectedScheduleVersion: number;
  expectedConfigHash: string;
  plugins: DigestPluginLookup;
  /**
   * Optional set/list of active UUID credential IDs snapshotted prior to live
   * checks (closing TOCTOU deletion gaps). Every UUID credential ID referenced
   * by `config.sources`, `config.destination`, or `expectedCredentialIds` is
   * locked in ascending UUID order (`ORDER BY id ASC FOR SHARE`) and verified.
   */
  expectedCredentialIds?: ReadonlySet<string> | readonly string[];
  expectedCredentialVersions?: ReadonlyMap<string, string>;
  verifyLocalInTx?: VerifyGenericDigestLocalInTxFn;
  now?: Date | (() => Date);
  signal?: AbortSignal;
  maxLinkageRetries?: number;
}

export type ClaimCommitOwnership = 'matched' | 'none' | 'mismatch' | 'unknown';

export interface InternalClaimCommitEvidence {
  expectedScheduleId: string;
  expectedScheduleVersion: number;
  expectedConfigHash: string;
  expectedDeliveryStartedAt: string;
  claimXmin: string;
}

const internalClaimCommitEvidence = new WeakMap<
  Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }>,
  InternalClaimCommitEvidence
>();

/**
 * Returns internal transaction evidence (`claimXmin`, exact `delivery_started_at`)
 * associated with a `commit_uncertain` claim result. Kept strictly in a WeakMap
 * so `claimXmin` is never serialized, persisted, or exposed in API/logs/UI.
 */
export function getInternalClaimCommitEvidence(
  result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }>,
): InternalClaimCommitEvidence | undefined {
  return internalClaimCommitEvidence.get(result);
}

export type ClaimGenericDigestDispatchResult =
  | {
      status: 'claimed';
      runId: string;
      scheduleId: string;
      scheduleVersion: number;
      dispatchedConfig: GenericDigestConfigV1;
      dispatchedConfigHash: string;
      deliveryStartedAt: string;
    }
  | {
      status: 'lost_claim';
      reason: string;
    }
  | {
      status: 'not_eligible';
      reason: string;
    }
  | {
      status: 'authority_revoked';
      reason: string;
    }
  | {
      status: 'aborted';
      reason: string;
    }
  | {
      status: 'commit_uncertain';
      committedState: 'committed' | 'rolled_back' | 'unverifiable';
      committedMarkerPresent: boolean;
      claimOwnership?: ClaimCommitOwnership;
      runStatus: string | null;
      deliveryStartedAt: string | null;
      dispatchedConfigHash: string | null;
      deliveryResolution: string | null;
      reason: string;
    };

export type PreDispatchFailureStatus =
  | 'digest_failed'
  | 'blocked'
  | 'discarded'
  | 'interrupted';

const PRE_DISPATCH_FAILURE_STATUSES = new Set<PreDispatchFailureStatus>([
  'digest_failed',
  'blocked',
  'discarded',
  'interrupted',
]);

export interface FailGenericDigestRunBeforeDispatchInput {
  pool: pg.Pool;
  runId: string;
  status: PreDispatchFailureStatus;
  error: string | null;
  expectedScheduleId?: string;
  expectedScheduleVersion?: number;
  now?: Date | (() => Date);
  lockRunConv?: boolean;
  /**
   * Optional callback executed inside the SAME transaction strictly when the
   * conditional pre-dispatch UPDATE won (`rowCount === 1`).
   */
  afterUpdate?: (
    client: pg.PoolClient,
    locked: { run: RunRow; schedule: ScheduleRow },
  ) => Promise<void>;
}

export interface FailGenericDigestRunBeforeDispatchResult {
  updated: boolean;
  currentStatus?: string;
  hasDeliveryMarker?: boolean;
  deliveryResolution?: string | null;
}

type EarlyRejectStatus = 'not_eligible' | 'authority_revoked' | 'aborted';

class ClaimEarlyRejectError extends Error {
  constructor(
    readonly status: EarlyRejectStatus,
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'ClaimEarlyRejectError';
  }
}

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === 'function') return now();
  return now ?? new Date();
}

/**
 * Verifies the durable outcome of an ambiguous claim `COMMIT` on a fresh
 * PostgreSQL connection under strict H-13 row locks (`lockDigestRunWithContext`).
 * Compares `xmin::text` against the internal `claimXmin` returned by the
 * claim `UPDATE ... RETURNING` along with `scheduleId`, `scheduleVersion`,
 * microsecond-exact `delivery_started_at`, `dispatched_config_hash`, `status`,
 * `delivery`, and `delivery_resolution`.
 */
export async function verifyAmbiguousClaimCommit(
  pool: pg.Pool,
  runId: string,
  evidence: InternalClaimCommitEvidence | undefined,
): Promise<Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }>> {
  if (!evidence) {
    return {
      status: 'commit_uncertain',
      committedState: 'unverifiable',
      committedMarkerPresent: false,
      claimOwnership: 'unknown',
      runStatus: null,
      deliveryStartedAt: null,
      dispatchedConfigHash: null,
      deliveryResolution: null,
      reason: 'Dispatch claim COMMIT acknowledgement was lost and internal claim evidence is unavailable.',
    };
  }

  const maxLinkageAttempts = 2;
  for (let attempt = 1; attempt <= maxLinkageAttempts; attempt++) {
    let client: pg.PoolClient | undefined;
    let connectionErr: Error | undefined;
    let released = false;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    const releaseClient = (err?: Error) => {
      if (released || !client) return;
      released = true;
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(err);
    };

    try {
      client = await pool.connect();
      (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';");

      const locked = await lockDigestRunWithContext(client, runId, { lockRunConv: false });
      if (!locked) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        const result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }> = {
          status: 'commit_uncertain',
          committedState: 'rolled_back',
          committedMarkerPresent: false,
          claimOwnership: 'mismatch',
          runStatus: null,
          deliveryStartedAt: null,
          dispatchedConfigHash: null,
          deliveryResolution: null,
          reason: 'Dispatch claim COMMIT acknowledgement was lost; locked verification found run no longer exists.',
        };
        internalClaimCommitEvidence.set(result, evidence);
        return result;
      }

      const rowRes = await client.query<{
        id: string;
        schedule_id: string;
        schedule_version: number;
        status: string;
        delivery: GenericDigestDelivery | null;
        delivery_started_at: string | null;
        marker_matches: boolean;
        dispatched_config_hash: string | null;
        delivery_resolution: string | null;
        row_xmin: string;
      }>(
        `SELECT id,
                schedule_id,
                schedule_version,
                status,
                delivery,
                delivery_started_at::text AS delivery_started_at,
                (delivery_started_at = $2::timestamptz) AS marker_matches,
                dispatched_config_hash,
                delivery_resolution,
                xmin::text AS row_xmin
           FROM schedule_runs
          WHERE id = $1`,
        [runId, evidence.expectedDeliveryStartedAt],
      );
      await client.query('ROLLBACK');
      releaseClient(connectionErr);

      const row = rowRes.rows[0];
      if (!row) {
        const result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }> = {
          status: 'commit_uncertain',
          committedState: 'rolled_back',
          committedMarkerPresent: false,
          claimOwnership: 'mismatch',
          runStatus: null,
          deliveryStartedAt: null,
          dispatchedConfigHash: null,
          deliveryResolution: null,
          reason: 'Dispatch claim COMMIT acknowledgement was lost; locked verification found run missing.',
        };
        internalClaimCommitEvidence.set(result, evidence);
        return result;
      }

      const sameSchedule =
        row.schedule_id === evidence.expectedScheduleId &&
        Number(row.schedule_version) === evidence.expectedScheduleVersion;

      if (
        sameSchedule &&
        row.status === 'planning' &&
        row.delivery_started_at === null &&
        row.delivery == null &&
        row.delivery_resolution == null
      ) {
        const result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }> = {
          status: 'commit_uncertain',
          committedState: 'rolled_back',
          committedMarkerPresent: false,
          claimOwnership: 'none',
          runStatus: row.status,
          deliveryStartedAt: null,
          dispatchedConfigHash: row.dispatched_config_hash,
          deliveryResolution: row.delivery_resolution,
          reason: 'Dispatch claim COMMIT acknowledgement was lost; locked verification confirmed no delivery marker was committed.',
        };
        internalClaimCommitEvidence.set(result, evidence);
        return result;
      }

      if (
        sameSchedule &&
        row.status === 'planning' &&
        row.delivery == null &&
        row.delivery_resolution == null &&
        row.delivery_started_at !== null &&
        row.marker_matches === true &&
        row.dispatched_config_hash === evidence.expectedConfigHash &&
        row.row_xmin === evidence.claimXmin
      ) {
        const result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }> = {
          status: 'commit_uncertain',
          committedState: 'committed',
          committedMarkerPresent: true,
          claimOwnership: 'matched',
          runStatus: row.status,
          deliveryStartedAt: row.delivery_started_at,
          dispatchedConfigHash: row.dispatched_config_hash,
          deliveryResolution: row.delivery_resolution,
          reason: 'Dispatch claim COMMIT acknowledgement was lost; locked verification confirmed this claim committed durably.',
        };
        internalClaimCommitEvidence.set(result, evidence);
        return result;
      }

      // Different xmin, different marker/worker, already has delivery receipt,
      // already resolved, or already moved out of planning. Never overwrite.
      const result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }> = {
        status: 'commit_uncertain',
        committedState: row.delivery_started_at !== null ? 'committed' : 'rolled_back',
        committedMarkerPresent: row.delivery_started_at !== null,
        claimOwnership: 'mismatch',
        runStatus: row.status,
        deliveryStartedAt: row.delivery_started_at,
        dispatchedConfigHash: row.dispatched_config_hash,
        deliveryResolution: row.delivery_resolution,
        reason: 'Dispatch claim COMMIT acknowledgement was lost; locked verification detected another state or worker.',
      };
      internalClaimCommitEvidence.set(result, evidence);
      return result;
    } catch (verifyErr) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch (rbErr) {
          if (!connectionErr) {
            connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
          }
        }
        const errToRelease =
          connectionErr ??
          (verifyErr instanceof DigestLockLinkageChangedError
            ? undefined
            : verifyErr instanceof Error
              ? verifyErr
              : new Error(String(verifyErr)));
        releaseClient(errToRelease);
      }

      if (verifyErr instanceof DigestLockLinkageChangedError && attempt < maxLinkageAttempts) {
        continue;
      }

      const result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }> = {
        status: 'commit_uncertain',
        committedState: 'unverifiable',
        committedMarkerPresent: false,
        claimOwnership: 'unknown',
        runStatus: null,
        deliveryStartedAt: null,
        dispatchedConfigHash: null,
        deliveryResolution: null,
        reason: 'Dispatch claim COMMIT acknowledgement was lost and fresh locked verification failed.',
      };
      internalClaimCommitEvidence.set(result, evidence);
      return result;
    } finally {
      releaseClient(connectionErr);
    }
  }

  const result: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }> = {
    status: 'commit_uncertain',
    committedState: 'unverifiable',
    committedMarkerPresent: false,
    claimOwnership: 'unknown',
    runStatus: null,
    deliveryStartedAt: null,
    dispatchedConfigHash: null,
    deliveryResolution: null,
    reason: 'Dispatch claim COMMIT acknowledgement was lost and fresh locked verification exceeded linkage retries.',
  };
  internalClaimCommitEvidence.set(result, evidence);
  return result;
}

/**
 * Durably claims single-dispatch authority for a V1 generic digest run BEFORE
 * any outbound provider HTTP call.
 *
 * Acquires PostgreSQL row locks in strict H-13 + 5A order:
 *   conversations(schedule.conv_id) -> schedules ->
 *   users (FOR SHARE) -> workspace_members (FOR SHARE, org) ->
 *   service_credentials ORDER BY id ASC (FOR SHARE) -> schedule_runs
 *
 * Writes `delivery_started_at`, `dispatched_config`, and `dispatched_config_hash`
 * from the re-verified config in one conditional UPDATE, commits, releases the
 * database connection completely, and grants delivery authority ONLY when
 * `rowCount === 1` and `COMMIT` is confirmed.
 *
 * Once committed, the durable marker is NEVER cleared (even on subsequent abort
 * or provider failure), preventing automatic replay.
 */
export async function claimGenericDigestDispatch(
  input: ClaimGenericDigestDispatchInput,
): Promise<ClaimGenericDigestDispatchResult> {
  if (input.signal?.aborted) {
    return {
      status: 'aborted',
      reason: 'Dispatch claim aborted before opening database transaction.',
    };
  }

  if (
    !isUuid(input.runId) ||
    !isUuid(input.expectedScheduleId) ||
    !Number.isSafeInteger(input.expectedScheduleVersion) ||
    input.expectedScheduleVersion < 1 ||
    !HEX_SHA256_RE.test(input.expectedConfigHash)
  ) {
    return {
      status: 'not_eligible',
      reason: 'Invalid dispatch claim parameters.',
    };
  }

  const expectedCredSet = new Set<string>();
  if (input.expectedCredentialIds) {
    for (const id of input.expectedCredentialIds) {
      if (typeof id === 'string' && isUuid(id)) {
        expectedCredSet.add(id.toLowerCase());
      }
    }
  }

  const maxAttempts = Math.max(1, input.maxLinkageRetries ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (input.signal?.aborted) {
      return {
        status: 'aborted',
        reason: 'Dispatch claim aborted before acquiring H-13 locks.',
      };
    }

    const client = await input.pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);

    let released = false;
    const releaseClient = (err?: Error) => {
      if (released) return;
      released = true;
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(err);
    };

    let updateSucceeded = false;
    let commitAttempted = false;
    let claimEvidence: InternalClaimCommitEvidence | undefined;

    try {
      await client.query('BEGIN');

      let validatedConfig: GenericDigestConfigV1 | null = null;
      let computedHash: string | null = null;

      const locked = await lockDigestRunWithContext(client, input.runId, {
        lockRunConv: false,
        afterScheduleLock: async ({ scheduleConv, schedule }) => {
          if (input.signal?.aborted) {
            throw new ClaimEarlyRejectError(
              'aborted',
              'Dispatch claim aborted after locking schedule.',
            );
          }

          if (schedule.id !== input.expectedScheduleId) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Locked schedule ID does not match expected schedule ID.',
            );
          }
          if (schedule.kind !== 'digest') {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              `Schedule kind '${schedule.kind ?? 'plan'}' is not a V1 generic digest.`,
            );
          }
          if (schedule.version !== input.expectedScheduleVersion) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Schedule version changed before dispatch claim.',
            );
          }
          const recordCheck = verifyApprovedGenericDigestScheduleRecord({
            schedule,
            scheduleConv,
            plugins: input.plugins,
            expectedScheduleVersion: input.expectedScheduleVersion,
            expectedConfigHash: input.expectedConfigHash,
          });
          if (!recordCheck.ok) {
            throw new ClaimEarlyRejectError('not_eligible', recordCheck.reason);
          }

          // Strict 5A local DB authority lock order:
          // users (FOR SHARE) -> workspace_members (FOR SHARE, org) -> service_credentials ORDER BY id ASC (FOR SHARE)
          const localAuthority = await assertGenericDigestLocalAuthorityInTx(client, {
            userId: schedule.user_id,
            workspaceMode: recordCheck.workspaceMode,
            workspaceId: recordCheck.workspaceId,
            config: recordCheck.config,
            expectedCredentialIds: expectedCredSet,
            ...(input.expectedCredentialVersions !== undefined
              ? { expectedCredentialVersions: input.expectedCredentialVersions }
              : {}),
            verifyLocalInTx: input.verifyLocalInTx,
          });
          if (!localAuthority.ok) {
            throw new ClaimEarlyRejectError('authority_revoked', localAuthority.reason);
          }

          validatedConfig = recordCheck.config;
          computedHash = recordCheck.configHash;
        },
      });

      if (!locked || !validatedConfig || !computedHash) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'not_eligible',
          reason: 'Schedule run not found for dispatch claim.',
        };
      }

      if (locked.run.delivery_started_at != null || locked.run.delivery_resolution != null) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'lost_claim',
          reason: 'Schedule run already has a durable delivery marker or resolution.',
        };
      }

      if (locked.run.status !== 'planning') {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'lost_claim',
          reason: `Schedule run is no longer planning (status=${locked.run.status}).`,
        };
      }

      if (
        locked.run.schedule_id !== input.expectedScheduleId ||
        locked.run.schedule_version !== input.expectedScheduleVersion
      ) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'not_eligible',
          reason: 'Schedule run schedule ID or version does not match claim candidate.',
        };
      }

      const eligible = await isScheduleRunStatusEligible(client, locked.schedule, locked.run);
      if (!eligible) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'not_eligible',
          reason: `Schedule status '${locked.schedule.status}' is not eligible for trigger '${locked.run.trigger}'.`,
        };
      }

      // Final abort check right before issuing the durable write-once UPDATE.
      if (input.signal?.aborted) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'aborted',
          reason: 'Dispatch claim aborted immediately before durable UPDATE.',
        };
      }

      const claimAt = resolveNow(input.now);
      const updated = await client.query<{
        id: string;
        schedule_version: number;
        dispatched_config_hash: string;
        delivery_started_at: string;
        claim_xmin: string;
      }>(
        `UPDATE schedule_runs
            SET delivery_started_at = $4,
                dispatched_config = $5::jsonb,
                dispatched_config_hash = $6,
                updated_at = $4
          WHERE id = $1
            AND schedule_id = $2
            AND schedule_version = $3
            AND status = 'planning'
            AND delivery_started_at IS NULL
            AND delivery_resolution IS NULL
         RETURNING id,
                   schedule_version,
                   dispatched_config_hash,
                   delivery_started_at::text AS delivery_started_at,
                   xmin::text AS claim_xmin`,
        [
          locked.run.id,
          locked.schedule.id,
          input.expectedScheduleVersion,
          claimAt,
          JSON.stringify(validatedConfig),
          computedHash,
        ],
      );

      if (updated.rowCount !== 1 || !updated.rows[0]) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'lost_claim',
          reason: 'Conditional dispatch claim updated 0 rows.',
        };
      }

      updateSucceeded = true;
      const claimedRow = updated.rows[0];
      claimEvidence = {
        expectedScheduleId: locked.schedule.id,
        expectedScheduleVersion: Number(claimedRow.schedule_version),
        expectedConfigHash: claimedRow.dispatched_config_hash,
        expectedDeliveryStartedAt: claimedRow.delivery_started_at,
        claimXmin: claimedRow.claim_xmin,
      };
      commitAttempted = true;
      await client.query('COMMIT');
      releaseClient(connectionErr);

      return {
        status: 'claimed',
        runId: claimedRow.id,
        scheduleId: locked.schedule.id,
        scheduleVersion: Number(claimedRow.schedule_version),
        dispatchedConfig: validatedConfig,
        dispatchedConfigHash: claimedRow.dispatched_config_hash,
        deliveryStartedAt: claimedRow.delivery_started_at,
      };
    } catch (error) {
      if (updateSucceeded && commitAttempted) {
        // Ambiguous COMMIT (lost ACK / broken connection): evict failed client,
        // NEVER grant provider delivery authority, NEVER clear any marker, and
        // verify persisted DB state on a fresh connection.
        const commitErr = error instanceof Error ? error : new Error(String(error));
        releaseClient(commitErr);
        return verifyAmbiguousClaimCommit(input.pool, input.runId, claimEvidence);
      }

      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      releaseClient(connectionErr);

      if (error instanceof ClaimEarlyRejectError) {
        return { status: error.status, reason: error.reason };
      }
      if (error instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
        continue;
      }
      throw error;
    } finally {
      releaseClient(connectionErr);
    }
  }

  return {
    status: 'not_eligible',
    reason: 'Exceeded H-13 linkage retry limit while attempting dispatch claim.',
  };
}

/**
 * Transitions a pre-dispatch `planning` run to a non-sent terminal/failure
 * status strictly under H-13 lock and ONLY when `status = 'planning' AND
 * delivery_started_at IS NULL AND delivery_resolution IS NULL`.
 *
 * Guarantees a losing worker finishing a slow read late can NEVER overwrite
 * a winning worker's durable dispatch marker or snapshot, and preserves
 * `delivery = NULL` per `schedule_runs_delivery_check`.
 */
export async function failGenericDigestRunBeforeDispatch(
  input: FailGenericDigestRunBeforeDispatchInput,
): Promise<FailGenericDigestRunBeforeDispatchResult> {
  if (!PRE_DISPATCH_FAILURE_STATUSES.has(input.status)) {
    throw new RangeError(`Unsupported pre-dispatch failure status: ${String(input.status)}`);
  }
  if (!isUuid(input.runId)) {
    return { updated: false };
  }

  return withDigestLockRetry(input.pool, async (client) => {
    const locked = await lockDigestRunWithContext(client, input.runId, {
      lockRunConv: input.lockRunConv ?? Boolean(input.afterUpdate),
    });
    if (!locked) {
      return { updated: false };
    }
    const { run } = locked;
    const hasDeliveryMarker = run.delivery_started_at != null;
    const deliveryResolution = run.delivery_resolution ?? null;

    if (
      (input.expectedScheduleId !== undefined && run.schedule_id !== input.expectedScheduleId) ||
      (input.expectedScheduleVersion !== undefined &&
        run.schedule_version !== input.expectedScheduleVersion) ||
      run.status !== 'planning' ||
      hasDeliveryMarker ||
      deliveryResolution !== null
    ) {
      return {
        updated: false,
        currentStatus: run.status,
        hasDeliveryMarker,
        deliveryResolution,
      };
    }

    const updatedAt = resolveNow(input.now);
    const res = await client.query(
      `UPDATE schedule_runs
          SET status = $2,
              error = $3,
              delivery = NULL,
              updated_at = $4
        WHERE id = $1
          AND status = 'planning'
          AND delivery_started_at IS NULL
          AND delivery_resolution IS NULL`,
      [run.id, input.status, input.error, updatedAt],
    );

    const updated = (res.rowCount ?? 0) === 1;
    if (updated && input.afterUpdate) {
      await input.afterUpdate(client, { run: locked.run, schedule: locked.schedule });
    }
    return {
      updated,
      currentStatus: updated ? input.status : run.status,
      hasDeliveryMarker,
      deliveryResolution,
    };
  });
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const WHITESPACE_OR_CONTROL_RE = /[\s\u0000-\u001F\u007F]/;
const MAX_EXTERNAL_ID_LEN = 512;
const MAX_PERMALINK_LEN = 2048;

export type GenericDigestUnknownReasonCode =
  | 'timeout'
  | 'aborted_after_dispatch'
  | 'invalid_receipt'
  | 'provider_uncertain'
  | 'commit_uncertain'
  | 'unknown';

const UNKNOWN_REASON_MESSAGES: Readonly<Record<GenericDigestUnknownReasonCode, string>> = {
  timeout: `${DIGEST_DELIVERY_UNKNOWN}: Hết thời gian chờ phản hồi sau khi bắt đầu gửi bản tin. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  aborted_after_dispatch: `${DIGEST_DELIVERY_UNKNOWN}: Lượt gửi bản tin bị ngắt sau khi bắt đầu gửi. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  invalid_receipt: `${DIGEST_DELIVERY_UNKNOWN}: Đã bắt đầu gửi bản tin nhưng biên nhận trả về không hợp lệ. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  provider_uncertain: `${DIGEST_DELIVERY_UNKNOWN}: Đã bắt đầu gửi bản tin nhưng trạng thái từ dịch vụ đích chưa rõ ràng. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  commit_uncertain: `${DIGEST_DELIVERY_UNKNOWN}: Không nhận được xác nhận lưu kết quả sau khi gửi bản tin. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  unknown: DIGEST_DELIVERY_UNKNOWN_MESSAGE,
};

export interface CompleteGenericDigestDeliveryInput {
  pool: pg.Pool;
  runId: string;
  expectedScheduleId: string;
  expectedScheduleVersion: number;
  expectedDispatchedConfigHash: string;
  expectedDeliveryStartedAt: Date | string;
  receipt: DeliveryReceipt;
  now?: Date | (() => Date);
  maxLinkageRetries?: number;
}

export type CompleteGenericDigestDeliveryResult =
  | {
      status: 'completed';
      runId: string;
      delivery: GenericDigestDelivery;
    }
  | {
      status: 'invalid_receipt';
      reason: string;
    }
  | {
      status: 'stale_run';
      currentStatus: string | null;
      deliveryResolution: string | null;
      reason: string;
    }
  | {
      status: 'commit_uncertain';
      committedState: 'committed' | 'rolled_back' | 'unverifiable';
      runStatus: string | null;
      delivery: GenericDigestDelivery | null;
      deliveryStartedAt: string | null;
      deliveryResolution: string | null;
      reason: string;
    };

export interface MarkGenericDigestNeedsAttentionInput {
  pool: pg.Pool;
  runId: string;
  expectedScheduleId: string;
  expectedScheduleVersion: number;
  expectedDispatchedConfigHash?: string;
  expectedDeliveryStartedAt: Date | string;
  reason?: GenericDigestUnknownReasonCode | string;
  now?: Date | (() => Date);
  maxLinkageRetries?: number;
}

export type MarkGenericDigestNeedsAttentionResult =
  | {
      status: 'marked';
      runId: string;
      error: string;
      messageCreated: boolean;
    }
  | {
      status: 'stale_run';
      currentStatus: string | null;
      deliveryResolution: string | null;
      reason: string;
    }
  | {
      status: 'commit_uncertain';
      committedState: 'committed' | 'rolled_back' | 'unverifiable';
      runStatus: string | null;
      deliveryStartedAt: string | null;
      deliveryResolution: string | null;
      reason: string;
    };

export function validateDeliveryReceipt(
  receipt: unknown,
): { ok: true; externalId: string; permalink?: string } | { ok: false; reason: string } {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { ok: false, reason: 'Delivery receipt must be a plain object.' };
  }
  const rec = receipt as { externalId?: unknown; permalink?: unknown };
  if (typeof rec.externalId !== 'string') {
    return { ok: false, reason: 'Delivery receipt externalId must be a non-empty string.' };
  }
  const externalId = rec.externalId.trim();
  if (
    externalId.length === 0 ||
    externalId.length > MAX_EXTERNAL_ID_LEN ||
    CONTROL_CHAR_RE.test(externalId)
  ) {
    return { ok: false, reason: 'Delivery receipt externalId is empty or contains invalid characters.' };
  }
  if (rec.permalink !== undefined) {
    if (
      typeof rec.permalink !== 'string' ||
      rec.permalink.length === 0 ||
      rec.permalink.length > MAX_PERMALINK_LEN ||
      WHITESPACE_OR_CONTROL_RE.test(rec.permalink)
    ) {
      return { ok: false, reason: 'Delivery receipt permalink is malformed or contains whitespace/control characters.' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rec.permalink);
    } catch {
      return { ok: false, reason: 'Delivery receipt permalink is not a valid URL.' };
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      return { ok: false, reason: 'Delivery receipt permalink must use https:// with a valid host and no embedded credentials.' };
    }
    return { ok: true, externalId, permalink: rec.permalink };
  }
  return { ok: true, externalId };
}

function sanitizeUnknownReason(reason?: GenericDigestUnknownReasonCode | string): string {
  if (typeof reason === 'string') {
    const key = reason.trim();
    if (Object.prototype.hasOwnProperty.call(UNKNOWN_REASON_MESSAGES, key)) {
      return UNKNOWN_REASON_MESSAGES[key as GenericDigestUnknownReasonCode];
    }
  }
  return DIGEST_DELIVERY_UNKNOWN_MESSAGE;
}

function normalizeTimestampParam(value: Date | string): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : trimmed;
}

async function verifyAmbiguousCompletionCommit(
  pool: pg.Pool,
  runId: string,
  expectedExternalId: string,
  commitErr: Error,
): Promise<Extract<CompleteGenericDigestDeliveryResult, { status: 'commit_uncertain' }>> {
  try {
    const res = await pool.query<{
      status: string;
      delivery: GenericDigestDelivery | null;
      delivery_started_at: string | null;
      delivery_resolution: string | null;
    }>(
      `SELECT status,
              delivery,
              delivery_started_at::text AS delivery_started_at,
              delivery_resolution
         FROM schedule_runs
        WHERE id = $1`,
      [runId],
    );
    const row = res.rows[0];
    if (
      row &&
      row.status === 'digest_sent' &&
      row.delivery != null &&
      row.delivery_resolution == null &&
      typeof row.delivery.externalId === 'string' &&
      row.delivery.externalId === expectedExternalId &&
      row.delivery.manualResolution == null
    ) {
      return {
        status: 'commit_uncertain',
        committedState: 'committed',
        runStatus: row.status,
        delivery: row.delivery,
        deliveryStartedAt: row.delivery_started_at,
        deliveryResolution: row.delivery_resolution,
        reason: `Delivery completion COMMIT acknowledgement was lost; fresh read confirmed digest_sent (${commitErr.message}).`,
      };
    }
    return {
      status: 'commit_uncertain',
      committedState: 'rolled_back',
      runStatus: row?.status ?? null,
      delivery: row?.delivery ?? null,
      deliveryStartedAt: row?.delivery_started_at ?? null,
      deliveryResolution: row?.delivery_resolution ?? null,
      reason: `Delivery completion COMMIT acknowledgement was lost; fresh read confirmed completion was not committed (${commitErr.message}).`,
    };
  } catch (verifyErr) {
    const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
    return {
      status: 'commit_uncertain',
      committedState: 'unverifiable',
      runStatus: null,
      delivery: null,
      deliveryStartedAt: null,
      deliveryResolution: null,
      reason: `Delivery completion COMMIT acknowledgement was lost (${commitErr.message}) and fresh verification query failed (${verifyMsg}).`,
    };
  }
}

async function verifyAmbiguousNeedsAttentionCommit(
  pool: pg.Pool,
  runId: string,
  commitErr: Error,
): Promise<Extract<MarkGenericDigestNeedsAttentionResult, { status: 'commit_uncertain' }>> {
  try {
    const res = await pool.query<{
      status: string;
      delivery_started_at: string | null;
      delivery_resolution: string | null;
    }>(
      `SELECT status,
              delivery_started_at::text AS delivery_started_at,
              delivery_resolution
         FROM schedule_runs
        WHERE id = $1`,
      [runId],
    );
    const row = res.rows[0];
    if (row && row.status === 'needs_attention') {
      return {
        status: 'commit_uncertain',
        committedState: 'committed',
        runStatus: row.status,
        deliveryStartedAt: row.delivery_started_at,
        deliveryResolution: row.delivery_resolution,
        reason: `Needs-attention COMMIT acknowledgement was lost; fresh read confirmed needs_attention (${commitErr.message}).`,
      };
    }
    return {
      status: 'commit_uncertain',
      committedState: 'rolled_back',
      runStatus: row?.status ?? null,
      deliveryStartedAt: row?.delivery_started_at ?? null,
      deliveryResolution: row?.delivery_resolution ?? null,
      reason: `Needs-attention COMMIT acknowledgement was lost; fresh read confirmed transition was not committed (${commitErr.message}).`,
    };
  } catch (verifyErr) {
    const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
    return {
      status: 'commit_uncertain',
      committedState: 'unverifiable',
      runStatus: null,
      deliveryStartedAt: null,
      deliveryResolution: null,
      reason: `Needs-attention COMMIT acknowledgement was lost (${commitErr.message}) and fresh verification query failed (${verifyMsg}).`,
    };
  }
}

/**
 * Persists a verified provider receipt for a claimed V1 generic digest run in a
 * fresh H-13 transaction. Builds `delivery` strictly from the immutable
 * `run.dispatched_config` snapshot (never from the mutable `schedules` row) and
 * never modifies the schedule row.
 */
export async function completeGenericDigestDelivery(
  input: CompleteGenericDigestDeliveryInput,
): Promise<CompleteGenericDigestDeliveryResult> {
  const validatedReceipt = validateDeliveryReceipt(input.receipt);
  if (!validatedReceipt.ok) {
    return {
      status: 'invalid_receipt',
      reason: validatedReceipt.reason,
    };
  }

  const expectedStartedAtParam = normalizeTimestampParam(input.expectedDeliveryStartedAt);
  if (
    !isUuid(input.runId) ||
    !isUuid(input.expectedScheduleId) ||
    !Number.isSafeInteger(input.expectedScheduleVersion) ||
    input.expectedScheduleVersion < 1 ||
    !HEX_SHA256_RE.test(input.expectedDispatchedConfigHash) ||
    !expectedStartedAtParam
  ) {
    return {
      status: 'stale_run',
      currentStatus: null,
      deliveryResolution: null,
      reason: 'Invalid completion guard parameters.',
    };
  }

  const maxAttempts = Math.max(1, input.maxLinkageRetries ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const client = await input.pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);

    let released = false;
    const releaseClient = (err?: Error) => {
      if (released) return;
      released = true;
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(err);
    };

    let updateSucceeded = false;
    let commitAttempted = false;

    try {
      await client.query('BEGIN');
      const locked = await lockDigestRunWithContext(client, input.runId, { lockRunConv: false });
      if (!locked) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: null,
          deliveryResolution: null,
          reason: 'Schedule run not found.',
        };
      }

      const { run } = locked;
      const parsedSnapshot = validateGenericDigestConfigV1(run.dispatched_config);
      if (
        run.schedule_id !== input.expectedScheduleId ||
        Number(run.schedule_version) !== input.expectedScheduleVersion ||
        run.status !== 'planning' ||
        run.delivery_started_at == null ||
        run.delivery_resolution != null ||
        run.dispatched_config_hash !== input.expectedDispatchedConfigHash ||
        !parsedSnapshot.ok ||
        parsedSnapshot.value.configHash !== run.dispatched_config_hash
      ) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Run state, marker, resolution, or dispatched snapshot no longer matches claimed dispatch.',
        };
      }

      const snapshot = parsedSnapshot.value;
      const completedAt = resolveNow(input.now);
      const delivery: GenericDigestDelivery = {
        kind: 'digest',
        externalId: validatedReceipt.externalId,
        ...(validatedReceipt.permalink ? { permalink: validatedReceipt.permalink } : {}),
        destinationPluginId: snapshot.destination.pluginId,
        target: snapshot.destination.target,
        scheduleVersion: Number(run.schedule_version),
        configHash: run.dispatched_config_hash,
        sentAt: completedAt.toISOString(),
      };

      const updated = await client.query<{
        id: string;
        status: string;
        delivery: GenericDigestDelivery;
      }>(
        `UPDATE schedule_runs
            SET status = 'digest_sent',
                delivery = $5::jsonb,
                error = NULL,
                updated_at = $6
          WHERE id = $1
            AND schedule_id = $2
            AND schedule_version = $3
            AND status = 'planning'
            AND delivery_started_at = $4::timestamptz
            AND delivery_resolution IS NULL
            AND dispatched_config_hash = $7
         RETURNING id, status, delivery`,
        [
          run.id,
          input.expectedScheduleId,
          input.expectedScheduleVersion,
          expectedStartedAtParam,
          JSON.stringify(delivery),
          completedAt,
          input.expectedDispatchedConfigHash,
        ],
      );

      if (updated.rowCount !== 1 || !updated.rows[0]) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Conditional completion UPDATE matched 0 rows.',
        };
      }

      updateSucceeded = true;
      const savedDelivery = updated.rows[0].delivery;
      commitAttempted = true;
      await client.query('COMMIT');
      releaseClient(connectionErr);

      return {
        status: 'completed',
        runId: updated.rows[0].id,
        delivery: savedDelivery,
      };
    } catch (error) {
      if (updateSucceeded && commitAttempted) {
        const commitErr = error instanceof Error ? error : new Error(String(error));
        releaseClient(commitErr);
        return verifyAmbiguousCompletionCommit(
          input.pool,
          input.runId,
          validatedReceipt.externalId,
          commitErr,
        );
      }

      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      releaseClient(connectionErr);

      if (error instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
        continue;
      }
      throw error;
    } finally {
      releaseClient(connectionErr);
    }
  }

  return {
    status: 'stale_run',
    currentStatus: null,
    deliveryResolution: null,
    reason: 'Exceeded H-13 linkage retry limit while completing delivery.',
  };
}

/**
 * Transitions a claimed V1 generic digest run with an uncertain delivery outcome
 * (timeout, abort, missing/invalid receipt, transport error) to `needs_attention`
 * while preserving the immutable dispatched snapshot & marker and appending at
 * most one `planning_error` message to `run.conv_id`.
 */
export async function markGenericDigestNeedsAttention(
  input: MarkGenericDigestNeedsAttentionInput,
): Promise<MarkGenericDigestNeedsAttentionResult> {
  const expectedStartedAtParam = normalizeTimestampParam(input.expectedDeliveryStartedAt);
  if (
    !isUuid(input.runId) ||
    !isUuid(input.expectedScheduleId) ||
    !Number.isSafeInteger(input.expectedScheduleVersion) ||
    input.expectedScheduleVersion < 1 ||
    !expectedStartedAtParam
  ) {
    return {
      status: 'stale_run',
      currentStatus: null,
      deliveryResolution: null,
      reason: 'Invalid needs-attention guard parameters.',
    };
  }

  const sanitizedError = sanitizeUnknownReason(input.reason);
  const messages = new MessageRepo(input.pool);
  const maxAttempts = Math.max(1, input.maxLinkageRetries ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const client = await input.pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);

    let released = false;
    const releaseClient = (err?: Error) => {
      if (released) return;
      released = true;
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(err);
    };

    let updateSucceeded = false;
    let commitAttempted = false;

    try {
      await client.query('BEGIN');
      const locked = await lockDigestRunWithContext(client, input.runId, { lockRunConv: true });
      if (!locked) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: null,
          deliveryResolution: null,
          reason: 'Schedule run not found.',
        };
      }

      const { run } = locked;
      if (
        run.schedule_id !== input.expectedScheduleId ||
        Number(run.schedule_version) !== input.expectedScheduleVersion ||
        run.status !== 'planning' ||
        run.delivery_started_at == null ||
        run.delivery_resolution != null ||
        (input.expectedDispatchedConfigHash !== undefined &&
          run.dispatched_config_hash !== input.expectedDispatchedConfigHash)
      ) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Run state, marker, resolution, or dispatched hash no longer matches claimed dispatch.',
        };
      }

      const updatedAt = resolveNow(input.now);
      const updated = await client.query<{ id: string; conv_id: string | null }>(
        `UPDATE schedule_runs
            SET status = 'needs_attention',
                delivery = NULL,
                error = $5,
                updated_at = $6
          WHERE id = $1
            AND schedule_id = $2
            AND schedule_version = $3
            AND status = 'planning'
            AND delivery_started_at = $4::timestamptz
            AND delivery_resolution IS NULL
            AND ($7::text IS NULL OR dispatched_config_hash = $7)
         RETURNING id, conv_id`,
        [
          run.id,
          input.expectedScheduleId,
          input.expectedScheduleVersion,
          expectedStartedAtParam,
          sanitizedError,
          updatedAt,
          input.expectedDispatchedConfigHash ?? null,
        ],
      );

      if (updated.rowCount !== 1 || !updated.rows[0]) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Conditional needs-attention UPDATE matched 0 rows.',
        };
      }

      const convId = updated.rows[0].conv_id;
      let messageCreated = false;
      if (convId) {
        const first = (
          await client.query<{ id: string }>(
            "SELECT id FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'schedule_run' ORDER BY created_at, id LIMIT 1",
            [convId],
          )
        ).rows[0];
        await messages.createMessage(
          convId,
          'system',
          `Lỗi: ${sanitizedError}`,
          { type: 'planning_error', ...(first ? { replyToMessageId: first.id } : {}) },
          client,
        );
        messageCreated = true;
      }

      updateSucceeded = true;
      commitAttempted = true;
      await client.query('COMMIT');
      releaseClient(connectionErr);

      return {
        status: 'marked',
        runId: updated.rows[0].id,
        error: sanitizedError,
        messageCreated,
      };
    } catch (error) {
      if (updateSucceeded && commitAttempted) {
        const commitErr = error instanceof Error ? error : new Error(String(error));
        releaseClient(commitErr);
        return verifyAmbiguousNeedsAttentionCommit(input.pool, input.runId, commitErr);
      }

      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      releaseClient(connectionErr);

      if (error instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
        continue;
      }
      throw error;
    } finally {
      releaseClient(connectionErr);
    }
  }

  return {
    status: 'stale_run',
    currentStatus: null,
    deliveryResolution: null,
    reason: 'Exceeded H-13 linkage retry limit while marking needs_attention.',
  };
}

/**
 * Builds the persisted `delivery` JSONB payload for manual `mark_sent`
 * confirmation of a V1 generic digest run strictly from its immutable
 * `dispatched_config` snapshot (NEVER from the mutable `schedules` row).
 * Deliberately omits `externalId` so manual confirmations never fabricate a
 * provider receipt ID.
 */
export function buildConfirmedGenericDigestDelivery(input: {
  dispatchedConfig: unknown;
  dispatchedConfigHash: string | null | undefined;
  scheduleVersion: number;
  resolvedAtIso: string;
  resolvedBy: string;
}): GenericDigestDelivery {
  const snapshot = isGenericDigestDispatchedSnapshot(input.dispatchedConfig)
    ? input.dispatchedConfig
    : null;
  const destinationPluginId = snapshot ? snapshot.destination.pluginId : 'unknown';
  const target = snapshot ? { ...snapshot.destination.target } : {};
  const configHash =
    typeof input.dispatchedConfigHash === 'string' && input.dispatchedConfigHash.length > 0
      ? input.dispatchedConfigHash
      : snapshot && typeof snapshot.configHash === 'string'
        ? snapshot.configHash
        : '';

  return {
    kind: 'digest',
    destinationPluginId,
    target,
    scheduleVersion: Number(input.scheduleVersion),
    configHash,
    manualConfirmedAt: input.resolvedAtIso,
    manualResolution: {
      status: 'confirmed_sent',
      resolvedAt: input.resolvedAtIso,
      manualConfirmedAt: input.resolvedAtIso,
      resolvedBy: input.resolvedBy,
    },
  };
}

export interface V1RetryLiveCheckResult {
  ok: boolean;
  verifiedHash?: string;
  expectedCredentialIds?: ReadonlySet<string>;
  reason?: string;
}

export interface LegacyDeliveryResolutionHooks<TLegacyKind extends string> {
  /** Classifies a non-V1 run awaiting delivery resolution (or returns null). */
  classifyUnknown: (run: RunRow, schedule: ScheduleRow) => TLegacyKind | null;
  /** Builds the legacy `mark_sent` delivery payload for the classified kind. */
  buildConfirmedDelivery: (
    run: RunRow,
    schedule: ScheduleRow,
    legacyKind: TLegacyKind,
    resolvedAtIso: string,
    userId: string,
  ) => Record<string, unknown>;
  /** Runs the legacy `retry_new_run` validation in TX for the classified kind. */
  validateRetryInTx: (
    client: pg.PoolClient,
    run: RunRow,
    schedule: ScheduleRow,
    legacyKind: TLegacyKind,
  ) => Promise<void>;
}

export interface ResolveDigestDeliveryInTxInput<TLegacyKind extends string> {
  userId: string;
  runId: string;
  resolution: 'mark_sent' | 'retry_new_run';
  now: Date;
  scope?: ScheduleScope;
  plugins?: DigestPluginLookup;
  v1LiveCheck?: V1RetryLiveCheckResult;
  verifyV1LocalInTx?: VerifyGenericDigestLocalInTxFn;
  isReauthPauseReason: (schedule: ScheduleRow) => boolean;
  /** Optional hook to re-read the already-locked `schedule_runs` row via `ScheduleRepo.runForUpdate`. */
  reloadLockedRun?: (runId: string, client: pg.PoolClient) => Promise<RunRow | null>;
  messages: Pick<MessageRepo, 'createMessage'>;
  legacy: LegacyDeliveryResolutionHooks<TLegacyKind>;
  onNotFound: () => never;
  onConflict: (code: string, message?: string) => never;
}

export interface ResolveDigestDeliveryInTxResult {
  updatedRunRow: RunRow;
  followUpRunRow: RunRow | null;
  schedule: ScheduleRow;
}

/**
 * Unified H-13 locked delivery resolution handler for both V1 generic digests
 * (`kind = 'digest'` / V1 dispatched snapshot) and all 8 legacy digest kinds.
 *
 * Acquires PostgreSQL locks strictly in canonical H-13 + 5A order:
 *   conversations(schedule.conv_id) -> schedules ->
 *   users (FOR SHARE) -> workspace_members (FOR SHARE, org) ->
 *   service_credentials ORDER BY id ASC (FOR SHARE, V1 retry) ->
 *   schedule_runs -> conversations(run.conv_id)
 */
export async function resolveDigestDeliveryInTx<TLegacyKind extends string>(
  client: pg.PoolClient,
  input: ResolveDigestDeliveryInTxInput<TLegacyKind>,
): Promise<ResolveDigestDeliveryInTxResult> {
  const { userId, runId, resolution, now, scope } = input;
  const expectedCredSet = new Set<string>();
  if (input.v1LiveCheck?.expectedCredentialIds) {
    for (const id of input.v1LiveCheck.expectedCredentialIds) {
      if (typeof id === 'string' && isUuid(id)) {
        expectedCredSet.add(id.toLowerCase());
      }
    }
  }

  let userActive = false;
  let orgMemberChecked = false;
  let orgMemberActive = true;
  let lockedCredById = new Map<string, LockedGenericDigestCredentialRow>();

  const locked = await lockDigestRunWithContext(client, runId, {
    userId,
    scope,
    lockRunConv: true,
    afterScheduleLock: async ({ schedule }) => {
      const userRes = await client.query<{ status: string }>(
        'SELECT status FROM users WHERE id = $1 FOR SHARE',
        [userId],
      );
      userActive = userRes.rows[0]?.status === 'active';

      const isOrg = schedule.workspace_mode === 'organization';
      if (isOrg) {
        orgMemberChecked = true;
        if (!schedule.workspace_id || !isUuid(schedule.workspace_id)) {
          orgMemberActive = false;
        } else {
          const memberRes = await client.query<{ status: string }>(
            'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE',
            [schedule.workspace_id, userId],
          );
          orgMemberActive = memberRes.rows[0]?.status === 'active';
        }
      }

      if (resolution === 'retry_new_run' && schedule.kind === 'digest') {
        lockedCredById = await lockGenericDigestCredentialsInTx(
          client,
          schedule.digest_config,
          expectedCredSet,
        );
      }
    },
  });

  if (!locked) {
    return input.onNotFound();
  }

  const { scheduleConv, schedule } = locked;
  const preliminaryV1Snapshot = isGenericDigestDispatchedSnapshot(locked.run.dispatched_config);
  const run =
    !preliminaryV1Snapshot && schedule.kind !== 'digest' && input.reloadLockedRun
      ? ((await input.reloadLockedRun(locked.run.id, client)) ?? locked.run)
      : locked.run;
  if (run.schedule_id !== schedule.id) {
    return input.onNotFound();
  }

  if (run.delivery_resolution != null) {
    return input.onConflict(
      'DELIVERY_ALREADY_RESOLVED',
      'Lượt chạy này đã được xử lý trạng thái gửi trước đó.',
    );
  }

  const hasV1Snapshot = isGenericDigestDispatchedSnapshot(run.dispatched_config);
  const legacyKind = hasV1Snapshot ? null : input.legacy.classifyUnknown(run, schedule);
  const isV1Run =
    run.status === 'needs_attention' &&
    run.delivery_started_at != null &&
    (hasV1Snapshot ||
      (legacyKind === null &&
        (schedule.kind === 'digest' ||
          (typeof run.error === 'string' && run.error.includes(DIGEST_DELIVERY_UNKNOWN)))));

  if (!isV1Run && legacyKind === null) {
    return input.onConflict(
      'RUN_NOT_AWAITING_DELIVERY_RESOLUTION',
      'Lượt chạy này không ở trạng thái chờ xác nhận kết quả gửi.',
    );
  }

  // Legacy digest kinds reject both mark_sent and retry_new_run on cancelled schedules.
  // V1 runs allow mark_sent even if the schedule was later edited, paused, or cancelled.
  if (!isV1Run && schedule.status === 'cancelled') {
    return input.onConflict('SCHEDULE_CLOSED');
  }

  if (!userActive) {
    return input.onConflict('REAUTHORIZATION_REQUIRED', 'Tài khoản người dùng không còn hoạt động.');
  }
  if (orgMemberChecked && !orgMemberActive) {
    return input.onConflict(
      'REAUTHORIZATION_REQUIRED',
      'Quyền thành viên trong Tổ chức không còn hiệu lực.',
    );
  }

  const resolvedAtIso = now.toISOString();
  const targetConvId = run.conv_id ?? schedule.conv_id;

  if (resolution === 'mark_sent') {
    const deliveryPayload: Record<string, unknown> = isV1Run
      ? (buildConfirmedGenericDigestDelivery({
          dispatchedConfig: run.dispatched_config,
          dispatchedConfigHash: run.dispatched_config_hash,
          scheduleVersion: run.schedule_version,
          resolvedAtIso,
          resolvedBy: userId,
        }) as unknown as Record<string, unknown>)
      : input.legacy.buildConfirmedDelivery(run, schedule, legacyKind!, resolvedAtIso, userId);

    const updatedRes = await client.query<RunRow>(
      `UPDATE schedule_runs
          SET status = 'digest_sent',
              error = NULL,
              delivery = $2::jsonb,
              delivery_resolution = 'confirmed_sent',
              delivery_resolved_at = $3,
              delivery_resolved_by = $4,
              updated_at = $3
        WHERE id = $1
          AND status = 'needs_attention'
          AND delivery_started_at IS NOT NULL
          AND delivery_resolution IS NULL
       RETURNING *`,
      [run.id, JSON.stringify(deliveryPayload), now, userId],
    );
    if (updatedRes.rowCount !== 1 || !updatedRes.rows[0]) {
      return input.onConflict(
        'DELIVERY_ALREADY_RESOLVED',
        'Lượt chạy này đã được xử lý trạng thái gửi trước đó.',
      );
    }

    const auditText =
      'Người dùng đã xác nhận thủ công rằng báo cáo của lượt chạy này đã được gửi tới đích.';
    await input.messages.createMessage(
      targetConvId,
      'system',
      auditText,
      {
        type: 'schedule_delivery_resolved',
        scheduleId: schedule.id,
        runId: run.id,
        resolution: 'mark_sent',
        deliveryResolution: 'confirmed_sent',
        resolvedAt: resolvedAtIso,
        resolvedBy: userId,
      },
      client,
    );

    return {
      updatedRunRow: updatedRes.rows[0],
      followUpRunRow: null,
      schedule,
    };
  }

  // Branch B: resolution === 'retry_new_run'
  if (isV1Run) {
    if (schedule.status === 'cancelled') {
      return input.onConflict('SCHEDULE_CLOSED');
    }
    if (schedule.status === 'paused') {
      return input.onConflict(
        input.isReauthPauseReason(schedule) ? 'REAUTHORIZATION_REQUIRED' : 'SCHEDULE_PAUSED',
      );
    }
    const isCompletedOnce =
      schedule.status === 'completed' && schedule.recurrence?.type === 'once';
    if (schedule.status !== 'active' && !isCompletedOnce) {
      return input.onConflict('SCHEDULE_CLOSED');
    }
    if (schedule.kind !== 'digest') {
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN');
    }
    if (!isValidGenericDigestSnapshotForRetry(run.dispatched_config, run.dispatched_config_hash)) {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    const snapshotValidated = validateGenericDigestConfigV1(run.dispatched_config);
    if (!snapshotValidated.ok || snapshotValidated.value.configHash !== run.dispatched_config_hash) {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    let snapshotHash: string;
    try {
      snapshotHash = digestHash(snapshotValidated.value, schedule.recurrence);
    } catch {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    if (snapshotHash !== run.dispatched_config_hash) {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    if (
      run.schedule_version !== schedule.version ||
      !matchesDispatchedDigestConfig(run, schedule)
    ) {
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN');
    }
    if (schedule.digest_approved_at == null) {
      return input.onConflict('REAUTHORIZATION_REQUIRED');
    }

    const recordCheck = verifyApprovedGenericDigestScheduleRecord({
      schedule,
      scheduleConv,
      plugins: input.plugins,
      expectedScheduleVersion: run.schedule_version,
      dispatchedSnapshot: {
        config: run.dispatched_config,
        configHash: run.dispatched_config_hash,
      },
    });
    if (!recordCheck.ok) {
      if (recordCheck.code === 'WORKSPACE_SCOPE_MISMATCH' || recordCheck.code === 'APPROVAL_MISSING') {
        return input.onConflict('REAUTHORIZATION_REQUIRED', recordCheck.reason);
      }
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN', recordCheck.reason);
    }
    if (
      !input.v1LiveCheck ||
      !input.v1LiveCheck.ok ||
      input.v1LiveCheck.verifiedHash !== recordCheck.configHash
    ) {
      return input.onConflict(
        'REAUTHORIZATION_REQUIRED',
        input.v1LiveCheck && !input.v1LiveCheck.ok ? input.v1LiveCheck.reason : undefined,
      );
    }

    const credCheck = verifyLockedGenericDigestCredentials({
      config: recordCheck.config,
      ownerUserId: schedule.user_id,
      workspaceMode: recordCheck.workspaceMode,
      workspaceId: recordCheck.workspaceId,
      credById: lockedCredById,
      expectedCredentialIds: expectedCredSet,
    });
    if (!credCheck.ok) {
      return input.onConflict('REAUTHORIZATION_REQUIRED', credCheck.reason);
    }

    if (input.verifyV1LocalInTx) {
      const localRes = await input.verifyV1LocalInTx(client, {
        userId: schedule.user_id,
        workspaceMode: recordCheck.workspaceMode,
        workspaceId: recordCheck.workspaceId,
        config: recordCheck.config,
      });
      if (!localRes.ok) {
        return input.onConflict(localRes.code ?? 'REAUTHORIZATION_REQUIRED', localRes.reason);
      }
    }
  } else {
    await input.legacy.validateRetryInTx(client, run, schedule, legacyKind!);
  }

  const busy = await client.query(
    "SELECT 1 FROM schedule_runs WHERE schedule_id = $1 AND status = 'planning'",
    [schedule.id],
  );
  if (busy.rowCount) {
    return input.onConflict('RUN_IN_PROGRESS');
  }

  const newRunRes = await client.query<RunRow>(
    `INSERT INTO schedule_runs (
       schedule_id, schedule_version, trigger, due_at, status,
       dispatched_config, dispatched_config_hash
     )
     VALUES ($1, $2, 'manual', $3, 'planning', $4::jsonb, $5)
     RETURNING *`,
    [
      schedule.id,
      schedule.version,
      now,
      isV1Run ? null : schedule.digest_config ? JSON.stringify(schedule.digest_config) : null,
      isV1Run ? null : schedule.digest_config_hash ?? null,
    ],
  );
  const newRunRow = newRunRes.rows[0]!;

  const updatedOldRes = await client.query<RunRow>(
    `UPDATE schedule_runs
        SET delivery_resolution = 'retried_new_run',
            delivery_resolved_at = $2,
            delivery_resolved_by = $3,
            delivery_followup_run_id = $4,
            updated_at = $2
      WHERE id = $1
        AND status = 'needs_attention'
        AND delivery_started_at IS NOT NULL
        AND delivery_resolution IS NULL
     RETURNING *`,
    [run.id, now, userId, newRunRow.id],
  );
  if (updatedOldRes.rowCount !== 1 || !updatedOldRes.rows[0]) {
    return input.onConflict(
      'DELIVERY_ALREADY_RESOLVED',
      'Lượt chạy này đã được xử lý trạng thái gửi trước đó.',
    );
  }

  const auditText = `Người dùng đã xác nhận rủi ro gửi trùng và yêu cầu tạo lượt chạy bù mới (${newRunRow.id}).`;
  await input.messages.createMessage(
    targetConvId,
    'system',
    auditText,
    {
      type: 'schedule_delivery_resolved',
      scheduleId: schedule.id,
      runId: run.id,
      resolution: 'retry_new_run',
      deliveryResolution: 'retried_new_run',
      followUpRunId: newRunRow.id,
      confirmDuplicateRisk: true,
      resolvedAt: resolvedAtIso,
      resolvedBy: userId,
    },
    client,
  );

  return {
    updatedRunRow: updatedOldRes.rows[0],
    followUpRunRow: newRunRow,
    schedule,
  };
}
